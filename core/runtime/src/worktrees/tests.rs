//! Unit tests for managed worktree porcelain parsing, ref-namespace collision fallback,
//! synchronous removal gating, junction-safe `.git`-last deletion + restore, and bucket allocation.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{
    fs, io,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use super::{
    branch_merge_proof::{
        BranchMergeProofCheck, BranchMergeProofOutcome, delete_proven_merged_branch,
        prove_branch_merged_for_deletion,
    },
    creation::{allocate_bucket_dir, append_capped_utf8_tail},
    git_ops::{
        PorcelainWorktree, parse_porcelain_v1_z_dirty, parse_worktree_list_porcelain_z,
        resolve_branch_name_against_existing, sanitize_repo_dir_name,
    },
    removal::fs_cleanup::{
        StagedWorktreeDeletion, WORKTREE_TRASH_DIR_PREFIX, remove_entry_no_follow,
        remove_trash_dir_and_empty_bucket, remove_worktree_directory_git_last,
        remove_worktree_directory_git_last_with, stage_worktree_for_deletion,
        stage_worktree_for_deletion_with, sweep_stale_worktree_trash_dirs_blocking,
    },
    removal_gate::WorktreeRemovalGate,
    types::WorktreeDirtySummary,
};
use crate::{RuntimeError, error::WorktreeError};

/// Test convenience chaining the split read-only merge proof and OID-reverified deletion helpers.
fn try_delete_merged_branch(
    cli: &crate::git::cli::GitCli,
    checkout_root: &std::path::Path,
    git_common_dir: &std::path::Path,
    branch: &str,
) -> BranchMergeProofOutcome {
    match prove_branch_merged_for_deletion(cli, checkout_root, git_common_dir, branch) {
        BranchMergeProofCheck::ProvenMerged { branch, head_oid } => {
            delete_proven_merged_branch(cli, checkout_root, git_common_dir, &branch, &head_oid)
        }
        BranchMergeProofCheck::Retained(reason) => BranchMergeProofOutcome::Retained(reason),
    }
}

/// Verifies `sanitize_repo_dir_name` blocks Windows reserved device names and NTFS characters.
#[test]
fn sanitize_repo_dir_name_blocks_windows_reserved_and_ntfs_chars() {
    assert_eq!(sanitize_repo_dir_name(std::path::Path::new("CON")), "repo");
    assert_eq!(sanitize_repo_dir_name(std::path::Path::new("NUL")), "repo");
    assert_eq!(
        sanitize_repo_dir_name(std::path::Path::new(".CON.txt")),
        "repo"
    );
    assert_eq!(
        sanitize_repo_dir_name(std::path::Path::new("repo*?:name")),
        "reponame"
    );
}

/// Verifies `git worktree list --porcelain -z` parsing preserves HEAD, branch, detached,
/// locked + reason (`pamu-create-*`), and prunable + reason entries across NUL boundaries.
#[test]
fn parses_worktree_list_porcelain_z_with_locks_and_prunable_entries() {
    let raw = concat!(
        "worktree /repo\0HEAD aaaaaaa\0branch refs/heads/main\0\0",
        "worktree /wt/12345678/repo\0HEAD bbbbbbb\0branch refs/heads/pamu/12345678\0locked pamu-create-op-1\0\0",
        "worktree /wt/deadbeef/repo\0HEAD ccccccc\0detached\0prunable gitdir file points to non-existent location\0\0",
        "worktree /bare\0bare\0\0",
    );
    let parsed = parse_worktree_list_porcelain_z(raw.as_bytes());
    assert_eq!(
        parsed,
        vec![
            PorcelainWorktree {
                path: PathBuf::from("/repo"),
                head_oid: Some("aaaaaaa".into()),
                branch: Some("main".into()),
                bare: false,
                detached: false,
                locked: false,
                lock_reason: None,
                prunable: false,
                prunable_reason: None,
            },
            PorcelainWorktree {
                path: PathBuf::from("/wt/12345678/repo"),
                head_oid: Some("bbbbbbb".into()),
                branch: Some("pamu/12345678".into()),
                bare: false,
                detached: false,
                locked: true,
                lock_reason: Some("pamu-create-op-1".into()),
                prunable: false,
                prunable_reason: None,
            },
            PorcelainWorktree {
                path: PathBuf::from("/wt/deadbeef/repo"),
                head_oid: Some("ccccccc".into()),
                branch: None,
                bare: false,
                detached: true,
                locked: false,
                lock_reason: None,
                prunable: true,
                prunable_reason: Some("gitdir file points to non-existent location".into()),
            },
            PorcelainWorktree {
                path: PathBuf::from("/bare"),
                head_oid: None,
                branch: None,
                bare: true,
                detached: false,
                locked: false,
                lock_reason: None,
                prunable: false,
                prunable_reason: None,
            },
        ]
    );
}

/// Verifies `git status --porcelain=v1 -z` counts staged, unstaged, dual-modified, renamed,
/// and untracked files while ignoring `!!` ignored entries.
#[test]
fn parses_porcelain_v1_z_dirty_counts_accurately() {
    let raw = b"M  staged.rs\0 M unstaged.rs\0MM both.rs\0R  new.rs\0old.rs\0?? untracked.txt\0!! ignored.log\0";
    let summary = parse_porcelain_v1_z_dirty(raw);
    assert_eq!(
        summary,
        WorktreeDirtySummary {
            staged_count: 3,   // staged.rs, both.rs, new.rs
            unstaged_count: 2, // unstaged.rs, both.rs
            untracked_count: 1,
            total_count: 5,
            is_dirty: true,
        }
    );

    let clean = parse_porcelain_v1_z_dirty(b"");
    assert_eq!(clean, WorktreeDirtySummary::default());
}

/// Verifies auto branch naming uses `pamu/<8-hex>`, flattens to `pamu-<8-hex>` on case-insensitive
/// parent ref `pamu` collision, skips child collisions, and rejects colliding custom branch names.
#[test]
fn resolves_ref_namespace_collisions_for_auto_and_custom_branch_names() {
    let normal = resolve_branch_name_against_existing(
        &["main".into(), "feat/login".into()],
        None,
        ["a1b2c3d4".into()],
    )
    .unwrap();
    assert_eq!(normal, "pamu/a1b2c3d4");

    // Existing `PAMU` branch blocks every `pamu/*` child ref -> flatten to `pamu-<8-hex>`.
    let flattened = resolve_branch_name_against_existing(
        &["main".into(), "PAMU".into()],
        None,
        ["a1b2c3d4".into()],
    )
    .unwrap();
    assert_eq!(flattened, "pamu-a1b2c3d4");

    // Existing child `pamu/11111111/nested` blocks `pamu/11111111` -> advance to next candidate.
    let skipped = resolve_branch_name_against_existing(
        &["pamu/11111111/nested".into()],
        None,
        ["11111111".into(), "22222222".into()],
    )
    .unwrap();
    assert_eq!(skipped, "pamu/22222222");

    // Custom branch colliding with parent or child namespace is rejected.
    let err_parent = resolve_branch_name_against_existing(
        &["feat".into()],
        Some("feat/sub"),
        std::iter::empty(),
    )
    .unwrap_err();
    assert!(matches!(
        err_parent,
        RuntimeError::Worktree(WorktreeError::BranchAlreadyExists)
    ));

    let err_child = resolve_branch_name_against_existing(
        &["feat/sub".into()],
        Some("feat"),
        std::iter::empty(),
    )
    .unwrap_err();
    assert!(matches!(
        err_child,
        RuntimeError::Worktree(WorktreeError::BranchAlreadyExists)
    ));
}

/// Verifies synchronous removal gate prevents double-acquire, blocks nested operations while leased,
/// and settles prior in-flight operations before returning from `settle()`.
#[tokio::test]
async fn removal_gate_blocks_new_operations_and_settles_inflight_entries() {
    let dir = tempfile::tempdir().unwrap();
    let wt_root = dir.path().join("wt");
    let nested = wt_root.join("packages").join("app");
    fs::create_dir_all(&nested).unwrap();

    let gate = Arc::new(WorktreeRemovalGate::default());
    // Operation enters BEFORE removal lease is acquired.
    let op_guard = gate.enter_operation(&nested).unwrap();

    // Remover acquires lease synchronously; second acquire on overlapping path returns None.
    let lease = gate
        .try_acquire(&wt_root)
        .expect("first lease must succeed");
    assert!(gate.try_acquire(&wt_root).is_none());
    assert!(gate.try_acquire(&nested).is_none());
    assert!(gate.is_removing(&nested));

    // Any new operation entering while lease is held fails immediately with `WorktreeError::Removing`.
    let blocked = gate.enter_operation(&nested);
    assert!(matches!(
        blocked,
        Err(RuntimeError::Worktree(WorktreeError::Removing))
    ));

    // `settle()` waits until `op_guard` drops.
    let settled_flag = Arc::new(AtomicBool::new(false));
    let gate_clone = Arc::clone(&gate);
    let wt_for_settle = wt_root.clone();
    let flag_clone = Arc::clone(&settled_flag);
    let settle_task = tokio::spawn(async move {
        gate_clone.settle(&wt_for_settle).await;
        flag_clone.store(true, Ordering::Release);
    });

    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!settled_flag.load(Ordering::Acquire));

    drop(op_guard);
    tokio::time::timeout(Duration::from_secs(2), settle_task)
        .await
        .expect("settle must complete once op_guard drops")
        .unwrap();
    assert!(settled_flag.load(Ordering::Acquire));

    drop(lease);
    assert!(!gate.is_removing(&nested));
    assert!(gate.enter_operation(&nested).is_ok());
}

