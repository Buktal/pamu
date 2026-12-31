//! Bounded in-memory provider model and slash-command catalog cache keyed by
//! `(provider_instance_key, workspace_identity_key)`.
//! Enforces on-demand discovery (never probed on cold startup), max 16 workspaces per provider
//! instance with LRU eviction, 5-minute TTL, live push merging, and stale-cache preservation
//! whenever refresh fails or returns an empty catalog.

use std::{
    collections::{HashMap, HashSet},
    num::NonZeroUsize,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use lru::LruCache;
use tokio::sync::watch;

use pamu_provider_api::{
    MAX_PROVIDER_INSTANCES, ModelInfo, ProviderAdapter, ProviderCatalog, ProviderCatalogSnapshot,
    ProviderLaunchSpec, ResolvedProviderLaunch, SlashCommandInfo, compute_config_fingerprint,
};

use crate::{RuntimeError, support::now_epoch_millis, workspace::identity_key_for_stored_path};

/// Maximum number of provider-instance catalog buckets retained in memory simultaneously.
pub const MAX_CATALOG_PROVIDER_BUCKETS: usize = MAX_PROVIDER_INSTANCES;

/// Maximum number of workspace catalogs retained in memory per provider instance.
pub const MAX_CATALOG_WORKSPACES_PER_PROVIDER: usize = 16;

/// Default time-to-live for cached provider catalogs before an on-demand refresh re-probes.
pub const DEFAULT_CATALOG_TTL: Duration = Duration::from_secs(5 * 60);

/// Configurable cache bounds for `ProviderCatalogCache`, injectable via `RuntimeOptions` in tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CatalogCachePolicy {
    pub max_provider_buckets: usize,
    pub max_workspaces_per_provider: usize,
    pub ttl: Duration,
}

impl Default for CatalogCachePolicy {
    /// Builds production catalog cache bounds (64 provider buckets, 16 workspaces per provider, 5-minute TTL).
    fn default() -> Self {
        Self {
            max_provider_buckets: MAX_CATALOG_PROVIDER_BUCKETS,
            max_workspaces_per_provider: MAX_CATALOG_WORKSPACES_PER_PROVIDER,
            ttl: DEFAULT_CATALOG_TTL,
        }
    }
}

/// Composite cache key uniquely identifying one provider instance and one canonical workspace.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(in crate::runtime) struct CatalogCacheKey {
    pub provider_instance_key: String,
    pub workspace_identity_key: String,
}

/// Single cached catalog record storing models, native slash commands, freshness timestamps, and last error.
pub(in crate::runtime) struct CachedCatalogEntry {
    models: Vec<ModelInfo>,
    slash_commands: Vec<SlashCommandInfo>,
    fetched_at_epoch_ms: Option<i64>,
    updated_at: Option<Instant>,
    stale: bool,
    error: Option<String>,
}

impl CachedCatalogEntry {
    /// Converts this internal cache record into the public UI-facing snapshot contract.
    fn to_snapshot(&self, now: Instant, ttl: Duration) -> ProviderCatalogSnapshot {
        let expired = self
            .updated_at
            .is_none_or(|updated_at| now.saturating_duration_since(updated_at) >= ttl);
        ProviderCatalogSnapshot {
            models: self.models.clone(),
            slash_commands: self.slash_commands.clone(),
            fetched_at: self.fetched_at_epoch_ms,
            stale: self.stale || expired,
            error: self.error.clone(),
        }
    }

    /// Returns whether this entry holds a fresh, error-free snapshot within `ttl`.
    fn is_fresh(&self, now: Instant, ttl: Duration) -> bool {
        !self.stale
            && self.error.is_none()
            && self
                .updated_at
                .is_some_and(|updated_at| now.saturating_duration_since(updated_at) < ttl)
    }

    /// Returns whether this entry retains any previously discovered models or slash commands.
    fn has_data(&self) -> bool {
        !self.models.is_empty() || !self.slash_commands.is_empty()
    }
}

/// Per-provider LRU bucket capping cached workspaces at `max_workspaces_per_provider`.
pub(in crate::runtime) struct ProviderCatalogBucket {
    entries: LruCache<String, CachedCatalogEntry>,
}

