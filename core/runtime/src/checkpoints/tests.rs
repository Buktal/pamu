//! Unit and seam tests for the lightweight workspace checkpoint Git engine:
//! zero-mutation hidden ref capture directly into shared `.git/objects`, temp `.git/index` preheat
//! & `read-tree HEAD` fallback, `.gitignore` & uncommitted nested repo handling, direct `before -> after`
//! diff summaries, bounded 8 MiB diff truncation, and atomic batch ref deletion.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime},
};

use uuid::Uuid;

use crate::git::cli::{GitBinaryPolicy, GitCli};

use super::{
    diff_ops::{
        compute_restore_preview_diff, compute_turn_changes_cancellable, compute_turn_diff,
        delete_checkpoint_refs, list_checkpoint_refs,
    },
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, capture_checkpoint_snapshot, preheat_temp_index,
    },
    types::{
        CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME, CHECKPOINT_DIFF_TRUNCATED_MARKER,
        CHECKPOINT_GIT_OP_TIMEOUT_MS, CheckpointFileChangeKind, after_ref_name, before_ref_name,
        thread_ref_prefix,
    },
};

/// Resolves a hidden checkpoint ref name to its commit OID, or `None` when the ref is absent.
fn resolve_checkpoint_ref(
    cli: &GitCli,
    cwd: &Path,
    ref_name: &str,
) -> Result<Option<String>, crate::RuntimeError> {
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let target = format!("{ref_name}^{{commit}}");
    let out = super::git_capture::run_git_timed(
        cli,
        &["rev-parse", "--verify", "--quiet", &target],
        super::git_capture::TimedGitSpec {
            cwd,
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: 4_096,
            cancel: None,
        },
    )?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let oid = out.stdout_lossy().trim().to_string();
    Ok((!oid.is_empty()).then_some(oid))
}

/// Builds a `CaptureSnapshotRequest` with the standard 30-second timeout for unit tests.
fn test_capture_request(cwd: PathBuf, checkpoint_ref: String) -> CaptureSnapshotRequest {
    CaptureSnapshotRequest {
        cwd,
        checkpoint_ref,
        timeout: Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS),
        cancel: None,
    }
}

/// Runs a local `git` command in `dir` and asserts exit status `0`, returning trimmed stdout.
fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "User Dev")
        .env("GIT_AUTHOR_EMAIL", "dev@example.com")
        .env("GIT_COMMITTER_NAME", "User Dev")
        .env("GIT_COMMITTER_EMAIL", "dev@example.com")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed in {:?}:\nstdout={}\nstderr={}",
        args,
        dir,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Initializes a fresh test Git repository with an initial commit on `main`.
fn init_repo(dir: &Path) {
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.name", "User Dev"]);
    git(dir, &["config", "user.email", "dev@example.com"]);
    git(dir, &["config", "core.autocrlf", "false"]);
    fs::write(dir.join("base.txt"), "line1\nline2\n").unwrap();
    fs::write(dir.join("keep.txt"), "unchanged\n").unwrap();
    fs::write(dir.join(".gitignore"), "*.ignored\nignored_dir/\n").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-m", "initial commit"]);
}

/// Verifies hidden ref capture captures modified, untracked, and deleted files while respecting
/// `.gitignore`, stamping fixed checkpoint identity, and leaving user's real index/HEAD/reflog untouched.
#[test]
fn hidden_ref_capture_is_zero_mutation_and_respects_gitignore() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    // User stages one edit and leaves another edit unstaged before capture.
    fs::write(dir.path().join("base.txt"), "staged-by-user\n").unwrap();
    git(dir.path(), &["add", "base.txt"]);
    fs::write(
        dir.path().join("base.txt"),
        "staged-by-user\nunstaged-by-user\n",
    )
    .unwrap();
    fs::write(dir.path().join("new_untracked.txt"), "hello world\n").unwrap();
    fs::write(dir.path().join("secret.ignored"), "must not be captured\n").unwrap();
    fs::create_dir_all(dir.path().join("ignored_dir")).unwrap();
    fs::write(dir.path().join("ignored_dir/a.txt"), "ignored\n").unwrap();
    fs::remove_file(dir.path().join("keep.txt")).unwrap();

    let head_before = git(dir.path(), &["rev-parse", "HEAD"]);
    let status_before = git(dir.path(), &["status", "--porcelain=v1", "-uall"]);
    let staged_before = git(dir.path(), &["diff", "--cached"]);
    let reflog_before = git(dir.path(), &["reflog", "--format=%H %gs"]);

    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    let ref_name = before_ref_name(thread_id, turn_id);
    let outcome = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(dir.path().to_path_buf(), ref_name.clone()),
    )
    .unwrap();

    let CaptureOutcome::Captured(snap) = outcome else {
        panic!("expected Captured outcome for git repo");
    };
    assert_eq!(snap.ref_name, ref_name);
    assert_eq!(snap.head_oid.as_deref(), Some(head_before.as_str()));
    assert!(
        !dir.path().join(".git/pamu-checkpoint-indexes").exists(),
        "lightweight capture must never create persistent index caches inside .git/"
    );

    // Verify user Git state is 100% untouched.
    assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        git(dir.path(), &["status", "--porcelain=v1", "-uall"]),
        status_before
    );
    assert_eq!(git(dir.path(), &["diff", "--cached"]), staged_before);
    assert_eq!(
        git(dir.path(), &["reflog", "--format=%H %gs"]),
        reflog_before
    );

    // Verify fixed checkpoint author & committer identity.
    let ident = git(
        dir.path(),
        &["log", "-1", "--format=%an<%ae>|%cn<%ce>", &snap.commit_oid],
    );
    assert_eq!(
        ident,
        format!(
            "{CHECKPOINT_AUTHOR_NAME}<{CHECKPOINT_AUTHOR_EMAIL}>|{CHECKPOINT_AUTHOR_NAME}<{CHECKPOINT_AUTHOR_EMAIL}>"
        )
    );

    // Verify tree contents include modified/untracked/deleted states and exclude ignored files.
    let tree_files = git(
        dir.path(),
        &["ls-tree", "-r", "--name-only", &snap.commit_oid],
    );
    let names: Vec<&str> = tree_files.lines().collect();
    assert!(names.contains(&"base.txt"));
    assert!(names.contains(&"new_untracked.txt"));
    assert!(
        !names.contains(&"keep.txt"),
        "deleted file must be absent from snapshot tree"
    );
    assert!(
        !names.contains(&"secret.ignored"),
        "gitignored file must not be captured"
    );
    assert!(
        !names.contains(&"ignored_dir/a.txt"),
        "gitignored dir must not be captured"
    );

    let captured_base = git(
        dir.path(),
        &["show", &format!("{}:base.txt", snap.commit_oid)],
    );
    assert_eq!(captured_base, "staged-by-user\nunstaged-by-user");
}

/// Verifies non-Git directories honestly return `CaptureOutcome::NonGit` without creating `.git`.
#[test]
fn non_git_directory_returns_non_git_without_initializing_repo() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("notes.txt"), "plain folder\n").unwrap();
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    let outcome = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(
            dir.path().to_path_buf(),
            before_ref_name(Uuid::new_v4(), Uuid::new_v4()),
        ),
    )
    .unwrap();

    assert_eq!(outcome, CaptureOutcome::NonGit);
    assert!(!dir.path().join(".git").exists());
}

/// Verifies capture recovers cleanly when an uncommitted nested Git repository (no HEAD) exists.
#[test]
fn capture_recovers_from_uncommitted_nested_repository() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    // Create an uncommitted nested git repository (unborn HEAD) plus a normal untracked file.
    let nested = dir.path().join("embedded_empty_repo");
    fs::create_dir_all(&nested).unwrap();
    git(&nested, &["init", "-b", "main"]);
    fs::write(nested.join("inside.txt"), "nested\n").unwrap();
    fs::write(dir.path().join("outer_agent.txt"), "outer change\n").unwrap();

    let ref_name = before_ref_name(Uuid::new_v4(), Uuid::new_v4());
    let outcome = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(dir.path().to_path_buf(), ref_name),
    )
    .unwrap();

    let CaptureOutcome::Captured(snap) = outcome else {
        panic!("expected Captured outcome despite uncommitted nested repo");
    };
    let tree_files = git(
        dir.path(),
        &["ls-tree", "-r", "--name-only", &snap.commit_oid],
    );
    assert!(tree_files.lines().any(|line| line == "outer_agent.txt"));
    assert!(
        !tree_files
            .lines()
            .any(|line| line.starts_with("embedded_empty_repo"))
    );
}

/// Verifies exceeding `CHECKPOINT_NESTED_REPO_MAX_CANDIDATES` reports untracked nested Git
/// repositories accurately instead of blaming ordinary untracked directories.
#[test]
fn nested_repo_recovery_error_accurately_names_nested_git_repositories() {
    use super::types::CHECKPOINT_NESTED_REPO_MAX_CANDIDATES;
    use crate::{RuntimeError, error::GitError};

    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    for idx in 0..=CHECKPOINT_NESTED_REPO_MAX_CANDIDATES {
        let nested = dir.path().join(format!("nested_repo_{idx}"));
        fs::create_dir_all(nested.join(".git/objects")).unwrap();
        fs::create_dir_all(nested.join(".git/refs")).unwrap();
        fs::write(nested.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(nested.join("inside.txt"), "nested\n").unwrap();
    }

    let ref_name = before_ref_name(Uuid::new_v4(), Uuid::new_v4());
    let err = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(dir.path().to_path_buf(), ref_name),
    )
    .expect_err("exceeding 64 untracked nested Git repos must fail fast");

    match err {
        RuntimeError::Git(GitError::CommandFailed(msg)) => {
            assert!(
                msg.contains("nested Git repositories"),
                "error message must name nested Git repositories, got: {msg}"
            );
            assert!(
                !msg.contains("untracked directories"),
                "error message must not blame generic untracked directories, got: {msg}"
            );
        }
        other => panic!("expected GitError::CommandFailed, got {other:?}"),
    }
}

/// Verifies capture falls back to `git read-tree HEAD` when `.git/index` is absent, and direct
/// `before -> after` diff reports exact tree changes even when `HEAD` moves mid-turn.
#[test]
fn missing_index_falls_back_to_read_tree_and_head_move_reports_direct_tree_diff() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();

    // Remove `.git/index` to exercise the `read-tree HEAD` fallback without polluting `.git/`.
    fs::remove_file(dir.path().join(".git/index")).unwrap();
    let CaptureOutcome::Captured(before) = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(
            dir.path().to_path_buf(),
            before_ref_name(thread_id, turn_id),
        ),
    )
    .unwrap() else {
        panic!("expected before capture with missing .git/index");
    };
    assert!(
        !dir.path().join(".git/index").exists(),
        "fallback capture must not recreate user's missing .git/index"
    );

    // Restore index via reset, make a commit (moving HEAD), and write a worktree edit.
    git(dir.path(), &["reset"]);
    fs::write(dir.path().join("committed.txt"), "new commit\n").unwrap();
    git(dir.path(), &["add", "committed.txt"]);
    git(dir.path(), &["commit", "-m", "move head"]);
    fs::write(dir.path().join("base.txt"), "edited after head move\n").unwrap();

    let CaptureOutcome::Captured(after) = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(dir.path().to_path_buf(), after_ref_name(thread_id, turn_id)),
    )
    .unwrap() else {
        panic!("expected after capture");
    };
    assert_ne!(before.head_oid, after.head_oid);

    let changes = compute_turn_changes_cancellable(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
    )
    .unwrap();
    let paths: Vec<&str> = changes.files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"committed.txt"));
    assert!(paths.contains(&"base.txt"));
    assert_eq!(
        changes
            .files
            .iter()
            .find(|f| f.path == "base.txt")
            .unwrap()
            .kind,
        CheckpointFileChangeKind::Modified
    );
}

/// Verifies diff ceiling enforces exact-fit without truncation, truncates on `limit + 1` with
/// `\n\n[truncated]`, and supports `restore_preview` diff for both modified and newly created files.
#[test]
fn bounded_diff_enforces_exact_fit_truncation_marker_and_restore_preview() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();

    let CaptureOutcome::Captured(before) = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(
            dir.path().to_path_buf(),
            before_ref_name(thread_id, turn_id),
        ),
    )
    .unwrap() else {
        panic!("expected before");
    };

    let payload = "abcdefghij".repeat(60);
    fs::write(dir.path().join("base.txt"), format!("{payload}\n")).unwrap();
    fs::write(dir.path().join("created.txt"), "brand new content\n").unwrap();

    let CaptureOutcome::Captured(after) = capture_checkpoint_snapshot(
        &cli,
        &test_capture_request(dir.path().to_path_buf(), after_ref_name(thread_id, turn_id)),
    )
    .unwrap() else {
        panic!("expected after");
    };

    let full = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        1024 * 1024,
    )
    .unwrap();
    assert!(!full.truncated);
    assert!(full.diff.contains("base.txt"));
    assert!(full.diff.contains("created.txt"));

    // Exact byte fit must NOT truncate.
    let exact_len = full.diff.len();
    let exact = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        exact_len,
    )
    .unwrap();
    assert!(!exact.truncated);
    assert_eq!(exact.diff, full.diff);

    // One byte below full length MUST truncate and append `\n\n[truncated]`.
    let capped_limit = exact_len - 1;
    let truncated = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        capped_limit,
    )
    .unwrap();
    assert!(truncated.truncated);
    assert!(truncated.diff.ends_with(CHECKPOINT_DIFF_TRUNCATED_MARKER));
    assert!(truncated.diff.len() <= capped_limit);

    // Restore preview diff shows disk -> before impact including deleting newly created untracked file.
    let preview = compute_restore_preview_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &["base.txt".to_string(), "created.txt".to_string()],
        1024 * 1024,
    )
    .unwrap();
    assert!(!preview.truncated);
    assert!(preview.diff.contains("+++ /dev/null"));
    assert!(preview.diff.contains("-brand new content"));
    assert!(preview.diff.contains("+line1"));
}

