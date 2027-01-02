//! Unit tests for workspace file indexing, LRU cache eviction, and `realpath` reference validation.
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{fs, path::Path};

use pamu_provider_api::{WorkspaceReference, WorkspaceReferenceKind};

use crate::RuntimeError;

use super::*;

/// Verifies search excludes `.git` and `.gitignore`-ignored directories, and supports single zero-hit forced rescan.
#[test]
fn search_excludes_ignored_dirs_and_rescans_on_zero_hits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".git/objects")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(root.join(".gitignore"), "node_modules/\ntarget/\n").unwrap();
    fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    fs::write(root.join("node_modules/pkg/index.js"), "").unwrap();
    fs::create_dir_all(root.join("target/debug")).unwrap();
    fs::write(root.join("target/debug/app"), "").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
    fs::write(root.join("README.md"), "# Pamu").unwrap();

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let initial =
        search_cache::search_workspace_files_unlocked(&cache, root, "", false, None).unwrap();
    let paths: Vec<&str> = initial
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"src"));
    assert!(paths.contains(&"src/main.rs"));
    assert!(paths.contains(&"README.md"));
    assert!(!paths.iter().any(|p| p.split('/').any(|seg| seg == ".git")));
    assert!(!paths.iter().any(|p| p.contains("node_modules")));
    assert!(!paths.iter().any(|p| p.contains("target")));
    assert!(!initial.rescanned);

    // Create a brand-new file externally after the cache is warm; a non-empty query returning 0 hits must auto-rescan once.
    fs::write(root.join("src/newly_added_file.rs"), "// hi").unwrap();
    let discovered = search_cache::search_workspace_files_unlocked(
        &cache,
        root,
        "newly_added_file",
        false,
        None,
    )
    .unwrap();
    assert!(discovered.rescanned);
    assert_eq!(discovered.entries.len(), 1);
    assert_eq!(
        discovered.entries[0].relative_path,
        "src/newly_added_file.rs"
    );

    // Subsequent query hitting the freshly populated cache should NOT rescan again.
    let cached_hit = search_cache::search_workspace_files_unlocked(
        &cache,
        root,
        "newly_added_file",
        false,
        None,
    )
    .unwrap();
    assert!(!cached_hit.rescanned);
    assert_eq!(cached_hit.entries.len(), 1);
}

/// Verifies the workspace index cache enforces the 16-workspace LRU eviction upper bound.
#[test]
fn workspace_index_cache_enforces_lru_bound() {
    let dir = tempfile::tempdir().unwrap();
    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let mut roots = Vec::new();
    for idx in 0..=WORKSPACE_INDEX_MAX_CACHED_WORKSPACES {
        let ws = dir.path().join(format!("ws-{idx}"));
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("index.ts"), "export {}").unwrap();
        roots.push(ws);
    }

    for ws in &roots[..WORKSPACE_INDEX_MAX_CACHED_WORKSPACES] {
        search_cache::search_workspace_files_unlocked(&cache, ws, "", false, None).unwrap();
    }
    assert_eq!(
        cache.lock().unwrap().indices.len(),
        WORKSPACE_INDEX_MAX_CACHED_WORKSPACES
    );

    // Touch ws-0 so ws-1 becomes the LRU victim when inserting the 17th workspace.
    search_cache::search_workspace_files_unlocked(&cache, &roots[0], "index", false, None).unwrap();
    search_cache::search_workspace_files_unlocked(
        &cache,
        &roots[WORKSPACE_INDEX_MAX_CACHED_WORKSPACES],
        "",
        false,
        None,
    )
    .unwrap();
    let guard = cache.lock().unwrap();
    assert_eq!(guard.indices.len(), WORKSPACE_INDEX_MAX_CACHED_WORKSPACES);
    assert!(
        guard
            .indices
            .contains(&dunce::canonicalize(&roots[0]).unwrap())
    );
    assert!(
        !guard
            .indices
            .contains(&dunce::canonicalize(&roots[1]).unwrap())
    );
}

/// Verifies batch validation distinguishes valid files/dirs from missing, out-of-workspace, and unreadable references.
#[test]
fn validate_distinguishes_valid_missing_out_of_workspace_and_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/lib.rs"), "pub fn ok() {}").unwrap();
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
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

    assert!(results[6].valid);
    assert_eq!(results[6].kind, Some(WorkspaceReferenceKind::File));
    assert_eq!(results[6].issue, None);

    assert!(!results[7].valid);
    assert_eq!(results[7].issue, Some(WorkspaceReferenceIssue::Unreadable));
}

/// Verifies local external symlinks/junctions are visible and readable in search and validation,
/// while cyclic links terminate safely without recursive duplication.
#[test]
fn allows_local_external_links_and_terminates_cyclic_links_safely() {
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
            let status =
                pamu_platform::process::create_windows_junction(&escape_dir_link, &outside_dir);
            let cycle_status =
                pamu_platform::process::create_windows_junction(&cycle_link, &workspace);
            if status.is_ok() && cycle_status.is_ok() {
                let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
                let found = search_cache::search_workspace_files_unlocked(
                    &cache, &workspace, "", false, None,
                )
                .unwrap();
                assert!(
                    found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path == "escape_dir")
                );
                assert!(
                    found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path == "escape_dir/secret.txt")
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
                assert!(validated[0].valid);
                assert_eq!(validated[0].kind, Some(WorkspaceReferenceKind::File));
            } else {
                panic!(
                    "expected Windows directory junction creation to succeed for boundary/cycle test"
                );
            }
        }
        return;
    }

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let found =
        search_cache::search_workspace_files_unlocked(&cache, &workspace, "", false, None).unwrap();
    let paths: Vec<&str> = found
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"sub/inside.txt"));
    assert!(paths.contains(&"inside_link.txt"));
    assert!(paths.contains(&"escape_file.txt"));
    assert!(paths.contains(&"escape_dir"));
    assert!(paths.contains(&"escape_dir/secret.txt"));
    assert!(
        !paths
            .iter()
            .any(|p| p.contains("cycle_parent/sub/cycle_parent"))
    );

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
    assert!(validated[0].valid);
    assert_eq!(validated[0].kind, Some(WorkspaceReferenceKind::File));
    assert!(validated[1].valid);
    assert_eq!(validated[1].kind, Some(WorkspaceReferenceKind::File));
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

/// Verifies non-UTF-8 text files without NUL bytes decode as read-only text previews using
/// `chardetng` + `encoding_rs` while keeping NUL-containing files binary and rejecting writes.
#[test]
fn preview_decodes_non_utf8_text_read_only_and_keeps_nul_binary() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();

    let gbk_source = "你好世界，这是 GBK 编码文本。\n第二行内容用于只读预览。\n";
    let (gbk_bytes, _, had_encode_errors) = encoding_rs::GBK.encode(gbk_source);
    assert!(!had_encode_errors);
    assert!(std::str::from_utf8(&gbk_bytes).is_err());
    fs::write(root.join("gbk_notes.txt"), gbk_bytes.as_ref()).unwrap();

    match preview::read_workspace_file_preview(root, "gbk_notes.txt").unwrap() {
        WorkspaceFilePreview::Text {
            content,
            editable,
            content_sha256,
            byte_length,
            encoding,
            ..
        } => {
            assert_eq!(content, gbk_source);
            assert!(!editable, "non-UTF-8 decoded preview must be read-only");
            assert_eq!(content_sha256, None);
            assert_eq!(byte_length, gbk_bytes.len() as u64);
            assert!(
                matches!(encoding.as_deref(), Some("GBK" | "gb18030")),
                "expected GBK/gb18030 encoding tag, got {encoding:?}"
            );
        }
        other => panic!("expected read-only Text preview for GBK text, got {other:?}"),
    }

    let latin_source = "café résumé naïve — Windows-1252 preview\n";
    let (latin_bytes, _, had_latin_errors) = encoding_rs::WINDOWS_1252.encode(latin_source);
    assert!(!had_latin_errors);
    assert!(std::str::from_utf8(&latin_bytes).is_err());
    fs::write(root.join("latin1.txt"), latin_bytes.as_ref()).unwrap();

    match preview::read_workspace_file_preview(root, "latin1.txt").unwrap() {
        WorkspaceFilePreview::Text {
            content,
            editable,
            content_sha256,
            encoding,
            ..
        } => {
            assert_eq!(content, latin_source);
            assert!(!editable);
            assert_eq!(content_sha256, None);
            assert_eq!(encoding.as_deref(), Some("windows-1252"));
        }
        other => panic!("expected read-only Text preview for Windows-1252 text, got {other:?}"),
    }

    // NUL-containing payload must remain Binary even if surrounding bytes are ASCII.
    fs::write(root.join("nul_blob.txt"), b"hello\0world\n").unwrap();
    assert!(matches!(
        preview::read_workspace_file_preview(root, "nul_blob.txt").unwrap(),
        WorkspaceFilePreview::Binary { .. }
    ));

    // Inline write must continue rejecting non-UTF-8 files.
    let write_err = write::write_workspace_file(
        root,
        &WorkspaceFileWriteRequest {
            relative_path: "gbk_notes.txt".into(),
            content: "overwrite".into(),
            expected_sha256: None,
            force_overwrite: true,
        },
    )
    .expect_err("non-UTF-8 file must not be writable inline");
    assert!(matches!(
        write_err,
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnwritable)
    ));
}