impl ProviderCatalogBucket {
    /// Initializes a bounded LRU bucket with capacity `max_entries.max(1)`.
    fn new(max_entries: usize) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).expect("bucket capacity must be non-zero");
        Self {
            entries: LruCache::new(cap),
        }
    }
}

/// Opaque generation snapshot captured when a live catalog probe begins so late background
/// responses never overwrite newer probes or post-invalidation state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) struct CatalogProbeToken {
    invalidation_gen: u64,
    instance_invalidation_gen: u64,
    workspace_invalidation_gen: u64,
    probe_gen: u64,
}

/// Bounded in-memory catalog cache owned under its own lock on `RuntimeInner`, with disk-seed hydration per instance.
pub(in crate::runtime) struct ProviderCatalogCache {
    policy: CatalogCachePolicy,
    invalidation_generation: u64,
    instance_invalidation_gen: LruCache<String, u64>,
    workspace_invalidation_gen: LruCache<String, u64>,
    next_probe_generation: u64,
    latest_probe_gen: LruCache<CatalogCacheKey, u64>,
    pub(in crate::runtime) buckets: LruCache<String, ProviderCatalogBucket>,
    pub(in crate::runtime) hydrated_by_instance: LruCache<String, CachedCatalogEntry>,
    pub(in crate::runtime) disk_seeded_instances: LruCache<String, ()>,
    pub(in crate::runtime) disk_seed_inflight: HashMap<String, Arc<watch::Sender<bool>>>,
}

impl ProviderCatalogCache {
    /// Initializes an empty catalog cache enforcing `policy` on both outer provider buckets and inner workspaces.
    pub(in crate::runtime) fn new(policy: CatalogCachePolicy) -> Self {
        let bucket_cap = NonZeroUsize::new(policy.max_provider_buckets.max(1))
            .expect("provider bucket cap must be non-zero");
        let instance_cap = NonZeroUsize::new(MAX_PROVIDER_INSTANCES.max(1))
            .expect("provider instance cap must be non-zero");
        let probe_gen_cap = NonZeroUsize::new(
            policy
                .max_provider_buckets
                .saturating_mul(policy.max_workspaces_per_provider)
                .max(1),
        )
        .expect("probe generation cap must be non-zero");
        Self {
            policy,
            invalidation_generation: 0,
            instance_invalidation_gen: LruCache::new(instance_cap),
            workspace_invalidation_gen: LruCache::new(probe_gen_cap),
            next_probe_generation: 0,
            latest_probe_gen: LruCache::new(probe_gen_cap),
            buckets: LruCache::new(bucket_cap),
            hydrated_by_instance: LruCache::new(instance_cap),
            disk_seeded_instances: LruCache::new(instance_cap),
            disk_seed_inflight: HashMap::new(),
        }
    }

    /// Extracts the lowercased instance ID prefix before the first `|` delimiter.
    fn instance_id_from_key(provider_instance_key: &str) -> String {
        provider_instance_key
            .split('|')
            .next()
            .unwrap_or(provider_instance_key)
            .to_ascii_lowercase()
    }

    /// Returns the combined invalidation watermark for one provider instance key.
    pub(in crate::runtime) fn instance_invalidation_token(
        &self,
        provider_instance_key: &str,
    ) -> (u64, u64) {
        let id = Self::instance_id_from_key(provider_instance_key);
        let per_inst = self
            .instance_invalidation_gen
            .peek(&id)
            .copied()
            .unwrap_or(0);
        (self.invalidation_generation, per_inst)
    }

    /// Captures a generation token for a live probe and advances the per-key probe watermark.
    pub(in crate::runtime) fn begin_probe(
        &mut self,
        key: &CatalogCacheKey,
        _force_refresh: bool,
    ) -> CatalogProbeToken {
        self.next_probe_generation = self.next_probe_generation.wrapping_add(1);
        let probe_gen = self.next_probe_generation;
        self.latest_probe_gen.put(key.clone(), probe_gen);
        let (global_gen, inst_gen) = self.instance_invalidation_token(&key.provider_instance_key);
        let ws_gen = self
            .workspace_invalidation_gen
            .peek(&key.workspace_identity_key)
            .copied()
            .unwrap_or(0);
        CatalogProbeToken {
            invalidation_gen: global_gen,
            instance_invalidation_gen: inst_gen,
            workspace_invalidation_gen: ws_gen,
            probe_gen,
        }
    }

