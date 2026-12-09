//! Bounded in-memory provider model and slash-command catalog cache keyed by
//! `(provider_instance_key, workspace_identity_key)`.
//! Enforces on-demand discovery (never probed on cold startup), max 16 workspaces per provider
//! instance with LRU eviction, 5-minute TTL, live push merging, and stale-cache preservation
//! whenever refresh fails or returns an empty catalog.

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use pamu_provider_api::{
    ModelInfo, ProviderCatalog, ProviderCatalogSnapshot, ProviderSettings, SlashCommandInfo,
    WorkspaceBinding, compute_config_fingerprint,
};

use crate::{
    RuntimeError,
    support::now_epoch_millis,
    workspace::{canonicalize_local_workspace, identity_key_for_stored_path},
};

use super::AgentRuntime;

/// Maximum number of workspace catalogs retained in memory per provider instance.
pub const MAX_CATALOG_WORKSPACES_PER_PROVIDER: usize = 16;

/// Default time-to-live for cached provider catalogs before an on-demand refresh re-probes.
pub const DEFAULT_CATALOG_TTL: Duration = Duration::from_secs(5 * 60);

/// Configurable cache bounds for `ProviderCatalogCache`, injectable via `RuntimeOptions` in tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CatalogCachePolicy {
    pub max_workspaces_per_provider: usize,
    pub ttl: Duration,
}

impl Default for CatalogCachePolicy {
    /// Builds production catalog cache bounds (16 workspaces per provider, 5-minute TTL).
    fn default() -> Self {
        Self {
            max_workspaces_per_provider: MAX_CATALOG_WORKSPACES_PER_PROVIDER,
            ttl: DEFAULT_CATALOG_TTL,
        }
    }
}

/// Composite cache key uniquely identifying one provider instance and one canonical workspace.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct CatalogCacheKey {
    pub provider_instance_key: String,
    pub workspace_identity_key: String,
}

/// Single cached catalog record storing models, native slash commands, freshness timestamps, and last error.
struct CachedCatalogEntry {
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
#[derive(Default)]
struct ProviderCatalogBucket {
    entries: HashMap<String, CachedCatalogEntry>,
    lru_order: VecDeque<String>,
}

impl ProviderCatalogBucket {
    /// Moves `workspace_key` to the most-recently-used tail of the eviction queue.
    fn touch(&mut self, workspace_key: &str) {
        if let Some(pos) = self.lru_order.iter().position(|key| key == workspace_key) {
            self.lru_order.remove(pos);
        }
        self.lru_order.push_back(workspace_key.to_string());
    }

    /// Evicts oldest workspace entries while the bucket exceeds `max_entries`.
    fn enforce_bound(&mut self, max_entries: usize) {
        let limit = max_entries.max(1);
        while self.entries.len() > limit {
            let Some(oldest) = self.lru_order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }
}

/// Bounded in-memory catalog cache owned by runtime `State`.
pub(super) struct ProviderCatalogCache {
    policy: CatalogCachePolicy,
    buckets: HashMap<String, ProviderCatalogBucket>,
}

impl ProviderCatalogCache {
    /// Initializes an empty catalog cache enforcing `policy`.
    pub(super) fn new(policy: CatalogCachePolicy) -> Self {
        Self {
            policy,
            buckets: HashMap::new(),
        }
    }

    /// Returns a fresh cached snapshot if present and unexpired, updating LRU recency.
    pub(super) fn get_fresh(&mut self, key: &CatalogCacheKey) -> Option<ProviderCatalogSnapshot> {
        let now = Instant::now();
        let ttl = self.policy.ttl;
        let bucket = self.buckets.get_mut(&key.provider_instance_key)?;
        let is_fresh = bucket
            .entries
            .get(&key.workspace_identity_key)
            .is_some_and(|entry| entry.is_fresh(now, ttl));
        if !is_fresh {
            return None;
        }
        bucket.touch(&key.workspace_identity_key);
        bucket
            .entries
            .get(&key.workspace_identity_key)
            .map(|entry| entry.to_snapshot(now, ttl))
    }

    /// Looks up the cached context window (in tokens) for `model_id` under `key`, falling back to
    /// any cached workspace entry for the same provider instance when available.
    pub(super) fn lookup_model_context_window(
        &self,
        key: &CatalogCacheKey,
        model_id: Option<&str>,
    ) -> Option<u64> {
        let normalized_model = model_id.map(str::trim).filter(|m| !m.is_empty())?;
        let bucket = self.buckets.get(&key.provider_instance_key)?;
        let find_in_models = |models: &[ModelInfo]| {
            models
                .iter()
                .find(|model| model.id.eq_ignore_ascii_case(normalized_model))
                .and_then(|model| model.context_window)
                .filter(|window| *window > 0)
        };
        if let Some(entry) = bucket.entries.get(&key.workspace_identity_key)
            && let Some(window) = find_in_models(&entry.models)
        {
            return Some(window);
        }
        bucket
            .entries
            .values()
            .find_map(|entry| find_in_models(&entry.models))
    }

