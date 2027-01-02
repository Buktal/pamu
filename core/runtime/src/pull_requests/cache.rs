//! Bounded in-memory LRU pull-request status cache (`PR_CACHE_MAX_ENTRIES = 128`),
//! 60-second freshness TTL, exponential failure backoff (60s -> 15m), and targeted branch invalidation.

use std::num::NonZeroUsize;

use lru::LruCache;

use crate::git_delivery::PullRequestForgeKind;

use super::types::{
    PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS, PullRequestSnapshot, PullRequestUnavailableReason,
};

/// Base failure retry backoff duration (60 seconds) before exponential doubling.
pub const PR_FAILURE_BACKOFF_BASE_MS: i64 = 60_000;

/// Maximum failure retry backoff ceiling (15 minutes) to prevent sustained API throttling pressure.
pub const PR_FAILURE_BACKOFF_MAX_MS: i64 = 15 * 60_000;

/// Fixed short cache TTL (10 seconds) for local platform CLI unauthenticated/missing failures so
/// installing or signing into `gh` or `glab` recovers promptly without entering exponential backoff.
pub const PR_CLI_UNAVAILABLE_TTL_MS: i64 = 10_000;

/// Canonical lookup key identifying one branch's pull-request status cache entry,
/// scoped by `(host, repository_key, head_owner, is_cross_repository, branch)` so external
/// fork PRs never collide with same-repository branch lookups.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct PullRequestCacheKey {
    pub host: String,
    pub repository_key: String,
    pub head_owner: Option<String>,
    pub is_cross_repository: bool,
    pub branch: String,
}

impl PullRequestCacheKey {
    /// Normalizes `(host, repository_key, branch)` into a canonical same-repository lookup key.
    pub fn new(host: &str, repository_key: &str, branch: &str) -> Self {
        Self::for_branch(host, repository_key, None, false, branch)
    }

    /// Normalizes `(host, repository_key, head_owner, is_cross_repository, branch)` into a canonical lookup key.
    pub fn for_branch(
        host: &str,
        repository_key: &str,
        head_owner: Option<&str>,
        is_cross_repository: bool,
        branch: &str,
    ) -> Self {
        let normalized_owner = head_owner
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_ascii_lowercase);
        Self {
            host: host.trim().to_ascii_lowercase(),
            repository_key: repository_key.trim().to_ascii_lowercase(),
            head_owner: normalized_owner,
            is_cross_repository,
            branch: branch.trim().to_string(),
        }
    }
}

/// Result returned when inspecting `PullRequestCache` for a branch at timestamp `now_ms`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PullRequestCacheLookup {
    Hit(Option<Box<PullRequestSnapshot>>),
    Backoff {
        reason: PullRequestUnavailableReason,
        message: String,
        retry_after_ms: i64,
    },
    Miss,
}

/// Stored cache payload separating fresh PR status snapshots from exponential failure backoff windows.
#[derive(Clone, Debug)]
enum CacheEntry {
    Success {
        forge_kind: PullRequestForgeKind,
        snapshot: Option<Box<PullRequestSnapshot>>,
        expires_at_ms: i64,
    },
    Failure {
        forge_kind: PullRequestForgeKind,
        consecutive_failures: u32,
        retry_after_at_ms: i64,
        reason: PullRequestUnavailableReason,
        message: String,
    },
}

/// Internal lookup outcome carrying the cached entry's resolved `PullRequestForgeKind`.
pub(super) enum PullRequestCacheEntryLookup {
    Hit {
        forge_kind: PullRequestForgeKind,
        snapshot: Option<Box<PullRequestSnapshot>>,
    },
    Backoff {
        forge_kind: PullRequestForgeKind,
        reason: PullRequestUnavailableReason,
        message: String,
        retry_after_ms: i64,
    },
    Miss,
}

/// Computes exponential backoff duration (`60s -> 120s -> 240s -> 480s -> 900s`) for consecutive failures.
pub fn compute_pr_failure_backoff_ms(consecutive_failures: u32) -> i64 {
    let shift = consecutive_failures.saturating_sub(1).min(10);
    let factor = 1_i64 << shift;
    PR_FAILURE_BACKOFF_BASE_MS
        .saturating_mul(factor)
        .min(PR_FAILURE_BACKOFF_MAX_MS)
}

/// Bounded LRU pull-request cache enforcing `PR_CACHE_MAX_ENTRIES`, TTL freshness, and failure backoff.
#[derive(Debug)]
pub struct PullRequestCache {
    ttl_ms: i64,
    entries: LruCache<PullRequestCacheKey, CacheEntry>,
}

impl Default for PullRequestCache {
    /// Builds a cache configured with production bounds (`128` entries, `60s` freshness TTL).
    fn default() -> Self {
        Self::new(PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS as i64)
    }
}

