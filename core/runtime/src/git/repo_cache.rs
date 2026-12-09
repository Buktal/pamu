//! Bounded LRU cache of resolved Git repository geometries validated against the live
//! enclosing `.git` directory without spawning `git rev-parse` subprocesses on cache hits.

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
};

use crate::workspace::find_git_dir;

use super::cli::ResolvedRepository;

/// Maximum number of resolved repository geometries retained in the in-memory LRU cache.
pub(super) const MAX_CACHED_REPOSITORIES: usize = 64;

/// Bounded LRU cache of resolved repository geometries keyed by canonical workspace path.
#[derive(Debug, Default)]
pub(super) struct RepoResolutionCache {
    pub(super) entries: HashMap<PathBuf, ResolvedRepository>,
    lru: VecDeque<PathBuf>,
}

impl RepoResolutionCache {
    /// Looks up a cached repository entry and refreshes its LRU recency when present.
    pub(super) fn get(&mut self, canonical_ws: &Path) -> Option<ResolvedRepository> {
        let resolved = self.entries.get(canonical_ws)?.clone();
        self.touch_lru(canonical_ws);
        Some(resolved)
    }

    /// Inserts or replaces a resolved repository entry while enforcing `MAX_CACHED_REPOSITORIES`.
    pub(super) fn insert(&mut self, canonical_ws: PathBuf, resolved: ResolvedRepository) {
        self.touch_lru(&canonical_ws);
        self.entries.insert(canonical_ws, resolved);
        while self.lru.len() > MAX_CACHED_REPOSITORIES {
            if let Some(evicted) = self.lru.pop_front() {
                self.entries.remove(&evicted);
            }
        }
    }

    /// Evicts one stale workspace entry from the cache.
    pub(super) fn remove(&mut self, canonical_ws: &Path) {
        self.entries.remove(canonical_ws);
        if let Some(pos) = self
            .lru
            .iter()
            .position(|existing| existing == canonical_ws)
        {
            self.lru.remove(pos);
        }
    }

    /// Moves `key` to the most-recently-used tail of the eviction queue.
    fn touch_lru(&mut self, key: &Path) {
        if let Some(pos) = self.lru.iter().position(|existing| existing == key) {
            self.lru.remove(pos);
        }
        self.lru.push_back(key.to_path_buf());
    }
}

/// Verifies a cached repository geometry is still backed by the same live enclosing `.git` directory and `HEAD`.
pub(super) fn is_cached_repository_valid(canonical_ws: &Path, cached: &ResolvedRepository) -> bool {
    if !cached.repo_root.is_dir()
        || !cached.git_common_dir.is_dir()
        || !cached.git_dir.join("HEAD").is_file()
    {
        return false;
    }
    find_git_dir(canonical_ws).is_some_and(|live_git_dir| live_git_dir == cached.git_dir)
}
