//! Integration tests exercising `WorkspaceFilesService`'s unified workspace path boundary,
//! single-level lazy directory listing, 8 MiB read-only file preview, and controlled path resolution
//! across both Git repositories and ordinary non-Git directories.

use std::{fs, path::Path};

use pamu_agent_runtime::{
    ExecutionRoot, RuntimeError, RuntimeServices, WORKSPACE_PREVIEW_MAX_BYTES,
    WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES, workspace_files::WorkspaceFilePreview,
};
use pamu_provider_api::WorkspaceReferenceKind;

/// Opens a `RuntimeServices` bundle backed by a temporary SQLite database.
fn open_test_services(dir: &Path) -> RuntimeServices {
    let db_path = dir.join("agent.sqlite3");
    pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build_services()
        .expect("open runtime services")
}

/// Verifies single-level lazy directory listing works identically on plain directories and Git repos,
/// excludes `.git` metadata, sorts directories before files case-insensitively, and never recurses.
#[tokio::test]
async fn lazy_directory_listing_works_for_plain_and_git_workspaces_without_recursing() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;

    // 1. Plain non-Git workspace.
    let plain_root = temp.path().join("plain-folder");
    fs::create_dir_all(plain_root.join("src/nested/deep")).unwrap();
    fs::create_dir_all(plain_root.join("Assets")).unwrap();
    fs::create_dir_all(plain_root.join("node_modules/pkg")).unwrap();
    fs::write(plain_root.join("src/nested/deep/leaf.txt"), "deep").unwrap();
    fs::write(plain_root.join("README.md"), "# Plain").unwrap();
    fs::write(plain_root.join("alpha.txt"), "a").unwrap();
    fs::write(plain_root.join(".env"), "KEY=1").unwrap();

    let plain_ws = runtime
        .register_workspace(plain_root.clone())
        .await
        .unwrap();
    assert!(!plain_ws.is_git_repo);

    let listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(plain_ws.id), None)
        .await
        .unwrap();
    assert_eq!(listing.relative_dir, "");
    assert!(!listing.truncated);
    let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
    // Directories sorted case-insensitively first, then files case-insensitively.
    assert_eq!(
        names,
        vec![
            "Assets",
            "node_modules",
            "src",
            ".env",
            "alpha.txt",
            "README.md"
        ]
    );
    // Must never contain nested children from subdirectories.
    assert!(
        !listing
            .entries
            .iter()
            .any(|e| e.relative_path.contains("nested"))
    );
    assert!(
        !listing
            .entries
            .iter()
            .any(|e| e.relative_path.contains("leaf.txt"))
    );

    let env_entry = listing.entries.iter().find(|e| e.name == ".env").unwrap();
    assert!(env_entry.hidden);
    assert_eq!(env_entry.kind, WorkspaceReferenceKind::File);
    assert_eq!(env_entry.size_bytes, Some(5));

    let nm_entry = listing
        .entries
        .iter()
        .find(|e| e.name == "node_modules")
        .unwrap();
    assert!(nm_entry.ignored);
    assert_eq!(nm_entry.kind, WorkspaceReferenceKind::Directory);
    assert_eq!(nm_entry.size_bytes, None);

    // Expanding `src` returns ONLY direct child `nested`, not `deep`.
    let sub_listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(plain_ws.id), Some("src".into()))
        .await
        .unwrap();
    assert_eq!(sub_listing.relative_dir, "src");
    assert_eq!(sub_listing.entries.len(), 1);
    assert_eq!(sub_listing.entries[0].relative_path, "src/nested");

    // 2. Git repository workspace: `.git` is strictly excluded, `.gitignore` marks ignored entries.
    let git_root = temp.path().join("git-repo");
    fs::create_dir_all(git_root.join(".git/objects")).unwrap();
    fs::write(git_root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(git_root.join(".gitignore"), "*.log\nsecret_dir/\n").unwrap();
    fs::create_dir_all(git_root.join("secret_dir")).unwrap();
    fs::write(git_root.join("debug.log"), "log").unwrap();
    fs::write(git_root.join("lib.rs"), "pub fn hi() {}").unwrap();

    let git_ws = runtime.register_workspace(git_root.clone()).await.unwrap();
    assert!(git_ws.is_git_repo);

    let git_listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(git_ws.id), Some(".".into()))
        .await
        .unwrap();
    assert!(
        !git_listing
            .entries
            .iter()
            .any(|e| e.name.eq_ignore_ascii_case(".git"))
    );
    let log_entry = git_listing
        .entries
        .iter()
        .find(|e| e.name == "debug.log")
        .unwrap();
    assert!(log_entry.ignored);
    let secret_dir_entry = git_listing
        .entries
        .iter()
        .find(|e| e.name == "secret_dir")
        .unwrap();
    assert!(secret_dir_entry.ignored);
    let lib_entry = git_listing
        .entries
        .iter()
        .find(|e| e.name == "lib.rs")
        .unwrap();
    assert!(!lib_entry.ignored);
}