/// Verifies `.git`-last removal restores `.git` when removing the outer directory fails partway,
/// allowing a subsequent retry to remove the directory cleanly.
#[test]
fn git_last_removal_restores_dot_git_on_partial_failure_and_allows_retry() {
    let dir = tempfile::tempdir().unwrap();
    let wt_root = dir.path().join("wt");
    fs::create_dir_all(wt_root.join("src")).unwrap();
    fs::write(wt_root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    let dot_git_content = b"gitdir: /repo/.git/worktrees/wt\n";
    fs::write(wt_root.join(".git"), dot_git_content).unwrap();

    // Simulate OS failure when removing the outer worktree directory after `.git` was unlinked.
    let err = remove_worktree_directory_git_last_with(&wt_root, |_| {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "busy handle",
        ))
    })
    .expect_err("injected rmdir failure must return error");
    assert!(matches!(
        err,
        RuntimeError::Worktree(WorktreeError::RemovalFailed(_))
    ));

    // `.git` MUST have been restored with its exact original contents so retry still finds the worktree.
    assert!(wt_root.join(".git").is_file());
    assert_eq!(fs::read(wt_root.join(".git")).unwrap(), dot_git_content);
    // Business files were removed before `.git`.
    assert!(!wt_root.join("src").exists());

    // Retrying without the failure removes the worktree directory completely.
    remove_worktree_directory_git_last(&wt_root).unwrap();
    assert!(!wt_root.exists());
}

/// Verifies `remove_entry_no_follow` unlinks directory junctions (Windows) / symlinks (Unix)
/// without deleting any file inside the link target directory.
#[test]
fn remove_entry_no_follow_preserves_junction_or_symlink_target_contents() {
    let dir = tempfile::tempdir().unwrap();
    let target_dir = dir.path().join("shared_deps");
    fs::create_dir_all(&target_dir).unwrap();
    let sentinel = target_dir.join("keep.txt");
    fs::write(&sentinel, "must survive").unwrap();

    let wt_dir = dir.path().join("wt");
    fs::create_dir_all(&wt_dir).unwrap();
    let link_path = wt_dir.join("node_modules");

    #[cfg(windows)]
    {
        pamu_platform::process::create_windows_junction(&link_path, &target_dir)
            .expect("create NTFS junction");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&target_dir, &link_path).expect("create symlink");
    }

    assert!(link_path.join("keep.txt").is_file());
    remove_entry_no_follow(&wt_dir).unwrap();

    assert!(!wt_dir.exists());
    assert!(target_dir.is_dir());
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "must survive");
}

/// Verifies atomic `<8-hex>` bucket allocation creates unique 8-char hex directories and UTF-8 tail capping never splits codepoints.
#[test]
fn allocates_unique_8_hex_buckets_and_caps_utf8_output_tail() {
    let dir = tempfile::tempdir().unwrap();
    let (bucket_a, name_a) = allocate_bucket_dir(dir.path()).unwrap();
    let (bucket_b, name_b) = allocate_bucket_dir(dir.path()).unwrap();
    assert_eq!(name_a.len(), 8);
    assert!(
        name_a
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    );
    assert_ne!(bucket_a, bucket_b);
    assert_ne!(name_a, name_b);
    assert!(bucket_a.is_dir());
    assert!(bucket_b.is_dir());

    let mut out = String::new();
    append_capped_utf8_tail(&mut out, "你好世界abcdef", 10);
    assert!(out.len() <= 10);
    assert!(out.ends_with("abcdef"));
}

/// Verifies `.worktreeinclude` copying excludes `.git`/case-variant metadata segments and refuses
/// copying through symlinks or NTFS junctions (including nested directories).
#[test]
fn worktreeinclude_skips_git_metadata_and_symlink_or_junction_targets() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src_repo");
    let dst = dir.path().join("dst_wt");
    let ext = dir.path().join("external");
    fs::create_dir_all(src.join("nested").join(".git")).unwrap();
    fs::create_dir_all(&dst).unwrap();
    fs::create_dir_all(&ext).unwrap();

    fs::write(src.join(".worktreeinclude"), "**/*\n").unwrap();
    fs::write(src.join(".env.local"), "OK=1\n").unwrap();
    fs::write(src.join("nested").join(".git").join("config"), "secret\n").unwrap();
    fs::write(ext.join("outside.env"), "OUTSIDE=1\n").unwrap();

    // Link inside destination directory pointing outside must never be written through.
    let dst_link = dst.join("linked_dir");
    #[cfg(windows)]
    {
        pamu_platform::process::create_windows_junction(&dst_link, &ext)
            .expect("create destination junction");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&ext, &dst_link).expect("create destination symlink");
    }
    fs::create_dir_all(src.join("linked_dir")).unwrap();
    fs::write(src.join("linked_dir").join("pwn.env"), "PWN=1\n").unwrap();

    let copied = super::bootstrap::copy_worktree_included_files_summary(&src, &dst).copied_files;
    assert!(copied.contains(&".env.local".to_string()));
    assert!(dst.join(".env.local").is_file());
    assert!(!dst.join("nested").join(".git").join("config").exists());
    assert!(
        !ext.join("pwn.env").exists(),
        "copy must not traverse destination junction/symlink"
    );
}

/// Verifies `try_delete_merged_branch` refuses deleting an unmerged branch even when pushed to an
/// upstream tracking ref, refuses deleting checked-out HEAD, and deletes a truly merged branch.
#[test]
fn try_delete_merged_branch_requires_merge_into_base_not_upstream_only() {
    let root = tempfile::tempdir().unwrap();
    let bare = root.path().join("remote.git");
    let repo = root.path().join("repo");
    fs::create_dir_all(&bare).unwrap();
    fs::create_dir_all(&repo).unwrap();

    let git = |cwd: &std::path::Path, args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .expect("git must succeed");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    git(&bare, &["init", "--bare"]);
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
    fs::write(repo.join("a.txt"), "base\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-m", "init"]);
    git(&repo, &["push", "-u", "origin", "main"]);

    // Create an unmerged branch pushed to origin (where `git branch -d` would have deleted it!).
    git(&repo, &["checkout", "-b", "feat/unmerged"]);
    fs::write(repo.join("u.txt"), "unmerged\n").unwrap();
    git(&repo, &["add", "u.txt"]);
    git(&repo, &["commit", "-m", "unmerged work"]);
    git(&repo, &["push", "-u", "origin", "feat/unmerged"]);

    // Create a branch merged into main.
    git(&repo, &["checkout", "main"]);
    git(&repo, &["checkout", "-b", "feat/merged"]);
    git(&repo, &["checkout", "main"]);

    let cli = crate::git::cli::GitCli::new(crate::GitBinaryPolicy::default());
    let git_common_dir = repo.join(".git");

    assert!(
        matches!(
            try_delete_merged_branch(&cli, &repo, &git_common_dir, "main"),
            BranchMergeProofOutcome::Retained(
                super::types::WorktreeBranchRetentionReason::CheckedOutElsewhere
            )
        ),
        "must not delete checked-out HEAD"
    );
    assert!(
        matches!(
            try_delete_merged_branch(&cli, &repo, &git_common_dir, "feat/unmerged"),
            BranchMergeProofOutcome::Retained(
                super::types::WorktreeBranchRetentionReason::UnmergedCommits
            )
        ),
        "must not delete branch unmerged into main even when pushed to upstream"
    );
    assert!(
        matches!(
            try_delete_merged_branch(&cli, &repo, &git_common_dir, "feat/merged"),
            BranchMergeProofOutcome::Deleted(ref name) if name == "feat/merged"
        ),
        "must delete branch whose tip is an ancestor of base ref"
    );
}

/// Verifies `WorktreeRemovalGate::settle` waits only on matching worktree keys without blocking
/// on operations happening under unrelated worktree paths.
#[tokio::test]
async fn removal_gate_settles_per_worktree_without_cross_worktree_blocking() {
    let dir = tempfile::tempdir().unwrap();
    let wt_a = dir.path().join("wt-a");
    let wt_b = dir.path().join("wt-b");
    fs::create_dir_all(&wt_a).unwrap();
    fs::create_dir_all(&wt_b).unwrap();

    let gate = Arc::new(WorktreeRemovalGate::default());
    let _busy_b = gate.enter_operation(&wt_b);

    // Settling `wt_a` completes immediately while `wt_b` stays busy.
    tokio::time::timeout(Duration::from_millis(150), gate.settle(&wt_a))
        .await
        .expect("wt_a settle must not block on unrelated wt_b guard");

    let busy_a = gate.enter_operation(&wt_a);
    let gate_clone = Arc::clone(&gate);
    let wt_a_clone = wt_a.clone();
    let waiter = tokio::spawn(async move {
        gate_clone.settle(&wt_a_clone).await;
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!waiter.is_finished());

    drop(busy_a);
    tokio::time::timeout(Duration::from_millis(500), waiter)
        .await
        .expect("wt_a settle must wake once matching guard drops")
        .unwrap();
}

/// Verifies `.worktreeinclude` expands trailing-slash directory rules (`secrets/`) and cleans up
/// any partial output when an entry exceeds `MAX_WORKTREE_INCLUDE_BYTES`.
#[test]
fn worktreeinclude_expands_trailing_slash_rules_and_skips_over_budget_files() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    let dst = dir.path().join("dst");
    fs::create_dir_all(src.join("secrets")).unwrap();
    fs::create_dir_all(&dst).unwrap();

    fs::write(src.join(".worktreeinclude"), "secrets/\nbig.bin\n").unwrap();
    fs::write(src.join("secrets").join("dev.env"), "TOKEN=dev\n").unwrap();
    let big = fs::File::create(src.join("big.bin")).unwrap();
    big.set_len(super::bootstrap::MAX_WORKTREE_INCLUDE_BYTES + 1)
        .unwrap();

    let copied = super::bootstrap::copy_worktree_included_files_summary(&src, &dst).copied_files;
    assert!(copied.contains(&"secrets/dev.env".to_string()));
    assert!(!copied.contains(&"big.bin".to_string()));
    assert!(dst.join("secrets").join("dev.env").is_file());
    assert!(
        !dst.join("big.bin").exists(),
        "over-budget .worktreeinclude file must leave no partial destination artifact"
    );
}

