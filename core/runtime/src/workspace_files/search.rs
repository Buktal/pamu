//! Workspace file scanning powered by `ignore::WalkBuilder` and relevance ranking for `@`
//! reference completion. Honors local `.gitignore` and `.git/info/exclude` rules while exposing
//! hidden config files (`.hidden(false)`), enforces entry and depth bounds, skips `.git` and
//! heavy build/dependency directories, follows local non-network symlinks and Windows NTFS
//! junctions using a visited canonical directory set to prevent cycles, and blocks UNC/network paths.

use std::{
    cmp::Ordering,
    collections::{HashSet, VecDeque},
    ffi::OsStr,
    fs,
    ops::ControlFlow,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};

use ignore::WalkBuilder;
use nucleo_matcher::{
    Config as NucleoConfig, Matcher as NucleoMatcher, Utf32Str,
    pattern::{AtomKind, CaseMatching, Normalization, Pattern},
};
#[cfg(windows)]
use pamu_platform::paths::is_symlink_or_name_surrogate;
use pamu_platform::paths::{is_within_canonical_root, resolve_local_canonical_path_from_base};
use pamu_provider_api::WorkspaceReferenceKind;

use super::{
    CachedWorkspaceIndex, WORKSPACE_INDEX_MAX_ENTRIES, WorkspaceFileEntry,
    directory::{build_ancestor_gitignores, is_ignored_by_chain},
    validate::{contains_git_metadata_relative, is_git_metadata_name},
};

/// Maximum directory recursion depth during a workspace scan.
pub(super) const MAX_TRAVERSAL_DEPTH: usize = 32;

/// One entry yielded by [`walk_readonly_workspace`] with its already-verified local target path.
pub(super) struct WalkedWorkspaceEntry {
    pub(super) target_path: PathBuf,
    pub(super) relative_path: String,
    pub(super) label: String,
    pub(super) kind: WorkspaceReferenceKind,
}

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

/// Queued directory segment traversed during breadth-first read-only workspace walking.
struct ScanSegment {
    scan_dir: PathBuf,
    virtual_prefix: String,
    base_depth: usize,
}

/// Shared traversal state passed while validating deferred symlinks and NTFS junctions.
struct WalkTraversalState<'a> {
    canonical_root: &'a Path,
    visited_dirs: &'a Arc<Mutex<HashSet<PathBuf>>>,
    queue: &'a mut VecDeque<ScanSegment>,
}

/// Walks `canonical_root` under the read-only boundary without letting `walkdir` touch symlinks
/// or NTFS junctions directly; collects links per root, verifies local non-network targets,
/// prevents cycles via `visited_dirs`, skips `.git` noise, and respects `.gitignore` rules.
pub(super) fn walk_readonly_workspace<F>(canonical_root: &Path, mut on_entry: F)
where
    F: FnMut(WalkedWorkspaceEntry) -> ControlFlow<()>,
{
    let visited_dirs = Arc::new(Mutex::new(HashSet::new()));
    visited_dirs
        .lock()
        .expect("lock poisoned")
        .insert(canonical_root.to_path_buf());
    let mut queue = VecDeque::new();
    queue.push_back(ScanSegment {
        scan_dir: canonical_root.to_path_buf(),
        virtual_prefix: String::new(),
        base_depth: 0,
    });

    while let Some(segment) = queue.pop_front() {
        let remaining_depth = MAX_TRAVERSAL_DEPTH.saturating_sub(segment.base_depth);
        if remaining_depth == 0 {
            continue;
        }
        let pending_links: Arc<Mutex<Vec<(PathBuf, usize)>>> = Arc::new(Mutex::new(Vec::new()));
        let walker = build_segment_walker(
            &segment.scan_dir,
            remaining_depth,
            Arc::clone(&visited_dirs),
            Arc::clone(&pending_links),
        );
        if walk_regular_entries(
            &segment.scan_dir,
            &segment.virtual_prefix,
            walker,
            &mut on_entry,
        )
        .is_break()
        {
            return;
        }
        let mut state = WalkTraversalState {
            canonical_root,
            visited_dirs: &visited_dirs,
            queue: &mut queue,
        };
        if process_pending_links(&segment, pending_links, &mut state, &mut on_entry).is_break() {
            return;
        }
    }
}