    /// Records a successful on-demand probe while preserving prior non-empty entries when fresh data is empty.
    pub(super) fn record_probe_success(
        &mut self,
        key: &CatalogCacheKey,
        fresh: ProviderCatalog,
    ) -> ProviderCatalogSnapshot {
        let now = Instant::now();
        let now_ms = now_epoch_millis();
        let max_entries = self.policy.max_workspaces_per_provider;
        let ttl = self.policy.ttl;
        let bucket = self
            .buckets
            .entry(key.provider_instance_key.clone())
            .or_default();

        let entry = bucket
            .entries
            .entry(key.workspace_identity_key.clone())
            .or_insert_with(|| CachedCatalogEntry {
                models: Vec::new(),
                slash_commands: Vec::new(),
                fetched_at_epoch_ms: None,
                updated_at: None,
                stale: false,
                error: None,
            });

        // Preserve previous non-empty models/commands if a transient refresh returns empty lists.
        if !fresh.models.is_empty() {
            entry.models = normalize_models(fresh.models);
        }
        if !fresh.slash_commands.is_empty() {
            entry.slash_commands = normalize_slash_commands(fresh.slash_commands);
        }
        entry.fetched_at_epoch_ms = Some(now_ms);
        entry.updated_at = Some(now);
        entry.stale = false;
        entry.error = None;

        let snapshot = entry.to_snapshot(now, ttl);
        bucket.touch(&key.workspace_identity_key);
        bucket.enforce_bound(max_entries);
        snapshot
    }

    /// Records a failed on-demand probe while preserving any previously cached non-empty catalog as stale.
    pub(super) fn record_probe_error(
        &mut self,
        key: &CatalogCacheKey,
        error_message: String,
    ) -> ProviderCatalogSnapshot {
        let now = Instant::now();
        let ttl = self.policy.ttl;
        if let Some(bucket) = self.buckets.get_mut(&key.provider_instance_key)
            && let Some(entry) = bucket.entries.get_mut(&key.workspace_identity_key)
            && entry.has_data()
        {
            entry.stale = true;
            entry.error = Some(error_message);
            let snapshot = entry.to_snapshot(now, ttl);
            bucket.touch(&key.workspace_identity_key);
            return snapshot;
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
    pub(super) fn merge_live_update(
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
        let now = Instant::now();
        let now_ms = now_epoch_millis();
        let max_entries = self.policy.max_workspaces_per_provider;
        let bucket = self
            .buckets
            .entry(key.provider_instance_key.clone())
            .or_default();
        let entry = bucket
            .entries
            .entry(key.workspace_identity_key.clone())
            .or_insert_with(|| CachedCatalogEntry {
                models: Vec::new(),
                slash_commands: Vec::new(),
                fetched_at_epoch_ms: None,
                updated_at: None,
                stale: false,
                error: None,
            });
        if let Some(next_models) = normalized_models {
            entry.models = next_models;
        }
        if let Some(next_commands) = normalized_commands {
            entry.slash_commands = next_commands;
        }
        entry.fetched_at_epoch_ms = Some(now_ms);
        entry.updated_at = Some(now);
        entry.stale = false;
        entry.error = None;
        bucket.touch(&key.workspace_identity_key);
        bucket.enforce_bound(max_entries);
    }

    /// Invalidates cached catalogs for one instance ID (all config fingerprints) or the entire cache.
    pub(super) fn invalidate(&mut self, instance_id: Option<&str>) {
        match instance_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(target) => {
                let prefix = format!("{}|", target.to_ascii_lowercase());
                self.buckets.retain(|key, _| !key.starts_with(&prefix));
            }
            None => self.buckets.clear(),
        }
    }
}

/// Builds a stable normalized cache key for one provider instance including `instance_id` and config fingerprint.
pub(super) fn provider_instance_key(settings: &ProviderSettings) -> String {
    let instance_id = settings.effective_instance_id().trim().to_ascii_lowercase();
    let provider = settings.provider.trim().to_ascii_lowercase();
    let executable = settings
        .executable_path
        .as_deref()
        .map(|path| identity_key_for_stored_path(&path.to_string_lossy()).1)
        .unwrap_or_default();
    let server_url = settings
        .server_url
        .as_deref()
        .map(|url| url.trim().trim_end_matches('/').to_ascii_lowercase())
        .unwrap_or_default();
    let fingerprint = settings
        .runtime
        .config_fingerprint
        .clone()
        .or_else(|| {
            settings
                .driver_config
                .as_ref()
                .map(|cfg| compute_config_fingerprint(cfg.driver(), cfg, &[]))
        })
        .unwrap_or_default();
    format!("{instance_id}|{provider}|{executable}|{server_url}|{fingerprint}")
}

/// Builds a composite `(provider_instance_key, workspace_identity_key)` cache key.
pub(super) fn build_catalog_cache_key(
    settings: &ProviderSettings,
    workspace: &Path,
) -> CatalogCacheKey {
    CatalogCacheKey {
        provider_instance_key: provider_instance_key(settings),
        workspace_identity_key: identity_key_for_stored_path(&workspace.to_string_lossy()).1,
    }
}

/// Deduplicates and trims discovered model descriptors while preserving provider order.
fn normalize_models(models: Vec<ModelInfo>) -> Vec<ModelInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(models.len());
    for mut model in models {
        let id = model.id.trim().to_string();
        if id.is_empty() || id.eq_ignore_ascii_case("default") {
            continue;
        }
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        model.id = id.clone();
        model.display_name = {
            let trimmed = model.display_name.trim();
            if trimmed.is_empty() {
                id
            } else {
                trimmed.to_string()
            }
        };
        model.description = model
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let mut effort_seen = std::collections::HashSet::new();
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
fn normalize_slash_commands(commands: Vec<SlashCommandInfo>) -> Vec<SlashCommandInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(commands.len());
    for mut command in commands {
        let name = command.name.trim().trim_start_matches('/').to_string();
        if name.is_empty() || !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        command.name = name;
        command.description = command
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        command.argument_hint = command
            .argument_hint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        out.push(command);
    }
    out
}

impl AgentRuntime {
    /// Invalidates cached provider catalogs for one `instance_id` (or all instances when `None`).
    pub async fn invalidate_provider_catalog(&self, instance_id: Option<&str>) {
        self.inner
            .state
            .lock()
            .await
            .catalog_cache
            .invalidate(instance_id);
    }