    /// Reports whether a probe started with `token` has been superseded by invalidation or a newer probe.
    pub(in crate::runtime) fn is_probe_stale(
        &self,
        key: &CatalogCacheKey,
        token: CatalogProbeToken,
    ) -> bool {
        let (global_gen, inst_gen) = self.instance_invalidation_token(&key.provider_instance_key);
        let ws_gen = self
            .workspace_invalidation_gen
            .peek(&key.workspace_identity_key)
            .copied()
            .unwrap_or(0);
        if global_gen != token.invalidation_gen
            || inst_gen != token.instance_invalidation_gen
            || ws_gen != token.workspace_invalidation_gen
        {
            return true;
        }
        self.latest_probe_gen
            .peek(key)
            .is_some_and(|&latest| token.probe_gen < latest)
    }

    /// Marks `provider_instance_key` as having checked its persisted disk cache at least once,
    /// evicting only the least-recently-used key when `MAX_PROVIDER_INSTANCES` is reached.
    pub(in crate::runtime) fn mark_disk_seeded(&mut self, provider_instance_key: &str) -> bool {
        self.disk_seeded_instances
            .put(provider_instance_key.to_string(), ())
            .is_none()
    }

    /// Returns whether `provider_instance_key` has already attempted its disk seed since last invalidation.
    pub(in crate::runtime) fn has_disk_seed(&self, provider_instance_key: &str) -> bool {
        self.disk_seeded_instances.contains(provider_instance_key)
    }

    /// Seeds instance-level models/commands from a lightweight adapter disk cache without spawning CLIs.
    pub(in crate::runtime) fn hydrate_instance_catalog(
        &mut self,
        provider_instance_key: String,
        catalog: ProviderCatalog,
    ) -> Option<ProviderCatalogSnapshot> {
        self.mark_disk_seeded(&provider_instance_key);
        let models = normalize_models(catalog.models);
        let slash_commands = normalize_slash_commands(catalog.slash_commands);
        if models.is_empty() && slash_commands.is_empty() {
            return None;
        }
        let now = Instant::now();
        let now_ms = now_epoch_millis();
        let mut entry = self
            .hydrated_by_instance
            .pop(&provider_instance_key)
            .unwrap_or_else(|| CachedCatalogEntry {
                models: Vec::new(),
                slash_commands: Vec::new(),
                fetched_at_epoch_ms: None,
                updated_at: None,
                stale: false,
                error: None,
            });
        if !models.is_empty() {
            entry.models = models;
        }
        if !slash_commands.is_empty() {
            entry.slash_commands = slash_commands;
        }
        entry.fetched_at_epoch_ms = Some(now_ms);
        entry.updated_at = Some(now);
        entry.stale = false;
        entry.error = None;
        let snapshot = entry.to_snapshot(now, self.policy.ttl);
        self.hydrated_by_instance.put(provider_instance_key, entry);
        Some(snapshot)
    }

    /// Returns a fresh cached snapshot if present and unexpired, updating LRU recency.
    /// Never falls back to `hydrated_by_instance` when the workspace bucket already holds an
    /// expired or errored entry, so TTL expiration and probe failures are never suppressed.
    pub(in crate::runtime) fn get_fresh(
        &mut self,
        key: &CatalogCacheKey,
    ) -> Option<ProviderCatalogSnapshot> {
        let now = Instant::now();
        let ttl = self.policy.ttl;
        if let Some(bucket) = self.buckets.get_mut(&key.provider_instance_key)
            && bucket.entries.contains(&key.workspace_identity_key)
        {
            if bucket
                .entries
                .peek(&key.workspace_identity_key)
                .is_some_and(|entry| entry.is_fresh(now, ttl))
            {
                return bucket
                    .entries
                    .get(&key.workspace_identity_key)
                    .map(|entry| entry.to_snapshot(now, ttl));
            }
            return None;
        }
        // Disk-hydrated instance seeds stay valid across TTL windows until explicitly refreshed or
        // invalidated so cold-start browsing never spawns external CLIs unexpectedly.
        self.hydrated_by_instance
            .get(&key.provider_instance_key)
            .filter(|entry| entry.has_data())
            .map(|entry| ProviderCatalogSnapshot {
                models: entry.models.clone(),
                slash_commands: entry.slash_commands.clone(),
                fetched_at: entry.fetched_at_epoch_ms,
                stale: false,
                error: None,
            })
    }