/// Verifies the split read-only workspace path boundary rejects `..`, absolute paths, drive prefixes,
/// bare `.git` directory access, and obfuscated NTFS `.git` aliases, while allowing explicit
/// read-only preview of `.git` files and local non-network symlinks/Windows NTFS junctions.
#[tokio::test]
async fn workspace_path_boundary_splits_readonly_local_links_and_explicit_git_files() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;

    let ws_root = temp.path().join("repo");
    let outside = temp.path().join("outside");
    fs::create_dir_all(ws_root.join(".git/hooks")).unwrap();
    fs::create_dir_all(ws_root.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(ws_root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(ws_root.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
    fs::write(ws_root.join(".git/hooks/pre-commit"), "#!/bin/sh\nexit 0\n").unwrap();
    fs::write(ws_root.join("src/ok.txt"), "hello").unwrap();
    fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();

    let forbidden_paths = [
        "../outside/secret.txt",
        "src/../../outside/secret.txt",
        "/etc/passwd",
        "\\Windows\\System32\\drivers\\etc\\hosts",
        "C:\\Windows\\win.ini",
        "c:relative.txt",
        ".git",
        ".git./HEAD",
        ".git /HEAD",
        ".git::$DATA",
        ".git:stream/HEAD",
        "GIT~1",
        "git~1/HEAD",
        "src/bad\0name.txt",
    ];

    for bad in forbidden_paths {
        let dir_err = services
            .workspace_files
            .list_directory(ExecutionRoot::main(ws.id), Some(bad.to_string()))
            .await
            .unwrap_err();
        assert!(
            matches!(
                dir_err,
                RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
            ),
            "list_workspace_directory should reject {bad:?} with InvalidWorkspacePath, got {dir_err:?}"
        );

        let preview_err = services
            .workspace_files
            .read_file_preview(ExecutionRoot::main(ws.id), bad.to_string())
            .await
            .unwrap_err();
        assert!(
            matches!(
                preview_err,
                RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
            ),
            "read_workspace_file_preview should reject {bad:?} with InvalidWorkspacePath, got {preview_err:?}"
        );

        let resolve_err = services
            .workspace_files
            .resolve_entry_path(ExecutionRoot::main(ws.id), bad.to_string())
            .await
            .unwrap_err();
        assert!(
            matches!(
                resolve_err,
                RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
            ),
            "resolve_workspace_entry_path should reject {bad:?} with InvalidWorkspacePath, got {resolve_err:?}"
        );
    }

    // Explicit read-only preview & entry resolution of readable `.git` files succeed,
    // while directory listing of `.git` and `.git/config` stays rejected.
    for git_file in [".git/config", ".git/HEAD", ".git/hooks/pre-commit"] {
        let preview = services
            .workspace_files
            .read_file_preview(ExecutionRoot::main(ws.id), git_file.into())
            .await
            .unwrap();
        assert!(matches!(preview, WorkspaceFilePreview::Text { .. }));
        let resolved_git = services
            .workspace_files
            .resolve_entry_path(ExecutionRoot::main(ws.id), git_file.into())
            .await
            .unwrap();
        assert_eq!(
            resolved_git,
            dunce::canonicalize(ws_root.join(git_file)).unwrap()
        );
        let dir_err = services
            .workspace_files
            .list_directory(ExecutionRoot::main(ws.id), Some(git_file.into()))
            .await
            .unwrap_err();
        assert!(matches!(
            dir_err,
            RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
        ));
    }

    // Valid relative path resolves cleanly inside the canonical root.
    let resolved = services
        .workspace_files
        .resolve_entry_path(ExecutionRoot::main(ws.id), "src/ok.txt".into())
        .await
        .unwrap();
    assert_eq!(
        resolved,
        dunce::canonicalize(ws_root.join("src/ok.txt")).unwrap()
    );

    // Local non-network symlink / Windows junction pointing outside the workspace is visible,
    // expandable, previewable, and resolvable in read-only mode.
    let escape_link = ws_root.join("escape_outside");
    let link_ok = create_dir_link(&outside, &escape_link);
    assert!(link_ok, "expected symlink or Windows junction to succeed");

    let listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(ws.id), None)
        .await
        .unwrap();
    let link_entry = listing
        .entries
        .iter()
        .find(|e| e.name == "escape_outside")
        .expect("local external symlink/junction must be visible in directory listing");
    assert!(link_entry.is_symlink);
    assert_eq!(link_entry.kind, WorkspaceReferenceKind::Directory);
    assert!(
        !listing
            .entries
            .iter()
            .any(|e| e.name.eq_ignore_ascii_case(".git")),
        ".git directory must stay hidden from default directory listing"
    );

    let child_listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(ws.id), Some("escape_outside".into()))
        .await
        .unwrap();
    assert!(
        child_listing
            .entries
            .iter()
            .any(|e| e.relative_path == "escape_outside/secret.txt")
    );

    match services
        .workspace_files
        .read_file_preview(
            ExecutionRoot::main(ws.id),
            "escape_outside/secret.txt".into(),
        )
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { content, .. } => assert_eq!(content, "top-secret"),
        other => panic!("expected Text preview for local external link, got {other:?}"),
    }

    let resolved_ext = services
        .workspace_files
        .resolve_entry_path(
            ExecutionRoot::main(ws.id),
            "escape_outside/secret.txt".into(),
        )
        .await
        .unwrap();
    assert_eq!(
        resolved_ext,
        dunce::canonicalize(outside.join("secret.txt")).unwrap()
    );
}