/// Verifies `RuntimeServices` shares a single `Arc<GitCli>` across Git, Worktree, and Checkpoint
/// services, coordinates `GitService` repo write locks and `WorktreeRemovalGate` bidirectionally,
/// and tears down active Git/WorkspaceFiles watchers before removing a managed worktree.
#[tokio::test]
async fn shared_git_cli_repo_write_lock_gate_and_pre_removal_watcher_stop() {
    use std::{path::Path, process::Command, time::Duration};

    use crate::{
        RuntimeBuilder, RuntimeError,
        error::WorktreeError,
        workspace::{ExecutionRoot, StaticManagedWorktreeRoots},
        worktrees::{
            CreateManagedWorktreeRequest, RemoveManagedWorktreeRequest, RemoveManagedWorktreeStatus,
        },
    };

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("managed-wt");
    let db_path = tmp.path().join("agent.sqlite3");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&wt_root).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed");
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@pamu.local"]);
    run_git(&["config", "user.name", "Pamu Test"]);
    fs::write(repo.join("README.md"), "# test\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "initial"]);

    let services = RuntimeBuilder::new(&db_path, [])
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
        .build_services()
        .unwrap();

    // 1. Single shared `Arc<GitCli>` and `Arc<GitLockCoordinator>` across sibling services.
    assert!(Arc::ptr_eq(
        &services.git.inner.cli,
        &services.worktrees.inner.cli
    ));
    assert!(Arc::ptr_eq(
        &services.git.inner.cli,
        &services.checkpoints.inner.cli
    ));
    assert!(Arc::ptr_eq(
        &services.git.inner.locks,
        &services.worktrees.inner.git_locks
    ));

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/race-hardening".into()),
        })
        .await
        .unwrap();
    let wt_path = created.worktree.path.clone();
    let exec_root = ExecutionRoot::new(ws.id, Some(wt_path.clone()));

    // 2. Active `GitService` repo write lock keeps `WorktreeRemovalGate::settle` waiting until
    //    released, while an active removal lease rejects new `acquire_repo_write_lock` calls.
    let (_resolved, removal_guard, repo_guard) = services
        .git
        .acquire_repo_write_lock(exec_root.clone())
        .await
        .unwrap();
    let removal_lease = services
        .worktrees
        .inner
        .removal_gate
        .try_acquire(Path::new(&wt_path))
        .expect("removal lease should be free");
    let gate_for_settle = Arc::clone(&services.worktrees.inner.removal_gate);
    let wt_path_for_settle = wt_path.clone();
    let mut settle_task = tokio::spawn(async move {
        gate_for_settle.settle(Path::new(&wt_path_for_settle)).await;
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(80), &mut settle_task)
            .await
            .is_err(),
        "settle must wait while GitService holds the removal operation guard"
    );
    let Err(err) = services
        .git
        .acquire_repo_write_lock(exec_root.clone())
        .await
    else {
        panic!("Git write lock must fail while worktree is removing");
    };
    assert!(matches!(
        err,
        RuntimeError::Worktree(WorktreeError::Removing)
    ));
    drop(repo_guard);
    drop(removal_guard);
    tokio::time::timeout(Duration::from_secs(2), settle_task)
        .await
        .expect("settle should finish once Git write lock guards drop")
        .unwrap();
    drop(removal_lease);

    // 3. Active Git + WorkspaceFiles watchers on the worktree must be stopped prior to deletion
    //    so removal succeeds cleanly even on Windows.
    services
        .git
        .watch_execution_root(Some(exec_root.clone()))
        .await
        .unwrap();
    services
        .workspace_files
        .watch_execution_root_directories(Some(exec_root), vec![String::new()])
        .await
        .unwrap();

    let removed = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_path.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(removed.status, RemoveManagedWorktreeStatus::Removed);
    assert!(!Path::new(&wt_path).exists());

    services.runtime.shutdown().await;
}

/// Verifies `finish_stream_tasks` aborts hung stdout/stderr readers within the default drain
/// timeout and still preserves partial output captured before the hang.
#[tokio::test(start_paused = true)]
async fn finish_stream_tasks_aborts_hung_pipe_readers_within_drain_timeout() {
    use std::time::Duration;
    use tokio::sync::mpsc;
    use tokio_util::task::AbortOnDropHandle;

    let (tx, mut rx) = mpsc::channel::<String>(4);
    let tx_hung = tx.clone();
    let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
        let _ = tx_hung.send("partial worktree output\n".to_string()).await;
        std::future::pending::<()>().await;
    }));
    drop(tx);

    let stream_task = AbortOnDropHandle::new(tokio::spawn(async move {
        let mut out = String::new();
        while let Some(chunk) = rx.recv().await {
            out.push_str(&chunk);
        }
        out
    }));

    tokio::time::sleep(Duration::from_millis(20)).await;
    let started = tokio::time::Instant::now();
    let collected =
        crate::worktrees::creation::finish_stream_tasks(Some(stdout_task), None, stream_task).await;
    let elapsed = started.elapsed();
    let drain_bound = pamu_platform::process::DEFAULT_PIPE_DRAIN_TIMEOUT;
    assert!(
        elapsed >= drain_bound && elapsed <= drain_bound + Duration::from_millis(50),
        "expected bounded drain near {drain_bound:?}, got {elapsed:?}"
    );
    assert!(
        collected.contains("partial worktree output"),
        "expected captured prefix before hang, got: {collected:?}"
    );
}

/// Counts loose object files under `<git_dir>/objects` (excluding `info`/`pack`) to verify isolation.
fn collect_loose_object_files(git_dir: &std::path::Path) -> std::collections::BTreeSet<String> {
    let mut files = std::collections::BTreeSet::new();
    let objects = git_dir.join("objects");
    let Ok(entries) = fs::read_dir(objects) else {
        return files;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.len() != 2 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if let Ok(sub) = fs::read_dir(entry.path()) {
            for obj in sub.flatten() {
                files.insert(format!("{name}/{}", obj.file_name().to_string_lossy()));
            }
        }
    }
    files
}

/// Verifies 3-stage pure-Git merged-branch proof: cherry-picked equivalence, squash-merge
/// equivalence with zero `.git/objects` pollution, unmerged retention, and checked-out-elsewhere retention.
#[test]
fn branch_merge_proof_handles_cherry_squash_isolation_and_checked_out_elsewhere() {
    use std::process::Command;

    use super::types::WorktreeBranchRetentionReason;

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let linked = tmp.path().join("linked-wt");
    fs::create_dir_all(&repo).unwrap();
    let git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .expect("git must run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    git(&repo, &["add", "base.txt"]);
    git(&repo, &["commit", "-m", "init"]);

    // 1. Cherry-picked branch (Stage 2: `git cherry`).
    git(&repo, &["checkout", "-b", "feat/cherry"]);
    fs::write(repo.join("cherry.txt"), "cherry\n").unwrap();
    git(&repo, &["add", "cherry.txt"]);
    git(&repo, &["commit", "-m", "cherry commit"]);
    let cherry_sha = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["checkout", "main"]);
    git(&repo, &["cherry-pick", &cherry_sha]);

    // 2. Squash-merged branch with multiple commits + unrelated commit on `main` (Stage 3: `merge-tree`).
    git(&repo, &["checkout", "-b", "feat/squash"]);
    fs::write(repo.join("s1.txt"), "one\n").unwrap();
    git(&repo, &["add", "s1.txt"]);
    git(&repo, &["commit", "-m", "s1"]);
    fs::write(repo.join("s2.txt"), "two\n").unwrap();
    git(&repo, &["add", "s2.txt"]);
    git(&repo, &["commit", "-m", "s2"]);
    git(&repo, &["checkout", "main"]);
    git(&repo, &["merge", "--squash", "feat/squash"]);
    git(&repo, &["commit", "-m", "squash feat"]);
    fs::write(repo.join("after.txt"), "later\n").unwrap();
    git(&repo, &["add", "after.txt"]);
    git(&repo, &["commit", "-m", "later on main"]);

    // 3. Unmerged branch.
    git(&repo, &["checkout", "-b", "feat/unmerged"]);
    fs::write(repo.join("wip.txt"), "wip\n").unwrap();
    git(&repo, &["add", "wip.txt"]);
    git(&repo, &["commit", "-m", "wip"]);
    git(&repo, &["checkout", "main"]);

    // 4. Branch checked out in another linked worktree.
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "feat/in-use",
            linked.to_str().unwrap(),
            "main",
        ],
    );

    let cli = crate::git::cli::GitCli::new(crate::GitBinaryPolicy::default());
    let common_dir = repo.join(".git");

    assert!(matches!(
        try_delete_merged_branch(&cli, &repo, &common_dir, "feat/cherry"),
        BranchMergeProofOutcome::Deleted(ref name) if name == "feat/cherry"
    ));

    let objects_before = collect_loose_object_files(&common_dir);
    assert!(matches!(
        try_delete_merged_branch(&cli, &repo, &common_dir, "feat/squash"),
        BranchMergeProofOutcome::Deleted(ref name) if name == "feat/squash"
    ));
    let objects_after = collect_loose_object_files(&common_dir);
    assert_eq!(
        objects_before, objects_after,
        "isolated merge-tree proof must not write objects into <git_common_dir>/objects"
    );

    assert!(matches!(
        try_delete_merged_branch(&cli, &repo, &common_dir, "feat/unmerged"),
        BranchMergeProofOutcome::Retained(WorktreeBranchRetentionReason::UnmergedCommits)
    ));
    assert!(matches!(
        try_delete_merged_branch(&cli, &repo, &common_dir, "feat/in-use"),
        BranchMergeProofOutcome::Retained(WorktreeBranchRetentionReason::CheckedOutElsewhere)
    ));
}

