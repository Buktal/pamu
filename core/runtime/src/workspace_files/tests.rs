//! Unit tests for workspace file indexing, LRU cache eviction, and `realpath` reference validation.
#![allow(clippy::disallowed_methods)]

use std::{fs, path::Path};

use pamu_provider_api::{WorkspaceReference, WorkspaceReferenceKind};

use super::*;

/// Verifies search excludes `.git`, `node_modules`, and `target`, and supports single zero-hit forced rescan.
#[test]
fn search_excludes_ignored_dirs_and_rescans_on_zero_hits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".git/objects")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), "").unwrap();
    fs::create_dir_all(root.join("target/debug")).unwrap();
    fs::write(root.join("target/debug/app"), "").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
    fs::write(root.join("README.md"), "# Pamu").unwrap();

    let mut cache = WorkspaceFileIndexCache::default();
    let initial = cache.search(root, "", false, None).unwrap();
    let paths: Vec<&str> = initial
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"src"));
    assert!(paths.contains(&"src/main.rs"));
    assert!(paths.contains(&"README.md"));
    assert!(!paths.iter().any(|p| p.contains(".git")));
    assert!(!paths.iter().any(|p| p.contains("node_modules")));
    assert!(!paths.iter().any(|p| p.contains("target")));
    assert!(!initial.rescanned);

    // Create a brand-new file externally after the cache is warm; a non-empty query returning 0 hits must auto-rescan once.
    fs::write(root.join("src/newly_added_file.rs"), "// hi").unwrap();
    let discovered = cache.search(root, "newly_added_file", false, None).unwrap();
    assert!(discovered.rescanned);
    assert_eq!(discovered.entries.len(), 1);
    assert_eq!(
        discovered.entries[0].relative_path,
        "src/newly_added_file.rs"
    );

    // Subsequent query hitting the freshly populated cache should NOT rescan again.
    let cached_hit = cache.search(root, "newly_added_file", false, None).unwrap();
    assert!(!cached_hit.rescanned);
    assert_eq!(cached_hit.entries.len(), 1);
}

/// Verifies the workspace index cache enforces the 16-workspace LRU eviction upper bound.
#[test]
fn workspace_index_cache_enforces_lru_bound() {
    let dir = tempfile::tempdir().unwrap();
    let mut cache = WorkspaceFileIndexCache::default();
    let mut roots = Vec::new();
    for idx in 0..=WORKSPACE_INDEX_MAX_CACHED_WORKSPACES {
        let ws = dir.path().join(format!("ws-{idx}"));
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("index.ts"), "export {}").unwrap();
        roots.push(ws);
    }

    for ws in &roots[..WORKSPACE_INDEX_MAX_CACHED_WORKSPACES] {
        cache.search(ws, "", false, None).unwrap();
    }
    assert_eq!(cache.indices.len(), WORKSPACE_INDEX_MAX_CACHED_WORKSPACES);

    // Touch ws-0 so ws-1 becomes the LRU victim when inserting the 17th workspace.
    cache.search(&roots[0], "index", false, None).unwrap();
    cache
        .search(
            &roots[WORKSPACE_INDEX_MAX_CACHED_WORKSPACES],
            "",
            false,
            None,
        )
        .unwrap();
    assert_eq!(cache.indices.len(), WORKSPACE_INDEX_MAX_CACHED_WORKSPACES);
    assert!(
        cache
            .indices
            .contains_key(&dunce::canonicalize(&roots[0]).unwrap())
    );
    assert!(
        !cache
            .indices
            .contains_key(&dunce::canonicalize(&roots[1]).unwrap())
    );
}

