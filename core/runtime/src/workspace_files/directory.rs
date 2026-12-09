//! Single-level lazy directory listing under the unified workspace path boundary.
//! Returns only direct children of the requested directory (never recursing), excludes `.git`
//! metadata and out-of-workspace/dangling/cyclic symlinks, marks hidden and ignored entries,
//! enforces a per-directory cap (`WORKSPACE_DIR_MAX_ENTRIES`), and sorts directories before files.

use std::{
    cmp::Ordering,
    fs::{self, File},
    io::Read,
    path::Path,
};

use pamu_provider_api::{WorkspaceReferenceKind, util::is_within_canonical_root};

use crate::RuntimeError;

use super::{
    WorkspaceDirectoryEntry, WorkspaceDirectoryListing, canonicalize_workspace_root,
    search::is_common_ignored_name,
    validate::{
        contains_git_metadata_relative, is_git_metadata_name, resolve_workspace_directory_path,
    },
};

/// Maximum number of direct child entries returned for one lazy directory expansion.
pub const WORKSPACE_DIR_MAX_ENTRIES: usize = 2_000;

/// Maximum bytes read from a workspace root `.gitignore` for lightweight ignore indicator matching.
const MAX_ROOT_GITIGNORE_BYTES: u64 = 64 * 1024;

/// Lightweight parsed rule from a workspace root `.gitignore` for UI dimming hints.
enum IgnoreRule {
    ExactName {
        name: String,
        dir_only: bool,
        root_only: bool,
    },
    Suffix {
        suffix: String,
        dir_only: bool,
        root_only: bool,
    },
    RelativePrefix {
        path: String,
        dir_only: bool,
    },
}

/// Lists direct children of `relative_dir` inside `workspace_root` using the default `WORKSPACE_DIR_MAX_ENTRIES` cap.
pub(crate) fn list_workspace_directory(
    workspace_root: &Path,
    relative_dir: Option<&str>,
) -> Result<WorkspaceDirectoryListing, RuntimeError> {
    list_workspace_directory_with_limit(workspace_root, relative_dir, WORKSPACE_DIR_MAX_ENTRIES)
}

/// Lists direct children of `relative_dir` inside `workspace_root`, capping results at `max_entries`.
pub(crate) fn list_workspace_directory_with_limit(
    workspace_root: &Path,
    relative_dir: Option<&str>,
    max_entries: usize,
) -> Result<WorkspaceDirectoryListing, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let target = resolve_workspace_directory_path(&canonical_root, relative_dir)?;
    let effective_limit = max_entries.max(1);
    let ignore_rules = load_root_gitignore_rules(&canonical_root);

    let read_dir = fs::read_dir(&target.canonical_path).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
    })?;

    let mut entries = Vec::new();
    let mut truncated = false;

    for child_result in read_dir {
        let Ok(child) = child_result else {
            continue;
        };
        let file_name = child.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if is_git_metadata_name(name) {
            continue;
        }
        let Ok(file_type) = child.file_type() else {
            continue;
        };

        let child_path = child.path();
        let (kind, size_bytes, is_symlink) = if file_type.is_symlink() {
            let Ok(resolved_child) = dunce::canonicalize(&child_path) else {
                // Skip dangling, cyclic, or unreadable symlinks.
                continue;
            };
            if !is_within_canonical_root(&canonical_root, &resolved_child)
                || contains_git_metadata_relative(&canonical_root, &resolved_child)
            {
                // Never expose symlinks pointing outside the workspace or into `.git`.
                continue;
            }
            if resolved_child.is_dir() {
                (WorkspaceReferenceKind::Directory, None, true)
            } else if resolved_child.is_file() {
                let len = fs::metadata(&resolved_child).ok().map(|meta| meta.len());
                (WorkspaceReferenceKind::File, len, true)
            } else {
                continue;
            }
        } else if file_type.is_dir() {
            (WorkspaceReferenceKind::Directory, None, false)
        } else if file_type.is_file() {
            let len = child.metadata().ok().map(|meta| meta.len());
            (WorkspaceReferenceKind::File, len, false)
        } else {
            continue;
        };

        if entries.len() >= effective_limit {
            truncated = true;
            break;
        }

        let relative_path = if target.relative_path.is_empty() {
            name.to_string()
        } else {
            format!("{}/{name}", target.relative_path)
        };
        let is_dir = kind == WorkspaceReferenceKind::Directory;
        let hidden = name.starts_with('.');
        let ignored = is_common_ignored_name(name)
            || matches_ignore_rules(&ignore_rules, name, &relative_path, is_dir);

        entries.push(WorkspaceDirectoryEntry {
            relative_path,
            name: name.to_string(),
            kind,
            size_bytes,
            hidden,
            ignored,
            is_symlink,
        });
    }

    entries.sort_by(compare_directory_entries);

    Ok(WorkspaceDirectoryListing {
        relative_dir: target.relative_path,
        entries,
        truncated,
        max_entries: effective_limit,
    })
}

