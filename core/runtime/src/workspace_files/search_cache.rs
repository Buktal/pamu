//! Bounded workspace file indexes and ranked reference searches.
//! A sixteen-root LRU cache retains at most 25,000 entries per root (`Arc<CachedWorkspaceIndex>`),
//! ensuring filesystem scans and `nucleo-matcher` ranking execute completely outside the cache mutex.

use std::{
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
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

/// Owns the bounded LRU cache used by workspace reference searches.
pub(crate) struct WorkspaceFileIndexCache {
    pub(super) indices: LruCache<PathBuf, Arc<CachedWorkspaceIndex>>,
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

    /// Returns a fresh cached index for `canonical_root` (updating LRU recency), if present and unexpired.
    pub(super) fn get_fresh(&mut self, canonical_root: &Path) -> Option<Arc<CachedWorkspaceIndex>> {
        let is_fresh = self
            .indices
            .peek(canonical_root)
            .is_some_and(|index| index.scanned_at.elapsed() < WORKSPACE_INDEX_TTL);
        if is_fresh {
            self.indices.get(canonical_root).cloned()
        } else {
            None
        }
    }

    /// Stores a freshly scanned workspace index snapshot for `canonical_root`.
    pub(super) fn put_index(&mut self, canonical_root: PathBuf, index: Arc<CachedWorkspaceIndex>) {
        self.indices.put(canonical_root, index);
    }
}

/// Executes a workspace reference search using `cache`, releasing the global mutex before every
/// filesystem scan and `nucleo-matcher` ranking pass so concurrent workspaces never block one another.
pub(crate) fn search_workspace_files_unlocked(
    cache: &StdMutex<WorkspaceFileIndexCache>,
    root: &Path,
    query: &str,
    force_rescan: bool,
    limit: Option<usize>,
) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
    search_workspace_files_with_scanner(
        cache,
        root,
        query,
        force_rescan,
        limit,
        scan_workspace_entries,
    )
}

/// Core lock-free search routine accepting a pluggable `scanner` so concurrency tests can inject
/// deterministic slow-scan barriers without racing real filesystem timings.
pub(super) fn search_workspace_files_with_scanner<F>(
    cache: &StdMutex<WorkspaceFileIndexCache>,
    root: &Path,
    query: &str,
    force_rescan: bool,
    limit: Option<usize>,
    scanner: F,
) -> Result<WorkspaceFileSearchResponse, RuntimeError>
where
    F: Fn(&Path) -> CachedWorkspaceIndex,
{
    let canonical_root = canonicalize_workspace_root(root)?;
    let limit = limit
        .unwrap_or(WORKSPACE_SEARCH_DEFAULT_LIMIT)
        .clamp(1, WORKSPACE_SEARCH_MAX_LIMIT);
    let normalized = normalize_search_query(query);

    let cached = if force_rescan {
        None
    } else {
        cache
            .lock()
            .expect("lock poisoned")
            .get_fresh(&canonical_root)
    };
    let (index, used_cache) = match cached {
        Some(existing) => (existing, true),
        None => {
            let fresh = Arc::new(scanner(&canonical_root));
            cache
                .lock()
                .expect("lock poisoned")
                .put_index(canonical_root.clone(), Arc::clone(&fresh));
            (fresh, false)
        }
    };

    let mut rescanned = force_rescan;
    let (mut entries, mut truncated) = rank_entries(&index, &normalized, limit);
    if used_cache && !normalized.is_empty() && entries.is_empty() {
        let fresh = Arc::new(scanner(&canonical_root));
        cache
            .lock()
            .expect("lock poisoned")
            .put_index(canonical_root, Arc::clone(&fresh));
        (entries, truncated) = rank_entries(&fresh, &normalized, limit);
        rescanned = true;
    }

    Ok(WorkspaceFileSearchResponse {
        query: query.to_string(),
        entries,
        truncated,
        rescanned,
    })
}