/// Verifies `ignore`-backed search and directory listing honor `.gitignore` (including negation)
/// while keeping hidden config dotfiles (`.mcp.json`, `.env`) visible via `.hidden(false)`.
#[test]
fn gitignore_rules_and_hidden_config_files_apply_across_search_and_directory_listing() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join(".gitignore"), "*.log\n!keep.log\ngenerated/\n").unwrap();
    fs::write(root.join(".mcp.json"), r#"{"mcpServers":{}}"#).unwrap();
    fs::write(root.join(".env"), "API_TOKEN=demo\n").unwrap();
    fs::write(root.join("debug.log"), "noise").unwrap();
    fs::write(root.join("keep.log"), "important").unwrap();
    fs::create_dir_all(root.join("generated")).unwrap();
    fs::write(root.join("generated/out.txt"), "ignored").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/app.ts"), "export const ok = true;\n").unwrap();

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let search =
        search_cache::search_workspace_files_unlocked(&cache, root, "", false, None).unwrap();
    let paths: Vec<&str> = search
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&".mcp.json"));
    assert!(paths.contains(&".env"));
    assert!(paths.contains(&"keep.log"));
    assert!(paths.contains(&"src/app.ts"));
    assert!(!paths.contains(&"debug.log"));
    assert!(!paths.iter().any(|path| path.starts_with("generated")));

    let listing = directory::list_workspace_directory(root, None).unwrap();
    let by_name = |name: &str| {
        listing
            .entries
            .iter()
            .find(|entry| entry.name == name)
            .unwrap()
    };
    assert!(by_name(".mcp.json").hidden);
    assert!(!by_name(".mcp.json").ignored);
    assert!(by_name("debug.log").ignored);
    assert!(!by_name("keep.log").ignored);
    assert!(by_name("generated").ignored);
}

/// Verifies `grep_workspace_files` searches text and dotfiles, skips `.gitignore`d / `.git` / binary files,
/// supports case sensitivity and regex, and enforces the `max_results` bound cleanly.
#[test]
fn grep_workspace_files_honors_gitignore_hidden_configs_binary_skip_and_bounds() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/config"), "needle_token inside git\n").unwrap();
    fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(root.join("ignored.txt"), "needle_token ignored\n").unwrap();
    fs::write(root.join(".mcp.json"), r#"{"name":"needle_token"}"#).unwrap();
    fs::write(root.join("bin.dat"), b"needle_token\0binary").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/a.rs"),
        "fn first() { let _ = \"NEEDLE_TOKEN\"; }\nfn second() { let _ = \"needle_token\"; }\n",
    )
    .unwrap();

    // Case-insensitive fixed-string search finds `.mcp.json` and both lines in `src/a.rs`, skipping `.git`, ignored, and binary.
    let all = grep_workspace_files(
        root,
        &WorkspaceGrepRequest {
            query: "needle_token".into(),
            case_sensitive: false,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    assert!(!all.truncated);
    assert_eq!(all.matches.len(), 3);
    assert!(all.matches.iter().any(|m| m.relative_path == ".mcp.json"));
    assert!(!all.matches.iter().any(|m| m.relative_path.contains(".git")));
    assert!(!all.matches.iter().any(|m| m.relative_path == "ignored.txt"));
    assert!(!all.matches.iter().any(|m| m.relative_path == "bin.dat"));

    // Case-sensitive regex matches only the exact uppercase token line.
    let regex_res = grep_workspace_files(
        root,
        &WorkspaceGrepRequest {
            query: "NEEDLE_[A-Z]+".into(),
            case_sensitive: true,
            regex: true,
            max_results: None,
        },
    )
    .unwrap();
    assert_eq!(regex_res.matches.len(), 1);
    assert_eq!(regex_res.matches[0].relative_path, "src/a.rs");
    assert_eq!(regex_res.matches[0].line_number, 1);

    // Enforcing `max_results = 2` stops early and sets `truncated = true`.
    let capped = grep_workspace_files(
        root,
        &WorkspaceGrepRequest {
            query: "needle_token".into(),
            case_sensitive: false,
            regex: false,
            max_results: Some(2),
        },
    )
    .unwrap();
    assert_eq!(capped.matches.len(), 2);
    assert!(capped.truncated);
}

/// Creates OS file/directory symlinks for boundary and cycle tests, returning `false` if OS privileges deny symlink creation.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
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

/// Verifies `list_workspace_directory_with_limit` sorts directories before files PRIOR to
/// truncating to `max_entries`, and applies common ignore rules to directories rather than files
/// named `target` or `BUILD`.
#[test]
fn directory_listing_sorts_dirs_before_cap_and_ignores_only_build_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("a.txt"), "a\n").unwrap();
    fs::write(root.join("b.txt"), "b\n").unwrap();
    fs::create_dir_all(root.join("z_dir")).unwrap();

    let capped = directory::list_workspace_directory_with_limit(root, None, 2).unwrap();
    assert!(capped.truncated);
    assert_eq!(capped.entries.len(), 2);
    assert_eq!(capped.entries[0].name, "z_dir");
    assert_eq!(capped.entries[0].kind, WorkspaceReferenceKind::Directory);
    assert_eq!(capped.entries[1].name, "a.txt");

    let files_dir = tempfile::tempdir().unwrap();
    let files_root = files_dir.path();
    fs::write(files_root.join("BUILD"), "cc_library()\n").unwrap();
    fs::write(files_root.join("target"), "not a dir\n").unwrap();

    let listed_files =
        directory::list_workspace_directory_with_limit(files_root, None, 100).unwrap();
    let find_ignored = |entries: &[WorkspaceDirectoryEntry], name: &str| {
        entries
            .iter()
            .find(|entry| entry.name == name)
            .unwrap()
            .ignored
    };
    assert!(
        !find_ignored(&listed_files.entries, "BUILD"),
        "file named BUILD must not be ignored"
    );
    assert!(
        !find_ignored(&listed_files.entries, "target"),
        "regular file named target must not be ignored"
    );

    let dirs_dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dirs_dir.path().join("build")).unwrap();
    fs::create_dir_all(dirs_dir.path().join("target")).unwrap();
    let listed_dirs =
        directory::list_workspace_directory_with_limit(dirs_dir.path(), None, 100).unwrap();
    assert!(
        find_ignored(&listed_dirs.entries, "build"),
        "directory named build must be ignored"
    );
    assert!(
        find_ignored(&listed_dirs.entries, "target"),
        "directory named target must be ignored"
    );
}

/// Verifies `nucleo-matcher` path-segment matching, camelCase initials, smart-case filtering,
/// and Unicode/Chinese filename ranking inside `@` workspace file search.
#[test]
fn nucleo_matcher_ranks_path_segments_camel_case_smart_case_and_unicode() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src/components")).unwrap();
    fs::create_dir_all(root.join("src/legacy")).unwrap();
    fs::create_dir_all(root.join("docs")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
    fs::write(root.join("src/components/WorkspaceFilesService.ts"), "").unwrap();
    fs::write(root.join("src/components/App.tsx"), "").unwrap();
    fs::write(root.join("src/legacy/app.tsx"), "").unwrap();
    fs::write(root.join("docs/设计文档.md"), "# 设计").unwrap();

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());

    // Path-segment fuzzy query (`s/m` -> `src/main.rs`).
    let path_seg =
        search_cache::search_workspace_files_unlocked(&cache, root, "s/m", false, None).unwrap();
    assert_eq!(
        path_seg.entries.first().map(|e| e.relative_path.as_str()),
        Some("src/main.rs")
    );

    // CamelCase initials (`wfs` -> `src/components/WorkspaceFilesService.ts`).
    let camel =
        search_cache::search_workspace_files_unlocked(&cache, root, "wfs", false, None).unwrap();
    assert_eq!(
        camel.entries.first().map(|e| e.relative_path.as_str()),
        Some("src/components/WorkspaceFilesService.ts")
    );

    // Smart-case: uppercase `App` requires exact case match when case-sensitive files exist,
    // whereas lowercase `app` matches case-insensitively.
    let smart_upper =
        search_cache::search_workspace_files_unlocked(&cache, root, "App", false, None).unwrap();
    assert!(
        smart_upper
            .entries
            .iter()
            .any(|e| e.relative_path == "src/components/App.tsx")
    );
    assert!(
        !smart_upper
            .entries
            .iter()
            .any(|e| e.relative_path == "src/legacy/app.tsx"),
        "smart-case query with uppercase must exclude all-lowercase filenames"
    );
    let smart_lower =
        search_cache::search_workspace_files_unlocked(&cache, root, "app", false, None).unwrap();
    assert!(
        smart_lower
            .entries
            .iter()
            .any(|e| e.relative_path == "src/components/App.tsx")
            && smart_lower
                .entries
                .iter()
                .any(|e| e.relative_path == "src/legacy/app.tsx"),
        "all-lowercase smart-case query must match both cases"
    );

    // Unicode / Chinese filename matching.
    let cjk =
        search_cache::search_workspace_files_unlocked(&cache, root, "设计", false, None).unwrap();
    assert_eq!(
        cjk.entries.first().map(|e| e.relative_path.as_str()),
        Some("docs/设计文档.md")
    );
}

