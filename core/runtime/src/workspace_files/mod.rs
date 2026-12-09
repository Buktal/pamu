//! Unified workspace file boundary, single-level lazy directory listing, 8 MiB read-only file
//! preview, bounded LRU index cache for `@` search, and `realpath`-bounded reference validation.

mod directory;
mod preview;
mod search;
mod service;
mod types;
pub(crate) mod validate;
mod watcher;
mod watcher_identity;
mod write;

#[cfg(test)]
mod tests;

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use pamu_provider_api::WorkspaceReference;

use crate::RuntimeError;

pub use self::{
    directory::WORKSPACE_DIR_MAX_ENTRIES,
    preview::{
        WORKSPACE_EDIT_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
        WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    },
    service::WorkspaceFilesService,
    types::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryEntry, WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent, WorkspaceFileEntry, WorkspaceFilePathChangeReason,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteResult,
        WorkspaceLineEnding, WorkspaceReferenceIssue, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
    watcher::MAX_WATCHED_DIRS,
};
pub(crate) use self::{
    directory::list_workspace_directory,
    preview::read_workspace_file_preview,
    validate::{
        parse_safe_relative_path, resolve_workspace_directory_path, resolve_workspace_entry,
    },
    watcher::{WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher},
    write::write_workspace_file,
};
use self::{
    search::{normalize_search_query, rank_entries, scan_workspace_entries},
    validate::validate_single_reference,
};

/// Maximum number of file and directory entries indexed per workspace scan.
pub const WORKSPACE_INDEX_MAX_ENTRIES: usize = 25_000;

/// Default maximum number of ranked results returned by one `@` search query.
pub const WORKSPACE_SEARCH_DEFAULT_LIMIT: usize = 80;

/// Hard upper bound on results returned by one `@` search query.
pub const WORKSPACE_SEARCH_MAX_LIMIT: usize = 200;

/// Maximum number of distinct workspaces retained simultaneously in the in-memory index cache.
pub const WORKSPACE_INDEX_MAX_CACHED_WORKSPACES: usize = 16;

/// Time-to-live for a cached workspace file index before automatic rescan.
pub const WORKSPACE_INDEX_TTL: Duration = Duration::from_secs(60);

/// Cached snapshot of indexed files and directories for one canonical workspace root.
#[derive(Clone, Debug)]
pub(super) struct CachedWorkspaceIndex {
    pub(super) entries: Vec<WorkspaceFileEntry>,
    pub(super) truncated_index: bool,
    pub(super) scanned_at: Instant,
}

/// Bounded LRU in-memory cache of scanned workspace file indices keyed by canonical root path.
#[derive(Default)]
pub(crate) struct WorkspaceFileIndexCache {
    pub(super) indices: HashMap<PathBuf, CachedWorkspaceIndex>,
    lru: VecDeque<PathBuf>,
}

impl WorkspaceFileIndexCache {
    /// Searches one canonical workspace for files and directories matching `query`.
    /// Performs a single automatic cache-bypassing rescan when a non-empty query yields zero hits.
    pub(crate) fn search(
        &mut self,
        workspace_root: &Path,
        query: &str,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let canonical_root = canonicalize_workspace_root(workspace_root)?;
        let effective_limit = limit
            .unwrap_or(WORKSPACE_SEARCH_DEFAULT_LIMIT)
            .clamp(1, WORKSPACE_SEARCH_MAX_LIMIT);
        let normalized_query = normalize_search_query(query);

        let mut rescanned = false;
        let used_cache = !force_rescan && self.is_fresh(&canonical_root);
        if !used_cache {
            let scanned = scan_workspace_entries(&canonical_root);
            self.insert(canonical_root.clone(), scanned);
            rescanned = force_rescan;
        }

        let (mut entries, mut truncated) = self
            .get(&canonical_root)
            .map(|cached| rank_entries(cached, &normalized_query, effective_limit))
            .unwrap_or_default();

        // When a cached index yields zero hits for a non-empty query, bypass cache once to pick up external changes.
        if used_cache && !normalized_query.is_empty() && entries.is_empty() {
            let scanned = scan_workspace_entries(&canonical_root);
            self.insert(canonical_root.clone(), scanned);
            rescanned = true;
            if let Some(cached) = self.get(&canonical_root) {
                (entries, truncated) = rank_entries(cached, &normalized_query, effective_limit);
            }
        }

        Ok(WorkspaceFileSearchResponse {
            query: query.to_string(),
            entries,
            truncated,
            rescanned,
        })
    }

    /// Returns whether a non-expired cached index exists for `canonical_root`.
    fn is_fresh(&self, canonical_root: &Path) -> bool {
        self.indices
            .get(canonical_root)
            .is_some_and(|entry| entry.scanned_at.elapsed() < WORKSPACE_INDEX_TTL)
    }

    /// Looks up a cached index and refreshes its LRU recency order.
    fn get(&mut self, canonical_root: &Path) -> Option<&CachedWorkspaceIndex> {
        if self.indices.contains_key(canonical_root) {
            self.touch_lru(canonical_root);
        }
        self.indices.get(canonical_root)
    }

    /// Inserts or replaces a scanned workspace index while enforcing the 16-workspace LRU bound.
    fn insert(&mut self, canonical_root: PathBuf, index: CachedWorkspaceIndex) {
        self.touch_lru(&canonical_root);
        self.indices.insert(canonical_root, index);
        while self.lru.len() > WORKSPACE_INDEX_MAX_CACHED_WORKSPACES {
            if let Some(evicted) = self.lru.pop_front() {
                self.indices.remove(&evicted);
            }
        }
    }

    /// Moves `key` to the most-recently-used tail of the LRU queue.
    fn touch_lru(&mut self, key: &Path) {
        if let Some(pos) = self.lru.iter().position(|existing| existing == key) {
            self.lru.remove(pos);
        }
        self.lru.push_back(key.to_path_buf());
    }
}

/// Validates a batch of structured workspace references against `workspace_root` using `realpath` boundary,
/// existence, and read-accessibility checks.
pub(crate) fn validate_workspace_references(
    workspace_root: &Path,
    references: &[WorkspaceReference],
) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    Ok(references
        .iter()
        .map(|reference| validate_single_reference(&canonical_root, reference))
        .collect())
}

/// Validates structural relative-path hygiene for remote workspaces where local `realpath` is unavailable.
pub(crate) fn validate_remote_workspace_references(
    references: &[WorkspaceReference],
) -> Result<(), RuntimeError> {
    for reference in references {
        if parse_safe_relative_path(&reference.relative_path).is_none() {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidReference,
            ));
        }
    }
    Ok(())
}

/// Canonicalizes a local workspace root directory, returning `WorkspaceNotFound` when missing or non-directory.
pub(crate) fn canonicalize_workspace_root(workspace_root: &Path) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    dunce::canonicalize(workspace_root)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ))
}