    /// Looks up the cached context window (in tokens) for `model_id` under `key`, falling back to
    /// any cached workspace entry for the same provider instance when available.
    pub(in crate::runtime) fn lookup_model_context_window(
        &self,
        key: &CatalogCacheKey,
        model_id: Option<&str>,
    ) -> Option<u64> {
        let normalized_model = model_id.map(str::trim).filter(|m| !m.is_empty())?;
        let find_in_models = |models: &[ModelInfo]| {
            models
                .iter()
                .find(|model| model.id.eq_ignore_ascii_case(normalized_model))
                .and_then(|model| model.context_window)
                .filter(|window| *window > 0)
        };
        if let Some(bucket) = self.buckets.peek(&key.provider_instance_key) {
            if let Some(entry) = bucket.entries.peek(&key.workspace_identity_key)
                && let Some(window) = find_in_models(&entry.models)
            {
                return Some(window);
            }
            if let Some(window) = bucket
                .entries
                .iter()
                .find_map(|(_, entry)| find_in_models(&entry.models))
            {
                return Some(window);
            }
        }
        self.hydrated_by_instance
            .peek(&key.provider_instance_key)
            .and_then(|entry| find_in_models(&entry.models))
    }

    /// Reads cached or disk-hydrated native slash commands for `instance_id` without spawning CLIs
    /// or leaking workspace-scoped commands across unrelated workspaces.
    pub(in crate::runtime) fn lookup_slash_commands(
        &self,
        instance_id: &str,
        spec: Option<&ProviderLaunchSpec>,
        ws_key: Option<&str>,
    ) -> Vec<SlashCommandInfo> {
        let pick_from_bucket = |bucket: &ProviderCatalogBucket| -> Option<Vec<SlashCommandInfo>> {
            let wk = ws_key?;
            bucket
                .entries
                .peek(wk)
                .filter(|entry| !entry.slash_commands.is_empty())
                .map(|entry| entry.slash_commands.clone())
        };

        let lookup = |exact_key: Option<&str>,
                      prefix: Option<&str>|
         -> Option<Vec<SlashCommandInfo>> {
            let match_key = |candidate: &str| {
                exact_key.is_some_and(|key| candidate == key)
                    || prefix.is_some_and(|pfx| candidate.starts_with(pfx))
            };
            self.buckets
                .iter()
                .filter(|(key, _)| match_key(key))
                .find_map(|(_, bucket)| pick_from_bucket(bucket))
                .or_else(|| {
                    self.hydrated_by_instance
                        .iter()
                        .filter(|(key, entry)| match_key(key) && !entry.slash_commands.is_empty())
                        .map(|(_, entry)| entry.slash_commands.clone())
                        .next()
                })
        };

        if let Some(spec) = spec {
            let inst_key = provider_instance_key_from_spec(spec, None);
            if let Some(cmds) = lookup(Some(&inst_key), None) {
                return cmds;
            }
        }
        let trimmed = instance_id.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            return Vec::new();
        }
        lookup(None, Some(&format!("{trimmed}|"))).unwrap_or_default()
    }

    /// Updates one workspace LRU bucket entry and mirrors onto `hydrated_by_instance` only when tracked.
    fn upsert_workspace_entry(
        &mut self,
        key: &CatalogCacheKey,
        models: Option<Vec<ModelInfo>>,
        slash_commands: Option<Vec<SlashCommandInfo>>,
        persist_instance_fallback: bool,
    ) -> ProviderCatalogSnapshot {
        let now = Instant::now();
        let now_ms = now_epoch_millis();
        let max_entries = self.policy.max_workspaces_per_provider;
        let ttl = self.policy.ttl;
        if !self.buckets.contains(&key.provider_instance_key) {
            self.buckets.put(
                key.provider_instance_key.clone(),
                ProviderCatalogBucket::new(max_entries),
            );
        }
        let bucket = self
            .buckets
            .get_mut(&key.provider_instance_key)
            .expect("provider catalog bucket inserted above");

        let mut entry = bucket
            .entries
            .pop(&key.workspace_identity_key)
            .unwrap_or_else(|| CachedCatalogEntry {
                models: Vec::new(),
                slash_commands: Vec::new(),
                fetched_at_epoch_ms: None,
                updated_at: None,
                stale: false,
                error: None,
            });

        if let Some(next_models) = models {
            entry.models = next_models;
        }
        if let Some(next_commands) = slash_commands {
            entry.slash_commands = next_commands;
        }
        entry.fetched_at_epoch_ms = Some(now_ms);
        entry.updated_at = Some(now);
        entry.stale = false;
        entry.error = None;

        let snapshot = entry.to_snapshot(now, ttl);
        // Mirror only instance-level models into `hydrated_by_instance` so workspace-scoped
        // slash commands never leak across unrelated workspaces.
        let fallback_models =
            (persist_instance_fallback && !entry.models.is_empty()).then(|| entry.models.clone());
        bucket
            .entries
            .put(key.workspace_identity_key.clone(), entry);
        if let Some(models) = fallback_models {
            let _ = self.hydrate_instance_catalog(
                key.provider_instance_key.clone(),
                ProviderCatalog {
                    models,
                    slash_commands: Vec::new(),
                },
            );
        }
        snapshot
    }

    /// Records a successful on-demand probe while preserving prior non-empty entries when fresh data is empty.
    pub(in crate::runtime) fn record_probe_success(
        &mut self,
        key: &CatalogCacheKey,
        fresh: ProviderCatalog,
        persist_instance_fallback: bool,
    ) -> ProviderCatalogSnapshot {
        let next_models = (!fresh.models.is_empty()).then(|| normalize_models(fresh.models));
        let next_commands = (!fresh.slash_commands.is_empty())
            .then(|| normalize_slash_commands(fresh.slash_commands));
        self.upsert_workspace_entry(key, next_models, next_commands, persist_instance_fallback)
    }

    /// Records a failed on-demand probe while preserving any previously cached non-empty catalog as stale.
    pub(in crate::runtime) fn record_probe_error(
        &mut self,
        key: &CatalogCacheKey,
        error_message: String,
    ) -> ProviderCatalogSnapshot {
        let now = Instant::now();
        let ttl = self.policy.ttl;
        if let Some(bucket) = self.buckets.get_mut(&key.provider_instance_key)
            && bucket
                .entries
                .peek(&key.workspace_identity_key)
                .is_some_and(CachedCatalogEntry::has_data)
            && let Some(entry) = bucket.entries.get_mut(&key.workspace_identity_key)
        {
            entry.stale = true;
            entry.error = Some(error_message);
            return entry.to_snapshot(now, ttl);
        }
        if let Some(hydrated) = self.hydrated_by_instance.get(&key.provider_instance_key)
            && hydrated.has_data()
        {
            let models = hydrated.models.clone();
            let slash_commands = hydrated.slash_commands.clone();
            let fetched_at_epoch_ms = hydrated.fetched_at_epoch_ms;
            let max_entries = self.policy.max_workspaces_per_provider;
            if !self.buckets.contains(&key.provider_instance_key) {
                self.buckets.put(
                    key.provider_instance_key.clone(),
                    ProviderCatalogBucket::new(max_entries),
                );
            }
            let entry = CachedCatalogEntry {
                models: models.clone(),
                slash_commands: slash_commands.clone(),
                fetched_at_epoch_ms,
                updated_at: Some(now),
                stale: true,
                error: Some(error_message.clone()),
            };
            self.buckets
                .get_mut(&key.provider_instance_key)
                .expect("provider catalog bucket inserted above")
                .entries
                .put(key.workspace_identity_key.clone(), entry);
            return ProviderCatalogSnapshot {
                models,
                slash_commands,
                fetched_at: fetched_at_epoch_ms,
                stale: true,
                error: Some(error_message),
            };
        }
        ProviderCatalogSnapshot {
            models: Vec::new(),
            slash_commands: Vec::new(),
            fetched_at: None,
            stale: true,
            error: Some(error_message),
        }
    }

    /// Merges a live session `ProviderEvent::CatalogUpdated` push into the workspace cache without wiping omitted sections.
    pub(in crate::runtime) fn merge_live_update(
        &mut self,
        key: &CatalogCacheKey,
        models: Option<Vec<ModelInfo>>,
        slash_commands: Option<Vec<SlashCommandInfo>>,
    ) {
        let normalized_models = models.map(normalize_models).filter(|list| !list.is_empty());
        let normalized_commands = slash_commands
            .map(normalize_slash_commands)
            .filter(|list| !list.is_empty());
        if normalized_models.is_none() && normalized_commands.is_none() {
            return;
        }
        let _ = self.upsert_workspace_entry(key, normalized_models, normalized_commands, false);
    }

    /// Advances a bounded scoped generation counter, bumping `global_gen` before LRU eviction to prevent ABA.
    fn bump_scoped_gen(global_gen: &mut u64, cache: &mut LruCache<String, u64>, key: String) {
        if !cache.contains(&key) && cache.len() >= cache.cap().get() {
            *global_gen = global_gen.wrapping_add(1);
        }
        let next = cache.peek(&key).copied().unwrap_or(0).wrapping_add(1);
        cache.put(key, next);
    }

    /// Invalidates all per-workspace catalog entries and advances the workspace probe watermark across providers.
    pub(in crate::runtime) fn invalidate_workspace(&mut self, ws_key: &str) {
        Self::bump_scoped_gen(
            &mut self.invalidation_generation,
            &mut self.workspace_invalidation_gen,
            ws_key.to_string(),
        );
        for (_, bucket) in self.buckets.iter_mut() {
            bucket.entries.pop(ws_key);
        }
    }

    /// Removes every entry whose key starts with `prefix` from an `LruCache`.
    fn remove_by_prefix<V>(cache: &mut LruCache<String, V>, prefix: &str) {
        let keys: Vec<String> = cache
            .iter()
            .filter(|(key, _)| key.starts_with(prefix))
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            cache.pop(&key);
        }
    }

    /// Invalidates cached catalogs for one instance ID (all config fingerprints) or the entire cache.
    pub(in crate::runtime) fn invalidate(&mut self, instance_id: Option<&str>) {
        match instance_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(target) => {
                let id_key = target.to_ascii_lowercase();
                Self::bump_scoped_gen(
                    &mut self.invalidation_generation,
                    &mut self.instance_invalidation_gen,
                    id_key.clone(),
                );
                let prefix = format!("{id_key}|");
                Self::remove_by_prefix(&mut self.buckets, &prefix);
                Self::remove_by_prefix(&mut self.hydrated_by_instance, &prefix);
                Self::remove_by_prefix(&mut self.disk_seeded_instances, &prefix);
                let inflight_keys: Vec<String> = self
                    .disk_seed_inflight
                    .keys()
                    .filter(|key| key.starts_with(&prefix))
                    .cloned()
                    .collect();
                for key in inflight_keys {
                    if let Some(tx) = self.disk_seed_inflight.remove(&key) {
                        let _ = tx.send(true);
                    }
                }
            }
            None => {
                self.invalidation_generation = self.invalidation_generation.wrapping_add(1);
                self.buckets.clear();
                self.hydrated_by_instance.clear();
                self.disk_seeded_instances.clear();
                for (_, tx) in self.disk_seed_inflight.drain() {
                    let _ = tx.send(true);
                }
            }
        }
    }
}