/// Verifies a slow filesystem scan for workspace A never holds the global index cache mutex and
/// therefore cannot block a concurrent cached search for workspace B.
#[test]
fn slow_workspace_scan_does_not_block_concurrent_cached_search_for_other_workspace() {
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let ws_a = dir.path().join("ws-a");
    let ws_b = dir.path().join("ws-b");
    fs::create_dir_all(&ws_a).unwrap();
    fs::create_dir_all(&ws_b).unwrap();
    fs::write(ws_a.join("slow.rs"), "").unwrap();
    fs::write(ws_b.join("fast.rs"), "").unwrap();

    let cache = Arc::new(Mutex::new(WorkspaceFileIndexCache::default()));
    // Warm ws_b into the cache first.
    let warm =
        search_cache::search_workspace_files_unlocked(&cache, &ws_b, "fast", false, None).unwrap();
    assert_eq!(warm.entries.len(), 1);

    let entered_scan = Arc::new((Mutex::new(false), Condvar::new()));
    let release_scan = Arc::new((Mutex::new(false), Condvar::new()));

    let cache_a = Arc::clone(&cache);
    let ws_a_clone = ws_a.clone();
    let entered_clone = Arc::clone(&entered_scan);
    let release_clone = Arc::clone(&release_scan);
    let thread_a = std::thread::spawn(move || {
        search_cache::search_workspace_files_with_scanner(
            &cache_a,
            &ws_a_clone,
            "slow",
            true,
            None,
            move |root| {
                {
                    let (lock, cvar) = &*entered_clone;
                    *lock.lock().unwrap() = true;
                    cvar.notify_all();
                }
                {
                    let (lock, cvar) = &*release_clone;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = cvar.wait(released).unwrap();
                    }
                }
                search::scan_workspace_entries(root)
            },
        )
        .unwrap()
    });

    // Wait until thread A is actively blocked inside its scanner.
    {
        let (lock, cvar) = &*entered_scan;
        let mut entered = lock.lock().unwrap();
        while !*entered {
            let (guard, timeout) = cvar.wait_timeout(entered, Duration::from_secs(5)).unwrap();
            assert!(!timeout.timed_out(), "thread A never entered scanner");
            entered = guard;
        }
    }

    // While thread A is blocked inside scanning ws_a, ws_b's cached search must complete immediately.
    let started = std::time::Instant::now();
    let res_b =
        search_cache::search_workspace_files_unlocked(&cache, &ws_b, "fast", false, None).unwrap();
    assert_eq!(res_b.entries.len(), 1);
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "cached search for ws_b was blocked by ws_a scan"
    );

    // Release thread A and confirm it completes cleanly.
    {
        let (lock, cvar) = &*release_scan;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    let res_a = thread_a.join().unwrap();
    assert_eq!(res_a.entries.len(), 1);
}

/// Verifies invalid regex patterns and over-length queries return `WorkspaceFileError::InvalidQuery`
/// instead of misclassifying them as `InvalidPath`.
#[test]
fn grep_invalid_regex_and_overlength_query_return_invalid_query_error() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("sample.txt"), "hello world\n").unwrap();

    let bad_regex = grep_workspace_files(
        dir.path(),
        &WorkspaceGrepRequest {
            query: "[unclosed".into(),
            case_sensitive: false,
            regex: true,
            max_results: None,
        },
    )
    .unwrap_err();
    assert!(
        matches!(
            bad_regex,
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidQuery)
        ),
        "invalid regex must return InvalidQuery, got {bad_regex:?}"
    );

    let over_length = grep_workspace_files(
        dir.path(),
        &WorkspaceGrepRequest {
            query: "a".repeat(crate::storage::SEARCH_MAX_QUERY_CHARS + 1),
            case_sensitive: false,
            regex: false,
            max_results: None,
        },
    )
    .unwrap_err();
    assert!(
        matches!(
            over_length,
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidQuery)
        ),
        "over-length query must return InvalidQuery, got {over_length:?}"
    );
}

/// Verifies empty `@` queries rank non-hidden project files ahead of dot-prefixed entries
/// while keeping hidden config files searchable by query.
#[test]
fn empty_search_prioritizes_visible_entries_ahead_of_hidden_directories() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".agents/skills/demo")).unwrap();
    fs::write(root.join(".agents/skills/demo/SKILL.md"), "# Demo").unwrap();
    fs::write(root.join(".env"), "KEY=1\n").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let top_two =
        search_cache::search_workspace_files_unlocked(&cache, root, "", false, Some(2)).unwrap();
    let top_paths: Vec<&str> = top_two
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert_eq!(top_paths, vec!["src", "src/main.rs"]);

    let env_hit =
        search_cache::search_workspace_files_unlocked(&cache, root, ".env", false, Some(10))
            .unwrap();
    assert_eq!(env_hit.entries.len(), 1);
    assert_eq!(env_hit.entries[0].relative_path, ".env");

    let skill_hit =
        search_cache::search_workspace_files_unlocked(&cache, root, "SKILL", false, Some(10))
            .unwrap();
    assert!(
        skill_hit
            .entries
            .iter()
            .any(|entry| entry.relative_path == ".agents/skills/demo/SKILL.md")
    );
}

/// Verifies `read_workspace_file_preview` returns `Document` for PDF/DOCX/XLSX/PPTX within the
/// 25 MiB cap and `read_document_preview` returns `TooLargeDocument` when exceeding the limit.
#[test]
fn document_preview_returns_base64_within_limit_and_reports_too_large_document() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let pdf_bytes = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF";
    fs::write(root.join("spec.pdf"), pdf_bytes).unwrap();
    fs::write(root.join("deck.pptx"), b"PK\x03\x04pptx").unwrap();

    let pdf_preview = read_workspace_file_preview(root, "spec.pdf").unwrap();
    match pdf_preview {
        WorkspaceFilePreview::Document {
            document_kind,
            mime_type,
            byte_length,
            data_base64,
            ..
        } => {
            assert_eq!(document_kind, WorkspaceDocumentPreviewKind::Pdf);
            assert_eq!(mime_type, "application/pdf");
            assert_eq!(byte_length, pdf_bytes.len() as u64);
            assert!(!data_base64.is_empty());
        }
        other => panic!("expected Document preview for PDF, got {other:?}"),
    }

    let pptx_preview = read_workspace_file_preview(root, "deck.pptx").unwrap();
    assert!(matches!(
        pptx_preview,
        WorkspaceFilePreview::Document {
            document_kind: WorkspaceDocumentPreviewKind::Pptx,
            ..
        }
    ));

    let file = fs::File::open(root.join("spec.pdf")).unwrap();
    let oversized = preview::read_document_preview(
        file,
        "spec.pdf".into(),
        WorkspaceDocumentPreviewKind::Pdf,
        "application/pdf".into(),
        pdf_bytes.len() as u64,
        8,
    )
    .unwrap();
    assert!(matches!(
        oversized,
        WorkspaceFilePreview::TooLargeDocument {
            document_kind: WorkspaceDocumentPreviewKind::Pdf,
            limit_bytes: 8,
            ..
        }
    ));
}