/// Verifies batch validation distinguishes valid files/dirs from missing, out-of-workspace, and unreadable references.
#[test]
fn validate_distinguishes_valid_missing_out_of_workspace_and_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/lib.rs"), "pub fn ok() {}").unwrap();
    let locked_path = root.join("src/locked.txt");
    fs::write(&locked_path, "secret").unwrap();

    // Hold an exclusive non-shared handle on Windows or chmod 000 on Unix to make `locked.txt` genuinely unreadable.
    #[cfg(windows)]
    let _exclusive_guard = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&locked_path)
            .unwrap()
    };
    #[cfg(unix)]
    let _chmod_guard = {
        use std::os::unix::fs::PermissionsExt;
        use std::path::PathBuf;
        fs::set_permissions(&locked_path, fs::Permissions::from_mode(0o000)).unwrap();
        struct Restore(PathBuf);
        impl Drop for Restore {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o644));
            }
        }
        Restore(locked_path.clone())
    };

    let refs = vec![
        WorkspaceReference {
            relative_path: "src/lib.rs".into(),
            label: "lib.rs".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "src".into(),
            label: "src".into(),
            kind: WorkspaceReferenceKind::Directory,
        },
        WorkspaceReference {
            relative_path: "src/deleted.rs".into(),
            label: "deleted.rs".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "../outside.txt".into(),
            label: "outside.txt".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "/etc/passwd".into(),
            label: "passwd".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "C:\\Windows\\System32\\drivers\\etc\\hosts".into(),
            label: "hosts".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: ".git/HEAD".into(),
            label: "HEAD".into(),
            kind: WorkspaceReferenceKind::File,
        },
        WorkspaceReference {
            relative_path: "src/locked.txt".into(),
            label: "locked.txt".into(),
            kind: WorkspaceReferenceKind::File,
        },
    ];

    let results = validate_workspace_references(root, &refs).unwrap();
    assert_eq!(results.len(), refs.len());

    assert!(results[0].valid);
    assert_eq!(results[0].kind, Some(WorkspaceReferenceKind::File));
    assert_eq!(results[0].issue, None);

    assert!(results[1].valid);
    assert_eq!(results[1].kind, Some(WorkspaceReferenceKind::Directory));
    assert_eq!(results[1].issue, None);

    assert!(!results[2].valid);
    assert_eq!(results[2].issue, Some(WorkspaceReferenceIssue::Missing));

    assert!(!results[3].valid);
    assert_eq!(
        results[3].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );

    assert!(!results[4].valid);
    assert_eq!(
        results[4].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );

    assert!(!results[5].valid);
    assert_eq!(
        results[5].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );

    assert!(!results[6].valid);
    assert_eq!(
        results[6].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );

    assert!(!results[7].valid);
    assert_eq!(results[7].issue, Some(WorkspaceReferenceIssue::Unreadable));
}