/// Computes a stable non-secret configuration fingerprint shared across catalog and probe caches.
pub(in crate::runtime) fn effective_config_fingerprint(
    launch: &ResolvedProviderLaunch,
) -> Option<String> {
    launch.runtime.config_fingerprint.clone().or_else(|| {
        launch
            .spec
            .provider_config
            .as_ref()
            .map(|cfg| compute_config_fingerprint(cfg.provider_kind(), cfg, &[]))
    })
}

/// Normalizes a provider launch spec and absolutizes any relative `executable_path`.
pub(super) fn normalize_catalog_launch(
    adapter: &dyn ProviderAdapter,
    launch: ResolvedProviderLaunch,
) -> Result<ResolvedProviderLaunch, RuntimeError> {
    let ResolvedProviderLaunch { spec, runtime } = launch;
    let mut normalized = adapter.normalize_settings(spec).map_err(|err| {
        RuntimeError::Core(crate::error::RuntimeCoreError::from_provider_error(err))
    })?;
    if let Some(path) = normalized.executable_path.as_mut() {
        if path.as_os_str().is_empty() {
            normalized.executable_path = None;
        } else if !path.is_absolute() {
            *path = std::path::absolute(&*path)?;
        }
    }
    Ok(normalized.with_runtime(runtime))
}