/// Verifies `.worktreeinclude` reports exact skip counts and file-limit / byte-limit truncation flags.
#[test]
fn worktreeinclude_reports_file_and_byte_truncation_and_skipped_counts() {
    let dir = tempfile::tempdir().unwrap();
    let src_files = dir.path().join("src-files");
    let dst_files = dir.path().join("dst-files");
    fs::create_dir_all(&src_files).unwrap();
    fs::create_dir_all(&dst_files).unwrap();
    fs::write(src_files.join(".worktreeinclude"), "*.env\n").unwrap();
    let total_files = super::bootstrap::MAX_WORKTREE_INCLUDE_FILES + 2;
    for idx in 0..total_files {
        fs::write(src_files.join(format!("f{idx:03}.env")), "K=1\n").unwrap();
    }
    let file_report =
        super::bootstrap::copy_worktree_included_files_summary(&src_files, &dst_files);
    assert_eq!(
        file_report.copied_files.len(),
        super::bootstrap::MAX_WORKTREE_INCLUDE_FILES
    );
    assert!(file_report.truncated_by_file_limit);
    assert!(!file_report.truncated_by_byte_limit);
    assert!(file_report.skipped_count >= 1);

    let src_bytes = dir.path().join("src-bytes");
    let dst_bytes = dir.path().join("dst-bytes");
    fs::create_dir_all(&src_bytes).unwrap();
    fs::create_dir_all(&dst_bytes).unwrap();
    fs::write(src_bytes.join(".worktreeinclude"), "*.bin\n").unwrap();
    let big = fs::File::create(src_bytes.join("oversized.bin")).unwrap();
    big.set_len(super::bootstrap::MAX_WORKTREE_INCLUDE_BYTES + 1)
        .unwrap();
    let byte_report =
        super::bootstrap::copy_worktree_included_files_summary(&src_bytes, &dst_bytes);
    assert!(byte_report.copied_files.is_empty());
    assert!(byte_report.truncated_by_byte_limit);
    assert!(!byte_report.truncated_by_file_limit);
    assert_eq!(byte_report.skipped_count, 1);
}

