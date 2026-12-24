//! Fail-closed workspace boundary verification, deterministic project config/hook/extension
//! SHA-256 digest computation, and honest read-only native config notices.

use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::read_bounded_regular_file,
    paths::{is_symlink_or_reparse_point, is_within_canonical_root},
};
use pamu_provider_api::NativeWorkspaceConfigNoticeRule;

use crate::extensions::{WorkspaceNativeConfigNotice, compute_declaration_digest};

/// Maximum raw project config file size read from disk (1 MiB).
const MAX_PROJECT_CONFIG_FILE_BYTES: u64 = 1024 * 1024;

/// Maximum number of hook or extension files hashed per root directory for project trust digests.
const MAX_HOOK_EXTENSION_FILES_PER_DIR: usize = 64;

/// Maximum bytes read from a single hook or extension file when hashing project trust digests (256 KiB).
const MAX_HOOK_EXTENSION_FILE_BYTES: usize = 256 * 1024;

/// Maximum relative directory traversal depth under `.claude/hooks` and `.pi/extensions`.
const MAX_HOOK_EXTENSION_DIR_DEPTH: usize = 8;

/// Verifies `candidate` stays strictly within `execution_root` and rejects symlinks/NTFS junctions (Fail-Closed).
pub(super) fn is_within_workspace_boundary(
    execution_root: &Path,
    candidate: &Path,
    is_symlink: bool,
) -> bool {
    if is_symlink {
        return false;
    }
    let Ok(canonical_root) = dunce::canonicalize(execution_root) else {
        return false;
    };
    let Ok(meta) = fs::symlink_metadata(candidate) else {
        return false;
    };
    if is_symlink_or_reparse_point(&meta) {
        return false;
    }
    let Ok(canonical_target) = dunce::canonicalize(candidate) else {
        return false;
    };
    is_within_canonical_root(&canonical_root, &canonical_target)
}

/// Computes a deterministic SHA-256 digest over native project config, hook, and extension files inside `execution_root`.
/// Returns an empty string (fail-closed) if any present entry violates size/depth/count bounds, is a symlink/reparse point,
/// is non-UTF-8, or cannot be read.
pub fn compute_workspace_project_config_digest(execution_root: &Path) -> String {
    const CONFIG_PATHS: &[&str] = &[
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".codex/config.toml",
        "opencode.json",
        ".opencode/opencode.json",
        ".pi/settings.json",
        ".gemini/settings.json",
        ".pamu/worktree-setup.json",
    ];
    let mut payload = String::new();
    for rel in CONFIG_PATHS {
        let full = execution_root.join(rel);
        match fs::symlink_metadata(&full) {
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(_) => return String::new(),
            Ok(meta) => {
                if !is_within_workspace_boundary(
                    execution_root,
                    &full,
                    meta.file_type().is_symlink(),
                ) || !meta.is_file()
                {
                    return String::new();
                }
                let Some(digest) = read_bounded_file_digest(&full, MAX_PROJECT_CONFIG_FILE_BYTES)
                else {
                    return String::new();
                };
                payload.push_str(rel);
                payload.push(':');
                payload.push_str(&digest);
                payload.push('\n');
            }
        }
    }
    if !append_bounded_dir_file_digests(execution_root, ".claude/hooks", &mut payload)
        || !append_bounded_dir_file_digests(execution_root, ".pi/extensions", &mut payload)
    {
        return String::new();
    }
    compute_declaration_digest(payload.as_bytes())
}

/// Appends deterministic SHA-256 hashes of regular files under `rel_dir`, returning `false` on any boundary or cap anomaly.
fn append_bounded_dir_file_digests(
    execution_root: &Path,
    rel_dir: &str,
    payload: &mut String,
) -> bool {
    let dir_path = execution_root.join(rel_dir);
    let dir_meta = match fs::symlink_metadata(&dir_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return true,
        Err(_) => return false,
    };
    if !dir_meta.is_dir()
        || !is_within_workspace_boundary(
            execution_root,
            &dir_path,
            dir_meta.file_type().is_symlink(),
        )
    {
        return false;
    }
    let mut stack = vec![(dir_path, rel_dir.to_string(), 0usize)];
    let mut file_count = 0usize;
    while let Some((curr_dir, curr_rel, depth)) = stack.pop() {
        let Some(entries) = sorted_dir_entries(&curr_dir) else {
            return false;
        };
        let mut subdirs = Vec::new();
        for (name, child_path) in entries {
            let Ok(meta) = fs::symlink_metadata(&child_path) else {
                return false;
            };
            if is_symlink_or_reparse_point(&meta)
                || !is_within_workspace_boundary(execution_root, &child_path, false)
            {
                return false;
            }
            let child_rel = format!("{curr_rel}/{name}");
            if meta.is_dir() {
                if depth >= MAX_HOOK_EXTENSION_DIR_DEPTH {
                    return false;
                }
                subdirs.push((child_path, child_rel, depth + 1));
            } else if meta.is_file() {
                if file_count >= MAX_HOOK_EXTENSION_FILES_PER_DIR {
                    return false;
                }
                let Some(digest) =
                    read_bounded_file_digest(&child_path, MAX_HOOK_EXTENSION_FILE_BYTES as u64)
                else {
                    return false;
                };
                payload.push_str(&format!("{child_rel}:{digest}\n"));
                file_count += 1;
            } else {
                return false;
            }
        }
        for sub in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
    true
}

/// Lists valid UTF-8 directory entries sorted lexicographically; returns `None` on I/O errors or non-UTF-8 names.
fn sorted_dir_entries(dir: &Path) -> Option<Vec<(String, PathBuf)>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        entries.push((name, entry.path()));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Some(entries)
}

/// Hashes a regular file up to `max_bytes`; returns `None` if unreadable, non-file, or exceeding `max_bytes`.
fn read_bounded_file_digest(path: &Path, max_bytes: u64) -> Option<String> {
    let buf = read_bounded_regular_file(path, max_bytes).ok()?;
    Some(compute_declaration_digest(&buf))
}

/// Evaluates adapter-declared native workspace config notice rules against `execution_root`.
pub fn discover_native_config_notices(
    execution_root: &Path,
    rules: &[NativeWorkspaceConfigNoticeRule],
) -> Vec<WorkspaceNativeConfigNotice> {
    let mut notices = Vec::new();
    for rule in rules {
        if rule.always_emit || execution_root.join(rule.relative_path).is_file() {
            notices.push(WorkspaceNativeConfigNotice {
                provider: rule.provider.to_string(),
                relative_path: rule.relative_path.to_string(),
                summary: rule.summary.to_string(),
            });
        }
    }
    notices
}