/// Verifies `grep_workspace_files` searches inside local external symlink/junction directories,
/// terminates safely on cyclic links without duplication, skips `.git/config` by default, and
/// still allows explicit read-only preview of `.git/config`.
#[test]
fn grep_follows_local_external_links_terminates_cycles_and_skips_git() {
    let outer = tempfile::tempdir().unwrap();
    let workspace = outer.path().join("workspace");
    let outside = outer.path().join("outside");
    fs::create_dir_all(workspace.join(".git")).unwrap();
    fs::create_dir_all(workspace.join("sub")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(workspace.join(".git/config"), "shared_needle git-only\n").unwrap();
    fs::write(outside.join("shared.txt"), "shared_needle external-hit\n").unwrap();

    let ext_link = workspace.join("shared_ext");
    let cycle_link = workspace.join("sub").join("cycle_back");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &ext_link).unwrap();
        std::os::unix::fs::symlink(&workspace, &cycle_link).unwrap();
    }
    #[cfg(windows)]
    {
        pamu_platform::process::create_windows_junction(&ext_link, &outside).unwrap();
        pamu_platform::process::create_windows_junction(&cycle_link, &workspace).unwrap();
    }

    let grep = grep_workspace_files(
        &workspace,
        &WorkspaceGrepRequest {
            query: "shared_needle".into(),
            case_sensitive: false,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    let match_paths: Vec<&str> = grep
        .matches
        .iter()
        .map(|m| m.relative_path.as_str())
        .collect();
    assert_eq!(match_paths, vec!["shared_ext/shared.txt"]);

    match preview::read_workspace_file_preview(&workspace, ".git/config").unwrap() {
        WorkspaceFilePreview::Text { content, .. } => {
            assert!(content.contains("shared_needle git-only"));
        }
        other => panic!("expected explicit .git/config preview to succeed, got {other:?}"),
    }
}

/// Verifies read-only workspace entry points reject UNC/network roots (and UNC symlink targets when
/// OS symlink privileges allow creating one) with `WorkspaceFileError::InvalidPath`.
#[test]
fn readonly_boundary_rejects_unc_network_paths() {
    let unc_root = Path::new(r"\\nonexistent.invalid\share");
    assert!(matches!(
        directory::list_workspace_directory(unc_root, None),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        preview::read_workspace_file_preview(unc_root, "file.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        resolve_workspace_entry(unc_root, "file.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        grep_workspace_files(
            unc_root,
            &WorkspaceGrepRequest {
                query: "needle".into(),
                case_sensitive: false,
                regex: false,
                max_results: None,
            },
        ),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    let temp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let created = {
        let unc_link = temp.path().join("unc_link.txt");
        std::os::windows::fs::symlink_file(r"\\nonexistent.invalid\share\secret.txt", &unc_link)
            .is_ok()
    };
    #[cfg(unix)]
    let created = false;
    if created {
        assert!(matches!(
            preview::read_workspace_file_preview(temp.path(), "unc_link.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        let listing = directory::list_workspace_directory(temp.path(), None).unwrap();
        assert!(
            !listing
                .entries
                .iter()
                .any(|entry| entry.name == "unc_link.txt")
        );
    }
}

/// Verifies explicit read-only `.git/*` access still rejects symlinks/junctions targeting a
/// `.git` directory or subdirectory while continuing to permit readable `.git` files.
#[test]
fn readonly_git_boundary_rejects_symlink_to_git_directory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let git_dir = root.join(".git");
    fs::create_dir_all(git_dir.join("hooks")).unwrap();
    fs::write(
        git_dir.join("config"),
        "[core]\n\trepositoryformatversion = 0\n",
    )
    .unwrap();

    let link_to_git = root.join("link_to_git");
    let link_to_config = root.join("link_to_config");
    #[cfg(unix)]
    let created = std::os::unix::fs::symlink(&git_dir, &link_to_git).is_ok()
        && std::os::unix::fs::symlink(git_dir.join("config"), &link_to_config).is_ok();
    #[cfg(windows)]
    let created = {
        let dir_linked = std::os::windows::fs::symlink_dir(&git_dir, &link_to_git).is_ok()
            || pamu_platform::process::create_windows_junction(&link_to_git, &git_dir).is_ok();
        let file_linked =
            std::os::windows::fs::symlink_file(git_dir.join("config"), &link_to_config).is_ok();
        dir_linked && file_linked
    };
    if !created {
        return;
    }

    assert!(matches!(
        resolve_workspace_entry(root, "link_to_git"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        resolve_workspace_entry(root, "link_to_git/hooks"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(resolve_workspace_entry(root, ".git/config").is_ok());
    assert!(resolve_workspace_entry(root, "link_to_config").is_ok());
}

/// Verifies non-truncated text previews include SHA-256 and mtime while truncated previews omit SHA-256.
#[test]
fn preview_returns_version_token_for_complete_text_and_omits_hash_when_truncated() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("note.txt"), "hello world\n").unwrap();
    let full =
        preview::read_workspace_file_preview_with_limits(root, "note.txt", 1024, 64).unwrap();
    match full {
        WorkspaceFilePreview::Text {
            content_sha256,
            modified_unix_ms,
            truncated,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(
                content_sha256.as_deref(),
                Some("a948904f2f0f479b8f8197694b30184b0d2ed1c1cd2a1ec0fb85d299a192a447")
            );
            assert!(modified_unix_ms.is_some());
        }
        other => panic!("expected Text preview, got {other:?}"),
    }

    let truncated =
        preview::read_workspace_file_preview_with_limits(root, "note.txt", 5, 4).unwrap();
    match truncated {
        WorkspaceFilePreview::Text {
            content_sha256,
            truncated,
            ..
        } => {
            assert!(truncated);
            assert!(content_sha256.is_none());
        }
        other => panic!("expected truncated Text preview, got {other:?}"),
    }
}

/// Verifies atomic writes update content, enforce optimistic concurrency, support force overwrite, and preserve permissions.
#[test]
fn write_workspace_file_enforces_optimistic_concurrency_and_preserves_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let file_path = root.join("script.sh");
    fs::write(&file_path, "echo v1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file_path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let initial = read_workspace_file_preview(root, "script.sh").unwrap();
    let initial_sha = match initial {
        WorkspaceFilePreview::Text { content_sha256, .. } => content_sha256.unwrap(),
        other => panic!("expected Text preview, got {other:?}"),
    };

    // Matching expected_sha256 writes atomically and returns the updated version token.
    let updated = write_workspace_file(
        root,
        &WorkspaceFileWriteRequest {
            relative_path: "script.sh".to_string(),
            content: "echo v2\n".to_string(),
            expected_sha256: Some(initial_sha.clone()),
            force_overwrite: false,
        },
    )
    .unwrap();
    let updated_sha = match updated {
        WorkspaceFilePreview::Text {
            content,
            content_sha256,
            ..
        } => {
            assert_eq!(content, "echo v2\n");
            content_sha256.unwrap()
        }
        other => panic!("expected Text preview, got {other:?}"),
    };
    assert_ne!(initial_sha, updated_sha);
    assert_eq!(fs::read_to_string(&file_path).unwrap(), "echo v2\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file_path).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    // Stale expected_sha256 must fail with Conflict without altering disk contents.
    let conflict = write_workspace_file(
        root,
        &WorkspaceFileWriteRequest {
            relative_path: "script.sh".to_string(),
            content: "echo stale\n".to_string(),
            expected_sha256: Some(initial_sha),
            force_overwrite: false,
        },
    );
    assert!(matches!(
        conflict,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::Conflict
        ))
    ));
    assert_eq!(fs::read_to_string(&file_path).unwrap(), "echo v2\n");

    // Explicit force_overwrite replaces disk contents even with a stale hash.
    let forced = write_workspace_file(
        root,
        &WorkspaceFileWriteRequest {
            relative_path: "script.sh".to_string(),
            content: "echo forced\n".to_string(),
            expected_sha256: Some("0000".to_string()),
            force_overwrite: true,
        },
    )
    .unwrap();
    assert!(matches!(
        forced,
        WorkspaceFilePreview::Text { ref content, .. } if content == "echo forced\n"
    ));
    assert_eq!(fs::read_to_string(&file_path).unwrap(), "echo forced\n");
}

/// Verifies writes strictly reject traversal, `.git` paths, external symlinks, and payloads over the byte cap.
#[test]
fn write_workspace_file_rejects_boundary_escapes_git_paths_and_oversized_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    let outside = dir.path().join("outside");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(root.join(".git/config"), "[core]\n").unwrap();
    fs::write(outside.join("secret.txt"), "do not touch").unwrap();
    fs::write(root.join("ok.txt"), "ok").unwrap();

    // Parent traversal rejected.
    assert!(matches!(
        write_workspace_file(
            &root,
            &WorkspaceFileWriteRequest {
                relative_path: "../outside/secret.txt".to_string(),
                content: "pwned".to_string(),
                expected_sha256: None,
                force_overwrite: true,
            },
        ),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    // `.git` metadata rejected.
    assert!(matches!(
        write_workspace_file(
            &root,
            &WorkspaceFileWriteRequest {
                relative_path: ".git/config".to_string(),
                content: "pwned".to_string(),
                expected_sha256: None,
                force_overwrite: true,
            },
        ),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert_eq!(
        fs::read_to_string(root.join(".git/config")).unwrap(),
        "[core]\n"
    );

    // Oversized write rejected.
    assert!(matches!(
        write::write_workspace_file_with_limit(
            &root,
            &WorkspaceFileWriteRequest {
                relative_path: "ok.txt".to_string(),
                content: "1234567890".to_string(),
                expected_sha256: None,
                force_overwrite: true,
            },
            4,
        ),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::FileTooLarge
        ))
    ));
    assert_eq!(fs::read_to_string(root.join("ok.txt")).unwrap(), "ok");

    // External symlink rejected.
    let link = root.join("escape.txt");
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(outside.join("secret.txt"), &link).is_ok();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(outside.join("secret.txt"), &link).is_ok();
    if linked {
        assert!(matches!(
            write_workspace_file(
                &root,
                &WorkspaceFileWriteRequest {
                    relative_path: "escape.txt".to_string(),
                    content: "pwned".to_string(),
                    expected_sha256: None,
                    force_overwrite: true,
                },
            ),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert_eq!(
            fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "do not touch"
        );
    }
}

#[test]
fn round8_write_bytes_atomic_contained_updates_nested_regular_file_and_rejects_escape() {
    use pamu_platform::fs_atomic::{ContainedAtomicWriteError, write_bytes_atomic_contained};

    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::create_dir_all(root.join("nested")).unwrap();
    fs::write(root.join("nested/note.txt"), "before").unwrap();

    let meta = write_bytes_atomic_contained(&root, Path::new("nested/note.txt"), b"after", None)
        .expect("contained write to nested regular file should succeed");
    assert!(meta.is_some());
    assert_eq!(
        fs::read_to_string(root.join("nested/note.txt")).unwrap(),
        "after"
    );

    assert!(matches!(
        write_bytes_atomic_contained(&root, Path::new("../escape.txt"), b"x", None),
        Err(ContainedAtomicWriteError::InvalidPath)
    ));
    assert!(matches!(
        write_bytes_atomic_contained(&root, Path::new("nested/missing.txt"), b"x", None),
        Err(ContainedAtomicWriteError::NotFound)
    ));
}

#[test]
fn round12_concurrent_write_workspace_file_serializes_sha256_check() {
    use std::sync::{Arc, Barrier};

    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::write(root.join("shared.txt"), "initial").unwrap();
    let initial_sha = preview::sha256_hex(b"initial");

    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|idx| {
            let root = root.clone();
            let sha = initial_sha.clone();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                write_workspace_file(
                    &root,
                    &WorkspaceFileWriteRequest {
                        relative_path: "shared.txt".to_string(),
                        content: format!("writer-{idx}"),
                        expected_sha256: Some(sha),
                        force_overwrite: false,
                    },
                )
            })
        })
        .collect();

    let mut ok_count = 0usize;
    let mut conflict_count = 0usize;
    for handle in handles {
        match handle.join().unwrap() {
            Ok(_) => ok_count += 1,
            Err(RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::Conflict)) => {
                conflict_count += 1;
            }
            Err(other) => panic!("expected Ok or Conflict, got {other:?}"),
        }
    }
    assert_eq!(ok_count, 1);
    assert_eq!(conflict_count, 1);
}

#[test]
fn create_file_and_directory_support_nested_paths_and_reject_collisions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();

    let created_file = create_workspace_file(&root, "components/cards/EmptyCard.tsx").unwrap();
    assert_eq!(created_file.relative_path, "components/cards/EmptyCard.tsx");
    assert_eq!(created_file.parent_dir, "components/cards");
    assert_eq!(created_file.kind, WorkspaceReferenceKind::File);
    assert!(root.join("components/cards/EmptyCard.tsx").is_file());
    assert_eq!(
        fs::read_to_string(root.join("components/cards/EmptyCard.tsx")).unwrap(),
        ""
    );

    // Duplicate create must fail with EntryAlreadyExists without truncating existing file.
    fs::write(root.join("components/cards/EmptyCard.tsx"), "keep me").unwrap();
    let dup_file = create_workspace_file(&root, "components/cards/EmptyCard.tsx");
    assert!(matches!(
        dup_file,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryAlreadyExists
        ))
    ));
    assert_eq!(
        fs::read_to_string(root.join("components/cards/EmptyCard.tsx")).unwrap(),
        "keep me"
    );

    let created_dir = create_workspace_directory(&root, "docs/guides/getting-started").unwrap();
    assert_eq!(created_dir.relative_path, "docs/guides/getting-started");
    assert_eq!(created_dir.parent_dir, "docs/guides");
    assert_eq!(created_dir.kind, WorkspaceReferenceKind::Directory);
    assert!(root.join("docs/guides/getting-started").is_dir());

    let dup_dir = create_workspace_directory(&root, "docs/guides/getting-started");
    assert!(matches!(
        dup_dir,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryAlreadyExists
        ))
    ));

    // Creating a file where a parent segment is already a regular file must fail.
    let under_file = create_workspace_file(&root, "components/cards/EmptyCard.tsx/child.ts");
    assert!(matches!(
        under_file,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory
        ))
    ));
}

