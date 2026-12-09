//! Unit tests for managed worktree porcelain parsing, ref-namespace collision fallback,
//! synchronous removal gating, junction-safe `.git`-last deletion + restore, and bucket allocation.
#![allow(clippy::disallowed_methods)]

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
        resolve_branch_name_against_existing,
    },
    removal::{
        remove_entry_no_follow, remove_worktree_directory_git_last,
        remove_worktree_directory_git_last_with_rmdir,
    },
    removal_gate::WorktreeRemovalGate,
    types::WorktreeDirtySummary,
};
use crate::{RuntimeError, error::WorktreeError};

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
    let flag_clone = Arc::clone(&settled_flag);
    let settle_task = tokio::spawn(async move {
        gate_clone.settle().await;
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
    let err = remove_worktree_directory_git_last_with_rmdir(&wt_root, |_| {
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
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_path.to_string_lossy(),
                &target_dir.to_string_lossy(),
            ])
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J must succeed");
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