/// Verifies escaped symlinks and cyclic symlinks are excluded from search and rejected during validation.
#[test]
fn rejects_escaped_and_cyclic_symlinks_safely() {
    let outer = tempfile::tempdir().unwrap();
    let workspace = outer.path().join("workspace");
    let outside_dir = outer.path().join("outside");
    fs::create_dir_all(workspace.join("sub")).unwrap();
    fs::create_dir_all(&outside_dir).unwrap();
    fs::write(outside_dir.join("secret.txt"), "top-secret").unwrap();
    fs::write(workspace.join("sub/inside.txt"), "safe").unwrap();

    let escape_file_link = workspace.join("escape_file.txt");
    let escape_dir_link = workspace.join("escape_dir");
    let cycle_link = workspace.join("sub").join("cycle_parent");
    let inside_link = workspace.join("inside_link.txt");

    let link_created = create_test_symlinks(
        &outside_dir.join("secret.txt"),
        &escape_file_link,
        &outside_dir,
        &escape_dir_link,
        &workspace,
        &cycle_link,
        &workspace.join("sub/inside.txt"),
        &inside_link,
    );

    if !link_created {
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    escape_dir_link.to_str().unwrap(),
                    outside_dir.to_str().unwrap(),
                ])
                .status();
            let cycle_status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    cycle_link.to_str().unwrap(),
                    workspace.to_str().unwrap(),
                ])
                .status();
            if status.is_ok_and(|s| s.success()) && cycle_status.is_ok_and(|s| s.success()) {
                let mut cache = WorkspaceFileIndexCache::default();
                let found = cache.search(&workspace, "", false, None).unwrap();
                assert!(
                    !found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path.contains("escape_dir"))
                );
                assert!(
                    !found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path.contains("secret.txt"))
                );
                assert!(!found.entries.iter().any(|entry| {
                    entry
                        .relative_path
                        .contains("cycle_parent/sub/cycle_parent")
                }));

                let validated = validate_workspace_references(
                    &workspace,
                    &[WorkspaceReference {
                        relative_path: "escape_dir/secret.txt".into(),
                        label: "secret.txt".into(),
                        kind: WorkspaceReferenceKind::File,
                    }],
                )
                .unwrap();
                assert!(!validated[0].valid);
                assert_eq!(
                    validated[0].issue,
                    Some(WorkspaceReferenceIssue::OutOfWorkspace)
                );
            } else {
                panic!("expected Windows mklink /J to succeed for boundary/cycle test");
            }
        }
        return;
    }

    let mut cache = WorkspaceFileIndexCache::default();
    let found = cache.search(&workspace, "", false, None).unwrap();
    let paths: Vec<&str> = found
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"sub/inside.txt"));
    assert!(paths.contains(&"inside_link.txt"));
    assert!(!paths.iter().any(|p| p.contains("escape_file")));
    assert!(!paths.iter().any(|p| p.contains("escape_dir")));
    assert!(!paths.iter().any(|p| p.contains("secret.txt")));

    let validated = validate_workspace_references(
        &workspace,
        &[
            WorkspaceReference {
                relative_path: "escape_file.txt".into(),
                label: "escape_file.txt".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "escape_dir/secret.txt".into(),
                label: "secret.txt".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "inside_link.txt".into(),
                label: "inside_link.txt".into(),
                kind: WorkspaceReferenceKind::File,
            },
        ],
    )
    .unwrap();
    assert!(!validated[0].valid);
    assert_eq!(
        validated[0].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );
    assert!(!validated[1].valid);
    assert_eq!(
        validated[1].issue,
        Some(WorkspaceReferenceIssue::OutOfWorkspace)
    );
    assert!(validated[2].valid);
    assert_eq!(validated[2].kind, Some(WorkspaceReferenceKind::File));
}

/// Verifies single-level lazy directory listing enforces the per-directory entry upper bound cleanly.
#[test]
fn directory_listing_enforces_entry_cap_and_rejects_file_target() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for idx in 0..7 {
        fs::write(root.join(format!("file-{idx}.txt")), "x").unwrap();
    }

    let capped = directory::list_workspace_directory_with_limit(root, None, 5).unwrap();
    assert_eq!(capped.entries.len(), 5);
    assert!(capped.truncated);
    assert_eq!(capped.max_entries, 5);

    let exact = directory::list_workspace_directory_with_limit(root, None, 7).unwrap();
    assert_eq!(exact.entries.len(), 7);
    assert!(!exact.truncated);

    // Listing a file target must fail with WorkspacePathNotDirectory.
    let not_dir = directory::list_workspace_directory(root, Some("file-0.txt")).unwrap_err();
    assert!(matches!(
        not_dir,
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::PathNotDirectory)
    ));

    // Previewing a directory target must fail with WorkspacePathNotFile and its structured failure code.
    fs::create_dir_all(root.join("subdir")).unwrap();
    let not_file = preview::read_workspace_file_preview(root, "subdir").unwrap_err();
    assert!(matches!(
        not_file,
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::PathNotFile)
    ));
    assert_eq!(
        not_file.code(),
        crate::CommandFailureCode::WorkspacePathNotFile
    );

    // Missing file must fail with WorkspaceEntryNotFound and its structured failure code.
    let missing = preview::read_workspace_file_preview(root, "does-not-exist.txt").unwrap_err();
    assert!(matches!(
        missing,
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
    ));
    assert_eq!(
        missing.code(),
        crate::CommandFailureCode::WorkspaceEntryNotFound
    );
}