#[test]
fn rename_workspace_entry_handles_files_dirs_collisions_and_self_descendant() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::create_dir_all(root.join("src/utils")).unwrap();
    fs::write(root.join("src/utils/old.ts"), "export const a = 1;").unwrap();
    fs::write(root.join("src/utils/existing.ts"), "export const b = 2;").unwrap();

    // Collision must return EntryAlreadyExists and keep both files intact.
    let collision = rename_workspace_entry(&root, "src/utils/old.ts", "src/utils/existing.ts");
    assert!(matches!(
        collision,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryAlreadyExists
        ))
    ));
    assert_eq!(
        fs::read_to_string(root.join("src/utils/old.ts")).unwrap(),
        "export const a = 1;"
    );
    assert_eq!(
        fs::read_to_string(root.join("src/utils/existing.ts")).unwrap(),
        "export const b = 2;"
    );

    // Valid file rename.
    let renamed = rename_workspace_entry(&root, "src/utils/old.ts", "src/utils/new.ts").unwrap();
    assert_eq!(renamed.relative_path, "src/utils/new.ts");
    assert_eq!(renamed.parent_dir, "src/utils");
    assert_eq!(renamed.kind, WorkspaceReferenceKind::File);
    assert!(!root.join("src/utils/old.ts").exists());
    assert_eq!(
        fs::read_to_string(root.join("src/utils/new.ts")).unwrap(),
        "export const a = 1;"
    );

    // Cannot rename directory into its own descendant.
    let self_desc = rename_workspace_entry(&root, "src/utils", "src/utils/nested");
    assert!(matches!(
        self_desc,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    // Valid directory rename.
    let renamed_dir = rename_workspace_entry(&root, "src/utils", "src/helpers").unwrap();
    assert_eq!(renamed_dir.relative_path, "src/helpers");
    assert_eq!(renamed_dir.parent_dir, "src");
    assert_eq!(renamed_dir.kind, WorkspaceReferenceKind::Directory);
    assert!(root.join("src/helpers/new.ts").is_file());
}

#[test]
fn trash_workspace_entry_moves_files_and_dirs_to_os_trash() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::create_dir_all(root.join("folder/sub")).unwrap();
    fs::write(root.join("folder/sub/file.txt"), "hello").unwrap();
    fs::write(root.join("solo.txt"), "bye").unwrap();

    // Missing path returns NotFound.
    let missing = trash_workspace_entry(&root, "does-not-exist.txt");
    assert!(matches!(
        missing,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryNotFound
        ))
    ));

    let trashed_file = trash_workspace_entry(&root, "solo.txt").unwrap();
    assert_eq!(trashed_file.relative_path, "solo.txt");
    assert_eq!(trashed_file.parent_dir, "");
    assert_eq!(trashed_file.kind, WorkspaceReferenceKind::File);
    assert!(!root.join("solo.txt").exists());

    let trashed_dir = trash_workspace_entry(&root, "folder").unwrap();
    assert_eq!(trashed_dir.relative_path, "folder");
    assert_eq!(trashed_dir.parent_dir, "");
    assert_eq!(trashed_dir.kind, WorkspaceReferenceKind::Directory);
    assert!(!root.join("folder").exists());
}

