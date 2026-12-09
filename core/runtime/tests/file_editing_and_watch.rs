//! Integration tests exercising `WorkspaceFilesService`'s unified workspace path boundary,
//! single-level lazy directory listing, 8 MiB read-only file preview, and controlled path resolution
//! across both Git repositories and ordinary non-Git directories.
#![allow(clippy::disallowed_methods)]

use std::{fs, path::Path};

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, RuntimeError, RuntimeServices, WORKSPACE_EDIT_MAX_BYTES,
    WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    model::WorkspaceReferenceKind,
    workspace_files::{
        WorkspaceFileConflictDiskContent, WorkspaceFilePathChangeReason, WorkspaceFilePreview,
        WorkspaceFileWriteResult, WorkspaceLineEnding, WriteWorkspaceFileRequest,
    },
};

/// Opens a `RuntimeServices` bundle backed by a temporary SQLite database.
fn open_test_services(dir: &Path) -> RuntimeServices {
    let db_path = dir.join("agent.sqlite3");
    RuntimeServices::open(&db_path, []).expect("open runtime services")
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

/// Verifies the unified workspace path boundary rejects `..`, absolute paths, drive prefixes,
/// `.git` metadata (including NTFS trailing dot/space, ADS `:`, and `GIT~1`), and escaped symlinks
/// across directory listing, file preview, and controlled path resolution.
#[tokio::test]
async fn workspace_path_boundary_blocks_traversal_absolute_git_variants_and_escaped_links() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;

    let ws_root = temp.path().join("repo");
    let outside = temp.path().join("outside");
    fs::create_dir_all(ws_root.join(".git")).unwrap();
    fs::create_dir_all(ws_root.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(ws_root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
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
        ".git/HEAD",
        ".GIT/HEAD",
        ".git./HEAD",
        ".git /HEAD",
        ".git::$DATA",
        ".git:stream/HEAD",
        "GIT~1",
        "git~1/HEAD",
        "src/.git/config",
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

    // Escaped symlink / Windows junction pointing outside the workspace is rejected and hidden from listing.
    let escape_link = ws_root.join("escape_outside");
    let link_ok = create_dir_link(&outside, &escape_link);
    assert!(link_ok, "expected symlink or Windows junction to succeed");

    let listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(ws.id), None)
        .await
        .unwrap();
    assert!(
        !listing.entries.iter().any(|e| e.name == "escape_outside"),
        "escaped symlink/junction must be excluded from directory listing"
    );
    let escaped_preview = services
        .workspace_files
        .read_file_preview(
            ExecutionRoot::main(ws.id),
            "escape_outside/secret.txt".into(),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        escaped_preview,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
    ));
    let escaped_resolve = services
        .workspace_files
        .resolve_entry_path(
            ExecutionRoot::main(ws.id),
            "escape_outside/secret.txt".into(),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        escaped_resolve,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
    ));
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

    // 7. SVG image (<= 8 MiB) treated as UTF-8 text so the editor can toggle preview vs source.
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

/// Verifies `AgentRuntime::watch_workspace_directories` emits debounced change events for watched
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