/// Verifies the 8 MiB read-only file preview contract across normal text, exact 8 MiB,
/// 8 MiB + 1 byte with multi-byte CJK split at 256 KiB, NUL binary, SVG, and <=/> 8 MiB images.
#[tokio::test]
async fn read_workspace_file_preview_enforces_8_mib_utf8_cjk_binary_svg_and_image_contracts() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("preview-ws");
    fs::create_dir_all(&ws_root).unwrap();

    // 1. Normal UTF-8 text.
    fs::write(
        ws_root.join("hello.rs"),
        "fn main() {\n    println!(\"你好\");\n}\n",
    )
    .unwrap();

    // 2. Exactly 8 MiB ASCII text (must NOT be truncated).
    let exact_8m = vec![b'a'; WORKSPACE_PREVIEW_MAX_BYTES as usize];
    fs::write(ws_root.join("exact_8m.txt"), &exact_8m).unwrap();

    // 3. 8 MiB + 1 byte text whose 256 KiB boundary cuts right through a 3-byte CJK char ("汉" = E6 B1 89).
    // Prefix: (256 KiB - 1) ASCII bytes + "汉" (3 bytes, split after 1 byte at 256 KiB) + ASCII padding to 8 MiB + 1.
    let cjk_prefix_len = WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES - 1;
    let total_over_len = WORKSPACE_PREVIEW_MAX_BYTES as usize + 1;
    let mut over_8m_cjk = Vec::with_capacity(total_over_len);
    over_8m_cjk.resize(cjk_prefix_len, b'x');
    over_8m_cjk.extend_from_slice("汉".as_bytes());
    over_8m_cjk.resize(total_over_len, b'y');
    fs::write(ws_root.join("over_8m_cjk.txt"), &over_8m_cjk).unwrap();

    // 4. Binary file containing NUL byte.
    fs::write(ws_root.join("blob.bin"), b"ELF\0\x01\x02\xff").unwrap();

    // 5. Small PNG image (<= 8 MiB).
    let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01];
    fs::write(ws_root.join("logo.png"), png_bytes).unwrap();

    // 6. Oversized PNG image (> 8 MiB).
    let huge_png = vec![0x89u8; WORKSPACE_PREVIEW_MAX_BYTES as usize + 1];
    fs::write(ws_root.join("huge.png"), &huge_png).unwrap();

    // 7. SVG image (<= 8 MiB) treated as UTF-8 text for preview and source modes.
    let svg_src = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"></svg>";
    fs::write(ws_root.join("icon.svg"), svg_src).unwrap();

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();

    // Check 1: Normal text.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "hello.rs".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            line_count,
            truncated,
            limit_bytes,
            extension,
            ..
        } => {
            assert!(content.contains("你好"));
            assert_eq!(
                byte_length,
                "fn main() {\n    println!(\"你好\");\n}\n".len() as u64
            );
            assert_eq!(line_count, 3);
            assert!(!truncated);
            assert_eq!(limit_bytes, WORKSPACE_PREVIEW_MAX_BYTES);
            assert_eq!(extension.as_deref(), Some("rs"));
        }
        other => panic!("expected Text preview for hello.rs, got {other:?}"),
    }

    // Check 2: Exact 8 MiB text -> NOT truncated.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "exact_8m.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            truncated,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(byte_length, WORKSPACE_PREVIEW_MAX_BYTES);
            assert_eq!(content.len(), WORKSPACE_PREVIEW_MAX_BYTES as usize);
        }
        other => panic!("expected full Text preview for exact 8 MiB file, got {other:?}"),
    }

    // Check 3: 8 MiB + 1 byte with split CJK char at 256 KiB -> truncated Text, NOT Binary!
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "over_8m_cjk.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            truncated,
            limit_bytes,
            ..
        } => {
            assert!(truncated);
            assert_eq!(byte_length, WORKSPACE_PREVIEW_MAX_BYTES + 1);
            assert_eq!(limit_bytes, WORKSPACE_PREVIEW_MAX_BYTES);
            assert_eq!(content.len(), cjk_prefix_len);
            assert!(content.bytes().all(|b| b == b'x'));
        }
        other => panic!(
            "expected truncated Text preview (not Binary!) when 256 KiB cap splits CJK char, got {other:?}"
        ),
    }

    // Check 4: Binary NUL file -> Binary.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "blob.bin".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Binary {
            byte_length,
            extension,
            ..
        } => {
            assert_eq!(byte_length, 7);
            assert_eq!(extension.as_deref(), Some("bin"));
        }
        other => panic!("expected Binary preview for blob.bin, got {other:?}"),
    }

    // Check 5: Small PNG -> Image with base64 payload.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "logo.png".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Image {
            mime_type,
            byte_length,
            data_base64,
            ..
        } => {
            assert_eq!(mime_type, "image/png");
            assert_eq!(byte_length, png_bytes.len() as u64);
            assert!(!data_base64.is_empty());
        }
        other => panic!("expected Image preview for logo.png, got {other:?}"),
    }

    // Check 6: Oversized PNG -> TooLargeImage without body.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "huge.png".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::TooLargeImage {
            mime_type,
            byte_length,
            limit_bytes,
            ..
        } => {
            assert_eq!(mime_type, "image/png");
            assert_eq!(byte_length, WORKSPACE_PREVIEW_MAX_BYTES + 1);
            assert_eq!(limit_bytes, WORKSPACE_PREVIEW_MAX_BYTES);
        }
        other => panic!("expected TooLargeImage for huge.png, got {other:?}"),
    }

    // Check 7: SVG <= 8 MiB -> Text with svg extension.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "icon.svg".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            truncated,
            extension,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(content, svg_src);
            assert_eq!(extension.as_deref(), Some("svg"));
        }
        other => panic!("expected Text preview for icon.svg, got {other:?}"),
    }
}