/// Verifies truncation-tolerant UTF-8 decoding handles 4-byte emoji boundaries without false binary classification,
/// while still classifying genuinely invalid UTF-8 bytes as binary.
#[test]
fn preview_handles_emoji_boundary_and_invalid_utf8_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();

    // 10-byte prefix + 4-byte emoji ("🚀") + tail; truncating at 12 bytes splits the emoji mid-sequence.
    let mut emoji_doc = b"0123456789".to_vec();
    emoji_doc.extend_from_slice("🚀trailing-content".as_bytes());
    fs::write(root.join("emoji.txt"), &emoji_doc).unwrap();

    match preview::read_workspace_file_preview_with_limits(root, "emoji.txt", 16, 12).unwrap() {
        WorkspaceFilePreview::Text {
            content,
            truncated,
            byte_length,
            ..
        } => {
            assert!(truncated);
            assert_eq!(byte_length, emoji_doc.len() as u64);
            assert_eq!(content, "0123456789");
        }
        other => panic!("expected truncated Text preview for emoji boundary, got {other:?}"),
    }

    // Small file with invalid UTF-8 sequence (0xFF 0xFE) must be classified as Binary.
    fs::write(root.join("invalid.dat"), [0xff, 0xfe, 0x80]).unwrap();
    match preview::read_workspace_file_preview(root, "invalid.dat").unwrap() {
        WorkspaceFilePreview::Binary { byte_length, .. } => {
            assert_eq!(byte_length, 3);
        }
        other => panic!("expected Binary preview for invalid UTF-8 file, got {other:?}"),
    }
}

/// Creates OS file/directory symlinks for boundary and cycle tests, returning `false` if OS privileges deny symlink creation.
#[allow(clippy::too_many_arguments)]
fn create_test_symlinks(
    outside_file: &Path,
    escape_file_link: &Path,
    outside_dir: &Path,
    escape_dir_link: &Path,
    workspace_root: &Path,
    cycle_link: &Path,
    inside_file: &Path,
    inside_link: &Path,
) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(outside_file, escape_file_link).is_ok()
            && symlink(outside_dir, escape_dir_link).is_ok()
            && symlink(workspace_root, cycle_link).is_ok()
            && symlink(inside_file, inside_link).is_ok()
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        symlink_file(outside_file, escape_file_link).is_ok()
            && symlink_dir(outside_dir, escape_dir_link).is_ok()
            && symlink_dir(workspace_root, cycle_link).is_ok()
            && symlink_file(inside_file, inside_link).is_ok()
    }
}

mod watcher {
    use std::{fs, time::Duration};

    use tokio::sync::broadcast;
    use uuid::Uuid;

    use super::super::{WorkspaceDirectoriesChangedEvent, watcher::*};
    use crate::RuntimeError;

