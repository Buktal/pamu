//! Atomic local disk cache and 10-minute freshness coordinator for the official ACP Registry.
//! Falls back cleanly to the last valid disk cache when offline, timed out, or receiving invalid payloads.

use std::{
    future::Future,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_platform::fs_atomic::{
    BoundedFileReadError, read_bounded_regular_file, write_bytes_atomic,
};
use serde::{Deserialize, Serialize};

use super::validate::{ValidatedRegistryIndex, parse_and_validate_registry};
use crate::{
    diagnostics,
    diagnostics::stage,
    host_contracts::{ACP_REGISTRY_MAX_BYTES, AcpRegistryEntry, MARKETPLACE_CACHE_TTL_MS},
};

/// Relative cache filename inside `<data_dir>/cache/` storing the last validated ACP Registry index.
pub const ACP_REGISTRY_CACHE_FILENAME: &str = "acp-registry.json";

/// On-disk JSON envelope wrapping a validated ACP Registry snapshot with its fetch timestamp.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedAcpRegistry {
    pub fetched_at_ms: u64,
    pub index: ValidatedRegistryIndex,
}

/// Resolved registry catalog outcome returned to callers, including offline fallback flags.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoadedAcpRegistry {
    pub entries: Vec<AcpRegistryEntry>,
    pub registry_version: Option<String>,
    pub fetched_at_ms: Option<u64>,
    pub stale_offline: bool,
    pub registry_error: Option<String>,
    pub skipped_malformed_count: usize,
    pub deduped_builtin_count: usize,
}

/// Manages `<data_dir>/cache/acp-registry.json` with atomic replacement, 10-minute TTL,
/// and offline fallback when network fetches fail or return invalid payloads.
#[derive(Clone, Debug)]
pub struct AcpRegistryCache {
    cache_path: PathBuf,
    ttl_ms: u64,
}

impl AcpRegistryCache {
    /// Creates a cache rooted at `<data_dir>/cache/acp-registry.json` using the default 10-minute TTL.
    pub fn in_data_dir(data_dir: &Path) -> Self {
        Self {
            cache_path: data_dir.join("cache").join(ACP_REGISTRY_CACHE_FILENAME),
            ttl_ms: MARKETPLACE_CACHE_TTL_MS,
        }
    }

    /// Creates a cache at an explicit file path with a custom TTL (useful for deterministic tests).
    pub fn with_path_and_ttl(cache_path: PathBuf, ttl_ms: u64) -> Self {
        Self { cache_path, ttl_ms }
    }

    /// Returns the absolute file path of the atomic disk cache.
    pub fn path(&self) -> &Path {
        &self.cache_path
    }

    /// Reads and validates the on-disk cache if present and within the 1 MiB safety limit.
    pub fn read_cached(&self) -> Option<CachedAcpRegistry> {
        let limit = ACP_REGISTRY_MAX_BYTES as u64;
        let bytes = match read_bounded_regular_file(&self.cache_path, limit) {
            Ok(bytes) => bytes,
            Err(BoundedFileReadError::TooLarge) => {
                log::warn!(
                    target: diagnostics::LOG_TARGET,
                    stage = stage::PROVIDER;
                    "本地 ACP Registry 缓存体积超过 1 MiB 上限，已忽略"
                );
                return None;
            }
            Err(_) => return None,
        };
        serde_json::from_slice::<CachedAcpRegistry>(&bytes).ok()
    }

    /// Atomically persists a validated registry snapshot using `fs_atomic::write_bytes_atomic`.
    pub fn write_cached(&self, snapshot: &CachedAcpRegistry) -> Result<(), String> {
        let serialized = serde_json::to_vec(snapshot)
            .map_err(|err| format!("序列化 ACP Registry 缓存失败：{err}"))?;
        write_bytes_atomic(&self.cache_path, &serialized)
            .map_err(|err| format!("写入 ACP Registry 离线缓存失败：{err}"))
    }