/// Classification result for one directory entry inspected inside `filter_entry`.
enum WalkEntryKind {
    Regular { is_dir: bool },
    DeferredLink,
    Skip,
}

/// Compares directory entry names placing non-hidden entries before dotfiles without heap allocations.
pub(super) fn compare_file_names(left: &OsStr, right: &OsStr) -> Ordering {
    let left_hidden = left.as_encoded_bytes().starts_with(b".");
    let right_hidden = right.as_encoded_bytes().starts_with(b".");
    left_hidden.cmp(&right_hidden).then_with(|| left.cmp(right))
}

/// Classifies one `ignore::DirEntry`, reading `readdir` `file_type` on Unix (falling back to
/// `fs::symlink_metadata` only when absent) and checking Windows name-surrogate reparse points.
fn classify_walk_entry(entry: &ignore::DirEntry) -> WalkEntryKind {
    #[cfg(windows)]
    {
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            return WalkEntryKind::Skip;
        };
        if is_symlink_or_name_surrogate(entry.path(), &meta).unwrap_or(true) {
            return WalkEntryKind::DeferredLink;
        }
        WalkEntryKind::Regular {
            is_dir: meta.is_dir(),
        }
    }
    #[cfg(not(windows))]
    {
        let file_type = match entry.file_type() {
            Some(ft) => ft,
            None => match fs::symlink_metadata(entry.path()) {
                Ok(meta) => meta.file_type(),
                Err(_) => return WalkEntryKind::Skip,
            },
        };
        if file_type.is_symlink() {
            return WalkEntryKind::DeferredLink;
        }
        WalkEntryKind::Regular {
            is_dir: file_type.is_dir(),
        }
    }
}

/// Builds a `follow_links(false)` `ignore::Walk` for one verified local directory segment,
/// deferring symlinks and Windows NTFS junctions into `pending_links` so network paths are
/// rejected before any OS metadata probe. Git repositories respect `.gitignore` and
/// `.git/info/exclude` without hard-skipping unignored build directories; plain non-Git folders
/// retain default build/dependency directory fallbacks.
fn build_segment_walker(
    scan_dir: &Path,
    max_depth: usize,
    visited_dirs: Arc<Mutex<HashSet<PathBuf>>>,
    pending_links: Arc<Mutex<Vec<(PathBuf, usize)>>>,
) -> ignore::Walk {
    let in_git_repo = crate::workspace::find_git_dir(scan_dir).is_some();
    let mut builder = WalkBuilder::new(scan_dir);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_exclude(in_git_repo)
        .git_global(false)
        .parents(in_git_repo)
        .require_git(in_git_repo)
        .follow_links(false)
        .max_depth(Some(max_depth))
        .sort_by_file_name(compare_file_names)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let Some(name) = entry.file_name().to_str() else {
                return false;
            };
            if is_git_metadata_name(name) {
                return false;
            }
            let is_dir = match classify_walk_entry(entry) {
                WalkEntryKind::Regular { is_dir } => is_dir,
                WalkEntryKind::DeferredLink => {
                    pending_links
                        .lock()
                        .expect("lock poisoned")
                        .push((entry.path().to_path_buf(), entry.depth()));
                    return false;
                }
                WalkEntryKind::Skip => return false,
            };
            if name.eq_ignore_ascii_case(".DS_Store")
                || (!in_git_repo && is_common_ignored_entry(name, is_dir))
            {
                return false;
            }
            if is_dir {
                return visited_dirs
                    .lock()
                    .expect("lock poisoned")
                    .insert(entry.path().to_path_buf());
            }
            true
        });
    builder.build()
}

/// Emits regular files and directories yielded by `walker` mapped under `virtual_prefix`.
fn walk_regular_entries<F>(
    scan_dir: &Path,
    virtual_prefix: &str,
    walker: ignore::Walk,
    on_entry: &mut F,
) -> ControlFlow<()>
where
    F: FnMut(WalkedWorkspaceEntry) -> ControlFlow<()>,
{
    for result in walker {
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
        let Ok(rel_path) = entry.path().strip_prefix(scan_dir) else {
            continue;
        };
        let Some(relative_path) = join_virtual_relative(virtual_prefix, rel_path) else {
            continue;
        };
        let kind = if file_type.is_dir() {
            WorkspaceReferenceKind::Directory
        } else if file_type.is_file() {
            WorkspaceReferenceKind::File
        } else {
            continue;
        };
        on_entry(WalkedWorkspaceEntry {
            target_path: entry.path().to_path_buf(),
            relative_path,
            label: name_str.to_string(),
            kind,
        })?;
    }
    ControlFlow::Continue(())
}

