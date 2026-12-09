//! Atomic local disk cache and 10-minute freshness coordinator for the official ACP Registry.
//! Falls back cleanly to the last valid disk cache when offline, timed out, or receiving invalid payloads.

use std::{
    fs::{self, OpenOptions},
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::validate::{ValidatedRegistryIndex, parse_and_validate_registry};
use crate::{
    diagnostics,
    diagnostics::stage,
    host_contracts::{ACP_REGISTRY_MAX_BYTES, AcpRegistryEntry, MARKETPLACE_CACHE_TTL_MS},
    support::fs_atomic::rename_with_retry,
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
        let meta = fs::metadata(&self.cache_path).ok()?;
        if meta.len() as usize > ACP_REGISTRY_MAX_BYTES {
            log::warn!(
                target: diagnostics::LOG_TARGET,
                stage = stage::PROVIDER;
                "本地 ACP Registry 缓存体积超过 1 MiB 上限，已忽略"
            );
            return None;
        }
        let bytes = fs::read(&self.cache_path).ok()?;
        serde_json::from_slice::<CachedAcpRegistry>(&bytes).ok()
    }

    /// Atomically persists a validated registry snapshot using a sibling temp file, `sync_all`, and rename.
    pub fn write_cached(&self, snapshot: &CachedAcpRegistry) -> Result<(), String> {
        let parent = self
            .cache_path
            .parent()
            .ok_or_else(|| "ACP Registry 缓存路径缺少父目录".to_string())?;
        fs::create_dir_all(parent)
            .map_err(|err| format!("创建 ACP Registry 缓存目录失败：{err}"))?;

        let serialized = serde_json::to_vec(snapshot)
            .map_err(|err| format!("序列化 ACP Registry 缓存失败：{err}"))?;
        let tmp_path = parent.join(format!(".acp-registry.{}.tmp", Uuid::new_v4()));

        let write_result = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            file.write_all(&serialized)?;
            file.sync_all()?;
            drop(file);
            rename_with_retry(&tmp_path, &self.cache_path)?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("写入 ACP Registry 离线缓存失败：{err}"));
        }
        Ok(())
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
        let cached = self.read_cached();
        if !force_refresh
            && let Some(ref existing) = cached
            && now_ms.saturating_sub(existing.fetched_at_ms) < self.ttl_ms
        {
            return from_cached(existing, false, None);
        }

        match fetch_raw().await {
            Ok(raw_bytes) => match parse_and_validate_registry(&raw_bytes) {
                Ok(index) => {
                    let snapshot = CachedAcpRegistry {
                        fetched_at_ms: now_ms,
                        index,
                    };
                    if let Err(err) = self.write_cached(&snapshot) {
                        log::warn!(
                            target: diagnostics::LOG_TARGET,
                            stage = stage::PROVIDER;
                            "{err}"
                        );
                    }
                    from_cached(&snapshot, false, None)
                }
                Err(validation_err) => {
                    let message = validation_err.to_string();
                    log::warn!(
                        target: diagnostics::LOG_TARGET,
                        stage = stage::PROVIDER;
                        "{message}"
                    );
                    fallback_or_empty(cached, message)
                }
            },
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