/// Verifies `WorkspaceFilesService` emits debounced change events for watched
/// expanded directories while keeping unwatched sibling directories silent and releasing watches cleanly.
#[tokio::test]
async fn runtime_watch_workspace_directories_emits_only_for_watched_expanded_dirs() {
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("watch-ws");
    fs::create_dir_all(ws_root.join("expanded")).unwrap();
    fs::create_dir_all(ws_root.join("sibling")).unwrap();

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();
    let mut events = services.workspace_files.subscribe_directories_changed();

    services
        .workspace_files
        .watch_execution_root_directories(Some(ExecutionRoot::main(ws.id)), vec!["expanded".into()])
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;

    // Mutate an unwatched sibling directory: must NOT produce an event.
    fs::write(ws_root.join("sibling/ignored.txt"), "quiet").unwrap();
    let silent = tokio::time::timeout(Duration::from_millis(450), events.recv()).await;
    assert!(
        silent.is_err(),
        "unwatched sibling directory should not emit events: {silent:?}"
    );

    // Mutate the watched expanded directory: must emit a debounced event for `"expanded"`.
    fs::write(ws_root.join("expanded/created.txt"), "hello").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut observed = false;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Ok(evt))
                if evt.workspace_id == ws.id
                    && evt.relative_dirs.iter().any(|dir| dir == "expanded") =>
            {
                observed = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(
        observed,
        "expected debounced watch event for expanded directory"
    );

    // Clearing watches stops further notifications.
    services
        .workspace_files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
}