/// Verifies text preview returns accurate SHA-256 content revisions, modification timestamps,
/// UTF-8 BOM flags (decoded cleanly from preview text), LF vs CRLF line ending detection,
/// and omits revision on truncated (> 8 MiB) text files while exposing the 2 MiB edit bound.
#[tokio::test]
async fn text_preview_reports_sha256_revision_bom_line_ending_and_edit_bound() {
    assert_eq!(WORKSPACE_EDIT_MAX_BYTES, 2 * 1024 * 1024);

    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("meta-ws");
    fs::create_dir_all(&ws_root).unwrap();

    // Known SHA-256 for "hello\n" = 5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03.
    fs::write(ws_root.join("lf.txt"), b"hello\n").unwrap();

    // UTF-8 BOM + CRLF file: bytes = EF BB BF + "line1\r\nline2\r\n".
    // Known SHA-256 computed independently:
    // EF BB BF 6C 69 6E 65 31 0D 0A 6C 69 6E 65 32 0D 0A
    let mut bom_crlf = vec![0xEF, 0xBB, 0xBF];
    bom_crlf.extend_from_slice(b"line1\r\nline2\r\n");
    fs::write(ws_root.join("bom_crlf.txt"), &bom_crlf).unwrap();

    // Truncated (> 8 MiB) text file should have `revision: None`.
    let huge = vec![b'z'; WORKSPACE_PREVIEW_MAX_BYTES as usize + 1];
    fs::write(ws_root.join("huge.txt"), &huge).unwrap();

    let ws = runtime.register_workspace(ws_root).await.unwrap();

    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "lf.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            revision,
            modified_unix_ms,
            has_utf8_bom,
            line_ending,
            truncated,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(content, "hello\n");
            assert_eq!(byte_length, 6);
            assert_eq!(
                revision.as_deref(),
                Some("5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03")
            );
            assert!(modified_unix_ms.is_some_and(|ms| ms > 0));
            assert!(!has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Lf);
        }
        other => panic!("expected Text preview for lf.txt, got {other:?}"),
    }

    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "bom_crlf.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            revision,
            modified_unix_ms,
            has_utf8_bom,
            line_ending,
            ..
        } => {
            assert_eq!(content, "line1\r\nline2\r\n");
            assert_eq!(byte_length, bom_crlf.len() as u64);
            assert!(revision.as_ref().is_some_and(|rev| rev.len() == 64));
            assert!(modified_unix_ms.is_some_and(|ms| ms > 0));
            assert!(has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Crlf);
        }
        other => panic!("expected Text preview for bom_crlf.txt, got {other:?}"),
    }

    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "huge.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            truncated,
            revision,
            has_utf8_bom,
            line_ending,
            ..
        } => {
            assert!(truncated);
            assert_eq!(revision, None);
            assert!(!has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Lf);
        }
        other => panic!("expected truncated Text preview for huge.txt, got {other:?}"),
    }
}

/// Verifies normal writes preserve UTF-8 BOM, LF/CRLF line endings, and file permissions,
/// update the returned SHA-256 revision, and never trigger a full workspace search index rescan.
#[tokio::test]
async fn write_workspace_file_preserves_bom_line_endings_permissions_and_avoids_index_rescan() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("write-preserve-ws");
    fs::create_dir_all(&ws_root).unwrap();

    // Seed UTF-8 BOM + CRLF file and plain LF file.
    let mut initial_bom = vec![0xEF, 0xBB, 0xBF];
    initial_bom.extend_from_slice(b"first\r\nsecond\r\n");
    fs::write(ws_root.join("bom_crlf.txt"), &initial_bom).unwrap();
    fs::write(ws_root.join("script.sh"), "#!/bin/sh\necho hi\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(ws_root.join("script.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    }

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();

    // Prime the workspace search index cache BEFORE writing, then verify overwrite never rescans it.
    let primed = services
        .workspace_files
        .search_files(ws_root.clone(), "script".into(), false, None)
        .await
        .unwrap();
    assert!(!primed.rescanned);
    assert_eq!(primed.entries.len(), 1);
    // Add an unindexed external file after priming: if write_workspace_file triggered a rescan,
    // a subsequent empty-query search would discover it immediately!
    fs::write(ws_root.join("canary_unindexed.txt"), "x").unwrap();

    let preview = services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "bom_crlf.txt".into())
        .await
        .unwrap();
    let (rev, has_bom, line_ending) = match preview {
        WorkspaceFilePreview::Text {
            revision,
            has_utf8_bom,
            line_ending,
            ..
        } => (revision.unwrap(), has_utf8_bom, line_ending),
        other => panic!("expected Text preview, got {other:?}"),
    };
    assert!(has_bom);
    assert_eq!(line_ending, WorkspaceLineEnding::Crlf);

    // Editor sends LF-normalized text without BOM; writer must restore BOTH UTF-8 BOM and CRLF.
    let saved = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "bom_crlf.txt".into(),
            content: "alpha\nbeta\n".into(),
            expected_revision: Some(rev),
            has_utf8_bom: true,
            line_ending: WorkspaceLineEnding::Crlf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();

    match saved {
        WorkspaceFileWriteResult::Saved {
            relative_path,
            revision,
            byte_length,
            modified_unix_ms,
            has_utf8_bom,
            line_ending,
        } => {
            assert_eq!(relative_path, "bom_crlf.txt");
            assert_eq!(revision.len(), 64);
            assert!(modified_unix_ms.is_some());
            assert!(has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Crlf);
            let on_disk = fs::read(ws_root.join("bom_crlf.txt")).unwrap();
            assert_eq!(on_disk, b"\xEF\xBB\xBFalpha\r\nbeta\r\n");
            assert_eq!(byte_length, on_disk.len() as u64);
        }
        other => panic!("expected Saved, got {other:?}"),
    }

    // Overwriting script.sh preserves Unix executable permission bits and LF endings.
    let script_rev = match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "script.sh".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { revision, .. } => revision.unwrap(),
        other => panic!("expected Text preview, got {other:?}"),
    };
    let script_saved = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "script.sh".into(),
            content: "#!/bin/sh\r\necho updated\r\n".into(),
            expected_revision: Some(script_rev),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(
        script_saved,
        WorkspaceFileWriteResult::Saved { .. }
    ));
    assert_eq!(
        fs::read(ws_root.join("script.sh")).unwrap(),
        b"#!/bin/sh\necho updated\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(ws_root.join("script.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755);
    }

    // Confirm no full workspace index rescan occurred (empty query serves the primed cache without canary).
    let after_search = services
        .workspace_files
        .search_files(ws_root.clone(), String::new(), false, None)
        .await
        .unwrap();
    assert!(!after_search.rescanned);
    assert!(
        !after_search
            .entries
            .iter()
            .any(|e| e.relative_path == "canary_unindexed.txt"),
        "overwriting an existing file must not trigger a full workspace index rescan"
    );
}

