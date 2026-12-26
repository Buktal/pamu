//! Workspace file scanning powered by `ignore::WalkBuilder` and relevance ranking for `@`
//! reference completion. Honors local `.gitignore` and `.git/info/exclude` rules while exposing
//! hidden config files (`.hidden(false)`), enforces entry and depth bounds, skips `.git` and
//! heavy build/dependency directories, and guards against out-of-workspace and cyclic symlinks.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Instant,
};

use ignore::WalkBuilder;
use nucleo_matcher::{
    Config as NucleoConfig, Matcher as NucleoMatcher, Utf32Str,
    pattern::{AtomKind, CaseMatching, Normalization, Pattern},
};
use pamu_platform::paths::is_within_canonical_root;
use pamu_provider_api::WorkspaceReferenceKind;

use super::{
    CachedWorkspaceIndex, WORKSPACE_INDEX_MAX_ENTRIES, WorkspaceFileEntry,
    validate::{contains_git_metadata_relative, is_git_metadata_name},
};

/// Maximum directory recursion depth during a workspace scan.
pub(super) const MAX_TRAVERSAL_DEPTH: usize = 32;

/// Heavy build, dependency, and cache directories skipped even when no `.gitignore` is present.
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

/// Builds a deterministic, workspace-scoped `ignore::Walk` respecting local `.gitignore` and
/// `.git/info/exclude` rules while keeping hidden config files (e.g. `.mcp.json`, `.env`) visible.
pub(super) fn build_workspace_walker(canonical_root: &Path) -> ignore::Walk {
    WalkBuilder::new(canonical_root)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(MAX_TRAVERSAL_DEPTH))
        .sort_by_file_name(|left, right| {
            let left_hidden = left.to_string_lossy().starts_with('.');
            let right_hidden = right.to_string_lossy().starts_with('.');
            left_hidden.cmp(&right_hidden).then_with(|| left.cmp(right))
        })
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let Some(name) = entry.file_name().to_str() else {
                return false;
            };
            if is_git_metadata_name(name) {
                return false;
            }
            !is_common_ignored_entry(name, entry.file_type().is_some_and(|ft| ft.is_dir()))
        })
        .build()
}

/// Walks a canonical workspace root up to `WORKSPACE_INDEX_MAX_ENTRIES`, honoring `.gitignore`,
/// exposing hidden config files, and enforcing `realpath` boundary + symlink-cycle guards.
pub(super) fn scan_workspace_entries(canonical_root: &Path) -> CachedWorkspaceIndex {
    let mut entries = Vec::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
    visited_dirs.insert(canonical_root.to_path_buf());
    let mut truncated_index = false;

    for result in build_workspace_walker(canonical_root) {
        let Ok(entry) = result else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        let Some(name_str) = entry.file_name().to_str() else {
            continue;
        };
        let Ok(rel_path) = entry.path().strip_prefix(canonical_root) else {
            continue;
        };
        let Some(relative_path) = to_posix_relative_path(rel_path) else {
            continue;
        };

        let kind = if file_type.is_symlink() {
            let Ok(resolved) = dunce::canonicalize(entry.path()) else {
                continue;
            };
            if !is_within_canonical_root(canonical_root, &resolved)
                || contains_git_metadata_relative(canonical_root, &resolved)
            {
                continue;
            }
            if resolved.is_dir() {
                visited_dirs.insert(resolved);
                WorkspaceReferenceKind::Directory
            } else if resolved.is_file() {
                WorkspaceReferenceKind::File
            } else {
                continue;
            }
        } else if file_type.is_dir() {
            let canonical_child =
                dunce::canonicalize(entry.path()).unwrap_or_else(|_| entry.path().to_path_buf());
            if !visited_dirs.insert(canonical_child) {
                continue;
            }
            WorkspaceReferenceKind::Directory
        } else if file_type.is_file() {
            WorkspaceReferenceKind::File
        } else {
            continue;
        };

        if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
            truncated_index = true;
            break;
        }
        entries.push(WorkspaceFileEntry {
            relative_path,
            label: name_str.to_string(),
            kind,
        });
    }

    CachedWorkspaceIndex {
        entries,
        truncated_index,
        scanned_at: Instant::now(),
    }
}

/// Converts a relative filesystem path into normalized POSIX slash form, rejecting non-UTF-8 paths.
pub(super) fn to_posix_relative_path(rel_path: &Path) -> Option<String> {
    let raw = rel_path.to_str()?;
    let normalized = raw.replace('\\', "/");
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

/// Checks whether an entry name matches common build/dependency directory noise or OS files
/// like `.DS_Store`, without falsely matching regular files such as Bazel `BUILD` or `target`.
pub(super) fn is_common_ignored_entry(name: &str, is_dir: bool) -> bool {
    if name.eq_ignore_ascii_case(".DS_Store") {
        return true;
    }
    is_dir
        && IGNORED_ENTRY_NAMES
            .iter()
            .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

/// Normalizes a user `@` query into POSIX slash form without leading `./` or `/`,
/// preserving letter case so `nucleo-matcher` smart-case matching stays effective.
pub(super) fn normalize_search_query(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    replaced
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

/// Filters and ranks cached workspace entries for `normalized_query` via `nucleo-matcher`
/// (`Config::DEFAULT.match_paths()` with smart-case and Unicode normalization), returning at most `limit` items.
pub(super) fn rank_entries(
    cached: &CachedWorkspaceIndex,
    normalized_query: &str,
    limit: usize,
) -> (Vec<WorkspaceFileEntry>, bool) {
    if normalized_query.is_empty() {
        let total = cached.entries.len();
        let is_hidden_entry = |entry: &&WorkspaceFileEntry| {
            entry
                .relative_path
                .split('/')
                .any(|seg| seg.starts_with('.'))
        };
        let mut results: Vec<WorkspaceFileEntry> = cached
            .entries
            .iter()
            .filter(|entry| !is_hidden_entry(entry))
            .take(limit)
            .cloned()
            .collect();
        if results.len() < limit {
            let remaining = limit - results.len();
            results.extend(
                cached
                    .entries
                    .iter()
                    .filter(is_hidden_entry)
                    .take(remaining)
                    .cloned(),
            );
        }
        return (results, cached.truncated_index || total > limit);
    }

    let mut matcher = NucleoMatcher::new(NucleoConfig::DEFAULT.match_paths());
    let pattern = Pattern::new(
        normalized_query,
        CaseMatching::Smart,
        Normalization::Smart,
        AtomKind::Fuzzy,
    );
    let mut utf32_buf = Vec::new();

    let mut scored: Vec<(u32, usize, &WorkspaceFileEntry)> = Vec::new();
    for entry in &cached.entries {
        let haystack = Utf32Str::new(&entry.relative_path, &mut utf32_buf);
        if let Some(score) = pattern.score(haystack, &mut matcher) {
            scored.push((score, entry.relative_path.len(), entry));
        }
    }
    scored.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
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