/// Verifies `.pamu/worktree-setup.json` surfaces structured diagnostics for every invalid case
/// and normalizes multiline commands cleanly.
#[test]
fn discover_worktree_setup_hook_reports_structured_diagnostics_and_allows_multiline() {
    use super::{
        bootstrap::{MAX_WORKTREE_SETUP_COMMAND_CHARS, discover_worktree_setup_hook_detailed},
        types::WorktreeSetupDiagnosticCode,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("wt");
    let pamu = root.join(".pamu");
    fs::create_dir_all(&pamu).unwrap();
    let config = pamu.join("worktree-setup.json");

    // Missing file -> (None, None).
    assert_eq!(discover_worktree_setup_hook_detailed(&root), (None, None));

    // InvalidJson
    fs::write(&config, "{not json").unwrap();
    assert_eq!(
        discover_worktree_setup_hook_detailed(&root)
            .1
            .map(|d| d.code),
        Some(WorktreeSetupDiagnosticCode::InvalidJson)
    );

    // EmptyCommand
    fs::write(&config, r#"{"setupCommand":"   \n\t  "}"#).unwrap();
    assert_eq!(
        discover_worktree_setup_hook_detailed(&root)
            .1
            .map(|d| d.code),
        Some(WorktreeSetupDiagnosticCode::EmptyCommand)
    );

    // CommandTooLong
    let long = "x".repeat(MAX_WORKTREE_SETUP_COMMAND_CHARS + 1);
    fs::write(
        &config,
        serde_json::json!({ "setupCommand": long }).to_string(),
    )
    .unwrap();
    assert_eq!(
        discover_worktree_setup_hook_detailed(&root)
            .1
            .map(|d| d.code),
        Some(WorktreeSetupDiagnosticCode::CommandTooLong)
    );

    // Command at exact cap accepted
    let at_cap_cmd = "x".repeat(MAX_WORKTREE_SETUP_COMMAND_CHARS);
    fs::write(
        &config,
        serde_json::json!({ "setupCommand": at_cap_cmd }).to_string(),
    )
    .unwrap();
    let (cap_hook, cap_diag) = discover_worktree_setup_hook_detailed(&root);
    assert!(cap_diag.is_none());
    assert_eq!(
        cap_hook.expect("at-cap command must succeed").command.len(),
        MAX_WORKTREE_SETUP_COMMAND_CHARS
    );

    // ConfigTooLarge (at cap 16 KiB accepted, over cap 16 KiB + 1 rejected)
    let prefix = r#"{"setupCommand":"ok","pad":""#;
    let suffix = r#""}"#;
    let max_bytes = 16 * 1024;
    let pad_at_cap = "p".repeat(max_bytes - prefix.len() - suffix.len());
    fs::write(&config, format!("{prefix}{pad_at_cap}{suffix}")).unwrap();
    let (cfg_ok, cfg_ok_diag) = discover_worktree_setup_hook_detailed(&root);
    assert!(cfg_ok_diag.is_none());
    assert_eq!(cfg_ok.expect("at-cap config must succeed").command, "ok");

    fs::write(&config, format!("{prefix}{pad_at_cap}x{suffix}")).unwrap();
    assert_eq!(
        discover_worktree_setup_hook_detailed(&root)
            .1
            .map(|d| d.code),
        Some(WorktreeSetupDiagnosticCode::ConfigTooLarge)
    );

    // InvalidControlChars (BEL \x07)
    fs::write(
        &config,
        serde_json::json!({ "setupCommand": "echo hi\u{0007}" }).to_string(),
    )
    .unwrap();
    assert_eq!(
        discover_worktree_setup_hook_detailed(&root)
            .1
            .map(|d| d.code),
        Some(WorktreeSetupDiagnosticCode::InvalidControlChars)
    );

    // Multiline script normalized from CRLF to LF and accepted.
    fs::write(
        &config,
        serde_json::json!({ "setupCommand": "echo line1\r\n\techo line2\r\n" }).to_string(),
    )
    .unwrap();
    let (hook, diag) = discover_worktree_setup_hook_detailed(&root);
    assert!(diag.is_none());
    assert_eq!(
        hook.expect("multiline setup command must be accepted")
            .command,
        "echo line1\n\techo line2"
    );

    // SymlinkRejected
    let ext = dir.path().join("outside.json");
    fs::write(&ext, r#"{"setupCommand":"echo ok"}"#).unwrap();
    fs::remove_file(&config).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&ext, &config).unwrap();
    #[cfg(windows)]
    {
        let _ = std::os::windows::fs::symlink_file(&ext, &config);
    }
    if fs::symlink_metadata(&config).is_ok() {
        assert_eq!(
            discover_worktree_setup_hook_detailed(&root)
                .1
                .map(|d| d.code),
            Some(WorktreeSetupDiagnosticCode::SymlinkRejected)
        );
    }
}

/// Verifies `write_temp_setup_script` emits shell-specific launch commands, Unix `0600` mode,
/// PowerShell exit-code trailer, and deletes temp scripts when dropped.
#[test]
fn write_temp_setup_script_builds_shell_specific_launch_and_cleans_up() {
    use super::setup_runner::write_temp_setup_script;

    let ps = write_temp_setup_script("pwsh.exe", "Write-Output ok").unwrap();
    let ps_path = ps.temp_script.as_ref().unwrap().to_path_buf();
    assert!(ps_path.extension().and_then(|e| e.to_str()) == Some("ps1"));
    assert!(ps.args.contains(&"-File".to_string()));
    let ps_body = fs::read_to_string(&ps_path).unwrap();
    assert!(ps_body.contains("$LASTEXITCODE"));
    drop(ps);
    assert!(!ps_path.exists());

    let cmd = write_temp_setup_script("cmd.exe", "echo hi\necho bye").unwrap();
    let cmd_path = cmd.temp_script.as_ref().unwrap().to_path_buf();
    assert!(cmd_path.extension().and_then(|e| e.to_str()) == Some("cmd"));
    assert_eq!(&cmd.args[..2], &["/d".to_string(), "/c".to_string()]);
    let cmd_body = fs::read_to_string(&cmd_path).unwrap();
    assert!(cmd_body.starts_with("@echo off\r\n"));
    drop(cmd);
    assert!(!cmd_path.exists());

    let sh = write_temp_setup_script("/bin/bash", "echo hi\necho bye").unwrap();
    let sh_path = sh.temp_script.as_ref().unwrap().to_path_buf();
    assert!(sh_path.extension().and_then(|e| e.to_str()) == Some("sh"));
    assert_eq!(sh.args.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&sh_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    drop(sh);
    assert!(!sh_path.exists());
}

/// Verifies `derive_repo_dir_name` never panics on non-ASCII UTF-8 leaf names and strips `.git`
/// suffixes on ASCII byte boundaries cleanly.
#[test]
fn derive_repo_dir_name_handles_non_ascii_leaf_names_without_panicking() {
    use std::path::Path;

    use super::git_ops::derive_repo_dir_name;

    assert_eq!(
        derive_repo_dir_name(Path::new("/repos/测试"), Path::new("/repos/测试")),
        "测试"
    );
    assert_eq!(
        derive_repo_dir_name(
            Path::new("/repos/我的子模块"),
            Path::new("/repos/.git/modules/我的子模块")
        ),
        "我的子模块"
    );
    assert_eq!(
        derive_repo_dir_name(
            Path::new("/repos/我的仓库.git"),
            Path::new("/repos/我的仓库.git")
        ),
        "我的仓库"
    );
}

/// Verifies fast submodule detection checks `<admin_dir>/modules` and safe `.gitmodules`-declared
/// paths without spawning `git ls-files`, rejects path traversal entries, and strict removal
/// detection still catches bare `160000` gitlinks without `.gitmodules`.
#[test]
fn detect_initialized_submodules_fast_and_strict_modes() {
    use std::path::Path;
    use std::process::Command;

    use crate::git::cli::{GitBinaryPolicy, GitCli};

    use super::git_ops::{detect_initialized_submodules, detect_initialized_submodules_strict};

    let tmp = tempfile::tempdir().unwrap();
    let wt_root = tmp.path().join("wt");
    let admin_dir = tmp.path().join("admin");
    let outside_dir = tmp.path().join("outside");
    fs::create_dir_all(&wt_root).unwrap();
    fs::create_dir_all(&admin_dir).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join(".git"), "gitdir: /nowhere\n").unwrap();

    let cli = GitCli::new(GitBinaryPolicy::Auto);
    // 1. Neither admin_dir/modules nor .gitmodules exists.
    assert!(!detect_initialized_submodules(&cli, &wt_root, &admin_dir));

    // 2. `.gitmodules` declares uninitialized submodules and a traversal path pointing outside.
    fs::write(
        wt_root.join(".gitmodules"),
        "[submodule \"escape\"]\n\tpath = ../outside\n\turl = https://example.com/escape.git\n\
         [submodule \"libs/alpha\"]\n\tpath = libs/alpha # inline comment\n\turl = https://example.com/a.git\n\
         [submodule \"vendor/with space\"]\n\tpath = \"vendor/with space\"\n\turl = https://example.com/b.git\n",
    )
    .unwrap();
    assert!(!detect_initialized_submodules(&cli, &wt_root, &admin_dir));

    // 3. Initializing a quoted submodule checkout makes fast detection return true.
    let quoted_sub = wt_root.join("vendor/with space");
    fs::create_dir_all(&quoted_sub).unwrap();
    fs::write(quoted_sub.join(".git"), "gitdir: ../../.git/modules/b\n").unwrap();
    assert!(detect_initialized_submodules(&cli, &wt_root, &admin_dir));

    // 4. Removing `.gitmodules` returns false unless `<admin_dir>/modules` exists.
    fs::remove_file(wt_root.join(".gitmodules")).unwrap();
    assert!(!detect_initialized_submodules(&cli, &wt_root, &admin_dir));
    fs::create_dir_all(admin_dir.join("modules")).unwrap();
    assert!(detect_initialized_submodules(&cli, &wt_root, &admin_dir));

    // 5. Strict mode catches a bare `160000` gitlink in the Git index even without `.gitmodules`.
    let bare_repo = tmp.path().join("bare-gitlink-repo");
    let nested_repo = bare_repo.join("nested");
    let run_git = |cwd: &Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    fs::create_dir_all(&bare_repo).unwrap();
    run_git(&bare_repo, &["init", "-b", "main"]);
    run_git(&bare_repo, &["config", "user.name", "Test"]);
    run_git(&bare_repo, &["config", "user.email", "test@example.com"]);
    fs::create_dir_all(&nested_repo).unwrap();
    run_git(&nested_repo, &["init", "-b", "main"]);
    run_git(&nested_repo, &["config", "user.name", "Test"]);
    run_git(&nested_repo, &["config", "user.email", "test@example.com"]);
    fs::write(nested_repo.join("README.md"), "nested\n").unwrap();
    run_git(&nested_repo, &["add", "."]);
    run_git(&nested_repo, &["commit", "-q", "-m", "nested init"]);
    let nested_oid = String::from_utf8(
        Command::new("git")
            .current_dir(&nested_repo)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let cacheinfo = format!("160000,{},nested", nested_oid.trim());
    run_git(
        &bare_repo,
        &["update-index", "--add", "--cacheinfo", &cacheinfo],
    );

    let bare_admin = tmp.path().join("bare-admin");
    fs::create_dir_all(&bare_admin).unwrap();
    assert!(!detect_initialized_submodules(
        &cli,
        &bare_repo,
        &bare_admin
    ));
    assert!(
        detect_initialized_submodules_strict(&cli, &bare_repo, &bare_admin)
            .expect("strict submodule detection should succeed on test repo")
    );
}

/// Verifies `detect_initialized_submodules` fails closed when `.gitmodules` exists
/// and invoking `git config` fails because Git execution is disabled.
#[test]
fn detect_initialized_submodules_fails_closed_when_git_config_fails() {
    use crate::git::cli::{GitBinaryPolicy, GitCli};

    use super::git_ops::detect_initialized_submodules;

    let tmp = tempfile::tempdir().unwrap();
    let wt_root = tmp.path().join("wt");
    let admin_dir = tmp.path().join("admin");
    fs::create_dir_all(&wt_root).unwrap();
    fs::create_dir_all(&admin_dir).unwrap();
    fs::write(
        wt_root.join(".gitmodules"),
        "[submodule \"libs/alpha\"]\n\tpath = libs/alpha\n\turl = https://example.com/a.git\n",
    )
    .unwrap();

    let disabled_cli = GitCli::new(GitBinaryPolicy::Disabled);
    assert!(detect_initialized_submodules(
        &disabled_cli,
        &wt_root,
        &admin_dir
    ));
}

/// Verifies `detect_initialized_submodules` passes `--no-includes` so `.gitmodules`
/// `[include]` directives cannot pull submodule paths from arbitrary local files.
#[test]
fn round7_detect_initialized_submodules_ignores_gitmodules_includes() {
    use crate::git::cli::{GitBinaryPolicy, GitCli};

    use super::git_ops::detect_initialized_submodules;

    let tmp = tempfile::tempdir().unwrap();
    let wt_root = tmp.path().join("wt");
    let admin_dir = tmp.path().join("admin");
    let sub_dir = wt_root.join("vendor/included");
    fs::create_dir_all(&sub_dir).unwrap();
    fs::create_dir_all(&admin_dir).unwrap();
    fs::write(sub_dir.join(".git"), "gitdir: ../.git/modules/included\n").unwrap();
    let included = tmp.path().join("extra.gitconfig");
    fs::write(
        &included,
        "[submodule \"vendor/included\"]\n\tpath = vendor/included\n\turl = https://example.com/x.git\n",
    )
    .unwrap();
    fs::write(
        wt_root.join(".gitmodules"),
        format!(
            "[include]\n\tpath = {}\n",
            included.to_string_lossy().replace('\\', "/")
        ),
    )
    .unwrap();

    let cli = GitCli::new(GitBinaryPolicy::Auto);
    assert!(!detect_initialized_submodules(&cli, &wt_root, &admin_dir));
}

/// Verifies `parse_merge_tree_conflict_files` extracts deduplicated NUL-delimited conflict paths
/// before the empty terminator while skipping the leading tree OID and trailing messages.
#[test]
fn parses_merge_tree_conflict_files_from_nul_output() {
    use super::merge_back::preflight::parse_merge_tree_conflict_files;

    let raw = b"0123456789abcdef0123456789abcdef01234567\0src/app.rs\0README.md\0src/app.rs\0\0CONFLICT (content): Merge conflict in src/app.rs\0";
    assert_eq!(
        parse_merge_tree_conflict_files(raw),
        vec!["src/app.rs".to_string(), "README.md".to_string()]
    );
}

/// Verifies PR/MR branch collision resolution preserves clean head names, allocates
/// `pamu/pr-<num>-<hex>` / `pamu/mr-<num>-<hex>` on exact, case-insensitive, or ref-namespace
/// collisions, and flattens to `pamu-{pr|mr}-<num>-<hex>` when `refs/heads/pamu` exists.
#[test]
fn resolves_pr_checkout_branch_with_collision_safety_and_pamu_ref_flattening() {
    use super::pr_checkout::resolve_pr_branch_name_against_existing;
    use crate::git_delivery::PullRequestForgeKind;

    let existing = vec!["main".to_string(), "feat/base".to_string()];

    // Clean PR head branch is preserved verbatim.
    let (clean, renamed) = resolve_pr_branch_name_against_existing(
        &existing,
        PullRequestForgeKind::GitHub,
        42,
        Some("feat/new-pr"),
        vec!["deadbeef".to_string()],
    )
    .unwrap();
    assert_eq!(clean, "feat/new-pr");
    assert!(!renamed);

    // Fork PR whose head branch is `main` collides -> allocates `pamu/pr-42-<hex>`.
    let (gh_collided, renamed) = resolve_pr_branch_name_against_existing(
        &existing,
        PullRequestForgeKind::GitHub,
        42,
        Some("main"),
        vec!["deadbeef".to_string()],
    )
    .unwrap();
    assert_eq!(gh_collided, "pamu/pr-42-deadbeef");
    assert!(renamed);

    // Case-insensitive collision on GitLab MR allocates `pamu/mr-45-<hex>`.
    let (gl_collided, renamed) = resolve_pr_branch_name_against_existing(
        &existing,
        PullRequestForgeKind::GitLab,
        45,
        Some("MAIN"),
        vec!["cafebabe".to_string()],
    )
    .unwrap();
    assert_eq!(gl_collided, "pamu/mr-45-cafebabe");
    assert!(renamed);

    // Ref-namespace parent/child collision (`feat` vs existing `feat/base`) triggers safe rename.
    let (ns_collided, renamed) = resolve_pr_branch_name_against_existing(
        &existing,
        PullRequestForgeKind::GitHub,
        99,
        Some("feat"),
        vec!["11223344".to_string()],
    )
    .unwrap();
    assert_eq!(ns_collided, "pamu/pr-99-11223344");
    assert!(renamed);

    // Existing `refs/heads/pamu` branch flattens fallback separator to `-`.
    let with_pamu = vec!["main".to_string(), "pamu".to_string()];
    let (flattened, renamed) = resolve_pr_branch_name_against_existing(
        &with_pamu,
        PullRequestForgeKind::GitLab,
        45,
        Some("main"),
        vec!["aabbccdd".to_string()],
    )
    .unwrap();
    assert_eq!(flattened, "pamu-mr-45-aabbccdd");
    assert!(renamed);
}

/// Verifies `copy_index_preserving_mtime` returns `Ok(false)` only when the source index is
/// absent, copies regular files cleanly, and propagates real filesystem errors fail-fast instead
/// of silently falling back to `HEAD`.
#[test]
fn copy_index_preserving_mtime_fails_fast_on_io_errors_and_only_falls_back_when_missing() {
    use super::fork_carry::copy_index_preserving_mtime;

    let tmp = tempfile::tempdir().unwrap();
    let missing_src = tmp.path().join("missing-index");
    let dst = tmp.path().join("temp-index");
    assert!(!copy_index_preserving_mtime(&missing_src, &dst).unwrap());
    assert!(!dst.exists());

    let real_src = tmp.path().join("source-index");
    fs::write(&real_src, b"DIRC\x00\x00\x00\x02").unwrap();
    assert!(copy_index_preserving_mtime(&real_src, &dst).unwrap());
    assert_eq!(fs::read(&dst).unwrap(), b"DIRC\x00\x00\x00\x02");

    // Non-regular source path (directory) must fail fast instead of returning Ok(false).
    let dir_src = tmp.path().join("dir-index");
    fs::create_dir(&dir_src).unwrap();
    let dir_err = copy_index_preserving_mtime(&dir_src, &dst).unwrap_err();
    assert!(matches!(dir_err, RuntimeError::Git(_)));

    // Unwritable/missing destination parent must propagate the copy error fail-fast.
    let bad_dst = tmp.path().join("nonexistent-dir").join("temp-index");
    let copy_err = copy_index_preserving_mtime(&real_src, &bad_dst).unwrap_err();
    assert!(matches!(copy_err, RuntimeError::Git(_)));
}

/// Verifies `parse_git_version` and `classify_merge_tree_preflight_failure` return an explicit
/// Git >= 2.38 requirement error when local Git predates 2.38 or rejects `--write-tree`.
#[test]
fn merge_tree_preflight_failure_reports_clear_git_2_38_version_error() {
    use super::merge_back::preflight::{classify_merge_tree_preflight_failure, parse_git_version};

    assert_eq!(parse_git_version("git version 2.37.3"), Some((2, 37)));
    assert_eq!(
        parse_git_version("git version 2.38.0.windows.1"),
        Some((2, 38))
    );
    assert_eq!(
        parse_git_version("git version 2.39.5 (Apple Git-154)"),
        Some((2, 39))
    );

    let old_ver_msg = classify_merge_tree_preflight_failure(
        Some(129),
        "error: unknown option `write-tree'\nusage: git merge-tree <base-tree> <branch1> <branch2>",
        Some((2, 37)),
    );
    assert!(old_ver_msg.contains("2.37"));
    assert!(old_ver_msg.contains("2.38"));
    assert!(old_ver_msg.contains("merge-tree --write-tree"));

    let flag_only_msg = classify_merge_tree_preflight_failure(
        Some(129),
        "usage: git merge-tree <base-tree> <branch1> <branch2>",
        None,
    );
    assert!(flag_only_msg.contains("2.38"));

    let unrelated = classify_merge_tree_preflight_failure(
        Some(128),
        "fatal: bad revision 'missing-ref'",
        Some((2, 45)),
    );
    assert_eq!(unrelated, "fatal: bad revision 'missing-ref'");
}

/// Verifies lock-free same-volume trash staging, Windows rename-failure fallback to junction-safe
/// `.git`-last direct removal, background trash deletion, and startup stale-trash sweeping.
#[test]
fn staged_worktree_trash_rename_fallback_and_startup_sweep_preserve_links() {
    let dir = tempfile::tempdir().unwrap();
    let managed_root = dir.path().join("managed");
    let external = dir.path().join("external-target");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("keep.txt"), "safe").unwrap();

    // 1. Happy path: atomic same-volume rename into `<bucket>/.pamu-trash-<uuid>`, then cleanup removes trash + bucket.
    let bucket_a = managed_root.join("aaaa1111");
    let wt_a = bucket_a.join("repo");
    fs::create_dir_all(wt_a.join("src")).unwrap();
    fs::write(wt_a.join(".git"), "gitdir: /repo/.git/worktrees/a\n").unwrap();
    fs::write(wt_a.join("src").join("lib.rs"), "pub fn a() {}\n").unwrap();
    let staged_a = stage_worktree_for_deletion(&wt_a).unwrap();
    let StagedWorktreeDeletion::Trashed(trash_a) = staged_a else {
        panic!("expected Trashed staging on happy path");
    };
    assert!(!wt_a.exists());
    assert!(trash_a.is_dir());
    assert!(
        trash_a
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(WORKTREE_TRASH_DIR_PREFIX))
    );
    assert!(remove_trash_dir_and_empty_bucket(&trash_a));
    assert!(!trash_a.exists());
    assert!(!bucket_a.exists());

    // 2. Rename failure fallback (e.g. persistent Windows sharing lock): falls back to `.git`-last removal without following link.
    let bucket_b = managed_root.join("bbbb2222");
    let wt_b = bucket_b.join("repo");
    fs::create_dir_all(&wt_b).unwrap();
    fs::write(wt_b.join(".git"), "gitdir: /repo/.git/worktrees/b\n").unwrap();
    let link_b = wt_b.join("deps");
    #[cfg(windows)]
    pamu_platform::process::create_windows_junction(&link_b, &external).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&external, &link_b).unwrap();

    let staged_b = stage_worktree_for_deletion_with(&wt_b, |_, _| {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "simulated windows directory handle lock",
        ))
    })
    .unwrap();
    assert_eq!(staged_b, StagedWorktreeDeletion::RemovedDirectly);
    assert!(!wt_b.exists());
    assert_eq!(
        fs::read_to_string(external.join("keep.txt")).unwrap(),
        "safe"
    );

    // 3. Startup sweep deletes leftover `.pamu-trash-*` dirs and now-empty buckets while preserving active worktrees & link targets.
    let stale_bucket = managed_root.join("cccc3333");
    let stale_trash = stale_bucket.join(format!("{WORKTREE_TRASH_DIR_PREFIX}leftover1"));
    fs::create_dir_all(&stale_trash).unwrap();
    let trash_link = stale_trash.join("linked_ext");
    #[cfg(windows)]
    pamu_platform::process::create_windows_junction(&trash_link, &external).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&external, &trash_link).unwrap();

    let active_bucket = managed_root.join("dddd4444");
    let active_wt = active_bucket.join("repo");
    let sibling_trash = active_bucket.join(format!("{WORKTREE_TRASH_DIR_PREFIX}leftover2"));
    fs::create_dir_all(&active_wt).unwrap();
    fs::create_dir_all(&sibling_trash).unwrap();
    fs::write(active_wt.join("alive.txt"), "ok").unwrap();

    let swept = sweep_stale_worktree_trash_dirs_blocking(&[managed_root.clone(), managed_root]);
    assert_eq!(swept, 2);
    assert!(!stale_trash.exists());
    assert!(!stale_bucket.exists(), "empty stale bucket must be removed");
    assert!(!sibling_trash.exists());
    assert!(active_wt.join("alive.txt").is_file());
    assert_eq!(
        fs::read_to_string(external.join("keep.txt")).unwrap(),
        "safe"
    );
}