/// Verifies the 2 MiB editable hard upper bound across four sample categories (normal, error/failure,
/// exact 2 MiB success, 2 MiB + 1 byte rejection) and unified path boundary enforcement for writes
/// (traversal, absolute/drive paths, `.git` NTFS variants, escaped links, and dangling symlinks).
#[tokio::test]
async fn write_workspace_file_enforces_2_mib_four_categories_and_unified_path_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("boundary-write-ws");
    let outside = temp.path().join("outside");
    fs::create_dir_all(ws_root.join(".git")).unwrap();
    fs::create_dir_all(ws_root.join("src")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(ws_root.join(".git/config"), "[core]\n").unwrap();
    fs::write(ws_root.join("src/target.txt"), "init").unwrap();
    fs::write(outside.join("secret.txt"), "do-not-touch").unwrap();

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();

    // Category 1: Normal write succeeds.
    let rev0 = match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "src/target.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { revision, .. } => revision.unwrap(),
        other => panic!("expected Text preview, got {other:?}"),
    };
    let rev1 = match services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/target.txt".into(),
            content: "normal ok".into(),
            expected_revision: Some(rev0),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap()
    {
        WorkspaceFileWriteResult::Saved { revision, .. } => revision,
        other => panic!("expected Saved, got {other:?}"),
    };

    // Category 2: Failure / boundary rejection (traversal, absolute/drive, `.git` + Windows NTFS variants).
    let forbidden = [
        "../outside/secret.txt",
        "src/../../outside/secret.txt",
        "/etc/passwd",
        "\\Windows\\System32\\drivers\\etc\\hosts",
        "C:\\Windows\\win.ini",
        "c:relative.txt",
        ".git",
        ".git/config",
        ".GIT/config",
        ".git./config",
        ".git /config",
        ".git::$DATA",
        ".git:stream/config",
        "GIT~1",
        "git~1/config",
        "src/.git/hooks/pre-commit",
        "src/bad\0name.txt",
    ];
    for bad in forbidden {
        let err = services
            .workspace_files
            .write_file(WriteWorkspaceFileRequest {
                workspace_id: ws.id,
                worktree_path: None,
                relative_path: bad.into(),
                content: "pwn".into(),
                expected_revision: None,
                has_utf8_bom: false,
                line_ending: WorkspaceLineEnding::Lf,
                force: true,
                allow_create_if_missing: true,
            })
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
            ),
            "write_workspace_file must reject {bad:?} with InvalidWorkspacePath, got {err:?}"
        );
    }

    // Escaped symlink/junction write must be rejected.
    let escape_link = ws_root.join("escape_out");
    assert!(create_dir_link(&outside, &escape_link));
    let escaped_err = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "escape_out/secret.txt".into(),
            content: "escaped".into(),
            expected_revision: None,
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: true,
            allow_create_if_missing: true,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        escaped_err,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
    ));
    assert_eq!(
        fs::read_to_string(outside.join("secret.txt")).unwrap(),
        "do-not-touch"
    );

    // Dangling symlink (when OS privileges allow creating file/dir symlinks) must be rejected even with allow_create_if_missing.
    let dangling_link = ws_root.join("dangling.txt");
    if create_dangling_file_symlink(&outside.join("nonexistent.txt"), &dangling_link) {
        let dangling_err = services
            .workspace_files
            .write_file(WriteWorkspaceFileRequest {
                workspace_id: ws.id,
                worktree_path: None,
                relative_path: "dangling.txt".into(),
                content: "should-not-create".into(),
                expected_revision: None,
                has_utf8_bom: false,
                line_ending: WorkspaceLineEnding::Lf,
                force: true,
                allow_create_if_missing: true,
            })
            .await
            .unwrap_err();
        assert!(
            matches!(
                dangling_err,
                RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::InvalidPath)
            ),
            "dangling symlink write must be rejected, got {dangling_err:?}"
        );
        assert!(!outside.join("nonexistent.txt").exists());
    }

    // Category 3: Exact 2 MiB (2,097,152 bytes) succeeds.
    let exact_2m = "a".repeat(WORKSPACE_EDIT_MAX_BYTES as usize);
    let exact_result = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/target.txt".into(),
            content: exact_2m,
            expected_revision: Some(rev1),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    let rev2 = match exact_result {
        WorkspaceFileWriteResult::Saved {
            revision,
            byte_length,
            ..
        } => {
            assert_eq!(byte_length, WORKSPACE_EDIT_MAX_BYTES);
            revision
        }
        other => panic!("expected exact 2 MiB write to succeed, got {other:?}"),
    };
    assert_eq!(
        fs::metadata(ws_root.join("src/target.txt")).unwrap().len(),
        WORKSPACE_EDIT_MAX_BYTES
    );

    // Category 4: 2 MiB + 1 byte (2,097,153 bytes) is rejected without clobbering disk.
    let over_2m = "b".repeat(WORKSPACE_EDIT_MAX_BYTES as usize + 1);
    let over_err = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/target.txt".into(),
            content: over_2m,
            expected_revision: Some(rev2),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        over_err,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::FileTooLarge)
    ));
    assert_eq!(over_err.code(), CommandFailureCode::WorkspaceFileTooLarge);
    assert_eq!(
        fs::metadata(ws_root.join("src/target.txt")).unwrap().len(),
        WORKSPACE_EDIT_MAX_BYTES
    );

    // Exact 2 MiB & 2 MiB + 1 byte boundary with UTF-8 BOM (3 B) + CRLF expansion:
    // Both exact 2 MiB and 2 MiB + 1 B remain non-truncated under the 8 MiB preview bound,
    // while encoded write payload succeeds at exact 2 MiB and fails with WorkspaceFileTooLarge at 2 MiB + 1 B.
    let mut bom_seed = vec![0xEF, 0xBB, 0xBF];
    bom_seed.extend_from_slice(b"seed\r\n");
    fs::write(ws_root.join("src/bom_limit.txt"), &bom_seed).unwrap();
    let bom_rev0 = match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "src/bom_limit.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            revision,
            has_utf8_bom,
            line_ending,
            ..
        } => {
            assert!(has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Crlf);
            revision.unwrap()
        }
        other => panic!("expected Text preview for bom_limit.txt, got {other:?}"),
    };

    // 3 bytes BOM + (2 MiB - 5 bytes 'a') + "\r\n" (2 bytes) == exact 2 MiB (2,097,152 bytes).
    let exact_bom_crlf_input = format!("{}\n", "a".repeat(WORKSPACE_EDIT_MAX_BYTES as usize - 5));
    let exact_bom_res = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/bom_limit.txt".into(),
            content: exact_bom_crlf_input.clone(),
            expected_revision: Some(bom_rev0),
            has_utf8_bom: true,
            line_ending: WorkspaceLineEnding::Crlf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    let bom_rev1 = match exact_bom_res {
        WorkspaceFileWriteResult::Saved {
            revision,
            byte_length,
            has_utf8_bom,
            line_ending,
            ..
        } => {
            assert_eq!(byte_length, WORKSPACE_EDIT_MAX_BYTES);
            assert!(has_utf8_bom);
            assert_eq!(line_ending, WorkspaceLineEnding::Crlf);
            revision
        }
        other => panic!("expected exact 2 MiB BOM+CRLF write to succeed, got {other:?}"),
    };

    // Adding 1 byte causes BOM+CRLF encoded payload to reach 2 MiB + 1 B -> rejected without clobbering disk,
    // and a subsequent valid retry using unchanged `bom_rev1` succeeds cleanly.
    let over_bom_crlf_input = format!("x{exact_bom_crlf_input}");
    let over_bom_err = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/bom_limit.txt".into(),
            content: over_bom_crlf_input,
            expected_revision: Some(bom_rev1.clone()),
            has_utf8_bom: true,
            line_ending: WorkspaceLineEnding::Crlf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        over_bom_err,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::FileTooLarge)
    ));
    assert_eq!(
        fs::metadata(ws_root.join("src/bom_limit.txt"))
            .unwrap()
            .len(),
        WORKSPACE_EDIT_MAX_BYTES
    );

    let retry_ok = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "src/bom_limit.txt".into(),
            content: "recovered\n".into(),
            expected_revision: Some(bom_rev1),
            has_utf8_bom: true,
            line_ending: WorkspaceLineEnding::Crlf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(retry_ok, WorkspaceFileWriteResult::Saved { .. }));
    assert_eq!(
        fs::read(ws_root.join("src/bom_limit.txt")).unwrap(),
        b"\xEF\xBB\xBFrecovered\r\n"
    );

    // Previewing a 2 MiB + 1 byte file still returns non-truncated Text (preview cap is 8 MiB)
    // with `byte_length == WORKSPACE_EDIT_MAX_BYTES + 1` so UI gates Edit cleanly while keeping read-only preview.
    fs::write(
        ws_root.join("src/over_edit_preview.txt"),
        vec![b'q'; WORKSPACE_EDIT_MAX_BYTES as usize + 1],
    )
    .unwrap();
    match services
        .workspace_files
        .read_file_preview(
            ExecutionRoot::main(ws.id),
            "src/over_edit_preview.txt".into(),
        )
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            byte_length,
            truncated,
            revision,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(byte_length, WORKSPACE_EDIT_MAX_BYTES + 1);
            assert!(revision.is_some());
        }
        other => panic!("expected non-truncated Text preview for 2 MiB + 1 B file, got {other:?}"),
    }
}

