//! Bounded workspace file indexes and ranked reference searches.
//! A sixteen-root LRU cache retains at most 25,000 entries per root and
//! refreshes stale indexes or a cached nonempty query with no matching files.

use std::{
    num::NonZeroUsize,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use lru::LruCache;

use crate::RuntimeError;

use super::{
    WorkspaceFileEntry, WorkspaceFileSearchResponse,
    search::{normalize_search_query, rank_entries, scan_workspace_entries},
    validate::canonicalize_workspace_root,
};

/// Maximum number of indexed files and directories per workspace.
pub const WORKSPACE_INDEX_MAX_ENTRIES: usize = 25_000;
/// Default ranked-result count for reference completion.
pub const WORKSPACE_SEARCH_DEFAULT_LIMIT: usize = 80;
/// Maximum ranked-result count for one reference query.
pub const WORKSPACE_SEARCH_MAX_LIMIT: usize = 200;
/// Maximum simultaneously cached workspace roots.
pub const WORKSPACE_INDEX_MAX_CACHED_WORKSPACES: usize = 16;
/// Maximum age of a cached workspace index.
pub const WORKSPACE_INDEX_TTL: Duration = Duration::from_secs(60);

/// Indexed paths and scan metadata for one canonical workspace root.
#[derive(Clone, Debug)]
pub(super) struct CachedWorkspaceIndex {
    pub(super) entries: Vec<WorkspaceFileEntry>,
    pub(super) truncated_index: bool,
    pub(super) scanned_at: Instant,
}

/// Owns the bounded cache used by workspace reference searches.
pub(crate) struct WorkspaceFileIndexCache {
    pub(super) indices: LruCache<PathBuf, CachedWorkspaceIndex>,
}

impl Default for WorkspaceFileIndexCache {
    fn default() -> Self {
        Self {
            indices: LruCache::new(
                NonZeroUsize::new(WORKSPACE_INDEX_MAX_CACHED_WORKSPACES)
                    .expect("positive workspace cache capacity"),
            ),
        }
    }
}

impl WorkspaceFileIndexCache {
    /// Evicts any cached workspace file index for `root`.
    pub(crate) fn invalidate_root(&mut self, root: &Path) {
        self.indices.pop(root);
        if let Ok(canonical) = canonicalize_workspace_root(root) {
            self.indices.pop(&canonical);
        }
    }

    /// Evicts all cached workspace file indexes (used on workspace removal or reset).
    pub(crate) fn clear(&mut self) {
        self.indices.clear();
    }

    /// Searches one root, refreshing stale indexes and cached nonempty zero-hit queries.
    pub(crate) fn search(
        &mut self,
        root: &Path,
        query: &str,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let root = canonicalize_workspace_root(root)?;
        let limit = limit
            .unwrap_or(WORKSPACE_SEARCH_DEFAULT_LIMIT)
            .clamp(1, WORKSPACE_SEARCH_MAX_LIMIT);
        let normalized = normalize_search_query(query);
        let used_cache = !force_rescan
            && self
                .indices
                .peek(&root)
                .is_some_and(|index| index.scanned_at.elapsed() < WORKSPACE_INDEX_TTL);
        if !used_cache {
            self.indices
                .put(root.clone(), scan_workspace_entries(&root));
        }
        let mut rescanned = force_rescan;
        let (mut entries, mut truncated) = rank_entries(
            self.indices
                .get(&root)
                .expect("workspace index initialized"),
            &normalized,
            limit,
        );
        if used_cache && !normalized.is_empty() && entries.is_empty() {
            self.indices
                .put(root.clone(), scan_workspace_entries(&root));
            (entries, truncated) = rank_entries(
                self.indices.get(&root).expect("workspace index refreshed"),
                &normalized,
                limit,
            );
            rescanned = true;
        }
        Ok(WorkspaceFileSearchResponse {
            query: query.to_string(),
            entries,
            truncated,
            rescanned,
        })
    }
}