/// Regression test for the CRITICAL `merge_back` lock-release invariant:
/// verifies `merge_back` drops `main_git_dir`, `branch`, and `read_common_dir` strictly BEFORE
/// acquiring `worktree_admin` for post-merge worktree cleanup, preventing lock-order inversion deadlocks.
#[tokio::test]
async fn merge_back_drops_main_git_dir_and_common_dir_before_acquiring_worktree_admin() {
    use std::process::Command;

    use crate::{
        RuntimeBuilder,
        workspace::{StaticManagedWorktreeRoots, normalize_identity_key},
        worktrees::{
            CreateManagedWorktreeRequest, MergeBackManagedWorktreeRequest, MergeBackWorktreeStatus,
            WorktreeMergeStrategy,
        },
    };

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("managed");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Pamu Test"]);
    run_git(&repo, &["config", "user.email", "test@pamu.local"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);
    let initial_head = run_git(&repo, &["rev-parse", "HEAD"]);

    let services = RuntimeBuilder::new(tmp.path().join("agent.sqlite3"), [])
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
        .build_services()
        .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/lock-release".into()),
        })
        .await
        .unwrap();
    fs::write(
        std::path::Path::new(&created.worktree.path).join("x.txt"),
        "ok\n",
    )
    .unwrap();
    run_git(std::path::Path::new(&created.worktree.path), &["add", "."]);
    run_git(
        std::path::Path::new(&created.worktree.path),
        &["commit", "-m", "feat commit"],
    );

    let canonical_git = dunce::canonicalize(repo.join(".git")).unwrap();
    let common_key = normalize_identity_key(&canonical_git.to_string_lossy().replace('\\', "/"));
    let git_dir_key = normalize_identity_key(&canonical_git.to_string_lossy());

    // Hold `worktree_admin` so post-merge cleanup parks waiting on `worktree_admin` right after
    // completing the main-checkout merge.
    let admin_guard = services
        .git
        .inner
        .locks
        .lock_worktree_admin(&common_key)
        .await;

    let worktrees_for_task = services.worktrees.clone();
    let wt_path = created.worktree.path.clone();
    let merge_task = tokio::spawn(async move {
        worktrees_for_task
            .merge_back(MergeBackManagedWorktreeRequest {
                workspace_id: ws.id,
                worktree_path: wt_path,
                target_branch: Some("main".into()),
                strategy: WorktreeMergeStrategy::FastForward,
                remove_after_merge: true,
            })
            .await
    });

    // Wait until Phase 1 (local merge) completes and advances main HEAD while `admin_guard` is held.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while run_git(&repo, &["rev-parse", "HEAD"]) == initial_head {
        assert!(
            tokio::time::Instant::now() < deadline,
            "merge_back Phase 1 must complete without waiting for worktree_admin"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Wait briefly so Phase 2 reaches `lock_worktree_admin`, then verify acquiring `write_common_dir`
    // AND `lock_git_dir(main)` while holding `worktree_admin` DOES NOT DEADLOCK!
    tokio::time::sleep(Duration::from_millis(120)).await;
    let write_common = tokio::time::timeout(
        Duration::from_secs(3),
        services.git.inner.locks.write_common_dir(&common_key),
    )
    .await
    .expect("merge_back must drop read_common_dir before waiting on worktree_admin");
    let main_dir = tokio::time::timeout(
        Duration::from_secs(3),
        services.git.inner.locks.lock_git_dir(&git_dir_key),
    )
    .await
    .expect("merge_back must drop main_git_dir before waiting on worktree_admin");
    drop(main_dir);
    drop(write_common);
    drop(admin_guard);

    let outcome = tokio::time::timeout(Duration::from_secs(10), merge_task)
        .await
        .expect("merge_back must finish cleanup after worktree_admin release")
        .unwrap()
        .unwrap();
    assert_eq!(outcome.status, MergeBackWorktreeStatus::Merged);
    assert!(outcome.removed_worktree);
    assert_eq!(outcome.deleted_branch.as_deref(), Some("feat/lock-release"));
    assert!(!std::path::Path::new(&created.worktree.path).exists());

    services.runtime.shutdown().await;
}

