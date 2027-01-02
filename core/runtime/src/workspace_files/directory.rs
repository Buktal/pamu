//! Single-level lazy directory listing under the read-only workspace path boundary.
//! Returns only direct children of the requested directory (never recursing), hides `.git`
//! metadata noise, follows local non-network symlinks and Windows NTFS junctions while skipping
//! network/UNC, dangling, and cyclic links, evaluates ignore dimming hints via
//! `ignore::gitignore::Gitignore`, enforces `WORKSPACE_DIR_MAX_ENTRIES`, and sorts dirs before files.

use std::{cmp::Ordering, collections::BinaryHeap, fs, path::Path};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use pamu_platform::paths::{
    canonicalize_normalized, is_symlink_or_name_surrogate, is_within_canonical_root,
    resolve_local_canonical_path_from_base,
};
use pamu_provider_api::WorkspaceReferenceKind;

use crate::RuntimeError;

use super::{
    WorkspaceDirectoryEntry, WorkspaceDirectoryListing, canonicalize_workspace_root,
    search::is_common_ignored_entry,
    validate::{
        contains_git_metadata_relative, is_git_metadata_name, resolve_workspace_directory_path,
    },
};

/// Max-heap wrapper keeping the lexicographically smallest `effective_limit` entries during bounded directory scans.
struct OrderedDirectoryEntry(WorkspaceDirectoryEntry);

impl PartialEq for OrderedDirectoryEntry {
    fn eq(&self, other: &Self) -> bool {
        compare_directory_entries(&self.0, &other.0) == Ordering::Equal
    }
}

impl Eq for OrderedDirectoryEntry {}

impl PartialOrd for OrderedDirectoryEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OrderedDirectoryEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        compare_directory_entries(&self.0, &other.0)
    }
}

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
    let in_git_repo = crate::workspace::find_git_dir(&canonical_root).is_some();
    let gitignores = build_ancestor_gitignores(&canonical_root, &target.canonical_path);

    let read_dir = fs::read_dir(&target.canonical_path).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
    })?;

    let mut top_entries: BinaryHeap<OrderedDirectoryEntry> =
        BinaryHeap::with_capacity(effective_limit.min(256));
    let mut truncated = false;

    for child_result in read_dir {
        let Some(entry_item) = build_directory_entry(
            &canonical_root,
            &target.canonical_path,
            &target.relative_path,
            &gitignores,
            in_git_repo,
            child_result,
        ) else {
            continue;
        };

        if top_entries.len() < effective_limit {
            top_entries.push(OrderedDirectoryEntry(entry_item));
        } else {
            truncated = true;
            if let Some(mut worst) = top_entries.peek_mut()
                && compare_directory_entries(&entry_item, &worst.0) == Ordering::Less
            {
                *worst = OrderedDirectoryEntry(entry_item);
            }
        }
    }

    let entries = top_entries
        .into_sorted_vec()
        .into_iter()
        .map(|wrapped| wrapped.0)
        .collect();

    Ok(WorkspaceDirectoryListing {
        relative_dir: target.relative_path,
        entries,
        truncated,
        max_entries: effective_limit,
    })
}