/// Builds a stable normalized cache key from a `ProviderLaunchSpec` and optional fingerprint override.
fn provider_instance_key_from_spec(
    spec: &ProviderLaunchSpec,
    fingerprint_override: Option<&str>,
) -> String {
    let instance_id = spec.effective_instance_id().trim().to_ascii_lowercase();
    let provider = spec.provider.trim().to_ascii_lowercase();
    let executable = spec
        .executable_path
        .as_deref()
        .map(|path| identity_key_for_stored_path(&path.to_string_lossy()).1)
        .unwrap_or_default();
    let server_url = spec
        .server_url
        .as_deref()
        .map(|url| url.trim().trim_end_matches('/').to_ascii_lowercase())
        .unwrap_or_default();
    let computed = fingerprint_override.is_none().then(|| {
        spec.provider_config
            .as_ref()
            .map(|cfg| compute_config_fingerprint(cfg.provider_kind(), cfg, &[]))
            .unwrap_or_default()
    });
    let fingerprint = fingerprint_override.or(computed.as_deref()).unwrap_or("");
    format!("{instance_id}|{provider}|{executable}|{server_url}|{fingerprint}")
}

/// Builds a stable normalized cache key for one provider instance including `instance_id` and config fingerprint.
pub(super) fn provider_instance_key(launch: &ResolvedProviderLaunch) -> String {
    let fingerprint = effective_config_fingerprint(launch);
    provider_instance_key_from_spec(&launch.spec, fingerprint.as_deref())
}