/// Verifies atomic batch deletion via `git update-ref --no-deref -z --stdin` removes all hidden refs
/// with zero leftovers and tolerates already-deleted refs without failing.
#[test]
fn batch_delete_checkpoint_refs_leaves_zero_residuals() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let mut created_refs = Vec::new();

    for i in 0..3 {
        let turn_id = Uuid::new_v4();
        let before = before_ref_name(thread_id, turn_id);
        let after = after_ref_name(thread_id, turn_id);
        fs::write(dir.path().join("base.txt"), format!("iteration {i}\n")).unwrap();
        capture_checkpoint_snapshot(
            &cli,
            &test_capture_request(dir.path().to_path_buf(), before.clone()),
        )
        .unwrap();
        fs::write(dir.path().join("base.txt"), format!("iteration {i} done\n")).unwrap();
        capture_checkpoint_snapshot(
            &cli,
            &test_capture_request(dir.path().to_path_buf(), after.clone()),
        )
        .unwrap();
        created_refs.push(before);
        created_refs.push(after);
    }

    let prefix = thread_ref_prefix(thread_id);
    assert_eq!(
        list_checkpoint_refs(&cli, dir.path(), &prefix)
            .unwrap()
            .len(),
        6
    );
    assert!(
        resolve_checkpoint_ref(&cli, dir.path(), &created_refs[0])
            .unwrap()
            .is_some()
    );

    // Include a non-existent ref in the batch to confirm missing refs do not abort deletion.
    let mut to_delete = created_refs.clone();
    to_delete.push(before_ref_name(thread_id, Uuid::new_v4()));
    let deleted = delete_checkpoint_refs(&cli, dir.path(), &to_delete).unwrap();
    assert_eq!(deleted, 6);
    assert!(
        list_checkpoint_refs(&cli, dir.path(), &prefix)
            .unwrap()
            .is_empty()
    );
    assert!(
        resolve_checkpoint_ref(&cli, dir.path(), &created_refs[0])
            .unwrap()
            .is_none()
    );
}

#[test]
fn preheat_temp_index_preserves_source_mtime_for_racy_git_safety() {
    let dir = tempfile::tempdir().unwrap();
    let user_index = dir.path().join("index");
    let temp_index = dir.path().join("temp-index");
    let backdated = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    fs::write(&user_index, b"index-bytes").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&user_index)
        .unwrap()
        .set_modified(backdated)
        .unwrap();

    assert!(preheat_temp_index(&user_index, &temp_index));
    assert_eq!(fs::read(&temp_index).unwrap(), b"index-bytes");
    assert_eq!(
        fs::metadata(&temp_index).unwrap().modified().unwrap(),
        backdated
    );
    assert!(!preheat_temp_index(
        &dir.path().join("missing-index"),
        &dir.path().join("never-written")
    ));
}

/// Builds one raw Git tree record (`<mode> <name>\0<raw_oid>`) for unit testing.
fn build_raw_tree_record(mode: &str, name: &str, raw_oid: &[u8]) -> Vec<u8> {
    let mut rec = Vec::new();
    rec.extend_from_slice(mode.as_bytes());
    rec.push(b' ');
    rec.extend_from_slice(name.as_bytes());
    rec.push(0);
    rec.extend_from_slice(raw_oid);
    rec
}

/// Verifies raw tree parsing handles regular files, executables, symlinks, submodules,
/// skipped subtrees, missing directories, non-tree parent collisions, and both SHA-1 and SHA-256 OIDs.
#[test]
fn parse_cat_file_batch_trees_covers_modes_collisions_missing_and_sha1_sha256() {
    use std::collections::{HashMap, HashSet};

    use super::{
        classify::TreeEntry,
        git_batch::{TreeBatchRequest, parse_cat_file_batch_trees},
    };

    // SHA-1 (20-byte OID) tree with regular, executable, symlink, submodule, subtree, and unwanted sibling.
    let oid_reg = [0x11u8; 20];
    let oid_exe = [0x22u8; 20];
    let oid_sym = [0x33u8; 20];
    let oid_sub = [0x44u8; 20];
    let oid_dir = [0x55u8; 20];
    let oid_other = [0x66u8; 20];

    let mut sha1_tree = Vec::new();
    sha1_tree.extend_from_slice(&build_raw_tree_record("100644", "readme.md", &oid_reg));
    sha1_tree.extend_from_slice(&build_raw_tree_record("100755", "run.sh", &oid_exe));
    sha1_tree.extend_from_slice(&build_raw_tree_record("120000", "link", &oid_sym));
    sha1_tree.extend_from_slice(&build_raw_tree_record("160000", "submod", &oid_sub));
    sha1_tree.extend_from_slice(&build_raw_tree_record("40000", "nested", &oid_dir));
    sha1_tree.extend_from_slice(&build_raw_tree_record("100644", "ignored.txt", &oid_other));

    // SHA-256 (32-byte OID) nested tree.
    let oid_sha256 = [0xabu8; 32];
    let mut sha256_tree = Vec::new();
    sha256_tree.extend_from_slice(&build_raw_tree_record("040000", "subdir", &[0x01u8; 32]));
    sha256_tree.extend_from_slice(&build_raw_tree_record("100755", "tool.sh", &oid_sha256));

    let blob_body = b"not a tree\n";
    let sha1_header_oid = "a".repeat(40);
    let sha256_header_oid = "b".repeat(64);

    let mut stream = Vec::new();
    // Request 0: valid SHA-1 root tree
    stream.extend_from_slice(format!("{sha1_header_oid} tree {}\n", sha1_tree.len()).as_bytes());
    stream.extend_from_slice(&sha1_tree);
    stream.push(b'\n');
    // Request 1: missing directory
    stream.extend_from_slice(b"deadbeef:missing/dir missing\n");
    // Request 2: non-tree parent collision (blob instead of tree)
    stream.extend_from_slice(format!("{sha1_header_oid} blob {}\n", blob_body.len()).as_bytes());
    stream.extend_from_slice(blob_body);
    stream.push(b'\n');
    // Request 3: valid SHA-256 nested tree
    stream
        .extend_from_slice(format!("{sha256_header_oid} tree {}\n", sha256_tree.len()).as_bytes());
    stream.extend_from_slice(&sha256_tree);
    stream.push(b'\n');

    let requests = vec![
        TreeBatchRequest {
            commit: "c1".into(),
            parent_dir: String::new(),
            wanted_names: HashSet::from([
                "readme.md".into(),
                "run.sh".into(),
                "link".into(),
                "submod".into(),
                "nested".into(),
            ]),
        },
        TreeBatchRequest {
            commit: "c1".into(),
            parent_dir: "missing/dir".into(),
            wanted_names: HashSet::from(["ghost.txt".into()]),
        },
        TreeBatchRequest {
            commit: "c1".into(),
            parent_dir: "file_not_dir".into(),
            wanted_names: HashSet::from(["child.txt".into()]),
        },
        TreeBatchRequest {
            commit: "c2".into(),
            parent_dir: "scripts/bin".into(),
            wanted_names: HashSet::from(["tool.sh".into(), "subdir".into()]),
        },
    ];

    let mut parsed: HashMap<String, HashMap<String, TreeEntry>> = HashMap::new();
    parse_cat_file_batch_trees(&stream, &requests, &mut parsed).unwrap();

    let c1 = parsed.get("c1").expect("c1 entries");
    assert_eq!(
        c1.get("readme.md"),
        Some(&TreeEntry {
            mode: "100644".into(),
            blob_oid: "11".repeat(20),
        })
    );
    assert_eq!(
        c1.get("run.sh"),
        Some(&TreeEntry {
            mode: "100755".into(),
            blob_oid: "22".repeat(20),
        })
    );
    assert_eq!(
        c1.get("link"),
        Some(&TreeEntry {
            mode: "120000".into(),
            blob_oid: "33".repeat(20),
        })
    );
    assert_eq!(
        c1.get("submod"),
        Some(&TreeEntry {
            mode: "160000".into(),
            blob_oid: "44".repeat(20),
        })
    );
    assert!(!c1.contains_key("nested"), "040000 subtree must be skipped");
    assert!(
        !c1.contains_key("ignored.txt"),
        "unrequested sibling must not be inserted"
    );
    assert!(!c1.contains_key("missing/dir/ghost.txt"));
    assert!(!c1.contains_key("file_not_dir/child.txt"));

    let c2 = parsed.get("c2").expect("c2 entries");
    assert_eq!(
        c2.get("scripts/bin/tool.sh"),
        Some(&TreeEntry {
            mode: "100755".into(),
            blob_oid: "ab".repeat(32),
        })
    );
    assert!(
        !c2.contains_key("scripts/bin/subdir"),
        "040000 subtree in sha256 tree must be skipped"
    );
}

/// Verifies `batch_read_tree_entries` matches `read_tree_entries_for_paths` on a real Git repo
/// with nested spaces, missing directories, and non-tree parent collisions.
#[test]
fn batch_read_tree_entries_matches_ls_tree_on_real_repo() {
    use std::collections::{HashMap, HashSet};

    use super::{git_batch::batch_read_tree_entries, worktree_apply::read_tree_entries_for_paths};

    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    fs::create_dir_all(dir.path().join("dir with spaces/sub")).unwrap();
    fs::write(dir.path().join("dir with spaces/sub/file.txt"), "nested\n").unwrap();
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "-m", "add nested spaces"]);
    let head = git(dir.path(), &["rev-parse", "HEAD"]);

    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let paths = vec![
        "base.txt".to_string(),
        "dir with spaces/sub/file.txt".to_string(),
        "no_such_dir/missing.txt".to_string(),
        "base.txt/non_tree_parent.txt".to_string(),
    ];
    let expected = read_tree_entries_for_paths(&cli, dir.path(), &head, &paths, timeout).unwrap();

    let mut by_commit = HashMap::new();
    by_commit.insert(head.clone(), paths.into_iter().collect::<HashSet<_>>());
    let actual_all = batch_read_tree_entries(&cli, dir.path(), by_commit, timeout).unwrap();

    assert_eq!(actual_all.get(&head), Some(&expected));
}

mod service_tests {
    use std::{
        collections::HashMap,
        fs,
        path::Path,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
        ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnStatus,
    };
    use tokio::sync::{broadcast, mpsc, oneshot};
    use uuid::Uuid;

    use crate::{
        CheckpointError, CheckpointPolicy, RuntimeError, RuntimeServices, RuntimeServicesOptions,
        checkpoints::{
            CheckpointDiffMode, CheckpointDiffRequest, CheckpointFileChangeKind,
            CheckpointFileSummary, CheckpointRestoreBlockedReason,
            CheckpointRestoreFileClassification, CheckpointRestoreFileReason,
            CheckpointRestoreScope, CheckpointStatus, MAX_CHECKPOINT_FILES_SUMMARY,
            MAX_CHECKPOINTS_PER_THREAD, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
            TurnCheckpointSummary, after_ref_name, before_ref_name,
            worktree_apply::safe_delete_worktree_file,
        },
        git::cli::{GitBinaryPolicy, GitCli},
        model::{CreateThread, ThreadChange, ThreadEvent},
        storage::{StoredCheckpointRef, StoredTurnCheckpoint},
        support::now_epoch_millis,
    };

    use super::{
        CaptureOutcome, capture_checkpoint_snapshot, git, init_repo, list_checkpoint_refs,
        resolve_checkpoint_ref, test_capture_request, thread_ref_prefix,
    };

    /// Runs `list_checkpoint_refs` on Tokio's blocking pool for async `service_tests`.
    async fn list_checkpoint_refs_async(
        cli: &Arc<GitCli>,
        cwd: &Path,
        prefix: &str,
    ) -> Vec<String> {
        let cli = Arc::clone(cli);
        let cwd = cwd.to_path_buf();
        let prefix = prefix.to_string();
        tokio::task::spawn_blocking(move || list_checkpoint_refs(&cli, &cwd, &prefix).unwrap())
            .await
            .unwrap()
    }

    /// Runs `resolve_checkpoint_ref` on Tokio's blocking pool for async `service_tests`.
    async fn resolve_checkpoint_ref_async(
        cli: &Arc<GitCli>,
        cwd: &Path,
        ref_name: &str,
    ) -> Option<String> {
        let cli = Arc::clone(cli);
        let cwd = cwd.to_path_buf();
        let ref_name = ref_name.to_string();
        tokio::task::spawn_blocking(move || resolve_checkpoint_ref(&cli, &cwd, &ref_name).unwrap())
            .await
            .unwrap()
    }

    /// Runs `capture_checkpoint_snapshot` on Tokio's blocking pool for async `service_tests`.
    async fn capture_checkpoint_snapshot_async(
        cli: &Arc<GitCli>,
        cwd: std::path::PathBuf,
        ref_name: String,
    ) -> CaptureOutcome {
        let cli = Arc::clone(cli);
        tokio::task::spawn_blocking(move || {
            capture_checkpoint_snapshot(&cli, &test_capture_request(cwd, ref_name)).unwrap()
        })
        .await
        .unwrap()
    }

    type TurnMutationFn = Box<dyn FnOnce(&Path) + Send + 'static>;
    type TurnPauseGate = (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);

    /// Scripted fake provider that executes a caller-supplied workspace mutation closure during each turn.
    struct ScriptedCheckpointProvider {
        actions: Arc<Mutex<HashMap<Uuid, TurnMutationFn>>>,
        gates: Arc<Mutex<HashMap<Uuid, TurnPauseGate>>>,
    }