/// Verifies `remove`, `prune`, `merge_back`, and `rebuild_thread_worktree_cancellable` never
/// require exclusive `write_common_dir` and obey deadlock-free concurrent stress across operations.
#[tokio::test]
async fn worktree_operations_run_deadlock_free_without_write_common_dir_starvation() {
    use std::process::Command;

    use pamu_provider_api::{
        ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
        ProviderError, ProviderFuture, ProviderSession, ProviderStatus, ResolvedProviderLaunch,
        SessionContext,
    };
    use tokio_util::sync::CancellationToken;

    use crate::{
        RuntimeBuilder,
        workspace::{ExecutionRoot, StaticManagedWorktreeRoots, normalize_identity_key},
        worktrees::{
            CreateManagedWorktreeRequest, RemoveManagedWorktreeRequest, RemoveManagedWorktreeStatus,
        },
    };

    /// Minimal provider adapter stub allowing thread creation for rebuild cancellation testing.
    struct StubRebuildAdapter;
    impl ProviderAdapter for StubRebuildAdapter {
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "test",
                name: "Test",
                supports_server_url: false,
                capabilities: ProviderCapabilities::default(),
            }
        }
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available("1.0", None, ProviderAuthStatus::Unknown { detail: None })
            })
        }
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async { Err(ProviderError::Protocol("stub".into())) })
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("managed");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed");
    };
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Pamu Test"]);
    run_git(&repo, &["config", "user.email", "test@pamu.local"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);

    let services = RuntimeBuilder::new(
        tmp.path().join("agent.sqlite3"),
        [Arc::new(StubRebuildAdapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // Create two worktrees first.
    let wt1 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/stress-1".into()),
        })
        .await
        .unwrap()
        .worktree;
    let wt2 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/stress-2".into()),
        })
        .await
        .unwrap()
        .worktree;

    // 1. Holding `read_common_dir` MUST NOT block `remove`, `prune`, `create_branch`, or `delete_branch`.
    let canonical_git = dunce::canonicalize(repo.join(".git")).unwrap();
    let common_key = normalize_identity_key(&canonical_git.to_string_lossy().replace('\\', "/"));
    let common_read = services.git.inner.locks.read_common_dir(&common_key).await;

    let removed1 = tokio::time::timeout(
        Duration::from_secs(10),
        services.worktrees.remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt1.path.clone(),
            force: false,
            delete_merged_branch: true,
        }),
    )
    .await
    .expect("remove must not block on read_common_dir")
    .unwrap();
    assert_eq!(removed1.status, RemoveManagedWorktreeStatus::Removed);

    let pruned = tokio::time::timeout(Duration::from_secs(5), services.worktrees.prune(ws.id))
        .await
        .expect("prune must not block on read_common_dir")
        .unwrap();
    assert_eq!(pruned.workspace_id, ws.id);
    drop(common_read);

    // 2. Concurrent stress: parallel branch mutations + worktree create/remove/prune + status.
    let mut tasks = Vec::new();
    for idx in 0..4usize {
        let svc = services.clone();
        let ws_id = ws.id;
        tasks.push(tokio::spawn(async move {
            let created = svc
                .worktrees
                .create(CreateManagedWorktreeRequest {
                    workspace_id: ws_id,
                    operation_id: None,
                    start_ref: None,
                    branch_name: Some(format!("feat/concurrent-{idx}")),
                })
                .await
                .unwrap();
            let rm = svc
                .worktrees
                .remove(RemoveManagedWorktreeRequest {
                    workspace_id: ws_id,
                    worktree_path: created.worktree.path,
                    force: false,
                    delete_merged_branch: true,
                })
                .await
                .unwrap();
            assert_eq!(rm.status, RemoveManagedWorktreeStatus::Removed);
        }));
    }
    let svc_branch = services.clone();
    let wt2_path = wt2.path.clone();
    tasks.push(tokio::spawn(async move {
        let root = ExecutionRoot::new(ws.id, Some(wt2_path));
        for idx in 0..3usize {
            let name = format!("feat/br-stress-{idx}");
            let cr = svc_branch
                .git
                .create_branch(root.clone(), name.clone(), None)
                .await
                .unwrap();
            assert!(cr.ok);
            let sw = svc_branch
                .git
                .switch_branch(root.clone(), "feat/stress-2".into())
                .await
                .unwrap();
            assert!(sw.ok);
            let del = svc_branch
                .git
                .delete_branch(root.clone(), name, false)
                .await
                .unwrap();
            assert!(del.ok);
        }
    }));
    let svc_prune = services.clone();
    tasks.push(tokio::spawn(async move {
        for _ in 0..4 {
            let _ = svc_prune.worktrees.prune(ws.id).await.unwrap();
        }
    }));

    tokio::time::timeout(Duration::from_secs(30), async {
        for task in tasks {
            task.await.unwrap();
        }
    })
    .await
    .expect("concurrent worktree + branch stress must complete without deadlock");

    // 3. Pre-cancelled `rebuild_thread_worktree_cancellable` aborts cleanly and preserves branch.
    let cancel_token = CancellationToken::new();
    cancel_token.cancel();
    let thread = services
        .runtime
        .create_thread(crate::model::CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(PathBuf::from(&wt2.path)),
            worktree_branch: Some("feat/stress-2".into()),
            worktree_strategy: None,
            provider: pamu_provider_api::ProviderLaunchSpec::new("test"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let rm2 = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt2.path.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(rm2.status, RemoveManagedWorktreeStatus::Removed);

    let cancel_err = services
        .worktrees
        .rebuild_thread_worktree_cancellable(thread.id, Some(&cancel_token))
        .await
        .expect_err("cancelled rebuild must return CreateCancelled");
    assert!(matches!(
        cancel_err,
        RuntimeError::Worktree(WorktreeError::CreateCancelled)
    ));
    let branch_still_present = Command::new("git")
        .current_dir(&repo)
        .args(["branch", "--list", "feat/stress-2"])
        .output()
        .unwrap();
    assert!(
        !String::from_utf8_lossy(&branch_still_present.stdout)
            .trim()
            .is_empty(),
        "cancelled rebuild must preserve user's local branch"
    );

    services.runtime.shutdown().await;
}

/// Verifies merge-proof target discovery and default merge-back target resolution work when the
/// repository has only a non-`origin` remote (such as `upstream`) with a custom default branch.
#[test]
fn branch_merge_proof_supports_non_origin_remotes() {
    use super::branch_merge_proof::{
        is_branch_merged_read_only, resolve_default_merge_target_branch,
    };
    use std::process::Command;

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("upstream-only");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(&repo)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run_git(&["init", "-b", "trunk"]);
    run_git(&["config", "user.name", "Test"]);
    run_git(&["config", "user.email", "test@example.com"]);
    fs::write(repo.join("README.md"), "init\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "init"]);

    // Configure only `upstream` (no `origin`) pointing its remote HEAD symref at `upstream/trunk`.
    run_git(&[
        "remote",
        "add",
        "upstream",
        "https://example.com/org/repo.git",
    ]);
    run_git(&["update-ref", "refs/remotes/upstream/trunk", "HEAD"]);
    run_git(&[
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/trunk",
    ]);

    // Create a feature branch and merge it ONLY onto `refs/remotes/upstream/trunk` (simulating a
    // merged PR fetched from `upstream` before fast-forwarding local `trunk`), plus a side branch
    // checked out at `HEAD` so local `trunk` is neither `HEAD` nor `main`/`master`.
    run_git(&["checkout", "-b", "feat/upstream-merged"]);
    fs::write(repo.join("feature.txt"), "merged via upstream\n").unwrap();
    run_git(&["add", "feature.txt"]);
    run_git(&["commit", "-m", "feature work"]);
    run_git(&[
        "config",
        "branch.feat/upstream-merged.pamu-merge-base",
        "upstream/trunk",
    ]);
    run_git(&["update-ref", "refs/remotes/upstream/trunk", "HEAD"]);

    // Create an unmerged branch and check out an unrelated working branch on the main checkout.
    run_git(&["checkout", "-b", "feat/upstream-unmerged", "trunk"]);
    fs::write(repo.join("unmerged.txt"), "wip\n").unwrap();
    run_git(&["add", "unmerged.txt"]);
    run_git(&["commit", "-m", "unmerged work"]);
    run_git(&["checkout", "-b", "chore/other", "trunk"]);

    let cli = crate::git::cli::GitCli::default();
    let git_common_dir = repo.join(".git");

    assert_eq!(
        resolve_default_merge_target_branch(&cli, &repo, &git_common_dir, "feat/upstream-merged")
            .as_deref(),
        Some("trunk")
    );
    assert!(
        is_branch_merged_read_only(&cli, &repo, &git_common_dir, "feat/upstream-merged"),
        "branch merged into refs/remotes/upstream/trunk must be proven merged without origin"
    );
    assert!(
        !is_branch_merged_read_only(&cli, &repo, &git_common_dir, "feat/upstream-unmerged"),
        "unmerged branch must not be marked merged"
    );
    assert!(matches!(
        try_delete_merged_branch(&cli, &repo, &git_common_dir, "feat/upstream-merged"),
        BranchMergeProofOutcome::Deleted(ref name) if name == "feat/upstream-merged"
    ));

    // Also verify fallback `refs/remotes/upstream/main` without `upstream/HEAD` symref.
    run_git(&["symbolic-ref", "--delete", "refs/remotes/upstream/HEAD"]);
    run_git(&["checkout", "-b", "feat/upstream-main-merged", "trunk"]);
    fs::write(repo.join("via-main.txt"), "merged into upstream/main\n").unwrap();
    run_git(&["add", "via-main.txt"]);
    run_git(&["commit", "-m", "merged into upstream main"]);
    run_git(&["update-ref", "refs/remotes/upstream/main", "HEAD"]);
    run_git(&["checkout", "chore/other"]);
    assert!(
        is_branch_merged_read_only(&cli, &repo, &git_common_dir, "feat/upstream-main-merged"),
        "branch merged into refs/remotes/upstream/main must be proven merged even without upstream/HEAD"
    );
}

/// Regression test for `merge_back` overwrite preflight:
/// 1. Tracked file <-> directory replacements in `HEAD` must NOT falsely block valid merges.
/// 2. Pure renames (`--no-renames`) colliding with a local gitignored file in main checkout MUST be blocked.
#[tokio::test]
async fn merge_back_allows_tracked_file_dir_swaps_and_catches_renamed_gitignored_overwrite() {
    use std::process::Command;

    use crate::{
        RuntimeBuilder,
        workspace::StaticManagedWorktreeRoots,
        worktrees::{
            CreateManagedWorktreeRequest, MergeBackManagedWorktreeRequest, MergeBackWorktreeStatus,
            WorktreeMergeStrategy,
        },
    };

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("managed");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Pamu Test"]);
    run_git(&repo, &["config", "user.email", "test@pamu.local"]);
    fs::write(repo.join(".gitignore"), "local.ignored\n").unwrap();
    fs::write(repo.join("swap_target"), "tracked file content\n").unwrap();
    fs::write(
        repo.join("rename_seed.txt"),
        "unique rename payload line 1\nunique rename payload line 2\n",
    )
    .unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);

    let services = RuntimeBuilder::new(tmp.path().join("agent.sqlite3"), [])
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
        .build_services()
        .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Tracked file (`swap_target`) -> tracked directory (`swap_target/child.txt`) must succeed.
    let wt1 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/file-to-dir".into()),
        })
        .await
        .unwrap();
    let wt1_path = std::path::PathBuf::from(&wt1.worktree.path);
    fs::remove_file(wt1_path.join("swap_target")).unwrap();
    fs::create_dir_all(wt1_path.join("swap_target")).unwrap();
    fs::write(wt1_path.join("swap_target/child.txt"), "now a dir\n").unwrap();
    run_git(&wt1_path, &["add", "-A"]);
    run_git(&wt1_path, &["commit", "-m", "replace file with dir"]);

    let res1 = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt1.worktree.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(
        res1.status,
        MergeBackWorktreeStatus::Merged,
        "tracked file->dir replacement must merge cleanly, got: {:?}",
        res1.error_message
    );
    assert!(repo.join("swap_target/child.txt").is_file());

    // 2. Tracked directory (`swap_target/child.txt`) -> tracked file (`swap_target`) must succeed.
    let wt2 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/dir-to-file".into()),
        })
        .await
        .unwrap();
    let wt2_path = std::path::PathBuf::from(&wt2.worktree.path);
    fs::remove_dir_all(wt2_path.join("swap_target")).unwrap();
    fs::write(wt2_path.join("swap_target"), "back to file\n").unwrap();
    run_git(&wt2_path, &["add", "-A"]);
    run_git(&wt2_path, &["commit", "-m", "replace dir with file"]);

    let res2 = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt2.worktree.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(
        res2.status,
        MergeBackWorktreeStatus::Merged,
        "tracked dir->file replacement must merge cleanly, got: {:?}",
        res2.error_message
    );
    assert!(repo.join("swap_target").is_file());

    // 3. Exact 100%-similarity rename colliding with local gitignored file MUST be blocked.
    let wt3 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/rename-onto-ignored".into()),
        })
        .await
        .unwrap();
    let wt3_path = std::path::PathBuf::from(&wt3.worktree.path);
    run_git(&wt3_path, &["mv", "-f", "rename_seed.txt", "local.ignored"]);
    run_git(&wt3_path, &["commit", "-m", "rename onto gitignored path"]);

    fs::write(repo.join("local.ignored"), "user secret\n").unwrap();
    let res3 = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt3.worktree.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(res3.status, MergeBackWorktreeStatus::Failed);
    let msg = res3.error_message.as_deref().unwrap_or_default();
    assert!(
        msg.contains("gitignored") && msg.contains("local.ignored"),
        "expected gitignored overwrite notice for renamed file, got: {msg}"
    );
    assert_eq!(
        fs::read_to_string(repo.join("local.ignored")).unwrap(),
        "user secret\n"
    );

    services.runtime.shutdown().await;
}

