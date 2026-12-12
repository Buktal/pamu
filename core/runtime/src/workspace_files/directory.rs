//! Single-level lazy directory listing under the unified workspace path boundary.
//! Returns only direct children of the requested directory (never recursing), excludes `.git`
//! metadata and out-of-workspace/dangling/cyclic symlinks, evaluates ignore dimming hints via
//! `ignore::gitignore::Gitignore`, enforces `WORKSPACE_DIR_MAX_ENTRIES`, and sorts dirs before files.

use std::{cmp::Ordering, fs, path::Path};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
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
    let gitignore = build_ancestor_gitignore(&canonical_root, &target.canonical_path);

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
            || gitignore.as_ref().is_some_and(|matcher| {
                matcher
                    .matched_path_or_any_parents(&child_path, is_dir)
                    .is_ignore()
            });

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

/// Loads `.git/info/exclude` and ancestor `.gitignore` files from `canonical_root` down to `target_dir`.
fn build_ancestor_gitignore(canonical_root: &Path, target_dir: &Path) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(canonical_root);
    let mut loaded_any = false;

    let info_exclude = canonical_root.join(".git").join("info").join("exclude");
    if info_exclude.is_file() {
        let _ = builder.add(&info_exclude);
        loaded_any = true;
    }

    // Walk ancestor chain from root down to `target_dir` so nested `.gitignore` rules override parent rules.
    let mut chain = Vec::new();
    let mut current = Some(target_dir);
    while let Some(dir) = current {
        chain.push(dir);
        if dir == canonical_root {
            break;
        }
        current = dir.parent();
    }
    chain.reverse();

    for dir in chain {
        let gitignore_path = dir.join(".gitignore");
        if gitignore_path.is_file() {
            let _ = builder.add(&gitignore_path);
            loaded_any = true;
        }
    }

    if !loaded_any {
        return None;
    }
    builder.build().ok()
}