/// Verifies CAS optimistic locking (conflict returns structured disk state and preserves disk,
/// force overwrite succeeds) and path-change handling (external delete, recreate, replace by dir).
#[tokio::test]
async fn write_workspace_file_handles_cas_conflicts_force_overwrite_and_path_changes() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_test_services(temp.path());
    let runtime = &services.runtime;
    let ws_root = temp.path().join("cas-ws");
    fs::create_dir_all(&ws_root).unwrap();
    fs::write(ws_root.join("doc.txt"), "v1\n").unwrap();

    let ws = runtime.register_workspace(ws_root.clone()).await.unwrap();
    let v1_rev = match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "doc.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { revision, .. } => revision.unwrap(),
        other => panic!("expected Text preview, got {other:?}"),
    };

    // External tool updates doc.txt to v2 on disk.
    fs::write(ws_root.join("doc.txt"), "v2 from agent\r\n").unwrap();

    // 1. Non-forced write with stale v1_rev MUST return Conflict and preserve v2 on disk.
    let conflict = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "user draft\n".into(),
            expected_revision: Some(v1_rev.clone()),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    match conflict {
        WorkspaceFileWriteResult::Conflict {
            relative_path,
            current_revision,
            current_byte_length,
            current_modified_unix_ms,
            disk_content,
        } => {
            assert_eq!(relative_path, "doc.txt");
            assert_ne!(current_revision, v1_rev);
            assert_eq!(current_byte_length, "v2 from agent\r\n".len() as u64);
            assert!(current_modified_unix_ms.is_some());
            assert_eq!(
                disk_content,
                WorkspaceFileConflictDiskContent::Text {
                    content: "v2 from agent\r\n".into(),
                    has_utf8_bom: false,
                    line_ending: WorkspaceLineEnding::Crlf,
                }
            );
        }
        other => panic!("expected Conflict, got {other:?}"),
    }
    assert_eq!(
        fs::read_to_string(ws_root.join("doc.txt")).unwrap(),
        "v2 from agent\r\n"
    );

    // 2. Conflict against an externally grown (> 2 MiB) file reports TooLarge disk_content.
    fs::write(
        ws_root.join("doc.txt"),
        vec![b'x'; WORKSPACE_EDIT_MAX_BYTES as usize + 5],
    )
    .unwrap();
    let too_large_conflict = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "user draft\n".into(),
            expected_revision: Some(v1_rev.clone()),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(
        too_large_conflict,
        WorkspaceFileWriteResult::Conflict {
            disk_content: WorkspaceFileConflictDiskContent::TooLarge { limit_bytes },
            ..
        } if limit_bytes == WORKSPACE_EDIT_MAX_BYTES
    ));

    // 3. Conflict against an externally replaced binary file reports Binary disk_content.
    fs::write(ws_root.join("doc.txt"), b"\x00\xffBIN").unwrap();
    let bin_conflict = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "user draft\n".into(),
            expected_revision: Some(v1_rev.clone()),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(
        bin_conflict,
        WorkspaceFileWriteResult::Conflict {
            disk_content: WorkspaceFileConflictDiskContent::Binary,
            ..
        }
    ));

    // 4. Forced overwrite succeeds despite stale expected_revision.
    let forced = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "forced user text\n".into(),
            expected_revision: Some(v1_rev.clone()),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: true,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(forced, WorkspaceFileWriteResult::Saved { .. }));
    assert_eq!(
        fs::read_to_string(ws_root.join("doc.txt")).unwrap(),
        "forced user text\n"
    );

    // 5. External deletion -> PathChanged::Deleted when allow_create_if_missing is false.
    fs::remove_file(ws_root.join("doc.txt")).unwrap();
    let deleted = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "recover me\n".into(),
            expected_revision: Some(v1_rev.clone()),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert_eq!(
        deleted,
        WorkspaceFileWriteResult::PathChanged {
            relative_path: "doc.txt".into(),
            reason: WorkspaceFilePathChangeReason::Deleted,
        }
    );

    // 6. Explicit re-save to original path (`allow_create_if_missing: true`) recreates the file safely.
    let recreated = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "recreated safely\n".into(),
            expected_revision: None,
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: true,
        })
        .await
        .unwrap();
    assert!(matches!(recreated, WorkspaceFileWriteResult::Saved { .. }));
    assert_eq!(
        fs::read_to_string(ws_root.join("doc.txt")).unwrap(),
        "recreated safely\n"
    );

    // 7. External replacement by directory -> PathChanged::ReplacedByDirectory (even with force: true!).
    fs::remove_file(ws_root.join("doc.txt")).unwrap();
    fs::create_dir(ws_root.join("doc.txt")).unwrap();
    let replaced_by_dir = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: ws.id,
            worktree_path: None,
            relative_path: "doc.txt".into(),
            content: "nope\n".into(),
            expected_revision: None,
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: true,
            allow_create_if_missing: true,
        })
        .await
        .unwrap();
    assert_eq!(
        replaced_by_dir,
        WorkspaceFileWriteResult::PathChanged {
            relative_path: "doc.txt".into(),
            reason: WorkspaceFilePathChangeReason::ReplacedByDirectory,
        }
    );
}

/// Creates a dangling file symlink when permitted by OS privileges.
fn create_dangling_file_symlink(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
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
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                link.to_str().unwrap(),
                target.to_str().unwrap(),
            ])
            .status()
            .is_ok_and(|s| s.success())
    }
}
