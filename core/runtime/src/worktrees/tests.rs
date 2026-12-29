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
    creation::{allocate_bucket_dir, append_capped_utf8_tail},
    git_ops::{
        PorcelainWorktree, parse_porcelain_v1_z_dirty, parse_worktree_list_porcelain_z,
        resolve_branch_name_against_existing, sanitize_repo_dir_name,
    },
    removal::{
        remove_entry_no_follow, remove_worktree_directory_git_last,
        remove_worktree_directory_git_last_with,
    },
    removal_gate::WorktreeRemovalGate,
    types::WorktreeDirtySummary,
};
use crate::{RuntimeError, error::WorktreeError};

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

    let copied = super::bootstrap::copy_worktree_included_files(&src, &dst);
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
        !super::removal::try_delete_merged_branch(&cli, &git_common_dir, "main"),
        "must not delete checked-out HEAD"
    );
    assert!(
        !super::removal::try_delete_merged_branch(&cli, &git_common_dir, "feat/unmerged"),
        "must not delete branch unmerged into main even when pushed to upstream"
    );
    assert!(
        super::removal::try_delete_merged_branch(&cli, &git_common_dir, "feat/merged"),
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

    let copied = super::bootstrap::copy_worktree_included_files(&src, &dst);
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

    // 1. Single shared `Arc<GitCli>` across GitService, ManagedWorktreeService, and CheckpointService.
    assert!(Arc::ptr_eq(
        &services.git.inner.cli,
        &services.worktrees.inner.cli
    ));
    assert!(Arc::ptr_eq(
        &services.git.inner.cli,
        &services.checkpoints.inner.cli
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