    /// Resolves `instance_id` via the runtime instance resolver and returns its cached or freshly probed catalog.
    pub async fn list_instance_catalog(
        &self,
        instance_id: &str,
        workspace: PathBuf,
        force_refresh: bool,
    ) -> Result<ProviderCatalogSnapshot, RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        self.list_provider_catalog_resolved(resolved.runtime_settings, workspace, force_refresh)
            .await
    }

    /// Returns the cached or freshly probed model and slash-command catalog for `(settings, workspace)`.
    /// Always runs on demand (never on cold startup) and preserves previous non-empty data on refresh error/empty result.
    pub async fn list_provider_catalog(
        &self,
        settings: ProviderSettings,
        workspace: PathBuf,
        force_refresh: bool,
    ) -> Result<ProviderCatalogSnapshot, RuntimeError> {
        let effective_settings = self.hydrate_settings_if_resolved(settings)?;
        self.list_provider_catalog_resolved(effective_settings, workspace, force_refresh)
            .await
    }

    /// Runs the on-demand catalog cache check and adapter probe for already-hydrated `ProviderSettings`.
    async fn list_provider_catalog_resolved(
        &self,
        settings: ProviderSettings,
        workspace: PathBuf,
        force_refresh: bool,
    ) -> Result<ProviderCatalogSnapshot, RuntimeError> {
        let adapter = self.provider(&settings.provider)?;
        let mut normalized = adapter
            .normalize_settings(settings)
            .map_err(|_| RuntimeError::Core(crate::error::RuntimeCoreError::InvalidServerUrl))?;
        if let Some(path) = normalized.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                normalized.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let resolved_workspace = match adapter.workspace_binding(&normalized) {
            WorkspaceBinding::Remote => {
                if workspace.as_os_str().is_empty() {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::WorkspaceNotFound,
                    ));
                }
                workspace
            }
            WorkspaceBinding::Local => {
                if workspace.as_os_str().is_empty() {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::WorkspaceNotFound,
                    ));
                }
                canonicalize_local_workspace(&workspace)
                    .map(|canonical| canonical.path)
                    .unwrap_or(workspace)
            }
        };
        let key = build_catalog_cache_key(&normalized, &resolved_workspace);

        if !force_refresh {
            let mut state = self.inner.state.lock().await;
            if let Some(cached) = state.catalog_cache.get_fresh(&key) {
                return Ok(cached);
            }
        }

        // Release the runtime mutex while probing the external provider CLI so active turns stay responsive.
        let secret_values = normalized.runtime.secret_values.clone();
        let probe_result = adapter.list_catalog(resolved_workspace, normalized).await;

        let mut state = self.inner.state.lock().await;
        let snapshot = match probe_result {
            Ok(catalog) => state.catalog_cache.record_probe_success(&key, catalog),
            Err(error) => {
                let scrubbed = crate::redaction::redact_secrets_with_values(&error, &secret_values);
                state.catalog_cache.record_probe_error(&key, scrubbed)
            }
        };
        Ok(snapshot)
    }
}