/// Verifies an unreadable or cyclic single directory in a watch batch is skipped locally while
/// healthy watched directories remain active and continue emitting debounced change events.
#[tokio::test]
async fn runtime_watch_workspace_directories_skips_unreadable_dir_locally_and_keeps_healthy_watches()
 {
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("watch-partial-ws");
    fs::create_dir_all(ws_root.join("expanded")).unwrap();
    fs::create_dir_all(ws_root.join("cycle_a")).unwrap();
    let cycle_link = ws_root.join("cycle_a/self_link");
    assert!(create_dir_link(&ws_root.join("cycle_a"), &cycle_link));

    // Exceeds MAX_SYMLINK_HOPS (40), causing `resolve_workspace_directory_path` to return `EntryUnreadable`.
    let cyclic_dir = std::iter::once("cycle_a")
        .chain(std::iter::repeat_n("self_link", 45))
        .collect::<Vec<_>>()
        .join("/");

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();
    let mut events = services.workspace_files.subscribe_directories_changed();

    services
        .workspace_files
        .watch_execution_root_directories(
            Some(ExecutionRoot::main(ws.id)),
            vec!["expanded".into(), cyclic_dir],
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;

    fs::write(ws_root.join("expanded/still_watched.txt"), "ok").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut observed = false;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, events.recv()).await {
            Ok(Ok(evt))
                if evt.workspace_id == ws.id
                    && evt.relative_dirs.iter().any(|dir| dir == "expanded") =>
            {
                observed = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(
        observed,
        "healthy watched directory must keep receiving events even when a sibling watch entry fails"
    );

    services
        .workspace_files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
}

/// Creates a directory symlink (falling back to NTFS junction on Windows without symlink privilege).
fn create_dir_link(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(target, link).is_ok() {
            return true;
        }
        pamu_platform::process::create_windows_junction(link, target).is_ok()
    }
}