/// Validates deferred symlinks/junctions against local non-network and `.gitignore` rules,
/// yields valid entries, and enqueues unseen target directories for bounded breadth-first scanning.
fn process_pending_links<F>(
    segment: &ScanSegment,
    pending_links: Arc<Mutex<Vec<(PathBuf, usize)>>>,
    state: &mut WalkTraversalState<'_>,
    on_entry: &mut F,
) -> ControlFlow<()>
where
    F: FnMut(WalkedWorkspaceEntry) -> ControlFlow<()>,
{
    let mut links = std::mem::take(&mut *pending_links.lock().expect("lock poisoned"));
    links.sort_by(|a, b| a.0.cmp(&b.0));
    let in_git_repo = crate::workspace::find_git_dir(&segment.scan_dir).is_some();

    for (link_path, rel_depth) in links {
        let Some(name_str) = link_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Ok(sub_rel) = link_path.strip_prefix(&segment.scan_dir) else {
            continue;
        };
        let Ok((resolved, _)) = resolve_local_canonical_path_from_base(&segment.scan_dir, sub_rel)
        else {
            continue;
        };
        if is_within_canonical_root(state.canonical_root, &resolved)
            && contains_git_metadata_relative(state.canonical_root, &resolved)
        {
            continue;
        }
        let is_dir = resolved.is_dir();
        if !is_dir && !resolved.is_file() {
            continue;
        }
        if name_str.eq_ignore_ascii_case(".DS_Store")
            || (!in_git_repo && is_common_ignored_entry(name_str, is_dir))
        {
            continue;
        }
        let gitignores = build_ancestor_gitignores(
            &segment.scan_dir,
            link_path.parent().unwrap_or(&segment.scan_dir),
        );
        if is_ignored_by_chain(&gitignores, &link_path, is_dir) {
            continue;
        }
        let Some(virtual_rel) = join_virtual_relative(&segment.virtual_prefix, sub_rel) else {
            continue;
        };
        let kind = if is_dir {
            WorkspaceReferenceKind::Directory
        } else {
            WorkspaceReferenceKind::File
        };
        on_entry(WalkedWorkspaceEntry {
            target_path: resolved.clone(),
            relative_path: virtual_rel.clone(),
            label: name_str.to_string(),
            kind,
        })?;
        let next_depth = segment.base_depth.saturating_add(rel_depth);
        if is_dir
            && next_depth < MAX_TRAVERSAL_DEPTH
            && state
                .visited_dirs
                .lock()
                .expect("lock poisoned")
                .insert(resolved.clone())
        {
            state.queue.push_back(ScanSegment {
                scan_dir: resolved,
                virtual_prefix: virtual_rel,
                base_depth: next_depth,
            });
        }
    }
    ControlFlow::Continue(())
}

/// Walks a canonical workspace root up to `WORKSPACE_INDEX_MAX_ENTRIES`, honoring `.gitignore`,
/// exposing hidden config files, following local non-network links/junctions, and preventing cycles.
pub(super) fn scan_workspace_entries(canonical_root: &Path) -> CachedWorkspaceIndex {
    let mut entries = Vec::new();
    let mut truncated_index = false;

    walk_readonly_workspace(canonical_root, |entry| {
        if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
            truncated_index = true;
            return ControlFlow::Break(());
        }
        entries.push(WorkspaceFileEntry {
            relative_path: entry.relative_path,
            label: entry.label,
            kind: entry.kind,
        });
        ControlFlow::Continue(())
    });

    CachedWorkspaceIndex {
        entries,
        truncated_index,
        scanned_at: Instant::now(),
    }
}

/// Prepends `virtual_prefix` onto a POSIX-normalized relative path from a scanned directory segment.
fn join_virtual_relative(virtual_prefix: &str, rel_path: &Path) -> Option<String> {
    let tail = to_posix_relative_path(rel_path)?;
    if virtual_prefix.is_empty() {
        Some(tail)
    } else {
        Some(format!("{virtual_prefix}/{tail}"))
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