    /// Waits up to `timeout` for an event containing `expected_dir` for `expected_workspace`.
    async fn wait_for_dir_event(
        rx: &mut broadcast::Receiver<WorkspaceDirectoriesChangedEvent>,
        expected_workspace: Uuid,
        expected_dir: &str,
        timeout: Duration,
    ) -> Option<WorkspaceDirectoriesChangedEvent> {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, rx.recv()).await {
                Ok(Ok(event))
                    if event.workspace_id == expected_workspace
                        && event.relative_dirs.iter().any(|dir| dir == expected_dir) =>
                {
                    return Some(event);
                }
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
            }
        }
        None
    }

    /// Verifies creating, renaming, and deleting files in a watched expanded directory emit debounced
    /// events while unwatched sibling and nested directories remain completely silent (`NonRecursive`).
    #[tokio::test]
    async fn watches_only_expanded_dirs_non_recursively_for_create_rename_delete() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("watched/nested")).unwrap();
        fs::create_dir_all(root.join("unwatched")).unwrap();

        let workspace_id = Uuid::new_v4();
        let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let mut watcher = WorkspaceDirectoryWatcher::with_debounce(tx, Duration::from_millis(80));

        let count = watcher
            .sync_watches(
                Some((workspace_id, root.to_path_buf())),
                &["watched".to_string()],
            )
            .unwrap();
        assert_eq!(count, 1);

        // Give the OS filesystem backend a brief moment to settle watch registration.
        tokio::time::sleep(Duration::from_millis(120)).await;

        // 1. Writing inside an unwatched sibling directory must NOT trigger an event.
        fs::write(root.join("unwatched/ignore.txt"), "hello").unwrap();
        // 2. Writing inside an unexpanded nested child of `watched` must NOT trigger (proves NonRecursive).
        fs::write(root.join("watched/nested/deep.txt"), "deep").unwrap();
        let spurious = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
        assert!(
            spurious.is_err(),
            "expected no event from unwatched sibling or nested child, got: {spurious:?}"
        );

        // 3. Create inside watched directory triggers debounced event for `"watched"`.
        let created_path = root.join("watched/alpha.txt");
        fs::write(&created_path, "v1").unwrap();
        let create_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
                .await
                .expect("expected debounced event on file create");
        assert_eq!(create_evt.workspace_id, workspace_id);
        assert!(create_evt.relative_dirs.contains(&"watched".to_string()));

        // Drain any trailing duplicate OS notifications before next step.
        tokio::time::sleep(Duration::from_millis(200)).await;
        while rx.try_recv().is_ok() {}

        // 4. Rename inside watched directory triggers debounced event for `"watched"`.
        let renamed_path = root.join("watched/beta.txt");
        fs::rename(&created_path, &renamed_path).unwrap();
        let rename_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
                .await
                .expect("expected debounced event on file rename");
        assert!(rename_evt.relative_dirs.contains(&"watched".to_string()));

        tokio::time::sleep(Duration::from_millis(200)).await;
        while rx.try_recv().is_ok() {}

        // 5. Delete inside watched directory triggers debounced event for `"watched"`.
        fs::remove_file(&renamed_path).unwrap();
        let delete_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
                .await
                .expect("expected debounced event on file delete");
        assert!(delete_evt.relative_dirs.contains(&"watched".to_string()));

        // 6. Collapsing the directory (empty list) releases the watch immediately.
        let remaining = watcher
            .sync_watches(Some((workspace_id, root.to_path_buf())), &[])
            .unwrap();
        assert_eq!(remaining, 0);
        tokio::time::sleep(Duration::from_millis(120)).await;
        while rx.try_recv().is_ok() {}

        fs::write(root.join("watched/after_collapse.txt"), "quiet").unwrap();
        let after_collapse = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
        assert!(
            after_collapse.is_err(),
            "expected no event after collapsing watched directory, got: {after_collapse:?}"
        );
    }

    /// Verifies the watcher enforces the unified workspace path boundary and the `MAX_WATCHED_DIRS` cap.
    #[test]
    fn enforces_path_boundary_and_max_watched_dirs_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join(".git")).unwrap();

        let (tx, _rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let mut watcher = WorkspaceDirectoryWatcher::with_debounce(tx, Duration::from_millis(50));
        let workspace_id = Uuid::new_v4();

        // Reject traversal and `.git` metadata strictly.
        let escape_err = watcher.sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &["../outside".to_string()],
        );
        assert!(matches!(
            escape_err,
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));

        let git_err = watcher.sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &[".git".to_string()],
        );
        assert!(matches!(
            git_err,
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));

        // Create MAX_WATCHED_DIRS + 5 directories and verify watched count caps cleanly at MAX_WATCHED_DIRS.
        let mut requested = Vec::new();
        for idx in 0..(MAX_WATCHED_DIRS + 5) {
            let name = format!("dir-{idx:03}");
            fs::create_dir_all(root.join(&name)).unwrap();
            requested.push(name);
        }

        let watched_count = watcher
            .sync_watches(Some((workspace_id, root.to_path_buf())), &requested)
            .unwrap();
        assert_eq!(watched_count, MAX_WATCHED_DIRS);

        // Switching to `None` clears all watches cleanly.
        assert_eq!(watcher.sync_watches(None, &[]).unwrap(), 0);
    }

    /// Verifies continuous writes faster than the debounce window still emit within `maxWait`
    /// instead of starving subscribers until writes stop.
    #[tokio::test]
    async fn continuous_writes_emit_within_max_wait_without_debounce_starvation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("stream")).unwrap();

        let workspace_id = Uuid::new_v4();
        let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        // Long debounce (400ms) paired with short max_wait (220ms) proves maxWait triggers before debounce settles.
        let mut watcher = WorkspaceDirectoryWatcher::with_timings(
            tx,
            Duration::from_millis(400),
            Duration::from_millis(220),
        );
        watcher
            .sync_watches(
                Some((workspace_id, root.to_path_buf())),
                &["stream".to_string()],
            )
            .unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        while rx.try_recv().is_ok() {}

        let stream_file = root.join("stream/hot.log");
        let writer = tokio::spawn(async move {
            for idx in 0..20u32 {
                let _ = fs::write(&stream_file, format!("tick-{idx}\n"));
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
        });

        // While continuous writes (every 60ms << 400ms debounce) are still running for ~1.2s,
        // maxWait (220ms) MUST deliver a change event well before the writer finishes!
        let early =
            wait_for_dir_event(&mut rx, workspace_id, "stream", Duration::from_millis(900)).await;
        assert!(
            early.is_some(),
            "expected maxWait to emit directory change notification during continuous writes"
        );
        let _ = writer.await;
    }

    /// Verifies renaming or moving a watched directory invalidates its identity, emits a final
    /// notification, un-watches the stale moved-away directory, and stops emitting spurious events
    /// when files are later modified inside the moved-away directory.
    #[tokio::test]
    async fn detects_watched_directory_rename_invalidation_and_drops_stale_handle() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("target_dir")).unwrap();
        fs::write(root.join("target_dir/file.txt"), "v1").unwrap();

        let workspace_id = Uuid::new_v4();
        let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let mut watcher = WorkspaceDirectoryWatcher::with_timings(
            tx,
            Duration::from_millis(60),
            Duration::from_millis(180),
        );
        // Watch both root and target_dir (typical expanded workspace tree + open file parent dir).
        let count = watcher
            .sync_watches(
                Some((workspace_id, root.to_path_buf())),
                &["".to_string(), "target_dir".to_string()],
            )
            .unwrap();
        assert_eq!(count, 2);
        tokio::time::sleep(Duration::from_millis(120)).await;
        while rx.try_recv().is_ok() {}

        // Move target_dir away to moved_dir.
        fs::rename(root.join("target_dir"), root.join("moved_dir")).unwrap();

        let evt = wait_for_dir_event(&mut rx, workspace_id, "target_dir", Duration::from_secs(3))
            .await
            .expect("expected invalidation notification for renamed watched directory");
        assert!(evt.relative_dirs.contains(&"target_dir".to_string()));

        // Drain any remaining root rename events, then verify target_dir was dropped from active watches.
        tokio::time::sleep(Duration::from_millis(200)).await;
        while rx.try_recv().is_ok() {}
        assert_eq!(watcher.active_watch_count(), 1);

        // Mutating the moved-away directory must NEVER masquerade as a change to `target_dir`.
        fs::write(root.join("moved_dir/after_move.txt"), "stale-inode").unwrap();
        let spurious = wait_for_dir_event(
            &mut rx,
            workspace_id,
            "target_dir",
            Duration::from_millis(350),
        )
        .await;
        assert!(
            spurious.is_none(),
            "moved-away directory must not emit events under its former path: {spurious:?}"
        );
    }
}