/// Verifies `merge_back` acquires the `target_branch` lock in addition to `source_branch`
/// so concurrent branch mutations on `refs/heads/<target_branch>` cannot race with local merges.
#[tokio::test]
async fn merge_back_locks_target_branch_before_mutating_main_checkout() {
    use std::process::Command;

    use crate::{
        RuntimeBuilder,
        workspace::{StaticManagedWorktreeRoots, normalize_identity_key},
        worktrees::{
            CreateManagedWorktreeRequest, MergeBackManagedWorktreeRequest, MergeBackWorktreeStatus,
            WorktreeMergeStrategy,
        },
    };

    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let wt_root = tmp.path().join("managed");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Pamu Test"]);
    run_git(&repo, &["config", "user.email", "test@pamu.local"]);
    fs::write(repo.join("base.txt"), "base\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);
    let initial_head = run_git(&repo, &["rev-parse", "HEAD"]);

    let services = RuntimeBuilder::new(tmp.path().join("agent.sqlite3"), [])
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
        .build_services()
        .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/target-branch-lock".into()),
        })
        .await
        .unwrap();
    let wt_path = std::path::PathBuf::from(&created.worktree.path);
    fs::write(wt_path.join("change.txt"), "hello\n").unwrap();
    run_git(&wt_path, &["add", "."]);
    run_git(&wt_path, &["commit", "-m", "feat commit"]);

    let canonical_git = pamu_platform::paths::canonicalize_normalized(&repo.join(".git")).unwrap();
    let common_key = normalize_identity_key(&canonical_git.to_string_lossy().replace('\\', "/"));

    // Hold ONLY `target_branch` (`main`) lock; `merge_back` must block until released.
    let target_branch_guard = services
        .git
        .inner
        .locks
        .lock_branch(&common_key, "main")
        .await;

    let worktrees_for_task = services.worktrees.clone();
    let wt_str = created.worktree.path.clone();
    let merge_task = tokio::spawn(async move {
        worktrees_for_task
            .merge_back(MergeBackManagedWorktreeRequest {
                workspace_id: ws.id,
                worktree_path: wt_str,
                target_branch: Some("main".into()),
                strategy: WorktreeMergeStrategy::FastForward,
                remove_after_merge: false,
            })
            .await
    });

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        run_git(&repo, &["rev-parse", "HEAD"]),
        initial_head,
        "merge_back must wait for target_branch lock before mutating main checkout"
    );
    assert!(!merge_task.is_finished());

    drop(target_branch_guard);
    let outcome = tokio::time::timeout(Duration::from_secs(10), merge_task)
        .await
        .expect("merge_back must complete after target_branch lock release")
        .unwrap()
        .unwrap();
    assert_eq!(outcome.status, MergeBackWorktreeStatus::Merged);
    assert_ne!(run_git(&repo, &["rev-parse", "HEAD"]), initial_head);

    services.runtime.shutdown().await;
}