/// Validates and maps one raw `read_dir` child entry into a `WorkspaceDirectoryEntry`.
fn build_directory_entry(
    canonical_root: &Path,
    target_dir_canonical: &Path,
    target_relative_path: &str,
    gitignores: &[Gitignore],
    in_git_repo: bool,
    child_result: std::io::Result<fs::DirEntry>,
) -> Option<WorkspaceDirectoryEntry> {
    let child = child_result.ok()?;
    let file_name = child.file_name();
    let name = file_name.to_str()?;
    if is_git_metadata_name(name) {
        return None;
    }

    let child_path = child.path();
    let symlink_meta = fs::symlink_metadata(&child_path).ok()?;
    let (kind, size_bytes, is_symlink) = if is_symlink_or_name_surrogate(&child_path, &symlink_meta)
        .unwrap_or(true)
    {
        let (resolved_child, _) =
            resolve_local_canonical_path_from_base(target_dir_canonical, Path::new(name)).ok()?;
        if is_within_canonical_root(canonical_root, &resolved_child)
            && contains_git_metadata_relative(canonical_root, &resolved_child)
        {
            return None;
        }
        if resolved_child.is_dir() {
            (WorkspaceReferenceKind::Directory, None, true)
        } else if resolved_child.is_file() {
            let len = fs::metadata(&resolved_child).ok().map(|meta| meta.len());
            (WorkspaceReferenceKind::File, len, true)
        } else {
            return None;
        }
    } else if symlink_meta.is_dir() {
        (WorkspaceReferenceKind::Directory, None, false)
    } else if symlink_meta.is_file() {
        (
            WorkspaceReferenceKind::File,
            Some(symlink_meta.len()),
            false,
        )
    } else {
        return None;
    };

    let relative_path = if target_relative_path.is_empty() {
        name.to_string()
    } else {
        format!("{target_relative_path}/{name}")
    };
    let is_dir = kind == WorkspaceReferenceKind::Directory;
    let hidden = name.starts_with('.');
    let ignored = if in_git_repo {
        name.eq_ignore_ascii_case(".DS_Store")
            || is_ignored_by_chain(gitignores, &child_path, is_dir)
    } else {
        is_common_ignored_entry(name, is_dir)
            || is_ignored_by_chain(gitignores, &child_path, is_dir)
    };

    Some(WorkspaceDirectoryEntry {
        relative_path,
        name: name.to_string(),
        kind,
        size_bytes,
        hidden,
        ignored,
        is_symlink,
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

/// Evaluates per-directory `.gitignore` matchers from deepest to shallowest using relative paths.
pub(super) fn is_ignored_by_chain(
    gitignores: &[Gitignore],
    child_path: &Path,
    is_dir: bool,
) -> bool {
    for matcher in gitignores {
        let Ok(relative) = child_path.strip_prefix(matcher.path()) else {
            continue;
        };
        match matcher.matched_path_or_any_parents(relative, is_dir) {
            ignore::Match::Ignore(_) => return true,
            ignore::Match::Whitelist(_) => return false,
            ignore::Match::None => {}
        }
    }
    false
}

/// Resolves `<git_common_dir>/info/exclude` for both regular repositories and linked worktrees.
fn resolve_git_info_exclude(canonical_root: &Path) -> Option<std::path::PathBuf> {
    let git_dir = crate::workspace::find_git_dir(canonical_root)?;
    let commondir_file = git_dir.join("commondir");
    let common_dir = if commondir_file.is_file() {
        let raw = fs::read_to_string(&commondir_file).ok()?;
        let trimmed = raw.trim();
        let target = Path::new(trimmed);
        let resolved = if target.is_absolute() {
            target.to_path_buf()
        } else {
            git_dir.join(target)
        };
        canonicalize_normalized(&resolved).unwrap_or(resolved)
    } else {
        git_dir
    };
    let exclude = common_dir.join("info").join("exclude");
    exclude.is_file().then_some(exclude)
}

/// Finds the enclosing Git repository working-tree toplevel for `start`, if any.
fn find_git_worktree_toplevel(start: &Path) -> Option<std::path::PathBuf> {
    for ancestor in start.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() || dot_git.is_file() {
            return Some(
                canonicalize_normalized(ancestor).unwrap_or_else(|_| ancestor.to_path_buf()),
            );
        }
    }
    None
}

/// Loads per-directory ancestor `.gitignore` files (anchored to their owning directory, extending
/// up to the enclosing Git repo toplevel when inside a monorepo subdirectory) and
/// `<git_common_dir>/info/exclude`, ordered deepest-to-shallowest for proper override precedence.
pub(super) fn build_ancestor_gitignores(
    canonical_root: &Path,
    target_dir: &Path,
) -> Vec<Gitignore> {
    let repo_toplevel = find_git_worktree_toplevel(canonical_root);
    let stop_root = repo_toplevel
        .as_deref()
        .filter(|top| is_within_canonical_root(top, canonical_root))
        .unwrap_or(canonical_root);
    let mut matchers = Vec::new();
    let mut current = Some(target_dir);
    while let Some(dir) = current {
        if !is_within_canonical_root(stop_root, dir) {
            break;
        }
        let gitignore_path = dir.join(".gitignore");
        if gitignore_path.is_file() {
            let mut builder = GitignoreBuilder::new(dir);
            let _ = builder.add(&gitignore_path);
            if let Ok(matcher) = builder.build() {
                matchers.push(matcher);
            }
        }
        if dir == stop_root {
            break;
        }
        current = dir.parent();
    }
    if let Some(info_exclude) = resolve_git_info_exclude(canonical_root) {
        let mut builder = GitignoreBuilder::new(stop_root);
        let _ = builder.add(&info_exclude);
        if let Ok(matcher) = builder.build() {
            matchers.push(matcher);
        }
    }
    matchers
}