mod watcher_identity {
    use std::fs;

    use super::super::watcher_identity::*;

    /// Verifies directory identity changes immediately on delete+recreate at the same path
    /// (defeating Windows NTFS creation-time tunneling via volume serial + file index, and Unix inode comparison).
    #[test]
    fn dir_identity_changes_on_immediate_delete_and_recreate() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("replaced_dir");
        fs::create_dir(&target).unwrap();

        let before = capture_dir_identity(&target).expect("expected identity for created dir");
        assert_eq!(capture_dir_identity(&target), Some(before));

        // Immediately delete and recreate at the exact same path (within the ~15s NTFS tunneling window).
        fs::remove_dir(&target).unwrap();
        assert_eq!(capture_dir_identity(&target), None);

        fs::create_dir(&target).unwrap();
        let after = capture_dir_identity(&target).expect("expected identity for recreated dir");

        // Unix filesystems (e.g. ext4) may immediately reuse the freed inode, so `(dev, ino)` equality
        // after delete+recreate is legitimate there; only Windows file indexes carry a sequence number.
        #[cfg(windows)]
        assert_ne!(
            before, after,
            "directory identity must change when replaced at the same path"
        );
        #[cfg(not(windows))]
        let _ = (before, after);

        #[cfg(windows)]
        {
            assert!(
                before.volume_serial.is_some() && before.file_index.is_some(),
                "Windows identity should capture volume serial and file index via GetFileInformationByHandle"
            );
            assert!(
                after.volume_serial.is_some() && after.file_index.is_some(),
                "Windows replacement identity should capture volume serial and file index"
            );
            assert_ne!(
                (before.volume_serial, before.file_index),
                (after.volume_serial, after.file_index),
                "NTFS file index must differ across delete+recreate even if creation_time tunnels"
            );
        }
    }

    /// Verifies `capture_dir_identity` rejects regular files and `is_valid_replacement_dir` enforces workspace boundaries.
    #[test]
    fn dir_identity_rejects_files_and_validates_replacement_boundary() {
        let root_dir = tempfile::tempdir().unwrap();
        let outside_dir = tempfile::tempdir().unwrap();
        let canonical_root = dunce::canonicalize(root_dir.path()).unwrap();

        let regular_file = canonical_root.join("note.txt");
        fs::write(&regular_file, "hello").unwrap();
        assert_eq!(capture_dir_identity(&regular_file), None);

        let valid_child = canonical_root.join("src");
        let git_child = canonical_root.join(".git");
        fs::create_dir_all(&valid_child).unwrap();
        fs::create_dir_all(&git_child).unwrap();

        assert!(is_valid_replacement_dir(&canonical_root, &valid_child));
        assert!(!is_valid_replacement_dir(&canonical_root, &git_child));
        assert!(!is_valid_replacement_dir(
            &canonical_root,
            outside_dir.path()
        ));
    }
}