/// Builds a composite `(provider_instance_key, workspace_identity_key)` cache key.
pub(in crate::runtime) fn build_catalog_cache_key(
    launch: &ResolvedProviderLaunch,
    workspace: &Path,
) -> CatalogCacheKey {
    CatalogCacheKey {
        provider_instance_key: provider_instance_key(launch),
        workspace_identity_key: identity_key_for_stored_path(&workspace.to_string_lossy()).1,
    }
}

/// Trims an optional string and discards whitespace-only values.
fn trim_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Deduplicates and trims discovered model descriptors while preserving provider order.
pub(in crate::runtime) fn normalize_models(models: Vec<ModelInfo>) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(models.len());
    for mut model in models {
        let id = model.id.trim().to_string();
        if id.is_empty()
            || id.eq_ignore_ascii_case("default")
            || !seen.insert(id.to_ascii_lowercase())
        {
            continue;
        }
        model.id = id.clone();
        model.display_name = trim_non_empty(Some(&model.display_name)).unwrap_or(id);
        model.description = trim_non_empty(model.description.as_deref());
        let mut effort_seen = HashSet::new();
        model.effort_levels = model
            .effort_levels
            .into_iter()
            .map(|level| level.trim().to_ascii_lowercase())
            .filter(|level| !level.is_empty() && effort_seen.insert(level.clone()))
            .collect();
        model.default_effort = model
            .default_effort
            .as_deref()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty() && model.effort_levels.contains(value));
        out.push(model);
    }
    out
}

/// Deduplicates and trims discovered native slash commands while stripping any leading `/`.
pub(in crate::runtime) fn normalize_slash_commands(
    commands: Vec<SlashCommandInfo>,
) -> Vec<SlashCommandInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(commands.len());
    for mut command in commands {
        let name = command.name.trim().trim_start_matches('/').to_string();
        if name.is_empty() || !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        command.name = name;
        command.description = trim_non_empty(command.description.as_deref());
        command.argument_hint = trim_non_empty(command.argument_hint.as_deref());
        out.push(command);
    }
    out
}