    /// Returns a fresh cached registry within TTL, or runs `fetch_raw` to validate and refresh it.
    /// Any network error, timeout, or schema violation preserves the previous valid cache and marks `stale_offline`.
    pub async fn load_or_refresh<F, Fut>(
        &self,
        force_refresh: bool,
        now_ms: u64,
        fetch_raw: F,
    ) -> LoadedAcpRegistry
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<u8>, String>>,
    {
        let read_cache = self.clone();
        let cached = tokio::task::spawn_blocking(move || read_cache.read_cached())
            .await
            .ok()
            .flatten();
        if !force_refresh
            && let Some(ref existing) = cached
            && now_ms.saturating_sub(existing.fetched_at_ms) < self.ttl_ms
        {
            return from_cached(existing, false, None);
        }

        match fetch_raw().await {
            Ok(raw_bytes) => {
                let parsed =
                    tokio::task::spawn_blocking(move || parse_and_validate_registry(&raw_bytes))
                        .await
                        .map_err(|err| format!("解析 ACP Registry 后台任务失败：{err}"))
                        .and_then(|res| res.map_err(|err| err.to_string()));
                match parsed {
                    Ok(index) => {
                        let snapshot = CachedAcpRegistry {
                            fetched_at_ms: now_ms,
                            index,
                        };
                        let write_cache = self.clone();
                        let snapshot_for_disk = snapshot.clone();
                        let write_result = tokio::task::spawn_blocking(move || {
                            write_cache.write_cached(&snapshot_for_disk)
                        })
                        .await
                        .map_err(|err| format!("写入 ACP Registry 离线缓存任务失败：{err}"))
                        .and_then(|res| res);
                        if let Err(err) = write_result {
                            log::warn!(
                                target: diagnostics::LOG_TARGET,
                                stage = stage::PROVIDER;
                                "{err}"
                            );
                        }
                        from_cached(&snapshot, false, None)
                    }
                    Err(message) => {
                        log::warn!(
                            target: diagnostics::LOG_TARGET,
                            stage = stage::PROVIDER;
                            "{message}"
                        );
                        fallback_or_empty(cached, message)
                    }
                }
            }
            Err(fetch_err) => {
                log::warn!(
                    target: diagnostics::LOG_TARGET,
                    stage = stage::PROVIDER;
                    "拉取官方 ACP Registry 失败，回退本地缓存：{fetch_err}"
                );
                fallback_or_empty(cached, fetch_err)
            }
        }
    }

    /// Looks up one cached ACP Registry entry by `agent_id` without triggering network I/O.
    pub fn find_cached_entry(&self, agent_id: &str) -> Option<AcpRegistryEntry> {
        let cached = self.read_cached()?;
        cached
            .index
            .agents
            .into_iter()
            .find(|entry| entry.id == agent_id)
    }
}

/// Converts a `CachedAcpRegistry` snapshot into a `LoadedAcpRegistry` result.
fn from_cached(
    cached: &CachedAcpRegistry,
    stale_offline: bool,
    registry_error: Option<String>,
) -> LoadedAcpRegistry {
    LoadedAcpRegistry {
        entries: cached.index.agents.clone(),
        registry_version: Some(cached.index.version.clone()),
        fetched_at_ms: Some(cached.fetched_at_ms),
        stale_offline,
        registry_error,
        skipped_malformed_count: cached.index.skipped_malformed_count,
        deduped_builtin_count: cached.index.deduped_builtin_count,
    }
}

/// Falls back to the previous valid cache or an empty offline catalog when refresh fails.
fn fallback_or_empty(cached: Option<CachedAcpRegistry>, error: String) -> LoadedAcpRegistry {
    match cached {
        Some(existing) => from_cached(&existing, true, Some(error)),
        None => LoadedAcpRegistry {
            entries: Vec::new(),
            registry_version: None,
            fetched_at_ms: None,
            stale_offline: true,
            registry_error: Some(error),
            skipped_malformed_count: 0,
            deduped_builtin_count: 0,
        },
    }
}

/// Returns current UNIX epoch time in milliseconds for cache freshness checks.
pub fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