mod write {
    use std::{
        fs,
        io::{self, ErrorKind},
        path::Path,
        time::Duration,
    };

    use pamu_provider_api::util::sha256_hex;
    use uuid::Uuid;

    use super::super::{
        WORKSPACE_EDIT_MAX_BYTES, WorkspaceFileWriteResult, WorkspaceLineEnding,
        WriteWorkspaceFileRequest, write::*,
    };
    use crate::support::fs_atomic::{WIN_ERROR_ACCESS_DENIED, WIN_ERROR_SHARING_VIOLATION};

    /// Verifies stale same-target `.tmp` fragments are cleaned up while unrelated `.tmp` files remain untouched.
    #[test]
    fn sweeps_stale_same_target_temp_files_and_cleans_up_temp_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = root.join("config.json");
        fs::write(&target, "{\"v\":1}\n").unwrap();

        // Plant a stale temp file for config.json and an unrelated temp file for another file.
        let stale_tmp = root.join(".config.json.pamu-123-0-deadbeef.tmp");
        let other_tmp = root.join(".other.json.pamu-123-0-cafebabe.tmp");
        fs::write(&stale_tmp, "stale").unwrap();
        fs::write(&other_tmp, "keep-me").unwrap();

        let rev = sha256_hex(b"{\"v\":1}\n");
        let req = WriteWorkspaceFileRequest {
            workspace_id: Uuid::new_v4(),
            worktree_path: None,
            relative_path: "config.json".into(),
            content: "{\"v\":2}\n".into(),
            expected_revision: Some(rev),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        };