    impl ScriptedCheckpointProvider {
        /// Creates a new scripted provider with an empty turn action queue.
        fn new() -> Arc<Self> {
            Arc::new(Self {
                actions: Arc::new(Mutex::new(HashMap::new())),
                gates: Arc::new(Mutex::new(HashMap::new())),
            })
        }

        /// Registers an async `(entered, release)` gate suspending `turn_id` mid-turn until released.
        fn pause_turn(&self, turn_id: Uuid) -> TurnPauseGate {
            let entered = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(tokio::sync::Notify::new());
            self.gates
                .lock()
                .unwrap()
                .insert(turn_id, (Arc::clone(&entered), Arc::clone(&release)));
            (entered, release)
        }

        /// Registers a filesystem mutation closure to execute when `turn_id` runs.
        fn on_turn(&self, turn_id: Uuid, action: impl FnOnce(&Path) + Send + 'static) {
            self.actions
                .lock()
                .unwrap()
                .insert(turn_id, Box::new(action));
        }
    }

    impl ProviderAdapter for ScriptedCheckpointProvider {
        fn description(&self) -> ProviderDescription {
            let mut capabilities = ProviderCapabilities::default();
            capabilities.text_streaming = true;
            capabilities.interrupt = true;
            capabilities.resume = true;
            ProviderDescription {
                id: "checkpoint-fixture",
                name: "Checkpoint Fixture",
                supports_server_url: false,
                capabilities,
            }
        }

        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Authenticated {
                        label: Some("Fixture".into()),
                        account: None,
                    },
                )
            })
        }

        fn connect(
            &self,
            context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let actions = Arc::clone(&self.actions);
            let gates = Arc::clone(&self.gates);
            let workspace = context.workspace;
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(command) = cmd_rx.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let gate = gates.lock().unwrap().remove(&turn_id);
                                if let Some((entered, release)) = gate {
                                    entered.notify_one();
                                    release.notified().await;
                                }
                                let action = actions.lock().unwrap().remove(&turn_id);
                                if let Some(run) = action {
                                    run(&workspace);
                                }
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Interrupt { turn_id } => {
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => break,
                            ProviderCommand::Respond { .. }
                            | ProviderCommand::Steer { .. }
                            | ProviderCommand::Compact { .. }
                            | ProviderCommand::CancelSubagent { .. } => {}
                        }
                    }
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    /// Opens a fresh `RuntimeServices` bundle backed by `db_path` with custom `CheckpointPolicy`.
    fn open_test_services(
        db_path: &Path,
        provider: Arc<ScriptedCheckpointProvider>,
        checkpoint: CheckpointPolicy,
    ) -> RuntimeServices {
        crate::RuntimeBuilder::new(db_path, [provider as Arc<dyn ProviderAdapter>])
            .services_options(RuntimeServicesOptions {
                checkpoint,
                ..RuntimeServicesOptions::default()
            })
            .build_services()
            .unwrap()
    }

    /// Creates a thread bound to `workspace` with `permission_mode`.
    async fn create_test_thread(
        services: &RuntimeServices,
        workspace: &Path,
        permission_mode: PermissionMode,
    ) -> Uuid {
        let settings = ProviderLaunchSpec {
            provider: "checkpoint-fixture".into(),
            ..ProviderLaunchSpec::default()
        };
        services
            .runtime
            .create_thread(CreateThread {
                workspace: workspace.to_path_buf(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: settings,
                instance_id: None,
                permission_mode: Some(permission_mode),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap()
            .id
    }

    /// Waits for `ThreadChange::TurnCheckpointUpdated` for `turn_id` within 10 seconds.
    async fn wait_for_checkpoint_event(
        events: &mut broadcast::Receiver<ThreadEvent>,
        turn_id: Uuid,
    ) -> TurnCheckpointSummary {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match events.recv().await {
                    Ok(ThreadEvent {
                        change:
                            ThreadChange::TurnCheckpointUpdated {
                                turn_id: id,
                                checkpoint: Some(cp),
                            },
                        ..
                    }) if id == turn_id => return *cp,
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        panic!("event stream closed before checkpoint update for {turn_id}")
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for TurnCheckpointUpdated")
    }

    /// Waits for `turn_id` to enter a terminal `TurnState`.
    async fn wait_for_turn_terminal(events: &mut broadcast::Receiver<ThreadEvent>, turn_id: Uuid) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match events.recv().await {
                    Ok(ThreadEvent {
                        change:
                            ThreadChange::TurnState {
                                turn_id: id,
                                status,
                                ..
                            },
                        ..
                    }) if id == turn_id && status.is_terminal() => return,
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        panic!("event stream closed before turn {turn_id} settled")
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for turn terminal state");
    }

    /// Verifies `read_only` skips capture, zero-change turns auto-clean refs & mark `empty`,
    /// mutating turns broadcast `ready`, non-Git dirs mark `non_git`, and `delete_thread` cleans all refs/indexes.
    #[tokio::test]
    async fn auto_capture_skips_read_only_cleans_empty_marks_non_git_and_cleans_on_delete() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let non_git_dir = tempfile::tempdir().unwrap();
        fs::write(non_git_dir.path().join("plain.txt"), "hello\n").unwrap();
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));

        // 1. ReadOnly turn must skip checkpoint capture completely.
        let ro_thread =
            create_test_thread(&services, repo_dir.path(), PermissionMode::ReadOnly).await;
        let mut ro_sub = services.runtime.subscribe(ro_thread).await.unwrap();
        let ro_turn = Uuid::new_v4();
        services
            .runtime
            .send(ro_thread, ro_turn, "inspect code".into())
            .await
            .unwrap();
        wait_for_turn_terminal(&mut ro_sub.events, ro_turn).await;
        assert!(
            services
                .runtime
                .turn_checkpoint(ro_thread, ro_turn)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(ro_thread))
                .await
                .is_empty()
        );

        // 2. AutoEdit turn with zero file edits -> auto-deletes refs and marks `empty`.
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();
        let empty_turn = Uuid::new_v4();
        services
            .runtime
            .send(thread_id, empty_turn, "no-op edit".into())
            .await
            .unwrap();
        let empty_cp = wait_for_checkpoint_event(&mut sub.events, empty_turn).await;
        assert_eq!(empty_cp.status, CheckpointStatus::Empty);
        assert_eq!(empty_cp.file_count, 0);
        assert!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .is_empty()
        );

        // 3. AutoEdit turn with real file changes -> `ready`, summary hydrated, refs present.
        let edit_turn = Uuid::new_v4();
        provider.on_turn(edit_turn, |ws| {
            fs::write(ws.join("base.txt"), "line1\nline2\nline3\n").unwrap();
            fs::write(ws.join("created.txt"), "brand new\n").unwrap();
            fs::remove_file(ws.join("keep.txt")).unwrap();
        });
        services
            .runtime
            .send(thread_id, edit_turn, "apply edits".into())
            .await
            .unwrap();
        let ready_cp = wait_for_checkpoint_event(&mut sub.events, edit_turn).await;
        assert_eq!(ready_cp.status, CheckpointStatus::Ready);
        assert_eq!(ready_cp.file_count, 3);
        assert!(ready_cp.addition_count >= 2);
        assert!(ready_cp.deletion_count >= 1);
        assert_eq!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .len(),
            2
        );

        let snap = services.runtime.snapshot(thread_id).await.unwrap();
        let turn_in_snap = snap.turns.iter().find(|t| t.id == edit_turn).unwrap();
        assert_eq!(
            turn_in_snap.checkpoint.as_deref().map(|c| c.status),
            Some(CheckpointStatus::Ready)
        );

        // 4. Non-Git workspace -> honestly records `non_git` without creating `.git`.
        let non_git_thread =
            create_test_thread(&services, non_git_dir.path(), PermissionMode::AutoEdit).await;
        let mut ng_sub = services.runtime.subscribe(non_git_thread).await.unwrap();
        let ng_turn = Uuid::new_v4();
        services
            .runtime
            .send(non_git_thread, ng_turn, "edit non-git".into())
            .await
            .unwrap();
        let ng_cp = wait_for_checkpoint_event(&mut ng_sub.events, ng_turn).await;
        assert_eq!(ng_cp.status, CheckpointStatus::NonGit);
        assert!(!non_git_dir.path().join(".git").exists());

        // 5. `delete_thread` batch-deletes all hidden refs and leaves zero cache directories in `.git/`.
        services.runtime.delete_thread(thread_id).await.unwrap();
        assert!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .is_empty()
        );
        assert!(
            !repo_dir
                .path()
                .join(".git/pamu-checkpoint-indexes")
                .exists(),
            "lightweight checkpoints must never persist scratch index caches in .git/"
        );
    }

    /// Verifies baseline timeout does not block turn startup, marks `skipped_timeout`,
    /// and enters short backoff after 2 consecutive timeouts in the same execution root.
    #[tokio::test]
    async fn baseline_timeout_does_not_block_turn_and_backs_off_after_two_consecutive_timeouts() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy {
                baseline_timeout: Duration::ZERO,
                ..CheckpointPolicy::default()
            },
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        services
            .runtime
            .send(thread_id, turn_1, "turn 1".into())
            .await
            .unwrap();
        let cp_1 = wait_for_checkpoint_event(&mut sub.events, turn_1).await;
        wait_for_turn_terminal(&mut sub.events, turn_1).await;
        assert_eq!(cp_1.status, CheckpointStatus::SkippedTimeout);
        assert_eq!(
            cp_1.error_code.as_deref(),
            Some("checkpoint_baseline_timeout")
        );

        let turn_2 = Uuid::new_v4();
        services
            .runtime
            .send(thread_id, turn_2, "turn 2".into())
            .await
            .unwrap();
        let cp_2 = wait_for_checkpoint_event(&mut sub.events, turn_2).await;
        wait_for_turn_terminal(&mut sub.events, turn_2).await;
        assert_eq!(cp_2.status, CheckpointStatus::SkippedTimeout);
        assert_eq!(
            cp_2.error_code.as_deref(),
            Some("checkpoint_baseline_timeout")
        );

        // 3rd turn on the same execution root hits backoff immediately.
        let turn_3 = Uuid::new_v4();
        services
            .runtime
            .send(thread_id, turn_3, "turn 3".into())
            .await
            .unwrap();
        let cp_3 = wait_for_checkpoint_event(&mut sub.events, turn_3).await;
        wait_for_turn_terminal(&mut sub.events, turn_3).await;
        assert_eq!(cp_3.status, CheckpointStatus::SkippedTimeout);
        assert_eq!(
            cp_3.error_code.as_deref(),
            Some("checkpoint_baseline_timeout_backoff")
        );
    }

    /// Verifies FIFO pruning at exact retention limit and overflow (deletes oldest hidden refs,
    /// marks oldest `pruned` while preserving summary, keeps newest N restorable).
    #[tokio::test]
    async fn fifo_pruning_enforces_max_checkpoints_per_thread_and_preserves_summary() {
        assert_eq!(MAX_CHECKPOINTS_PER_THREAD, 64);
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy {
                max_checkpoints_per_thread: 3,
                ..CheckpointPolicy::default()
            },
        );
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let mut turn_ids = Vec::new();
        for idx in 1..=3 {
            let tid = Uuid::new_v4();
            turn_ids.push(tid);
            provider.on_turn(tid, move |ws| {
                fs::write(ws.join("base.txt"), format!("version {idx}\n")).unwrap();
            });
            services
                .runtime
                .send(thread_id, tid, format!("edit {idx}"))
                .await
                .unwrap();
            let cp = wait_for_checkpoint_event(&mut sub.events, tid).await;
            assert_eq!(cp.status, CheckpointStatus::Ready);
        }
        // At exact bound (3): 6 hidden refs exist (before + after for all 3 turns).
        assert_eq!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .len(),
            6
        );

        // 4th turn exceeds bound (3) -> turn 1 is pruned, its refs deleted, turns 2..=4 retained.
        let turn_4 = Uuid::new_v4();
        provider.on_turn(turn_4, |ws| {
            fs::write(ws.join("base.txt"), "version 4\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_4, "edit 4".into())
            .await
            .unwrap();
        let cp_4 = wait_for_checkpoint_event(&mut sub.events, turn_4).await;
        assert_eq!(cp_4.status, CheckpointStatus::Ready);
        let pruned_evt = wait_for_checkpoint_event(&mut sub.events, turn_ids[0]).await;
        assert_eq!(pruned_evt.status, CheckpointStatus::Pruned);
        assert_eq!(pruned_evt.file_count, 1);

        assert_eq!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .len(),
            6
        );
        let pruned_preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_ids[0],
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert!(!pruned_preview.can_apply);
        assert_eq!(
            pruned_preview.blocked_reason,
            Some(CheckpointRestoreBlockedReason::CheckpointUnavailable)
        );
    }

    /// Core three-way coexistence acceptance verifies classification, diff preview, TOCTOU checks,
    /// and worktree-only restore across user unstaged, user staged, Agent, and external edits.
    /// selective restore preserving user unstaged, user staging area, and unconfirmed conflicts.
    #[tokio::test]
    async fn three_way_coexistence_preview_toctou_and_selective_worktree_only_restore() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(repo_dir.path().join("agent_safe.txt"), "safe-before\n").unwrap();
        fs::write(
            repo_dir.path().join("agent_conflict.txt"),
            "conflict-before\n",
        )
        .unwrap();
        fs::write(
            repo_dir.path().join("secondary_conflict.txt"),
            "secondary-before\n",
        )
        .unwrap();
        fs::write(
            repo_dir.path().join("agent_deleted.txt"),
            "deleted-before\n",
        )
        .unwrap();
        fs::write(repo_dir.path().join("user_unstaged.txt"), "orig\n").unwrap();
        fs::write(repo_dir.path().join("user_staged.txt"), "orig\n").unwrap();
        git(repo_dir.path(), &["add", "-A"]);
        git(repo_dir.path(), &["commit", "-m", "seed fixtures"]);

        // User's pre-existing unstaged AND staged changes before the turn starts.
        fs::write(
            repo_dir.path().join("user_unstaged.txt"),
            "user-unstaged-work\n",
        )
        .unwrap();
        fs::write(
            repo_dir.path().join("user_staged.txt"),
            "user-staged-work\n",
        )
        .unwrap();
        git(repo_dir.path(), &["add", "user_staged.txt"]);
        let staged_diff_before = git(repo_dir.path(), &["diff", "--cached"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_id = Uuid::new_v4();
        provider.on_turn(turn_id, |ws| {
            fs::write(ws.join("agent_safe.txt"), "safe-after-agent\n").unwrap();
            fs::write(ws.join("agent_conflict.txt"), "conflict-after-agent\n").unwrap();
            fs::write(ws.join("secondary_conflict.txt"), "secondary-after-agent\n").unwrap();
            fs::remove_file(ws.join("agent_deleted.txt")).unwrap();
            fs::create_dir_all(ws.join("nested/deep")).unwrap();
            fs::write(ws.join("nested/deep/agent_added.txt"), "new-by-agent\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_id, "agent turn".into())
            .await
            .unwrap();
        let cp = wait_for_checkpoint_event(&mut sub.events, turn_id).await;
        assert_eq!(cp.status, CheckpointStatus::Ready);
        assert_eq!(cp.file_count, 5);

        // External tool modifies `agent_conflict.txt` after the turn completes.
        fs::write(
            repo_dir.path().join("agent_conflict.txt"),
            "external-later-edit\n",
        )
        .unwrap();
        fs::write(
            repo_dir.path().join("secondary_conflict.txt"),
            "secondary-external-edit\n",
        )
        .unwrap();

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert!(preview.can_apply);
        assert_eq!(preview.blocked_reason, None);
        assert_eq!(preview.safe_count, 3);
        assert_eq!(preview.external_modified_count, 2);
        assert_eq!(preview.unavailable_count, 0);

        let class_of = |p: &str| {
            preview
                .files
                .iter()
                .find(|f| f.path == p)
                .map(|f| (f.classification, f.default_selected))
        };
        assert_eq!(
            class_of("agent_safe.txt"),
            Some((CheckpointRestoreFileClassification::Safe, true))
        );
        assert_eq!(
            class_of("nested/deep/agent_added.txt"),
            Some((CheckpointRestoreFileClassification::Safe, true))
        );
        assert_eq!(
            class_of("agent_deleted.txt"),
            Some((CheckpointRestoreFileClassification::Safe, true))
        );
        assert_eq!(
            class_of("agent_conflict.txt"),
            Some((CheckpointRestoreFileClassification::ExternalModified, false))
        );
        assert_eq!(
            class_of("secondary_conflict.txt"),
            Some((CheckpointRestoreFileClassification::ExternalModified, false))
        );
        assert!(class_of("user_unstaged.txt").is_none());
        assert!(class_of("user_staged.txt").is_none());

        // Verify both diff modes work through CheckpointService.
        let turn_diff = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id,
                mode: CheckpointDiffMode::Turn,
                scope: None,
                path: Some("agent_safe.txt".into()),
            })
            .await
            .unwrap();
        assert!(turn_diff.diff.contains("-safe-before"));
        assert!(turn_diff.diff.contains("+safe-after-agent"));

        let restore_diff = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id,
                mode: CheckpointDiffMode::RestorePreview,
                scope: Some(CheckpointRestoreScope::Turn),
                path: Some("nested/deep/agent_added.txt".into()),
            })
            .await
            .unwrap();
        assert!(restore_diff.diff.contains("-new-by-agent"));
        assert!(restore_diff.diff.contains("+++ /dev/null"));

        // Empty selection is rejected.
        let empty_err = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: Vec::new(),
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            empty_err,
            RuntimeError::Checkpoint(CheckpointError::SelectionEmpty)
        ));

        // Selecting a conflicting file without `allow_overwrite_conflicts: true` is rejected.
        let conflict_err = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["agent_conflict.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            conflict_err,
            RuntimeError::Checkpoint(CheckpointError::ConflictConfirmationRequired)
        ));

        // TOCTOU race: `agent_safe.txt` modified on disk AFTER preview must be rejected before write.
        fs::write(repo_dir.path().join("agent_safe.txt"), "toctou-race-edit\n").unwrap();
        let toctou_err = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["agent_safe.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            toctou_err,
            RuntimeError::Checkpoint(CheckpointError::ConflictConfirmationRequired)
        ));
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("agent_safe.txt")).unwrap(),
            "toctou-race-edit\n"
        );
        // Restore disk back to `after` state to continue safe subset restore.
        fs::write(repo_dir.path().join("agent_safe.txt"), "safe-after-agent\n").unwrap();

        // Restore ONLY the 3 safe files: user's unstaged/staged work and unconfirmed conflicts stay 100% intact.
        let res = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec![
                    "agent_safe.txt".into(),
                    "nested/deep/agent_added.txt".into(),
                    "agent_deleted.txt".into(),
                ],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(res.status, CheckpointStatus::PartiallyRestored);
        assert_eq!(res.restored_paths.len(), 3);
        assert_eq!(res.skipped_paths.len(), 2);

        assert_eq!(
            fs::read_to_string(repo_dir.path().join("agent_safe.txt")).unwrap(),
            "safe-before\n"
        );
        assert!(!repo_dir.path().join("nested/deep/agent_added.txt").exists());
        assert!(
            !repo_dir.path().join("nested").exists(),
            "empty parent dirs must be pruned"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("agent_deleted.txt")).unwrap(),
            "deleted-before\n"
        );
        // Untouched user edits, real staging area, and skipped conflicts remain 100% intact.
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("user_unstaged.txt")).unwrap(),
            "user-unstaged-work\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("user_staged.txt")).unwrap(),
            "user-staged-work\n"
        );
        assert_eq!(
            git(repo_dir.path(), &["diff", "--cached"]),
            staged_diff_before
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("agent_conflict.txt")).unwrap(),
            "external-later-edit\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("secondary_conflict.txt")).unwrap(),
            "secondary-external-edit\n"
        );

        // Explicit confirmation overwrites both externally modified files accurately.
        let overwrite_res = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["agent_conflict.txt".into(), "secondary_conflict.txt".into()],
                allow_overwrite_conflicts: true,
            })
            .await
            .unwrap();
        assert_eq!(overwrite_res.restored_paths.len(), 2);
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("agent_conflict.txt")).unwrap(),
            "conflict-before\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("secondary_conflict.txt")).unwrap(),
            "secondary-before\n"
        );
        assert_eq!(
            git(repo_dir.path(), &["diff", "--cached"]),
            staged_diff_before
        );
    }

    /// Verifies cumulative preview & restore across multiple turns restores each file to its
    /// earliest touched turn's `before` state, preserving inter-turn user edits on later-touched files.
    #[tokio::test]
    async fn cumulative_preview_and_restore_preserves_inter_turn_user_edits() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(repo_dir.path().join("a.txt"), "a-v0\n").unwrap();
        fs::write(repo_dir.path().join("b.txt"), "b-v0\n").unwrap();
        git(repo_dir.path(), &["add", "-A"]);
        git(repo_dir.path(), &["commit", "-m", "seed a and b"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |ws| {
            fs::write(ws.join("a.txt"), "a-v1\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "turn 1".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        // User edits `b.txt` between Turn 1 and Turn 2.
        fs::write(repo_dir.path().join("b.txt"), "b-user-inter-turn\n").unwrap();

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |ws| {
            fs::write(ws.join("a.txt"), "a-v2\n").unwrap();
            fs::write(ws.join("b.txt"), "b-agent-v2\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "turn 2".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
            })
            .await
            .unwrap();
        assert_eq!(preview.included_turn_ids, vec![turn_1, turn_2]);
        assert_eq!(preview.safe_count, 2);
        assert!(preview.can_apply);

        let res = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["a.txt".into(), "b.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(res.status, CheckpointStatus::Restored);
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("a.txt")).unwrap(),
            "a-v0\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("b.txt")).unwrap(),
            "b-user-inter-turn\n"
        );
    }

    /// Verifies mid-way restore failure automatically rolls back all mutated files via `pre-restore`
    /// and cleans up the temporary `pre-restore` hidden ref.
    #[tokio::test]
    async fn mid_way_restore_failure_automatically_rolls_back_to_pre_restore() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_id = Uuid::new_v4();
        provider.on_turn(turn_id, |ws| {
            fs::write(ws.join("base.txt"), "agent-modified\n").unwrap();
            fs::write(ws.join("added.txt"), "agent-added\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_id, "edit".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_id).await;

        // Inject a failure right after restore writes have already mutated disk.
        let err = services
            .checkpoints
            .restore_checkpoint_with(
                RestoreCheckpointRequest {
                    thread_id,
                    turn_id,
                    scope: CheckpointRestoreScope::Turn,
                    selected_paths: vec!["base.txt".into(), "added.txt".into()],
                    allow_overwrite_conflicts: false,
                },
                |repo: &Path| {
                    // Confirm files were actually mutated before the injected fault fires.
                    assert_eq!(
                        fs::read_to_string(repo.join("base.txt")).unwrap(),
                        "line1\nline2\n"
                    );
                    assert!(!repo.join("added.txt").exists());
                    Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                        "injected mid-write I/O error".into(),
                    )))
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(_))
        ));

        // Automatic `pre-restore` rollback must have restored BOTH files to their exact pre-restore state.
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("base.txt")).unwrap(),
            "agent-modified\n"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("added.txt")).unwrap(),
            "agent-added\n"
        );
        // Temporary `pre-restore` ref was cleaned up, leaving only the turn's `before` and `after` refs.
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));
        let refs =
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id)).await;
        assert!(refs.iter().all(|r| !r.contains("/pre-restore/")));
    }

    /// Verifies an in-flight checkpoint restore populates `RuntimeExitSummary.active_checkpoint_restores`,
    /// blocks concurrent restores, and clears cleanly once finished.
    #[tokio::test]
    async fn active_restore_populates_exit_summary_and_blocks_concurrent_restore() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_id = Uuid::new_v4();
        provider.on_turn(turn_id, |ws| {
            fs::write(ws.join("base.txt"), "edited\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_id, "edit".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_id).await;

        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let cp_clone = services.checkpoints.clone();
        let restore_task = tokio::spawn(async move {
            cp_clone
                .restore_checkpoint_with(
                    RestoreCheckpointRequest {
                        thread_id,
                        turn_id,
                        scope: CheckpointRestoreScope::Turn,
                        selected_paths: vec!["base.txt".into()],
                        allow_overwrite_conflicts: false,
                    },
                    move |_| {
                        let _ = entered_tx.send(());
                        let _ = release_rx.recv_timeout(Duration::from_secs(5));
                        Ok(())
                    },
                )
                .await
        });

        entered_rx.await.unwrap();

        let summary = services.runtime.exit_summary().await;
        assert!(summary.has_pending_work());
        assert_eq!(summary.active_checkpoint_restores.len(), 1);
        assert_eq!(summary.active_checkpoint_restores[0].thread_id, thread_id);
        assert_eq!(
            summary.active_checkpoint_restores[0].target_turn_id,
            turn_id
        );

        let blocked = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert!(!blocked.can_apply);
        assert_eq!(
            blocked.blocked_reason,
            Some(CheckpointRestoreBlockedReason::RestoreInProgress)
        );

        let concurrent_err = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["base.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            concurrent_err,
            RuntimeError::Checkpoint(CheckpointError::RestoreBlocked)
        ));

        let _ = release_tx.send(());
        restore_task.await.unwrap().unwrap();

        let after_summary = services.runtime.exit_summary().await;
        assert!(after_summary.active_checkpoint_restores.is_empty());
        assert!(!after_summary.has_pending_work());
    }

    /// Verifies `safe_delete_worktree_file` refuses traversing through a Windows NTFS junction
    /// (or POSIX symlink) and only unlinks the link itself without touching the external target.
    #[test]
    fn safe_delete_protects_symlink_and_ntfs_junction_targets() {
        let repo_dir = tempfile::tempdir().unwrap();
        let external_dir = tempfile::tempdir().unwrap();
        let precious = external_dir.path().join("precious.txt");
        fs::write(&precious, "do-not-delete\n").unwrap();

        let link_path = repo_dir.path().join("ext_link");
        #[cfg(windows)]
        {
            pamu_platform::process::create_windows_junction(&link_path, external_dir.path())
                .expect("create NTFS junction");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(external_dir.path(), &link_path).unwrap();
        }

        // Refuses deleting through the link/junction into the external directory.
        let traverse_err =
            safe_delete_worktree_file(repo_dir.path(), repo_dir.path(), "ext_link/precious.txt")
                .unwrap_err();
        assert!(matches!(
            traverse_err,
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(_))
        ));
        assert!(precious.exists(), "target file must remain intact");

        // Deleting the link path itself removes only the junction/symlink, leaving target intact.
        safe_delete_worktree_file(repo_dir.path(), repo_dir.path(), "ext_link").unwrap();
        assert!(fs::symlink_metadata(&link_path).is_err());
        assert!(
            precious.exists(),
            "target file must remain intact after unlinking junction"
        );
        assert_eq!(fs::read_to_string(&precious).unwrap(), "do-not-delete\n");

        // Path traversal escaping the repo is rejected.
        let escape_err =
            safe_delete_worktree_file(repo_dir.path(), repo_dir.path(), "../escape.txt")
                .unwrap_err();
        assert!(matches!(
            escape_err,
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(_))
        ));
    }

    /// Regression test (S1): verifies workspace cleanup deletes hidden Git refs for removed scopes
    /// without touching unrelated sibling refs or creating persistent cache dirs in `.git/`.
    #[tokio::test]
    async fn workspace_cleanup_removes_hidden_refs_without_touching_siblings() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::default()));
        let resolved = cli.resolve_repository_async(repo_dir.path()).await.unwrap();

        let removed_thread = Uuid::new_v4();
        let removed_turn = Uuid::new_v4();
        let removed_ref = before_ref_name(removed_thread, removed_turn);
        let CaptureOutcome::Captured(_) = capture_checkpoint_snapshot_async(
            &cli,
            repo_dir.path().to_path_buf(),
            removed_ref.clone(),
        )
        .await
        else {
            panic!("expected removed thread snapshot");
        };

        let sibling_thread = Uuid::new_v4();
        let sibling_ref = before_ref_name(sibling_thread, Uuid::new_v4());
        let CaptureOutcome::Captured(_) = capture_checkpoint_snapshot_async(
            &cli,
            repo_dir.path().to_path_buf(),
            sibling_ref.clone(),
        )
        .await
        else {
            panic!("expected sibling snapshot");
        };

        services
            .checkpoints
            .handle_cleanup_workspace(
                repo_dir.path().to_path_buf(),
                vec![StoredCheckpointRef {
                    repo_root: resolved.repo_root.to_string_lossy().into_owned(),
                    ref_name: removed_ref.clone(),
                }],
            )
            .await;

        assert!(
            resolve_checkpoint_ref_async(&cli, repo_dir.path(), &removed_ref)
                .await
                .is_none(),
            "workspace cleanup must delete hidden Git refs"
        );
        assert!(
            resolve_checkpoint_ref_async(&cli, repo_dir.path(), &sibling_ref)
                .await
                .is_some(),
            "unrelated sibling ref must remain intact"
        );
        assert!(
            !resolved
                .git_common_dir
                .join("pamu-checkpoint-indexes")
                .exists()
        );
    }

    /// Regression test (S2): verifies files beyond the 500-item DB summary cap retain exact
    /// `old_path`, `kind` (`Renamed`), and line stats during preview and restore.
    #[tokio::test]
    async fn renamed_file_beyond_500_summary_cap_retains_metadata_and_restores_cleanly() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(
            repo_dir.path().join("zzz_rename_origin.txt"),
            "alpha\nbeta\ngamma\ndelta\n",
        )
        .unwrap();
        git(repo_dir.path(), &["add", "zzz_rename_origin.txt"]);
        git(repo_dir.path(), &["commit", "-m", "add rename origin"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_id = Uuid::new_v4();
        provider.on_turn(turn_id, |cwd: &Path| {
            // Create 502 alphabetically earlier files so the renamed `zzz_*` entry lands past #500.
            for idx in 0..502 {
                fs::write(cwd.join(format!("a_bulk_{idx:04}.txt")), "bulk\n").unwrap();
            }
            fs::remove_file(cwd.join("zzz_rename_origin.txt")).unwrap();
            fs::write(
                cwd.join("zzz_rename_target.txt"),
                "alpha\nbeta\ngamma\ndelta\nepsilon\n",
            )
            .unwrap();
        });

        services
            .runtime
            .send(thread_id, turn_id, "bulk + rename".into())
            .await
            .unwrap();
        let summary = wait_for_checkpoint_event(&mut sub.events, turn_id).await;

        assert_eq!(summary.status, CheckpointStatus::Ready);
        assert_eq!(summary.files.len(), MAX_CHECKPOINT_FILES_SUMMARY);
        assert!(summary.files_truncated);
        assert_eq!(summary.file_count, 503);
        assert!(
            summary
                .files
                .iter()
                .all(|f| f.path != "zzz_rename_target.txt"),
            "renamed file must sit beyond the persisted 500-item DB summary"
        );

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        let renamed_entry = preview
            .files
            .iter()
            .find(|f| f.path == "zzz_rename_target.txt")
            .expect("renamed file past #500 must appear in preview");
        assert_eq!(renamed_entry.kind, CheckpointFileChangeKind::Renamed);
        assert_eq!(
            renamed_entry.old_path.as_deref(),
            Some("zzz_rename_origin.txt")
        );
        assert_eq!(renamed_entry.additions, 1);
        assert_eq!(renamed_entry.deletions, 0);
        assert_eq!(
            renamed_entry.classification,
            CheckpointRestoreFileClassification::Safe
        );

        let restore_res = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["zzz_rename_target.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(restore_res.status, CheckpointStatus::PartiallyRestored);
        assert!(!repo_dir.path().join("zzz_rename_target.txt").exists());
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("zzz_rename_origin.txt")).unwrap(),
            "alpha\nbeta\ngamma\ndelta\n"
        );
    }

    /// Regression test (S3): verifies `get_checkpoint_diff` with `mode: Turn` and
    /// `scope: Cumulative` resolves diffs for files modified in later turns and across multiple turns.
    #[tokio::test]
    async fn cumulative_turn_diff_resolves_later_turn_and_multi_turn_files() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "turn1-line\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "turn 1".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "turn2-line\n").unwrap();
            fs::write(cwd.join("later_only.txt"), "created-in-turn-2\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "turn 2".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        // File created only in Turn 2 must show its real diff when queried from Turn 1 in Cumulative mode.
        let later_diff = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id: turn_1,
                mode: CheckpointDiffMode::Turn,
                scope: Some(CheckpointRestoreScope::Cumulative),
                path: Some("later_only.txt".into()),
            })
            .await
            .unwrap();
        assert!(
            later_diff.diff.contains("+created-in-turn-2"),
            "cumulative turn diff for later-turn file must not be empty: {}",
            later_diff.diff
        );

        // File edited in Turn 1 and Turn 2 must show earliest before -> latest after (`line1/line2` -> `turn2-line`).
        let multi_diff = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id: turn_1,
                mode: CheckpointDiffMode::Turn,
                scope: Some(CheckpointRestoreScope::Cumulative),
                path: Some("base.txt".into()),
            })
            .await
            .unwrap();
        assert!(multi_diff.diff.contains("-line1"));
        assert!(multi_diff.diff.contains("+turn2-line"));

        // Single-turn scope on Turn 1 still scopes strictly to Turn 1 (`turn1-line`, empty for `later_only.txt`).
        let turn1_only = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id: turn_1,
                mode: CheckpointDiffMode::Turn,
                scope: Some(CheckpointRestoreScope::Turn),
                path: Some("later_only.txt".into()),
            })
            .await
            .unwrap();
        assert!(turn1_only.diff.is_empty());
    }

    /// Regression test (S4): verifies cumulative partial restore computes each turn's persisted
    /// status strictly from THAT turn's own file coverage rather than global skipped paths.
    #[tokio::test]
    async fn cumulative_partial_restore_marks_fully_restored_turn_as_restored() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |cwd: &Path| {
            fs::write(cwd.join("t1.txt"), "from turn 1\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "turn 1".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |cwd: &Path| {
            fs::write(cwd.join("t2_keep.txt"), "skip me\n").unwrap();
            fs::write(cwd.join("t2_revert.txt"), "revert me\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "turn 2".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        // Restore 100% of Turn 1 (`t1.txt`) + 50% of Turn 2 (`t2_revert.txt`), skipping `t2_keep.txt`.
        let result = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["t1.txt".into(), "t2_revert.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(result.status, CheckpointStatus::PartiallyRestored);
        assert_eq!(result.skipped_paths, vec!["t2_keep.txt"]);

        let cp_1 = services
            .runtime
            .turn_checkpoint(thread_id, turn_1)
            .await
            .unwrap()
            .unwrap();
        let cp_2 = services
            .runtime
            .turn_checkpoint(thread_id, turn_2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            cp_1.status,
            CheckpointStatus::Restored,
            "100%-restored Turn 1 must be marked Restored even when Turn 2 had a skipped file"
        );
        assert_eq!(
            cp_2.status,
            CheckpointStatus::PartiallyRestored,
            "Turn 2 with 1 of 2 files restored must be marked PartiallyRestored"
        );
    }

    /// Regression test (S5b + T4): verifies `batch_hash_candidate_files` hashes `spec.old_path`
    /// when `old_path` exists in `after`, avoiding false `external_modified` flags on untouched files.
    #[tokio::test]
    async fn rename_with_existing_old_path_in_after_hashes_old_path_accurately() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();

        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let cli = Arc::new(GitCli::new(GitBinaryPolicy::default()));
        let turn_id = Uuid::new_v4();
        // Run a real turn so `turns(id)` satisfies the foreign key on `turn_checkpoints`.
        services
            .runtime
            .send(thread_id, turn_id, "copy scenario".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_id).await;

        let b_ref = before_ref_name(thread_id, turn_id);
        let a_ref = after_ref_name(thread_id, turn_id);

        let CaptureOutcome::Captured(before) =
            capture_checkpoint_snapshot_async(&cli, repo_dir.path().to_path_buf(), b_ref.clone())
                .await
        else {
            panic!("expected before snapshot");
        };

        // Simulate a copy/recreated old_path scenario where both `base.txt` (`old_path`) and `copy.txt` (`path`) exist in `after`.
        fs::write(repo_dir.path().join("copy.txt"), "line1\nline2\n").unwrap();
        let CaptureOutcome::Captured(after) =
            capture_checkpoint_snapshot_async(&cli, repo_dir.path().to_path_buf(), a_ref.clone())
                .await
        else {
            panic!("expected after snapshot");
        };

        let now_ms = now_epoch_millis();
        let record = StoredTurnCheckpoint {
            turn_id,
            thread_id,
            execution_root: repo_dir.path().to_string_lossy().into_owned(),
            repo_root: Some(before.repo_root.to_string_lossy().into_owned()),
            status: CheckpointStatus::Ready,
            before_ref: Some(b_ref),
            before_commit: Some(before.commit_oid),
            before_head: before.head_oid,
            after_ref: Some(a_ref),
            after_commit: Some(after.commit_oid),
            after_head: after.head_oid,
            files: vec![CheckpointFileSummary {
                path: "copy.txt".into(),
                old_path: Some("base.txt".into()),
                kind: CheckpointFileChangeKind::Added,
                additions: 2,
                deletions: 0,
                is_binary: false,
                before_blob: None,
                after_blob: None,
            }],
            file_count: 1,
            addition_count: 2,
            deletion_count: 0,
            error_code: None,
            error_message: None,
            concurrent_sibling_turn: false,
            restored_at: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        services
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, false)
            .await
            .unwrap();

        // Both `copy.txt` and `base.txt` match `after` on disk -> must classify as Safe.
        let preview_clean = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert_eq!(preview_clean.files.len(), 1);
        assert_eq!(
            preview_clean.files[0].classification,
            CheckpointRestoreFileClassification::Safe
        );
        assert_eq!(preview_clean.files[0].reason, None);

        // Externally modifying `base.txt` (`old_path`) must now classify as ExternalModified(ModifiedOnDisk).
        fs::write(repo_dir.path().join("base.txt"), "user-edited-old-path\n").unwrap();
        let preview_dirty = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert_eq!(
            preview_dirty.files[0].classification,
            CheckpointRestoreFileClassification::ExternalModified
        );
        assert_eq!(
            preview_dirty.files[0].reason,
            Some(CheckpointRestoreFileReason::ModifiedOnDisk)
        );
    }

    /// Verifies `rewrite_deleted_no_index_header` rewrites header lines without corrupting
    /// markdown frontmatter or hunk body lines that start with `--- ` or `+++ `.
    #[test]
    fn rewrite_deleted_no_index_header_preserves_body_triple_dash_lines() {
        let raw = concat!(
            "diff --git a/tmp/file.md b/tmp/empty\n",
            "index 1111111..e69de29 100644\n",
            "--- a/tmp/file.md\n",
            "+++ b/tmp/empty\n",
            "@@ -1,3 +0,0 @@\n",
            "---- leading dashes\n",
            "--- not a header\n",
            "+++ also body\n",
        );
        let rewritten = super::super::diff_ops::rewrite_deleted_no_index_header(raw, "docs/a.md");
        assert!(rewritten.contains("diff --git a/docs/a.md b/docs/a.md\n"));
        assert!(rewritten.contains("--- a/docs/a.md\n"));
        assert!(rewritten.contains("+++ /dev/null\n"));
        assert!(rewritten.contains("--- not a header\n"));
        assert!(rewritten.contains("+++ also body\n"));
    }

    /// Verifies `Cumulative` restore chains multi-turn edit -> rename (`base.txt` edited in Turn 1,
    /// then renamed to `renamed.txt` in Turn 2) without false `ExternalModified` conflicts and
    /// restores `base.txt` cleanly to its pre-Turn-1 content.
    #[tokio::test]
    async fn cumulative_multi_turn_rename_chains_old_path_and_restores_cleanly() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "line1\nline2\nedited turn 1\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "turn 1 edit".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |cwd: &Path| {
            fs::remove_file(cwd.join("base.txt")).unwrap();
            fs::write(
                cwd.join("renamed.txt"),
                "line1\nline2\nedited turn 1\nrenamed turn 2\n",
            )
            .unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "turn 2 rename".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
            })
            .await
            .unwrap();
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "renamed.txt");
        assert_eq!(preview.files[0].old_path.as_deref(), Some("base.txt"));
        assert_eq!(preview.files[0].kind, CheckpointFileChangeKind::Renamed);
        assert_eq!(
            preview.files[0].classification,
            CheckpointRestoreFileClassification::Safe
        );
        assert_eq!(preview.files[0].reason, None);

        let restore = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["renamed.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(restore.status, CheckpointStatus::Restored);
        assert!(!repo_dir.path().join("renamed.txt").exists());
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("base.txt")).unwrap(),
            "line1\nline2\n"
        );
        let cp1 = services
            .runtime
            .turn_checkpoint(thread_id, turn_1)
            .await
            .unwrap()
            .unwrap();
        let cp2 = services
            .runtime
            .turn_checkpoint(thread_id, turn_2)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cp1.status, CheckpointStatus::Restored);
        assert_eq!(cp2.status, CheckpointStatus::Restored);
    }

    /// Verifies `hash_worktree_files_batch` falls back per-file when a sibling path does not exist,
    /// preserving valid blob OIDs for all existing files in the batch.
    #[test]
    fn hash_worktree_files_batch_preserves_existing_hashes_when_sibling_missing() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let timeout = Duration::from_secs(5);

        let single = super::super::worktree_apply::hash_worktree_files_batch(
            &cli,
            repo_dir.path(),
            &["base.txt".into()],
            timeout,
        )
        .unwrap();
        let expected_oid = single.get("base.txt").cloned().expect("base.txt OID");

        let mixed = super::super::worktree_apply::hash_worktree_files_batch(
            &cli,
            repo_dir.path(),
            &["base.txt".into(), "does-not-exist.txt".into()],
            timeout,
        )
        .unwrap();
        assert_eq!(mixed.get("base.txt"), Some(&expected_oid));
        assert!(!mixed.contains_key("does-not-exist.txt"));
    }

    /// Executes one SQL DDL statement against `db_path` on a transient SQLite connection.
    fn exec_test_sqlite_ddl(db_path: &Path, sql: &str) {
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        conn.execute_batch(sql).unwrap();
    }

    /// Verifies `before` and `after` checkpoint captures delete newly created Git refs on DB failure.
    #[tokio::test]
    async fn before_and_after_capture_compensate_orphan_refs_on_db_write_failure() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("agent.sqlite3");
        let services = open_test_services(
            &db_path,
            ScriptedCheckpointProvider::new(),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));

        // 1. Failing `before` upsert must compensate by deleting the orphaned `before` ref.
        exec_test_sqlite_ddl(
            &db_path,
            "CREATE TRIGGER abort_cp_insert BEFORE INSERT ON turn_checkpoints
             BEGIN SELECT RAISE(ABORT, 'injected before insert failure'); END;",
        );
        let turn_1 = Uuid::new_v4();
        services
            .checkpoints
            .handle_capture_before(
                thread_id,
                turn_1,
                repo_dir.path().to_path_buf(),
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        assert!(
            services
                .runtime
                .turn_checkpoint(thread_id, turn_1)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id))
                .await
                .is_empty(),
            "orphan before ref must be compensated when DB upsert fails"
        );

        // 2. Failing `after` upsert must compensate by deleting the newly created `after` ref.
        exec_test_sqlite_ddl(&db_path, "DROP TRIGGER abort_cp_insert;");
        services
            .checkpoints
            .handle_capture_before(
                thread_id,
                turn_1,
                repo_dir.path().to_path_buf(),
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        fs::write(repo_dir.path().join("base.txt"), "mutated in turn 1\n").unwrap();
        exec_test_sqlite_ddl(
            &db_path,
            "CREATE TRIGGER abort_cp_update BEFORE UPDATE ON turn_checkpoints
             BEGIN SELECT RAISE(ABORT, 'injected after update failure'); END;",
        );
        let broadcasts = services
            .checkpoints
            .handle_capture_after(
                thread_id,
                turn_1,
                TurnStatus::Completed,
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        assert!(broadcasts.is_empty());
        let refs_after =
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id)).await;
        assert!(
            !refs_after.contains(&after_ref_name(thread_id, turn_1)),
            "orphan after ref must be compensated when DB upsert fails; refs={refs_after:?}"
        );
    }

    /// Verifies cancelling post-turn checkpoint capture cleans both `before` and `after` refs,
    /// settles the DB record to `Empty`, and emits a broadcast clearing `Capturing`.
    #[tokio::test]
    async fn cancelled_post_turn_capture_cleans_refs_and_broadcasts_empty() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("agent.sqlite3");
        let provider = ScriptedCheckpointProvider::new();
        let services =
            open_test_services(&db_path, Arc::clone(&provider), CheckpointPolicy::default());
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let turn_id = Uuid::new_v4();
        {
            let (mut store, _) = crate::storage::Store::open(&db_path).unwrap();
            let turn = crate::model::Turn {
                id: turn_id,
                kind: crate::session_ops::TurnKind::Standard,
                ordinal: 1,
                instance_id: None,
                provider: None,
                model_id: None,
                prompt: "test".into(),
                response: String::new(),
                status: TurnStatus::Running,
                permission_mode: PermissionMode::AutoEdit,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                error: None,
                items: Vec::new(),
                failure: None,
                checkpoint: None,
                started_at: 1,
                completed_at: None,
            };
            store.insert_turn(thread_id, &turn, 1, 1).unwrap();
        }
        services
            .checkpoints
            .handle_capture_before(
                thread_id,
                turn_id,
                repo_dir.path().to_path_buf(),
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        let before_row = services
            .runtime
            .turn_checkpoint(thread_id, turn_id)
            .await
            .unwrap()
            .expect("before capture must persist Capturing record");
        assert_eq!(before_row.status, CheckpointStatus::Capturing);

        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let broadcasts = services
            .checkpoints
            .handle_capture_after(thread_id, turn_id, TurnStatus::Interrupted, cancel)
            .await;
        assert_eq!(broadcasts.len(), 1);
        assert_eq!(broadcasts[0].0, turn_id);
        assert_eq!(broadcasts[0].1.status, CheckpointStatus::Empty);

        let settled = services
            .runtime
            .turn_checkpoint(thread_id, turn_id)
            .await
            .unwrap()
            .expect("cancelled capture must persist Empty record");
        assert_eq!(settled.status, CheckpointStatus::Empty);
        assert!(settled.before_ref.is_none());
        assert!(settled.after_ref.is_none());

        let cli = Arc::new(GitCli::new(GitBinaryPolicy::default()));
        let refs_after =
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id)).await;
        assert!(
            refs_after.is_empty(),
            "cancelled capture must clean both before and after refs; refs={refs_after:?}"
        );
    }

    /// Verifies `restore_checkpoint` propagates DB status persistence failures instead of returning Ok.
    #[tokio::test]
    async fn restore_checkpoint_propagates_db_status_write_failure() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("agent.sqlite3");
        let provider = ScriptedCheckpointProvider::new();
        let services =
            open_test_services(&db_path, Arc::clone(&provider), CheckpointPolicy::default());
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_id = Uuid::new_v4();
        provider.on_turn(turn_id, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "changed before restore\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_id, "edit file".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_id).await;

        exec_test_sqlite_ddl(
            &db_path,
            "CREATE TRIGGER abort_cp_restore_update BEFORE UPDATE ON turn_checkpoints
             BEGIN SELECT RAISE(ABORT, 'injected restore status failure'); END;",
        );
        let res = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["base.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await;
        assert!(
            res.is_err(),
            "restore_checkpoint must surface DB status update failure"
        );
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("base.txt")).unwrap(),
            "changed before restore\n",
            "disk files must roll back to pre-restore snapshot when DB commit fails"
        );
        let stored = services
            .runtime
            .turn_checkpoint(thread_id, turn_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, CheckpointStatus::Ready);
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));
        let remaining_refs =
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id)).await;
        assert!(
            !remaining_refs.iter().any(|r| r.contains("/pre-restore/")),
            "pre-restore ref must be cleaned after rollback; refs={remaining_refs:?}"
        );
    }

    /// Verifies FIFO pruning preserves DB ref tracking on Git delete failure and retries on next turn.
    #[tokio::test]
    async fn fifo_prune_keeps_db_tracking_when_git_ref_delete_fails_and_retries_later() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let db_path = db_dir.path().join("agent.sqlite3");
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_path,
            Arc::clone(&provider),
            CheckpointPolicy {
                max_checkpoints_per_thread: 2,
                ..CheckpointPolicy::default()
            },
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::Auto));

        let mut turn_ids = Vec::new();
        for idx in 1..=2 {
            let tid = Uuid::new_v4();
            provider.on_turn(tid, move |cwd: &Path| {
                fs::write(cwd.join("base.txt"), format!("turn {idx}\n")).unwrap();
            });
            services
                .runtime
                .send(thread_id, tid, format!("turn {idx}"))
                .await
                .unwrap();
            wait_for_checkpoint_event(&mut sub.events, tid).await;
            turn_ids.push(tid);
        }

        // Lock oldest checkpoint's loose `before` ref so `git update-ref --stdin` fails during prune.
        let lock_path = repo_dir
            .path()
            .join(".git")
            .join(format!("{}.lock", before_ref_name(thread_id, turn_ids[0])));
        fs::write(&lock_path, "locked").unwrap();

        let turn_3 = Uuid::new_v4();
        provider.on_turn(turn_3, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "turn 3\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_3, "turn 3".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_3).await;

        let cp1_blocked = services
            .runtime
            .turn_checkpoint(thread_id, turn_ids[0])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cp1_blocked.status, CheckpointStatus::Ready);
        assert!(cp1_blocked.before_ref.is_some());

        // Remove the lock and trigger turn 4: previously failed FIFO refs must now prune cleanly.
        fs::remove_file(&lock_path).unwrap();
        let turn_4 = Uuid::new_v4();
        provider.on_turn(turn_4, |cwd: &Path| {
            fs::write(cwd.join("base.txt"), "turn 4\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_4, "turn 4".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_4).await;

        let cp1_pruned = services
            .runtime
            .turn_checkpoint(thread_id, turn_ids[0])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cp1_pruned.status, CheckpointStatus::Pruned);
        assert!(cp1_pruned.before_ref.is_none());
        let remaining_refs =
            list_checkpoint_refs_async(&cli, repo_dir.path(), &thread_ref_prefix(thread_id)).await;
        assert!(!remaining_refs.contains(&before_ref_name(thread_id, turn_ids[0])));
    }

    /// Verifies `CheckpointService::timeout_backoff` enforces its LRU cap
    /// (`MAX_CONSECUTIVE_TIMEOUT_ROOTS`) and clears keys on workspace cleanup and worktree teardown.
    #[tokio::test]
    async fn consecutive_timeouts_lru_bounds_entries_and_clears_on_workspace_or_worktree_cleanup() {
        use crate::checkpoints::service::{
            BASELINE_TIMEOUT_BACKOFF_THRESHOLD, MAX_CONSECUTIVE_TIMEOUT_ROOTS,
        };

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("agent.sqlite3");
        let services = open_test_services(
            &db_path,
            ScriptedCheckpointProvider::new(),
            CheckpointPolicy::default(),
        );

        // Fill exactly to the LRU cap, then overflow by 1 to verify oldest root eviction.
        for idx in 0..MAX_CONSECUTIVE_TIMEOUT_ROOTS {
            let key = format!("/roots/ws-{idx}");
            for _ in 0..BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
                services.checkpoints.record_timeout_increment(&key);
            }
        }
        assert_eq!(
            services
                .checkpoints
                .inner
                .timeout_backoff
                .entries
                .lock()
                .unwrap()
                .len(),
            MAX_CONSECUTIVE_TIMEOUT_ROOTS
        );
        assert!(services.checkpoints.is_in_timeout_backoff("/roots/ws-0"));

        for _ in 0..BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
            services
                .checkpoints
                .record_timeout_increment("/roots/ws-overflow");
        }
        assert_eq!(
            services
                .checkpoints
                .inner
                .timeout_backoff
                .entries
                .lock()
                .unwrap()
                .len(),
            MAX_CONSECUTIVE_TIMEOUT_ROOTS
        );
        assert!(
            !services.checkpoints.is_in_timeout_backoff("/roots/ws-0"),
            "oldest root must be evicted past MAX_CONSECUTIVE_TIMEOUT_ROOTS"
        );
        assert!(
            services
                .checkpoints
                .is_in_timeout_backoff("/roots/ws-overflow")
        );

        // Workspace cleanup removes normalized root key even when no checkpoint refs exist.
        let ws_path = dir.path().join("removed-workspace");
        let ws_key = crate::workspace::normalize_identity_key(&ws_path.to_string_lossy());
        for _ in 0..BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
            services.checkpoints.record_timeout_increment(&ws_key);
        }
        assert!(services.checkpoints.is_in_timeout_backoff(&ws_key));
        services
            .checkpoints
            .handle_cleanup_workspace(ws_path, Vec::new())
            .await;
        assert!(
            !services.checkpoints.is_in_timeout_backoff(&ws_key),
            "workspace cleanup must clear timeout backoff entry even with zero stored refs"
        );

        // Worktree teardown clears timeout backoff entry for the removed execution root key
        // without clearing backoff tracked on an ancestor workspace directory.
        let parent_key = crate::workspace::normalize_identity_key("/roots/managed-wt");
        let wt_key = crate::workspace::normalize_identity_key("/roots/managed-wt/bucket/repo");
        for _ in 0..BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
            services.checkpoints.record_timeout_increment(&parent_key);
            services.checkpoints.record_timeout_increment(&wt_key);
        }
        assert!(services.checkpoints.is_in_timeout_backoff(&parent_key));
        assert!(services.checkpoints.is_in_timeout_backoff(&wt_key));
        services
            .checkpoints
            .clear_timeout_backoff_for_root_key(&wt_key);
        assert!(!services.checkpoints.is_in_timeout_backoff(&wt_key));
        assert!(
            services.checkpoints.is_in_timeout_backoff(&parent_key),
            "removing a nested worktree must preserve timeout backoff on its ancestor workspace"
        );
    }

    /// Verifies `durable_ref_write_args` avoids per-blob fsync and disables hooks, and
    /// `InFlightAfterRegistry` blocks waiters until its RAII guard drops or cancels.
    #[tokio::test]
    async fn durable_ref_write_args_and_in_flight_after_barrier_semantics() {
        let args = super::super::git_capture::durable_ref_write_args();
        assert!(args.contains(&"core.fsync=reference"));
        assert!(args.contains(&"core.hooksPath=/dev/null"));
        assert!(!args.contains(&"core.fsync=objects,reference"));
        assert!(!args.contains(&"core.fsyncMethod=fsync"));

        let registry = Arc::new(super::super::service::InFlightAfterRegistry::default());
        let thread_id = Uuid::new_v4();
        let guard = registry.begin(thread_id);
        let waiter_reg = Arc::clone(&registry);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            waiter_reg.wait_for_thread(thread_id).await;
            let _ = done_tx.send(());
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        let mut done_rx = done_rx;
        assert!(
            done_rx.try_recv().is_err(),
            "wait_for_thread must block while PostTurnAfterGuard is held"
        );
        drop(guard);
        tokio::time::timeout(Duration::from_secs(2), &mut done_rx)
            .await
            .expect("wait_for_thread must wake on guard drop")
            .unwrap();

        let guard_cancel = registry.begin(thread_id);
        let cancel_token = guard_cancel.cancel_token();
        let cancel_reg = Arc::clone(&registry);
        let task = tokio::spawn(async move {
            cancel_reg
                .cancel_and_wait_threads(&[thread_id], Duration::from_secs(2))
                .await;
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(cancel_token.is_cancelled());
        drop(guard_cancel);
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
    }

    /// Verifies `TimeoutBackoffTracker` escalates `60s -> 120s -> 300s`, skips during cooldown,
    /// enforces singleflight post-cooldown recovery claims, and clears on reset.
    #[tokio::test]
    async fn cooldown_backoff_escalates_skips_in_cooldown_and_tracks_singleflight_recovery() {
        use super::super::backoff::TimeoutBackoffTracker;

        let tracker = TimeoutBackoffTracker::new();
        let key = "/repo/backoff-test";
        tracker.record_timeout(key, 0);
        assert!(!tracker.is_in_backoff(key));
        tracker.record_timeout(key, 1_000);
        assert!(tracker.is_cooling_down(key, 1_000));
        assert!(tracker.is_cooling_down(key, 60_999));
        assert!(!tracker.is_cooling_down(key, 61_000));

        let epoch = tracker
            .claim_due_recovery(key, 61_000)
            .expect("due recovery must claim");
        assert!(
            tracker.claim_due_recovery(key, 61_000).is_none(),
            "singleflight recovery must reject concurrent claimant"
        );
        tracker.finish_recovery_failure(key, epoch, 61_000);
        assert!(tracker.is_cooling_down(key, 180_999));
        assert!(!tracker.is_cooling_down(key, 181_000));

        let epoch2 = tracker
            .claim_due_recovery(key, 181_000)
            .expect("second recovery must claim");
        tracker.finish_recovery_failure(key, epoch2, 181_000);
        assert!(tracker.is_cooling_down(key, 480_999));
        tracker.reset(key);
        assert!(!tracker.is_in_backoff(key));
    }

    /// Verifies cooldown expiry executes a real capture directly on the current turn (resetting
    /// backoff on success without wasting a skipped turn, or escalating to the next tier on timeout).
    #[tokio::test]
    async fn cooldown_expiry_captures_directly_on_current_turn_and_escalates_on_timeout() {
        // Part A: Cooldown expired on healthy repo -> current turn directly captures & resets backoff.
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("recover.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let exec_str = repo_dir.path().to_string_lossy().into_owned();
        let root_key = crate::workspace::normalize_identity_key(&exec_str);
        services.checkpoints.record_timeout_increment(&root_key);
        services.checkpoints.record_timeout_increment(&root_key);
        assert!(services.checkpoints.is_in_timeout_backoff(&root_key));
        services
            .checkpoints
            .inner
            .timeout_backoff
            .entries
            .lock()
            .unwrap()
            .get_mut(&root_key)
            .unwrap()
            .backoff_until_ms = 0;

        let turn_recover = Uuid::new_v4();
        provider.on_turn(turn_recover, |ws| {
            fs::write(ws.join("recovered.txt"), "captured right after cooldown\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_recover, "recover turn".into())
            .await
            .unwrap();
        let cp = wait_for_checkpoint_event(&mut sub.events, turn_recover).await;
        assert_eq!(
            cp.status,
            CheckpointStatus::Ready,
            "first turn after cooldown expiry must capture directly instead of skipping"
        );
        assert!(
            cp.files.iter().any(|file| file.path == "recovered.txt"),
            "captured checkpoint must include files modified during the post-cooldown turn"
        );
        assert!(
            !services.checkpoints.is_in_timeout_backoff(&root_key),
            "successful post-cooldown capture must reset timeout backoff"
        );

        // Part B: Cooldown expired when capture still times out -> current turn attempts capture
        // and escalates directly to tier 2 (120s cooldown) so the following turn skips in backoff.
        let slow_db_dir = tempfile::tempdir().unwrap();
        let slow_provider = ScriptedCheckpointProvider::new();
        let slow_services = open_test_services(
            &slow_db_dir.path().join("escalate.sqlite3"),
            Arc::clone(&slow_provider),
            CheckpointPolicy {
                baseline_timeout: Duration::ZERO,
                ..CheckpointPolicy::default()
            },
        );
        let slow_thread =
            create_test_thread(&slow_services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut slow_sub = slow_services.runtime.subscribe(slow_thread).await.unwrap();

        for idx in 1..=2 {
            let tid = Uuid::new_v4();
            slow_services
                .runtime
                .send(slow_thread, tid, format!("timeout {idx}"))
                .await
                .unwrap();
            let summary = wait_for_checkpoint_event(&mut slow_sub.events, tid).await;
            wait_for_turn_terminal(&mut slow_sub.events, tid).await;
            assert_eq!(
                summary.error_code.as_deref(),
                Some("checkpoint_baseline_timeout")
            );
        }

        // Expire tier-1 (60s) cooldown.
        slow_services
            .checkpoints
            .inner
            .timeout_backoff
            .entries
            .lock()
            .unwrap()
            .get_mut(&root_key)
            .unwrap()
            .backoff_until_ms = 0;

        let before_attempt_ms = now_epoch_millis();
        let turn_retry = Uuid::new_v4();
        slow_services
            .runtime
            .send(slow_thread, turn_retry, "retry after cooldown".into())
            .await
            .unwrap();
        let retry_cp = wait_for_checkpoint_event(&mut slow_sub.events, turn_retry).await;
        wait_for_turn_terminal(&mut slow_sub.events, turn_retry).await;
        assert_eq!(retry_cp.status, CheckpointStatus::SkippedTimeout);
        assert_eq!(
            retry_cp.error_code.as_deref(),
            Some("checkpoint_baseline_timeout"),
            "expired cooldown must run a real capture attempt, not return backoff skip"
        );
        let entry = *slow_services
            .checkpoints
            .inner
            .timeout_backoff
            .entries
            .lock()
            .unwrap()
            .peek(&root_key)
            .expect("backoff entry must remain after timed-out retry");
        assert_eq!(entry.count, 3, "timed-out retry must advance to tier 2");
        assert!(!entry.probing);
        assert!(
            entry.backoff_until_ms >= before_attempt_ms + 110_000,
            "tier 2 must schedule 120s cooldown, got delta {} ms",
            entry.backoff_until_ms - before_attempt_ms
        );

        let turn_backed_off = Uuid::new_v4();
        slow_services
            .runtime
            .send(slow_thread, turn_backed_off, "skip in tier 2".into())
            .await
            .unwrap();
        let backed_off_cp = wait_for_checkpoint_event(&mut slow_sub.events, turn_backed_off).await;
        wait_for_turn_terminal(&mut slow_sub.events, turn_backed_off).await;
        assert_eq!(
            backed_off_cp.error_code.as_deref(),
            Some("checkpoint_baseline_timeout_backoff")
        );
    }

    /// Verifies `concurrent_sibling_turn` is recorded when a second thread runs on the same root.
    #[tokio::test]
    async fn concurrent_sibling_turn_flagged_when_another_thread_active_on_same_root() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let t1 = create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let t2 = create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub1 = services.runtime.subscribe(t1).await.unwrap();
        let mut sub2 = services.runtime.subscribe(t2).await.unwrap();

        let turn1 = Uuid::new_v4();
        let (entered, release) = provider.pause_turn(turn1);
        services
            .runtime
            .send(t1, turn1, "hold turn 1".into())
            .await
            .unwrap();
        entered.notified().await;

        let turn2 = Uuid::new_v4();
        provider.on_turn(turn2, |ws| {
            fs::write(ws.join("sibling.txt"), "from thread 2\n").unwrap();
        });
        services
            .runtime
            .send(t2, turn2, "turn 2".into())
            .await
            .unwrap();
        wait_for_turn_terminal(&mut sub2.events, turn2).await;
        let cp2 = wait_for_checkpoint_event(&mut sub2.events, turn2).await;
        assert!(
            cp2.concurrent_sibling_turn,
            "checkpoint captured while sibling thread is active must record concurrent_sibling_turn"
        );

        release.notify_one();
        wait_for_turn_terminal(&mut sub1.events, turn1).await;
    }

    /// Verifies cumulative chained renames (`a.txt -> b.txt -> c.txt`) preserve original `old_path`
    /// while isolating unrelated inter-turn external edits.
    #[tokio::test]
    async fn cumulative_chained_rename_a_to_b_to_c_isolates_external_edits() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(repo_dir.path().join("a.txt"), "chain content\n").unwrap();
        fs::write(repo_dir.path().join("other.txt"), "initial other\n").unwrap();
        git(repo_dir.path(), &["add", "a.txt", "other.txt"]);
        git(repo_dir.path(), &["commit", "-m", "seed chain"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |ws| {
            fs::rename(ws.join("a.txt"), ws.join("b.txt")).unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "rename a to b".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        fs::write(repo_dir.path().join("other.txt"), "external edit\n").unwrap();

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |ws| {
            fs::rename(ws.join("b.txt"), ws.join("c.txt")).unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "rename b to c".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
            })
            .await
            .unwrap();
        assert!(preview.can_apply);
        let entry = preview
            .files
            .iter()
            .find(|f| f.path == "c.txt")
            .expect("chained rename target c.txt must be present");
        assert_eq!(entry.old_path.as_deref(), Some("a.txt"));
        assert_eq!(
            entry.classification,
            CheckpointRestoreFileClassification::Safe
        );

        let restored = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["c.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(restored.status, CheckpointStatus::Restored);
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("a.txt")).unwrap(),
            "chain content\n"
        );
        assert!(!repo_dir.path().join("c.txt").exists());
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("other.txt")).unwrap(),
            "external edit\n"
        );
    }

    /// Verifies a `Restored` checkpoint remains previewable with `AlreadyAtBaseline` entries
    /// and can be re-restored after subsequent disk edits.
    #[tokio::test]
    async fn restored_checkpoint_remains_previewable_as_already_at_baseline_and_rerestorable() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |ws| {
            fs::write(ws.join("base.txt"), "turn 1 edit\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "edit base".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        let original = fs::read_to_string(repo_dir.path().join("base.txt")).unwrap();
        assert_eq!(original, "turn 1 edit\n");

        let first = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["base.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(first.status, CheckpointStatus::Restored);
        let baseline = fs::read_to_string(repo_dir.path().join("base.txt")).unwrap();

        let after_restore = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert!(after_restore.can_apply);
        let base_entry = after_restore
            .files
            .iter()
            .find(|f| f.path == "base.txt")
            .expect("base.txt must remain in preview");
        assert_eq!(
            base_entry.classification,
            CheckpointRestoreFileClassification::AlreadyAtBaseline
        );
        assert!(!base_entry.default_selected);

        fs::write(repo_dir.path().join("base.txt"), "re-edited later\n").unwrap();
        let after_reedit = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Turn,
            })
            .await
            .unwrap();
        assert!(after_reedit.can_apply);
        let reedit_entry = after_reedit
            .files
            .iter()
            .find(|f| f.path == "base.txt")
            .unwrap();
        assert_eq!(
            reedit_entry.classification,
            CheckpointRestoreFileClassification::ExternalModified
        );

        let second = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["base.txt".into()],
                allow_overwrite_conflicts: true,
            })
            .await
            .unwrap();
        assert_eq!(second.status, CheckpointStatus::Restored);
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("base.txt")).unwrap(),
            baseline
        );
    }

    /// Verifies restoring a multi-file checkpoint where one file is `AlreadyAtBaseline` marks the
    /// turn `Restored` with empty `skipped_paths` and disjoint `restored_paths`.
    #[tokio::test]
    async fn partial_already_at_baseline_restore_keeps_turn_restored_with_disjoint_paths() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(repo_dir.path().join("a.txt"), "orig a\n").unwrap();
        fs::write(repo_dir.path().join("b.txt"), "orig b\n").unwrap();
        git(repo_dir.path(), &["add", "a.txt", "b.txt"]);
        git(repo_dir.path(), &["commit", "-m", "add a and b"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |ws| {
            fs::write(ws.join("a.txt"), "edited a\n").unwrap();
            fs::write(ws.join("b.txt"), "edited b\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "edit both".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        // Restore `a.txt` manually back to baseline so it classifies as `AlreadyAtBaseline`.
        fs::write(repo_dir.path().join("a.txt"), "orig a\n").unwrap();
        let restored = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Turn,
                selected_paths: vec!["a.txt".into(), "b.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(restored.status, CheckpointStatus::Restored);
        assert_eq!(restored.restored_paths, vec!["b.txt"]);
        assert!(restored.skipped_paths.is_empty());
        assert_eq!(
            fs::read_to_string(repo_dir.path().join("b.txt")).unwrap(),
            "orig b\n"
        );
    }

    /// Verifies releasing or dropping an unsettled `DirectRecoveryGuard` clears `probing = false`
    /// so subsequent turns never wedge, while leaving `in_flight_after` unblocked.
    #[tokio::test]
    async fn direct_recovery_guard_drop_prevents_wedging_and_decouples_in_flight_after() {
        use super::super::backoff::DirectRecoveryGuard;

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            provider,
            CheckpointPolicy::default(),
        );
        let root_key = "probe-root-key";
        let tracker = &services.checkpoints.inner.timeout_backoff;
        for _ in 0..crate::checkpoints::service::BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
            tracker.record_timeout(root_key, 0);
        }
        let epoch = tracker
            .claim_due_recovery(root_key, 120_000)
            .expect("due recovery must claim");
        assert!(tracker.claim_due_recovery(root_key, 120_000).is_none());

        let guard = DirectRecoveryGuard::new(
            Arc::clone(&services.checkpoints.inner),
            root_key.to_string(),
            epoch,
        );
        let tid = Uuid::new_v4();
        tokio::time::timeout(
            Duration::from_millis(200),
            services.checkpoints.wait_for_in_flight_after(tid),
        )
        .await
        .expect("root-wide recovery claim must not block per-thread in_flight_after");

        // Dropping an unsettled guard (e.g. cancelled before capture) must release `probing = false`.
        drop(guard);
        let reclaimed_epoch = tracker
            .claim_due_recovery(root_key, 120_000)
            .expect("dropped guard must allow subsequent due recovery to claim");

        // A stale epoch release must NOT clear a newer recovery epoch.
        tracker.release_recovery(root_key, reclaimed_epoch + 1);
        assert!(tracker.claim_due_recovery(root_key, 120_000).is_none());
        tracker.release_recovery(root_key, reclaimed_epoch);
        assert!(
            tracker.claim_due_recovery(root_key, 120_000).is_some(),
            "released recovery must allow subsequent due recovery to run"
        );
        tracker.clear_for_root_key(root_key);
    }

    /// Verifies cumulative restore marks a baseline-only included turn as `Restored` in SQLite.
    #[tokio::test]
    async fn cumulative_restore_marks_baseline_only_turn_restored_in_db() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        fs::write(repo_dir.path().join("only.txt"), "v0\n").unwrap();
        git(repo_dir.path(), &["add", "only.txt"]);
        git(repo_dir.path(), &["commit", "-m", "add only.txt"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let turn_1 = Uuid::new_v4();
        provider.on_turn(turn_1, |ws| {
            fs::write(ws.join("only.txt"), "v1\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_1, "turn 1".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_1).await;

        let turn_2 = Uuid::new_v4();
        provider.on_turn(turn_2, |ws| {
            fs::write(ws.join("only.txt"), "v0\n").unwrap();
            fs::write(ws.join("other.txt"), "other\n").unwrap();
        });
        services
            .runtime
            .send(thread_id, turn_2, "turn 2".into())
            .await
            .unwrap();
        wait_for_checkpoint_event(&mut sub.events, turn_2).await;

        let restored = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: turn_1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["only.txt".into(), "other.txt".into()],
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        assert_eq!(restored.status, CheckpointStatus::Restored);
        let snap = services.runtime.snapshot(thread_id).await.unwrap();
        let cp1 = snap
            .turns
            .iter()
            .find(|t| t.id == turn_1)
            .and_then(|t| t.checkpoint.as_ref())
            .expect("turn 1 checkpoint");
        assert_eq!(cp1.status, CheckpointStatus::Restored);
    }

    /// Regression test verifying cumulative preview classifies all modified files across many turns accurately.
    #[tokio::test]
    async fn cumulative_preview_across_many_turns_classifies_all_files_accurately() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        for dir_idx in 0..4 {
            let sub = repo_dir.path().join(format!("mod_{dir_idx}"));
            fs::create_dir_all(&sub).unwrap();
            fs::write(
                sub.join("lib.rs"),
                format!("pub const N: u32 = {dir_idx};\n"),
            )
            .unwrap();
        }
        git(repo_dir.path(), &["add", "-A"]);
        git(repo_dir.path(), &["commit", "-m", "seed modules"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        const TURN_COUNT: usize = 16;
        let mut first_turn_id = None;
        for turn_idx in 0..TURN_COUNT {
            let turn_id = Uuid::new_v4();
            if first_turn_id.is_none() {
                first_turn_id = Some(turn_id);
            }
            let dir_idx = turn_idx % 4;
            provider.on_turn(turn_id, move |ws| {
                fs::write(
                    ws.join(format!("mod_{dir_idx}/turn_{turn_idx}.txt")),
                    format!("turn {turn_idx}\n"),
                )
                .unwrap();
                fs::write(
                    ws.join(format!("mod_{dir_idx}/lib.rs")),
                    format!("pub const N: u32 = {turn_idx};\n"),
                )
                .unwrap();
            });
            services
                .runtime
                .send(thread_id, turn_id, format!("turn {turn_idx}"))
                .await
                .unwrap();
            wait_for_checkpoint_event(&mut sub.events, turn_id).await;
        }
        let first_turn_id = first_turn_id.expect("first turn");

        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: first_turn_id,
                scope: CheckpointRestoreScope::Cumulative,
            })
            .await
            .unwrap();

        assert_eq!(preview.included_turn_ids.len(), TURN_COUNT);
        assert_eq!(preview.safe_count as usize, TURN_COUNT + 4);
        assert_eq!(preview.unavailable_count, 0);
    }

    /// Benchmarks wall-clock latency across K=64 sequential turn checkpoints.
    #[tokio::test]
    #[ignore = "manual K=64 before/after benchmark"]
    async fn benchmark_cumulative_64_turns_latency() {
        let repo_dir = tempfile::tempdir().unwrap();
        init_repo(repo_dir.path());
        for dir_idx in 0..8 {
            let sub = repo_dir.path().join(format!("pkg_{dir_idx}"));
            fs::create_dir_all(&sub).unwrap();
            fs::write(
                sub.join("mod.rs"),
                format!("pub const V: u32 = {dir_idx};\n"),
            )
            .unwrap();
        }
        git(repo_dir.path(), &["add", "-A"]);
        git(repo_dir.path(), &["commit", "-m", "seed nested files"]);

        let db_dir = tempfile::tempdir().unwrap();
        let provider = ScriptedCheckpointProvider::new();
        let services = open_test_services(
            &db_dir.path().join("agent.sqlite3"),
            Arc::clone(&provider),
            CheckpointPolicy::default(),
        );
        let thread_id =
            create_test_thread(&services, repo_dir.path(), PermissionMode::AutoEdit).await;
        let mut sub = services.runtime.subscribe(thread_id).await.unwrap();

        let mut first_turn_id = None;
        for turn_idx in 0..crate::checkpoints::MAX_CHECKPOINTS_PER_THREAD {
            let turn_id = Uuid::new_v4();
            if first_turn_id.is_none() {
                first_turn_id = Some(turn_id);
            }
            let dir_idx = turn_idx % 8;
            provider.on_turn(turn_id, move |ws| {
                fs::write(
                    ws.join(format!("pkg_{dir_idx}/turn_{turn_idx}.txt")),
                    format!("turn {turn_idx} content\n"),
                )
                .unwrap();
                fs::write(
                    ws.join(format!("pkg_{dir_idx}/mod.rs")),
                    format!("pub const V: u32 = {turn_idx};\n"),
                )
                .unwrap();
            });
            services
                .runtime
                .send(thread_id, turn_id, format!("turn {turn_idx}"))
                .await
                .unwrap();
            wait_for_checkpoint_event(&mut sub.events, turn_id).await;
        }
        let first_turn_id = first_turn_id.expect("first turn");

        let t0 = std::time::Instant::now();
        let preview = services
            .checkpoints
            .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
                thread_id,
                turn_id: first_turn_id,
                scope: CheckpointRestoreScope::Cumulative,
            })
            .await
            .unwrap();
        let preview_elapsed = t0.elapsed();
        assert_eq!(
            preview.included_turn_ids.len(),
            crate::checkpoints::MAX_CHECKPOINTS_PER_THREAD
        );

        let t1 = std::time::Instant::now();
        let diff = services
            .checkpoints
            .get_checkpoint_diff(CheckpointDiffRequest {
                thread_id,
                turn_id: first_turn_id,
                mode: CheckpointDiffMode::Turn,
                scope: Some(CheckpointRestoreScope::Cumulative),
                path: None,
            })
            .await
            .unwrap();
        let diff_elapsed = t1.elapsed();
        assert!(!diff.diff.is_empty());

        let selected_paths: Vec<String> = preview.files.iter().map(|f| f.path.clone()).collect();
        let t2 = std::time::Instant::now();
        let restored = services
            .checkpoints
            .restore_checkpoint(RestoreCheckpointRequest {
                thread_id,
                turn_id: first_turn_id,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths,
                allow_overwrite_conflicts: false,
            })
            .await
            .unwrap();
        let restore_elapsed = t2.elapsed();
        assert_eq!(restored.status, CheckpointStatus::Restored);

        eprintln!(
            "BENCH_K64 preview: {:?} | cumulative_diff: {:?} | restore: {:?}",
            preview_elapsed, diff_elapsed, restore_elapsed
        );
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn verify_restored_worktree_allows_case_only_rename_on_case_insensitive_fs() {
        use crate::checkpoints::{classify::TreeEntry, worktree_apply::verify_restored_worktree};

        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path());
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let target = dir.path().join("Foo.rs");
        fs::write(&target, "pub fn renamed() {}\n").unwrap();
        let blob_oid = git(dir.path(), &["hash-object", "-w", "Foo.rs"]);
        let restore_groups = vec![(
            "HEAD".to_string(),
            vec![(
                "Foo.rs".to_string(),
                TreeEntry {
                    mode: "100644".to_string(),
                    blob_oid,
                },
            )],
        )];
        let delete_paths = vec!["foo.rs".to_string()];
        verify_restored_worktree(
            &cli,
            dir.path(),
            &restore_groups,
            &delete_paths,
            Duration::from_secs(10),
        )
        .expect("case-only rename should pass verification");
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn verify_restored_worktree_allows_case_only_dir_and_unicode_rename_on_case_insensitive_fs() {
        use crate::checkpoints::{classify::TreeEntry, worktree_apply::verify_restored_worktree};

        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path());
        let cli = GitCli::new(GitBinaryPolicy::Auto);

        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/a.rs"), "pub fn dir_rename() {}\n").unwrap();
        let dir_blob = git(dir.path(), &["hash-object", "-w", "src/a.rs"]);

        fs::write(dir.path().join("übung.rs"), "pub fn unicode_rename() {}\n").unwrap();
        let unicode_blob = git(dir.path(), &["hash-object", "-w", "übung.rs"]);

        let restore_groups = vec![(
            "HEAD".to_string(),
            vec![
                (
                    "src/a.rs".to_string(),
                    TreeEntry {
                        mode: "100644".to_string(),
                        blob_oid: dir_blob,
                    },
                ),
                (
                    "übung.rs".to_string(),
                    TreeEntry {
                        mode: "100644".to_string(),
                        blob_oid: unicode_blob,
                    },
                ),
            ],
        )];
        let delete_paths = vec!["Src/a.rs".to_string(), "Übung.rs".to_string()];
        verify_restored_worktree(
            &cli,
            dir.path(),
            &restore_groups,
            &delete_paths,
            Duration::from_secs(10),
        )
        .expect("case-only directory and Unicode renames should pass verification");
    }

    #[test]
    fn round8_failed_rollback_retains_pre_restore_safety_ref() {
        use crate::checkpoints::restore::rollback_and_cleanup_pre_restore;

        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path());
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let head = git(dir.path(), &["rev-parse", "HEAD"]);
        let safety_ref = "refs/pamu/checkpoints/round8-safety-test";
        git(dir.path(), &["update-ref", safety_ref, &head]);

        let err = rollback_and_cleanup_pre_restore(
            &cli,
            dir.path(),
            dir.path(),
            "0000000000000000000000000000000000000000",
            safety_ref,
            &["base.txt".to_string()],
            Duration::from_secs(10),
            Uuid::new_v4(),
        );
        assert!(err.is_err(), "invalid commit OID must fail rollback");
        let resolved = resolve_checkpoint_ref(&cli, dir.path(), safety_ref).unwrap();
        assert_eq!(
            resolved.as_deref(),
            Some(head.as_str()),
            "pre-restore safety ref must remain pinned when rollback fails"
        );
    }

    #[cfg(unix)]
    #[test]
    fn round11_verify_restored_worktree_checks_unix_exec_bit() {
        use std::os::unix::fs::PermissionsExt;

        use crate::checkpoints::classify::TreeEntry;
        use crate::checkpoints::worktree_apply::verify_restored_worktree;

        let dir = tempfile::tempdir().unwrap();
        init_repo(dir.path());
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let script_path = dir.path().join("run.sh");
        fs::write(&script_path, "#!/bin/sh\necho ok\n").unwrap();
        let mut perms = fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o644);
        fs::set_permissions(&script_path, perms).unwrap();
        let blob = git(dir.path(), &["hash-object", "-w", "run.sh"]);

        let restore_groups = vec![(
            "HEAD".to_string(),
            vec![(
                "run.sh".to_string(),
                TreeEntry {
                    mode: "100755".to_string(),
                    blob_oid: blob,
                },
            )],
        )];
        assert!(
            verify_restored_worktree(
                &cli,
                dir.path(),
                &restore_groups,
                &[],
                Duration::from_secs(10),
            )
            .is_err(),
            "mode 0644 must fail verification when expected mode is 100755"
        );
        let mut exec_perms = fs::metadata(&script_path).unwrap().permissions();
        exec_perms.set_mode(0o755);
        fs::set_permissions(&script_path, exec_perms).unwrap();
        verify_restored_worktree(
            &cli,
            dir.path(),
            &restore_groups,
            &[],
            Duration::from_secs(10),
        )
        .expect("mode 0755 should pass verification for expected mode 100755");
    }
}