#[test]
fn mutations_reject_git_paths_traversal_and_symlink_escapes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    let outside = dunce::canonicalize(outside_dir.path()).unwrap();
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/config"), "git-config").unwrap();
    fs::write(root.join("legit.txt"), "ok").unwrap();
    fs::write(outside.join("secret.txt"), "secret").unwrap();

    for bad in [
        "../outside.txt",
        "/etc/passwd",
        ".git/hooks/pre-commit",
        ".GIT/config",
        ".git./evil",
        "GIT~1/evil",
    ] {
        assert!(
            matches!(
                create_workspace_file(&root, bad),
                Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath
                ))
            ),
            "create_workspace_file should reject {bad}"
        );
        assert!(
            matches!(
                create_workspace_directory(&root, bad),
                Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath
                ))
            ),
            "create_workspace_directory should reject {bad}"
        );
        assert!(
            matches!(
                rename_workspace_entry(&root, "legit.txt", bad),
                Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath
                ))
            ),
            "rename_workspace_entry should reject target {bad}"
        );
        assert!(
            matches!(
                trash_workspace_entry(&root, bad),
                Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath
                ))
            ),
            "trash_workspace_entry should reject {bad}"
        );
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(&outside, root.join("escape-dir")).unwrap();
        symlink(outside.join("secret.txt"), root.join("escape-file.txt")).unwrap();

        assert!(matches!(
            create_workspace_file(&root, "escape-dir/pwned.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(!outside.join("pwned.txt").exists());

        assert!(matches!(
            create_workspace_directory(&root, "escape-dir/new-dir"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(!outside.join("new-dir").exists());

        assert!(matches!(
            rename_workspace_entry(&root, "legit.txt", "escape-dir/moved.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(!outside.join("moved.txt").exists());

        assert!(matches!(
            rename_workspace_entry(&root, "escape-dir/secret.txt", "inside.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(outside.join("secret.txt").is_file());

        assert!(matches!(
            trash_workspace_entry(&root, "escape-dir/secret.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(outside.join("secret.txt").is_file());

        assert!(matches!(
            delete_workspace_entry_permanently(&root, "escape-dir/secret.txt"),
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath
            ))
        ));
        assert!(outside.join("secret.txt").is_file());
    }
}

/// Verifies renaming, trashing, and permanently deleting symlink/junction leaves validates only
/// parent containment without following the leaf, preserving external targets untouched and
/// supporting dangling symlinks cleanly.
#[test]
fn symlink_and_junction_leaves_can_be_renamed_trashed_and_deleted_without_touching_target() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    let outside_dir = tempfile::tempdir().unwrap();
    let outside = dunce::canonicalize(outside_dir.path()).unwrap();
    let external_file = outside.join("secret.txt");
    fs::write(&external_file, "keep-me-intact").unwrap();

    // Directory link (Unix symlink or Windows NTFS junction) works without elevated privileges.
    let dir_link = root.join("linked-outside");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &dir_link).unwrap();
    #[cfg(windows)]
    pamu_platform::process::create_windows_junction(&dir_link, &outside).unwrap();

    // Parent traversal THROUGH the directory link must remain blocked.
    assert!(matches!(
        rename_workspace_entry(&root, "linked-outside/secret.txt", "stolen.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        trash_workspace_entry(&root, "linked-outside/secret.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        delete_workspace_entry_permanently(&root, "linked-outside/secret.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    // Renaming the directory link leaf itself succeeds without modifying the external directory.
    let renamed_dir_link =
        rename_workspace_entry(&root, "linked-outside", "renamed-outside").unwrap();
    assert_eq!(renamed_dir_link.relative_path, "renamed-outside");
    assert!(fs::symlink_metadata(root.join("linked-outside")).is_err());
    assert!(fs::symlink_metadata(root.join("renamed-outside")).is_ok());
    assert_eq!(
        fs::read_to_string(&external_file).unwrap(),
        "keep-me-intact"
    );

    // Permanently deleting the directory link leaf removes ONLY the link, never its target contents.
    let deleted_dir_link = delete_workspace_entry_permanently(&root, "renamed-outside").unwrap();
    assert_eq!(deleted_dir_link.relative_path, "renamed-outside");
    assert!(fs::symlink_metadata(root.join("renamed-outside")).is_err());
    assert!(outside.is_dir());
    assert_eq!(
        fs::read_to_string(&external_file).unwrap(),
        "keep-me-intact"
    );

    // Re-create link and verify trashing the link leaf also leaves external target untouched.
    let trash_link = root.join("trash-linked-outside");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &trash_link).unwrap();
    #[cfg(windows)]
    pamu_platform::process::create_windows_junction(&trash_link, &outside).unwrap();
    let trashed_link = trash_workspace_entry(&root, "trash-linked-outside").unwrap();
    assert_eq!(trashed_link.relative_path, "trash-linked-outside");
    assert!(fs::symlink_metadata(&trash_link).is_err());
    assert!(outside.is_dir());
    assert_eq!(
        fs::read_to_string(&external_file).unwrap(),
        "keep-me-intact"
    );

    // File symlink (pointing outside) and dangling symlink (when host permits creating file symlinks).
    let ext_file_link = root.join("ext-file-link.txt");
    let dangling_link = root.join("dangling-link.txt");
    let file_links_created = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&external_file, &ext_file_link).is_ok()
                && std::os::unix::fs::symlink(outside.join("does-not-exist.txt"), &dangling_link)
                    .is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(&external_file, &ext_file_link).is_ok()
                && std::os::windows::fs::symlink_file(
                    outside.join("does-not-exist.txt"),
                    &dangling_link,
                )
                .is_ok()
        }
    };
    if file_links_created {
        let renamed = rename_workspace_entry(&root, "ext-file-link.txt", "moved-link.txt").unwrap();
        assert_eq!(renamed.relative_path, "moved-link.txt");
        assert_eq!(
            fs::read_to_string(&external_file).unwrap(),
            "keep-me-intact"
        );

        let trashed = trash_workspace_entry(&root, "moved-link.txt").unwrap();
        assert_eq!(trashed.relative_path, "moved-link.txt");
        assert!(fs::symlink_metadata(root.join("moved-link.txt")).is_err());
        assert_eq!(
            fs::read_to_string(&external_file).unwrap(),
            "keep-me-intact"
        );

        let renamed_dangling =
            rename_workspace_entry(&root, "dangling-link.txt", "dangling-renamed.txt").unwrap();
        assert_eq!(renamed_dangling.relative_path, "dangling-renamed.txt");
        let deleted_dangling =
            delete_workspace_entry_permanently(&root, "dangling-renamed.txt").unwrap();
        assert_eq!(deleted_dangling.relative_path, "dangling-renamed.txt");
        assert!(fs::symlink_metadata(root.join("dangling-renamed.txt")).is_err());
    }
}

/// Verifies `TrashUnavailable` classification for OS trash backend errors and verifies permanent
/// deletion removes contained regular files and directories while rejecting `.git` and traversal.
#[test]
fn trash_unavailable_classification_and_permanent_delete_behavior() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::create_dir_all(root.join("nested/deep")).unwrap();
    fs::write(root.join("nested/deep/item.txt"), "bye").unwrap();
    fs::write(root.join("single.txt"), "solo").unwrap();

    // Missing path returns EntryNotFound.
    assert!(matches!(
        delete_workspace_entry_permanently(&root, "missing.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryNotFound
        ))
    ));
    // Traversal and `.git` stay rejected.
    assert!(matches!(
        delete_workspace_entry_permanently(&root, "../escape.txt"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));
    assert!(matches!(
        delete_workspace_entry_permanently(&root, ".git/config"),
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    // Permanent delete removes regular files and directories cleanly.
    let del_file = delete_workspace_entry_permanently(&root, "single.txt").unwrap();
    assert_eq!(del_file.relative_path, "single.txt");
    assert_eq!(del_file.kind, WorkspaceReferenceKind::File);
    assert!(!root.join("single.txt").exists());

    let del_dir = delete_workspace_entry_permanently(&root, "nested").unwrap();
    assert_eq!(del_dir.relative_path, "nested");
    assert_eq!(del_dir.kind, WorkspaceReferenceKind::Directory);
    assert!(!root.join("nested").exists());

    // Platform trash-unavailable error mapping distinguishes `TrashUnavailable` from generic I/O errors.
    let dummy = root.join("probe.txt");
    fs::write(&dummy, "x").unwrap();
    let unknown_err = mutate::map_trash_error(
        &dummy,
        trash::Error::Unknown {
            description: "no trash available".into(),
        },
    );
    assert_eq!(
        unknown_err.code(),
        crate::CommandFailureCode::TrashUnavailable
    );

    #[cfg(windows)]
    {
        for code in [
            0x8027_0035_u32 as i32,
            0x8027_0036_u32 as i32,
            0x8027_0037_u32 as i32,
            0x8027_0038_u32 as i32,
        ] {
            let err = mutate::map_trash_error(
                &dummy,
                trash::Error::Os {
                    code,
                    description: "recycle bin unavailable".into(),
                },
            );
            assert_eq!(err.code(), crate::CommandFailureCode::TrashUnavailable);
        }
        let access_err = mutate::map_trash_error(
            &dummy,
            trash::Error::Os {
                code: 0x8027_0008_u32 as i32,
                description: "access denied".into(),
            },
        );
        assert_eq!(
            access_err.code(),
            crate::CommandFailureCode::WorkspaceEntryUnwritable
        );
    }
}

#[test]
fn workspace_index_cache_invalidate_root_evicts_cached_entries() {
    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::write(root.join("alpha.txt"), "a").unwrap();

    let cache = std::sync::Mutex::new(WorkspaceFileIndexCache::default());
    let first =
        search_cache::search_workspace_files_unlocked(&cache, &root, "alpha", false, None).unwrap();
    assert_eq!(first.entries.len(), 1);
    assert!(cache.lock().unwrap().indices.contains(&root));

    cache.lock().unwrap().invalidate_root(&root);
    assert!(!cache.lock().unwrap().indices.contains(&root));
}

#[test]
fn preview_marks_git_metadata_and_symlinks_non_editable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    let outside = dir.path().join("outside");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(root.join("regular.txt"), "hello\n").unwrap();
    fs::write(root.join(".git/config"), "[core]\n").unwrap();
    fs::write(outside.join("ext.txt"), "external\n").unwrap();

    let regular = read_workspace_file_preview(&root, "regular.txt").unwrap();
    assert!(matches!(
        regular,
        WorkspaceFilePreview::Text {
            editable: true,
            content_sha256: Some(_),
            ..
        }
    ));

    let git_cfg = read_workspace_file_preview(&root, ".git/config").unwrap();
    assert!(matches!(
        git_cfg,
        WorkspaceFilePreview::Text {
            editable: false,
            content_sha256: None,
            ..
        }
    ));

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("ext.txt"), root.join("linked.txt")).unwrap();
        let linked = read_workspace_file_preview(&root, "linked.txt").unwrap();
        assert!(matches!(
            linked,
            WorkspaceFilePreview::Text {
                editable: false,
                content_sha256: None,
                ..
            }
        ));
    }

    #[cfg(windows)]
    {
        let link_dir = root.join("linked-dir");
        if std::os::windows::fs::symlink_dir(&outside, &link_dir).is_err() {
            pamu_platform::process::create_windows_junction(&link_dir, &outside).unwrap();
        }
        let linked = read_workspace_file_preview(&root, "linked-dir/ext.txt").unwrap();
        assert!(matches!(
            linked,
            WorkspaceFilePreview::Text {
                editable: false,
                content_sha256: None,
                ..
            }
        ));
    }
}

/// Verifies `compare_file_names` orders non-hidden names before dotfiles lexicographically
/// and matches end-to-end deterministic traversal order across `scan_workspace_entries` and
/// `grep_workspace_files`.
#[test]
fn compare_file_names_and_walker_preserve_non_hidden_before_hidden_order() {
    use std::ffi::OsStr;

    let mut names = vec![
        OsStr::new(".mcp.json"),
        OsStr::new("src"),
        OsStr::new(".env"),
        OsStr::new("Cargo.toml"),
        OsStr::new("README.md"),
        OsStr::new(".gitignore"),
        OsStr::new("alpha.rs"),
    ];
    names.sort_by(|left, right| search::compare_file_names(left, right));
    assert_eq!(
        names,
        vec![
            OsStr::new("Cargo.toml"),
            OsStr::new("README.md"),
            OsStr::new("alpha.rs"),
            OsStr::new("src"),
            OsStr::new(".env"),
            OsStr::new(".gitignore"),
            OsStr::new(".mcp.json"),
        ]
    );

    let dir = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(dir.path()).unwrap();
    fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(root.join("ignored.txt"), "TOKEN\n").unwrap();
    fs::write(root.join(".env"), "TOKEN=env\n").unwrap();
    fs::write(root.join(".mcp.json"), r#"{"token":"TOKEN"}"#).unwrap();
    fs::write(root.join("Cargo.toml"), "token = \"TOKEN\"\n").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/.hidden.rs"), "// TOKEN\n").unwrap();
    fs::write(root.join("src/a.rs"), "// TOKEN\n").unwrap();
    fs::write(root.join("src/b.rs"), "// TOKEN\n").unwrap();

    let scanned = search::scan_workspace_entries(&root);
    let scanned_paths: Vec<&str> = scanned
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert_eq!(
        scanned_paths,
        vec![
            "Cargo.toml",
            "src",
            "src/a.rs",
            "src/b.rs",
            "src/.hidden.rs",
            ".env",
            ".gitignore",
            ".mcp.json",
        ]
    );

    let grepped = grep_workspace_files(
        &root,
        &WorkspaceGrepRequest {
            query: "TOKEN".into(),
            case_sensitive: true,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    let match_paths: Vec<&str> = grepped
        .matches
        .iter()
        .map(|m| m.relative_path.as_str())
        .collect();
    assert_eq!(
        match_paths,
        vec![
            "Cargo.toml",
            "src/a.rs",
            "src/b.rs",
            "src/.hidden.rs",
            ".env",
            ".mcp.json",
        ]
    );
    assert!(!grepped.truncated);
}

/// Verifies regular subdirectories inserted directly into `visited_dirs` without per-directory
/// canonicalization still prevent symlink cycles from re-traversing already-visited subtrees
/// while traversing nested subdirectories inside external local symlink targets.
#[test]
fn walker_prevents_subdir_symlink_cycles_and_traverses_external_nested_dirs() {
    let outer = tempfile::tempdir().unwrap();
    let workspace = outer.path().join("workspace");
    let external = outer.path().join("external");
    fs::create_dir_all(workspace.join("a/nested")).unwrap();
    fs::write(workspace.join("a/nested/file.txt"), "CYCLE_TOKEN\n").unwrap();
    fs::create_dir_all(external.join("deep/sub")).unwrap();
    fs::write(external.join("deep/sub/ext.txt"), "CYCLE_TOKEN\n").unwrap();

    let linked_external = workspace.join("ext_link");
    let cycle_to_nested = workspace.join("a/nested/loop_back");
    let link_ok = {
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&external, &linked_external).is_ok()
                && symlink(workspace.join("a/nested"), &cycle_to_nested).is_ok()
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::symlink_dir;
            let ok1 = symlink_dir(&external, &linked_external).is_ok()
                || pamu_platform::process::create_windows_junction(&linked_external, &external)
                    .is_ok();
            let ok2 = symlink_dir(workspace.join("a/nested"), &cycle_to_nested).is_ok()
                || pamu_platform::process::create_windows_junction(
                    &cycle_to_nested,
                    &workspace.join("a/nested"),
                )
                .is_ok();
            ok1 && ok2
        }
    };
    if !link_ok {
        return;
    }

    let canonical_ws = dunce::canonicalize(&workspace).unwrap();
    let scanned = search::scan_workspace_entries(&canonical_ws);
    let paths: Vec<&str> = scanned
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(paths.contains(&"a/nested/file.txt"));
    assert!(paths.contains(&"ext_link/deep/sub/ext.txt"));
    assert!(
        !paths.iter().any(|p| p.contains("loop_back/file.txt")),
        "cyclic symlink to already-visited regular subdirectory must not re-traverse its children: {paths:?}"
    );

    let grepped = grep_workspace_files(
        &workspace,
        &WorkspaceGrepRequest {
            query: "CYCLE_TOKEN".into(),
            case_sensitive: true,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    let match_paths: Vec<&str> = grepped
        .matches
        .iter()
        .map(|m| m.relative_path.as_str())
        .collect();
    assert_eq!(
        match_paths,
        vec!["a/nested/file.txt", "ext_link/deep/sub/ext.txt"]
    );
}

/// Verifies Git repositories respect `.gitignore` and `.git/info/exclude` (including from parent
/// monorepo roots) without hard-skipping unignored `build/` or `dist/` directories, while plain
/// non-Git folders retain default build/dependency directory fallbacks.
#[test]
fn git_repo_search_grep_and_listing_honor_gitignore_without_hard_skipping_build_dirs() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(repo.join(".gitignore"), "target/\n").unwrap();
    fs::write(repo.join(".git/info/exclude"), "excluded_dir/\n").unwrap();

    fs::create_dir_all(repo.join("build")).unwrap();
    fs::write(repo.join("build/release.sh"), "echo BUILD_NEEDLE\n").unwrap();
    fs::create_dir_all(repo.join("dist")).unwrap();
    fs::write(
        repo.join("dist/manifest.json"),
        "{\"tag\":\"BUILD_NEEDLE\"}\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join("target/debug")).unwrap();
    fs::write(repo.join("target/debug/out.txt"), "BUILD_NEEDLE ignored\n").unwrap();
    fs::create_dir_all(repo.join("excluded_dir")).unwrap();
    fs::write(
        repo.join("excluded_dir/skip.txt"),
        "BUILD_NEEDLE excluded\n",
    )
    .unwrap();

    let canonical_repo = dunce::canonicalize(&repo).unwrap();
    let scanned = search::scan_workspace_entries(&canonical_repo);
    let paths: Vec<&str> = scanned
        .entries
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert!(
        paths.contains(&"build/release.sh"),
        "unignored build/ in Git repo must be indexed: {paths:?}"
    );
    assert!(
        paths.contains(&"dist/manifest.json"),
        "unignored dist/ in Git repo must be indexed: {paths:?}"
    );
    assert!(!paths.iter().any(|p| p.starts_with("target")));
    assert!(!paths.iter().any(|p| p.starts_with("excluded_dir")));
    assert!(!paths.iter().any(|p| p.split('/').any(|seg| seg == ".git")));

    let grepped = grep_workspace_files(
        &repo,
        &WorkspaceGrepRequest {
            query: "BUILD_NEEDLE".into(),
            case_sensitive: true,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    let grep_paths: Vec<&str> = grepped
        .matches
        .iter()
        .map(|m| m.relative_path.as_str())
        .collect();
    assert_eq!(grep_paths, vec!["build/release.sh", "dist/manifest.json"]);

    let listing = directory::list_workspace_directory(&repo, None).unwrap();
    let is_ignored = |name: &str| {
        listing
            .entries
            .iter()
            .find(|entry| entry.name == name)
            .unwrap()
            .ignored
    };
    assert!(!is_ignored("build"));
    assert!(!is_ignored("dist"));
    assert!(is_ignored("target"));
    assert!(is_ignored("excluded_dir"));

    // Monorepo subdirectory workspace inherits parent repo `.gitignore` while keeping unignored `build/`.
    let sub_ws = repo.join("packages/app");
    fs::create_dir_all(sub_ws.join("build")).unwrap();
    fs::write(sub_ws.join("build/gen.rs"), "// SUB_NEEDLE\n").unwrap();
    fs::create_dir_all(sub_ws.join("target")).unwrap();
    fs::write(sub_ws.join("target/art.rs"), "// SUB_NEEDLE ignored\n").unwrap();

    let sub_grep = grep_workspace_files(
        &sub_ws,
        &WorkspaceGrepRequest {
            query: "SUB_NEEDLE".into(),
            case_sensitive: true,
            regex: false,
            max_results: None,
        },
    )
    .unwrap();
    let sub_paths: Vec<&str> = sub_grep
        .matches
        .iter()
        .map(|m| m.relative_path.as_str())
        .collect();
    assert_eq!(sub_paths, vec!["build/gen.rs"]);

    // Plain non-Git directory still falls back to ignoring heavy build/dependency directories.
    let plain = temp.path().join("plain-folder");
    fs::create_dir_all(plain.join("node_modules/pkg")).unwrap();
    fs::write(plain.join("node_modules/pkg/index.js"), "PLAIN_NEEDLE\n").unwrap();
    fs::create_dir_all(plain.join("src")).unwrap();
    fs::write(plain.join("src/main.rs"), "PLAIN_NEEDLE\n").unwrap();
    let plain_scanned = search::scan_workspace_entries(&dunce::canonicalize(&plain).unwrap());
    let plain_paths: Vec<&str> = plain_scanned
        .entries
        .iter()
        .map(|e| e.relative_path.as_str())
        .collect();
    assert!(plain_paths.contains(&"src/main.rs"));
    assert!(!plain_paths.iter().any(|p| p.contains("node_modules")));
}

/// Verifies per-directory watcher registration errors skip only the failing directory without
/// dropping already-watched or healthy sibling directories.
#[test]
fn watcher_reconcile_skips_single_failing_directory_without_clearing_healthy_watches() {
    use std::collections::HashMap;
    use std::path::PathBuf;

    let existing_good = PathBuf::from("/ws/existing");
    let new_good = PathBuf::from("/ws/healthy");
    let failing_dir = PathBuf::from("/ws/restricted");
    let stale_dir = PathBuf::from("/ws/stale");

    let current = HashMap::from([
        (existing_good.clone(), "existing".to_string()),
        (stale_dir.clone(), "stale".to_string()),
    ]);
    let desired = HashMap::from([
        (existing_good.clone(), "existing".to_string()),
        (new_good.clone(), "healthy".to_string()),
        (failing_dir.clone(), "restricted".to_string()),
    ]);

    let mut unwatched = Vec::new();
    let mut watch_attempts = Vec::new();
    let installed =
        watcher::reconcile_watch_entries(&current, desired, |action, path| match action {
            watcher::WatchAction::Unwatch => {
                unwatched.push(path.to_path_buf());
                Ok(())
            }
            watcher::WatchAction::Watch => {
                watch_attempts.push(path.to_path_buf());
                if path == failing_dir {
                    Err(notify_debouncer_full::notify::Error::generic(
                        "permission denied",
                    ))
                } else {
                    Ok(())
                }
            }
        });

    assert_eq!(unwatched, vec![stale_dir]);
    assert!(watch_attempts.contains(&new_good));
    assert!(watch_attempts.contains(&failing_dir));
    assert!(!watch_attempts.contains(&existing_good));
    assert_eq!(installed.len(), 2);
    assert_eq!(
        installed.get(&existing_good).map(String::as_str),
        Some("existing")
    );
    assert_eq!(
        installed.get(&new_good).map(String::as_str),
        Some("healthy")
    );
    assert!(!installed.contains_key(&failing_dir));
}

/// Verifies `delete_workspace_entry_permanently` removes Windows read-only files and nested
/// read-only directory trees cleanly via shared `remove_entry_no_follow`.
#[test]
fn delete_workspace_entry_permanently_removes_readonly_files_and_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let root = pamu_platform::paths::canonicalize_normalized(dir.path()).unwrap();

    let ro_file = root.join("readonly.txt");
    fs::write(&ro_file, "locked").unwrap();
    let mut perms = fs::metadata(&ro_file).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&ro_file, perms).unwrap();

    let ro_dir = root.join("readonly-dir");
    fs::create_dir_all(&ro_dir).unwrap();
    let nested_ro = ro_dir.join("inner.txt");
    fs::write(&nested_ro, "inner").unwrap();
    let mut nested_perms = fs::metadata(&nested_ro).unwrap().permissions();
    nested_perms.set_readonly(true);
    fs::set_permissions(&nested_ro, nested_perms).unwrap();

    delete_workspace_entry_permanently(&root, "readonly.txt").unwrap();
    assert!(!ro_file.exists());

    delete_workspace_entry_permanently(&root, "readonly-dir").unwrap();
    assert!(!ro_dir.exists());
}

/// Verifies `WorkspaceDirectoryWatcher::sync_watches_for_root` rejects syntactically invalid
/// caller paths fail-fast while skipping missing or non-directory entries without aborting
/// healthy sibling watches.
#[tokio::test]
async fn watcher_sync_skips_invalid_paths_without_aborting_healthy_siblings() {
    let dir = tempfile::tempdir().unwrap();
    let root = pamu_platform::paths::canonicalize_normalized(dir.path()).unwrap();
    fs::create_dir_all(root.join("healthy")).unwrap();
    fs::write(root.join("not-a-dir.txt"), "plain").unwrap();

    let (events_tx, _) = tokio::sync::broadcast::channel(8);
    let cache = std::sync::Arc::new(std::sync::Mutex::new(WorkspaceFileIndexCache::default()));
    let mut watcher = watcher::WorkspaceDirectoryWatcher::new(events_tx, cache);
    let resolved_root = crate::workspace::ResolvedExecutionRoot {
        workspace_id: uuid::Uuid::new_v4(),
        workspace_path: root.clone(),
        worktree_path: None,
        execution_path: root.clone(),
        execution_root_key: crate::workspace::normalize_identity_key(&root.to_string_lossy()),
    };

    for illegal in ["../escape", ".git"] {
        let generation = watcher.begin_sync().expect("sync generation");
        let err = watcher
            .sync_watches_for_root(
                generation,
                Some(resolved_root.clone()),
                &[illegal.to_string(), "healthy".to_string()],
            )
            .expect_err("syntactically invalid caller path must fail fast");
        assert!(matches!(
            err,
            crate::RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath)
        ));
    }

    let generation = watcher.begin_sync().expect("sync generation");
    let watched_count = watcher
        .sync_watches_for_root(
            generation,
            Some(resolved_root),
            &[
                "missing-dir".to_string(),
                "not-a-dir.txt".to_string(),
                "healthy".to_string(),
            ],
        )
        .expect("missing or non-directory entries must not abort healthy watch batch");
    assert_eq!(watched_count, 1);
    watcher.clear();
}
