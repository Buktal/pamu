//! Breadth-first workspace file scanning and relevance ranking for `@` reference completion.
//! Enforces entry and depth bounds, skips `.git` and common build/dependency directories,
//! and guards against out-of-workspace symlinks and symlink cycles.

use std::{
    collections::{HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

use pamu_provider_api::util::is_within_canonical_root;

use pamu_provider_api::WorkspaceReferenceKind;

use super::WorkspaceFileEntry;

use super::{
    CachedWorkspaceIndex, WORKSPACE_INDEX_MAX_ENTRIES,
    validate::{contains_git_metadata_relative, is_git_metadata_name},
};

/// Maximum directory recursion depth during a workspace scan.
const MAX_TRAVERSAL_DEPTH: usize = 32;

/// Directory and noise names skipped during `@` workspace file indexing.
const IGNORED_ENTRY_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    "build",
    ".turbo",
    ".cache",
    ".nuxt",
    ".output",
    ".venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "coverage",
    ".parcel-cache",
    ".svelte-kit",
    ".DS_Store",
];

/// Walks a canonical workspace root breadth-first up to `WORKSPACE_INDEX_MAX_ENTRIES`,
/// excluding ignored directories and enforcing `realpath` boundary + symlink-cycle guards.
pub(super) fn scan_workspace_entries(canonical_root: &Path) -> CachedWorkspaceIndex {
    let mut entries = Vec::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
    visited_dirs.insert(canonical_root.to_path_buf());
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((canonical_root.to_path_buf(), String::new(), 0));
    let mut truncated_index = false;

    while let Some((dir_path, rel_prefix, depth)) = queue.pop_front() {
        if depth >= MAX_TRAVERSAL_DEPTH {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir_path) else {
            continue;
        };

        let mut children: Vec<fs::DirEntry> = read_dir.filter_map(Result::ok).collect();
        children.sort_by_key(|entry| entry.file_name());

        for child in children {
            let file_name = child.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if should_ignore_name(name_str) {
                continue;
            }
            let Ok(file_type) = child.file_type() else {
                continue;
            };

            let child_path = child.path();
            let relative_path = if rel_prefix.is_empty() {
                name_str.to_string()
            } else {
                format!("{rel_prefix}/{name_str}")
            };

            if file_type.is_symlink() {
                let Ok(resolved) = dunce::canonicalize(&child_path) else {
                    continue;
                };
                if !is_within_canonical_root(canonical_root, &resolved)
                    || contains_git_metadata_relative(canonical_root, &resolved)
                {
                    continue;
                }
                if resolved.is_dir() {
                    if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                        truncated_index = true;
                        break;
                    }
                    entries.push(WorkspaceFileEntry {
                        relative_path: relative_path.clone(),
                        label: name_str.to_string(),
                        kind: WorkspaceReferenceKind::Directory,
                    });
                    if visited_dirs.insert(resolved.clone()) {
                        queue.push_back((resolved, relative_path, depth + 1));
                    }
                } else if resolved.is_file() {
                    if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                        truncated_index = true;
                        break;
                    }
                    entries.push(WorkspaceFileEntry {
                        relative_path,
                        label: name_str.to_string(),
                        kind: WorkspaceReferenceKind::File,
                    });
                }
                continue;
            }

            if file_type.is_dir() {
                if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                    truncated_index = true;
                    break;
                }
                entries.push(WorkspaceFileEntry {
                    relative_path: relative_path.clone(),
                    label: name_str.to_string(),
                    kind: WorkspaceReferenceKind::Directory,
                });
                let canonical_child =
                    dunce::canonicalize(&child_path).unwrap_or_else(|_| child_path.clone());
                if visited_dirs.insert(canonical_child) {
                    queue.push_back((child_path, relative_path, depth + 1));
                }
            } else if file_type.is_file() {
                if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                    truncated_index = true;
                    break;
                }
                entries.push(WorkspaceFileEntry {
                    relative_path,
                    label: name_str.to_string(),
                    kind: WorkspaceReferenceKind::File,
                });
            }
        }

        if truncated_index {
            break;
        }
    }

    CachedWorkspaceIndex {
        entries,
        truncated_index,
        scanned_at: Instant::now(),
    }
}

/// Checks whether a directory or file name matches `.git` metadata or common ignored build/dependency directories.
fn should_ignore_name(name: &str) -> bool {
    is_git_metadata_name(name) || is_common_ignored_name(name)
}

/// Checks whether a directory or file name matches common build, dependency, or cache noise entries.
pub(super) fn is_common_ignored_name(name: &str) -> bool {
    IGNORED_ENTRY_NAMES
        .iter()
        .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

/// Normalizes a user `@` query into lowercase POSIX slash form without leading `./` or `/`.
pub(super) fn normalize_search_query(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    let stripped = replaced.trim_start_matches("./").trim_start_matches('/');
    stripped.to_lowercase()
}

/// Filters and ranks cached workspace entries for `normalized_query`, returning at most `limit` items.
pub(super) fn rank_entries(
    cached: &CachedWorkspaceIndex,
    normalized_query: &str,
    limit: usize,
) -> (Vec<WorkspaceFileEntry>, bool) {
    if normalized_query.is_empty() {
        let total = cached.entries.len();
        let results = cached.entries.iter().take(limit).cloned().collect();
        return (results, cached.truncated_index || total > limit);
    }

    let mut scored: Vec<(u32, usize, &WorkspaceFileEntry)> = Vec::new();
    for entry in &cached.entries {
        if let Some(score) = score_entry(entry, normalized_query) {
            scored.push((score, entry.relative_path.len(), entry));
        }
    }
    scored.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| left.1.cmp(&right.1))
            .then_with(|| left.2.relative_path.cmp(&right.2.relative_path))
    });

    let total_matched = scored.len();
    let results = scored
        .into_iter()
        .take(limit)
        .map(|(_, _, entry)| entry.clone())
        .collect();
    (results, cached.truncated_index || total_matched > limit)
}

/// Computes a lower-is-better relevance score for `entry` against `normalized_query`, or `None` on mismatch.
fn score_entry(entry: &WorkspaceFileEntry, normalized_query: &str) -> Option<u32> {
    let label_lower = entry.label.to_lowercase();
    let path_lower = entry.relative_path.to_lowercase();

    if label_lower == normalized_query {
        return Some(0);
    }
    if path_lower == normalized_query {
        return Some(1);
    }
    if label_lower.starts_with(normalized_query) {
        return Some(10 + (label_lower.len() - normalized_query.len()) as u32);
    }
    if let Some(idx) = label_lower.find(normalized_query) {
        return Some(100 + idx as u32);
    }
    if path_lower.starts_with(normalized_query) {
        return Some(200 + (path_lower.len() - normalized_query.len()) as u32);
    }
    if let Some(idx) = path_lower.find(normalized_query) {
        return Some(300 + idx as u32);
    }
    subsequence_score(&path_lower, normalized_query).map(|gap| 500 + gap)
}

/// Matches `query` as an ordered character subsequence of `haystack`, returning the accumulated gap penalty.
fn subsequence_score(haystack: &str, query: &str) -> Option<u32> {
    let mut search_from = 0usize;
    let mut penalty = 0u32;
    for ch in query.chars() {
        let rest = &haystack[search_from..];
        let found = rest.find(ch)?;
        penalty = penalty.saturating_add(found as u32);
        search_from += found + ch.len_utf8();
    }
    Some(penalty)
}