/// Orders directories before files, then case-insensitively by name with exact-name tie-breaking.
fn compare_directory_entries(
    left: &WorkspaceDirectoryEntry,
    right: &WorkspaceDirectoryEntry,
) -> Ordering {
    let left_rank = u8::from(left.kind != WorkspaceReferenceKind::Directory);
    let right_rank = u8::from(right.kind != WorkspaceReferenceKind::Directory);
    left_rank
        .cmp(&right_rank)
        .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
        .then_with(|| left.name.cmp(&right.name))
}

/// Reads and parses lightweight ignore hint rules from the workspace root `.gitignore`, if present.
fn load_root_gitignore_rules(canonical_root: &Path) -> Vec<IgnoreRule> {
    let path = canonical_root.join(".gitignore");
    let Ok(file) = File::open(&path) else {
        return Vec::new();
    };
    let mut raw = String::new();
    if file
        .take(MAX_ROOT_GITIGNORE_BYTES)
        .read_to_string(&mut raw)
        .is_err()
    {
        return Vec::new();
    }

    let mut rules = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
            continue;
        }
        let dir_only = trimmed.ends_with('/');
        let root_only = trimmed.starts_with('/');
        let pattern = trimmed.trim_start_matches('/').trim_end_matches('/');
        if pattern.is_empty() {
            continue;
        }
        if let Some(suffix) = pattern.strip_prefix('*')
            && !suffix.contains('*')
            && !suffix.contains('/')
            && !suffix.is_empty()
        {
            rules.push(IgnoreRule::Suffix {
                suffix: suffix.to_lowercase(),
                dir_only,
                root_only,
            });
        } else if pattern.contains('/') {
            if !pattern.contains('*') {
                rules.push(IgnoreRule::RelativePrefix {
                    path: pattern.to_lowercase(),
                    dir_only,
                });
            }
        } else if !pattern.contains('*') {
            rules.push(IgnoreRule::ExactName {
                name: pattern.to_lowercase(),
                dir_only,
                root_only,
            });
        }
    }
    rules
}

/// Evaluates whether a single entry matches any lightweight root `.gitignore` hint rule.
fn matches_ignore_rules(
    rules: &[IgnoreRule],
    name: &str,
    relative_path: &str,
    is_dir: bool,
) -> bool {
    if rules.is_empty() {
        return false;
    }
    let name_lower = name.to_lowercase();
    let rel_lower = relative_path.to_lowercase();
    let at_root = !relative_path.contains('/');

    rules.iter().any(|rule| match rule {
        IgnoreRule::ExactName {
            name: target,
            dir_only,
            root_only,
        } => (!dir_only || is_dir) && (!root_only || at_root) && name_lower == *target,
        IgnoreRule::Suffix {
            suffix,
            dir_only,
            root_only,
        } => (!dir_only || is_dir) && (!root_only || at_root) && name_lower.ends_with(suffix),
        IgnoreRule::RelativePrefix { path, dir_only } => {
            (!dir_only || is_dir) && rel_lower == *path
        }
    })
}