        let mut rename_ok = |from: &Path, to: &Path| fs::rename(from, to);
        let mut opts = WriteAtomicityOptions {
            max_edit_bytes: WORKSPACE_EDIT_MAX_BYTES,
            stale_temp_age: Duration::ZERO,
            rename_retry_delays_ms: &[1, 1],
            rename_fn: &mut rename_ok,
        };

        let res = write_workspace_file_with_options(root, &req, &mut opts).unwrap();
        assert!(matches!(res, WorkspaceFileWriteResult::Saved { .. }));
        assert!(!stale_tmp.exists(), "stale same-target temp must be swept");
        assert!(
            other_tmp.exists(),
            "unrelated target temp file must remain untouched"
        );

        // Verify uncommitted temp files are cleaned up when rename fails permanently.
        let rev2 = sha256_hex(b"{\"v\":2}\n");
        let req_fail = WriteWorkspaceFileRequest {
            expected_revision: Some(rev2),
            content: "{\"v\":3}\n".into(),
            ..req
        };
        let mut rename_fail =
            |_from: &Path, _to: &Path| Err(io::Error::new(ErrorKind::PermissionDenied, "denied"));
        let mut fail_opts = WriteAtomicityOptions {
            max_edit_bytes: WORKSPACE_EDIT_MAX_BYTES,
            stale_temp_age: DEFAULT_STALE_TEMP_FILE_AGE,
            rename_retry_delays_ms: &[1],
            rename_fn: &mut rename_fail,
        };
        assert!(write_workspace_file_with_options(root, &req_fail, &mut fail_opts).is_err());

        // No `.config.json.pamu-*.tmp` file should remain after failed rename.
        let leftover: Vec<_> = fs::read_dir(root)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".config.json.pamu-")
            })
            .collect();
        assert!(
            leftover.is_empty(),
            "failed atomic write leaked temp files: {leftover:?}"
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"v\":2}\n");
    }

    /// Verifies transient Windows `EPERM`/`EBUSY` (`ERROR_ACCESS_DENIED` / `ERROR_SHARING_VIOLATION`)
    /// rename failures are retried cleanly and succeed once the transient lock clears.
    #[test]
    fn retries_transient_windows_eperm_and_ebusy_rename_locks_and_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = root.join("notes.md");
        fs::write(&target, "before\n").unwrap();

        let rev = sha256_hex(b"before\n");
        let req = WriteWorkspaceFileRequest {
            workspace_id: Uuid::new_v4(),
            worktree_path: None,
            relative_path: "notes.md".into(),
            content: "after retry\n".into(),
            expected_revision: Some(rev),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        };

        let mut attempts = 0usize;
        let mut flaky_rename = |from: &Path, to: &Path| {
            attempts += 1;
            match attempts {
                1 => Err(io::Error::from_raw_os_error(WIN_ERROR_ACCESS_DENIED)),
                2 => Err(io::Error::from_raw_os_error(WIN_ERROR_SHARING_VIOLATION)),
                3 => Err(io::Error::new(ErrorKind::ResourceBusy, "busy")),
                _ => fs::rename(from, to),
            }
        };
        let mut opts = WriteAtomicityOptions {
            max_edit_bytes: WORKSPACE_EDIT_MAX_BYTES,
            stale_temp_age: DEFAULT_STALE_TEMP_FILE_AGE,
            rename_retry_delays_ms: &[1, 1, 1, 1],
            rename_fn: &mut flaky_rename,
        };

        let res = write_workspace_file_with_options(root, &req, &mut opts).unwrap();
        assert!(matches!(res, WorkspaceFileWriteResult::Saved { .. }));
        assert_eq!(attempts, 4);
        assert_eq!(fs::read_to_string(&target).unwrap(), "after retry\n");
    }
}