impl PullRequestCache {
    /// Builds a bounded pull-request cache with explicit entry capacity and freshness TTL in milliseconds.
    pub fn new(max_entries: usize, ttl_ms: i64) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).expect("cache capacity must be non-zero");
        Self {
            ttl_ms: ttl_ms.max(0),
            entries: LruCache::new(cap),
        }
    }

    /// Returns the number of currently retained cache entries (for diagnostics and boundary tests).
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns whether the cache currently holds zero entries.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Looks up `key` at `now_ms`, returning a fresh hit, active failure backoff, or cache miss.
    pub fn lookup(&mut self, key: &PullRequestCacheKey, now_ms: i64) -> PullRequestCacheLookup {
        match self.lookup_with_forge(key, now_ms) {
            PullRequestCacheEntryLookup::Hit { snapshot, .. } => {
                PullRequestCacheLookup::Hit(snapshot)
            }
            PullRequestCacheEntryLookup::Backoff {
                reason,
                message,
                retry_after_ms,
                ..
            } => PullRequestCacheLookup::Backoff {
                reason,
                message,
                retry_after_ms,
            },
            PullRequestCacheEntryLookup::Miss => PullRequestCacheLookup::Miss,
        }
    }

    /// Looks up `key` at `now_ms`, preserving the resolved `PullRequestForgeKind` recorded for the entry.
    pub(super) fn lookup_with_forge(
        &mut self,
        key: &PullRequestCacheKey,
        now_ms: i64,
    ) -> PullRequestCacheEntryLookup {
        let outcome = match self.entries.peek(key) {
            Some(CacheEntry::Success {
                forge_kind,
                snapshot,
                expires_at_ms,
            }) if now_ms < *expires_at_ms => Some(PullRequestCacheEntryLookup::Hit {
                forge_kind: *forge_kind,
                snapshot: snapshot.clone(),
            }),
            Some(CacheEntry::Failure {
                forge_kind,
                retry_after_at_ms,
                reason,
                message,
                ..
            }) if now_ms < *retry_after_at_ms => Some(PullRequestCacheEntryLookup::Backoff {
                forge_kind: *forge_kind,
                reason: *reason,
                message: message.clone(),
                retry_after_ms: (*retry_after_at_ms - now_ms).max(1),
            }),
            _ => None,
        };
        if let Some(hit) = outcome {
            self.entries.get(key);
            return hit;
        }
        PullRequestCacheEntryLookup::Miss
    }

    /// Records a successful lookup result for `key`, clearing any failure streak and enforcing LRU eviction.
    pub fn record_success(
        &mut self,
        key: PullRequestCacheKey,
        snapshot: Option<PullRequestSnapshot>,
        now_ms: i64,
    ) {
        let forge_kind = snapshot
            .as_ref()
            .map(|pr| pr.forge_kind)
            .unwrap_or(PullRequestForgeKind::Unknown);
        self.record_success_with_forge(key, forge_kind, snapshot, now_ms);
    }

    /// Records a successful lookup result together with its resolved `PullRequestForgeKind`.
    pub(super) fn record_success_with_forge(
        &mut self,
        key: PullRequestCacheKey,
        forge_kind: PullRequestForgeKind,
        snapshot: Option<PullRequestSnapshot>,
        now_ms: i64,
    ) {
        self.entries.put(
            key,
            CacheEntry::Success {
                forge_kind,
                snapshot: snapshot.map(Box::new),
                expires_at_ms: now_ms.saturating_add(self.ttl_ms),
            },
        );
    }

    /// Records a failed lookup for `key`, applying a fixed short TTL for local CLI auth/install
    /// failures (`GhUnauthenticated`/`GhNotInstalled`/`GlabUnauthenticated`/`GlabNotInstalled`)
    /// and exponential backoff (`60s -> 15m`) otherwise.
    pub fn record_failure(
        &mut self,
        key: PullRequestCacheKey,
        reason: PullRequestUnavailableReason,
        message: String,
        now_ms: i64,
    ) -> i64 {
        self.record_failure_with_forge(key, PullRequestForgeKind::Unknown, reason, message, now_ms)
    }

    /// Records a failed lookup together with its resolved `PullRequestForgeKind`, applying a fixed
    /// short TTL for local CLI auth/install failures and exponential backoff (`60s -> 15m`) otherwise.
    pub(super) fn record_failure_with_forge(
        &mut self,
        key: PullRequestCacheKey,
        forge_kind: PullRequestForgeKind,
        reason: PullRequestUnavailableReason,
        message: String,
        now_ms: i64,
    ) -> i64 {
        let (consecutive_failures, backoff_ms) = if matches!(
            reason,
            PullRequestUnavailableReason::GhUnauthenticated
                | PullRequestUnavailableReason::GhNotInstalled
                | PullRequestUnavailableReason::GlabUnauthenticated
                | PullRequestUnavailableReason::GlabNotInstalled
        ) {
            (0, PR_CLI_UNAVAILABLE_TTL_MS)
        } else {
            let failures = match self.entries.peek(&key) {
                Some(CacheEntry::Failure {
                    consecutive_failures,
                    ..
                }) => consecutive_failures.saturating_add(1),
                _ => 1,
            };
            (failures, compute_pr_failure_backoff_ms(failures))
        };
        self.entries.put(
            key,
            CacheEntry::Failure {
                forge_kind,
                consecutive_failures,
                retry_after_at_ms: now_ms.saturating_add(backoff_ms),
                reason,
                message,
            },
        );
        backoff_ms
    }

    /// Invalidates every cached entry matching `(host, repository_key, branch)` across all
    /// `head_owner` and `is_cross_repository` coordinates so the next query hits the provider immediately.
    pub fn invalidate(&mut self, host: &str, repository_key: &str, branch: &str) {
        let norm_host = host.trim().to_ascii_lowercase();
        let norm_repo = repository_key.trim().to_ascii_lowercase();
        let norm_branch = branch.trim();
        let matching_keys: Vec<PullRequestCacheKey> = self
            .entries
            .iter()
            .filter(|(key, _)| {
                key.host == norm_host
                    && key.repository_key == norm_repo
                    && key.branch == norm_branch
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in matching_keys {
            self.entries.pop(&key);
        }
    }
}
