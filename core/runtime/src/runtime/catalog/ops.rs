//! `AgentRuntime` catalog hydration, on-demand probing, invalidation, and extension slash-command lookups.

use std::path::{Path, PathBuf};

use pamu_provider_api::{
    ProviderCatalogSnapshot, ProviderLaunchSpec, ResolvedProviderLaunch, SlashCommandInfo,
    WorkspaceBinding,
};

use crate::{RuntimeError, runtime::AgentRuntime, workspace::canonicalize_local_workspace};

use super::cache::{build_catalog_cache_key, normalize_catalog_launch, provider_instance_key};

impl AgentRuntime {
    /// Hydrates persisted local disk model catalogs for all enabled provider instances without
    /// spawning external CLI processes (no-op for providers without a local disk catalog cache).
    pub async fn hydrate_cached_provider_catalogs(&self) {
        let descriptors = self.inner.instance_resolver.list_descriptors();
        for descriptor in descriptors {
            if !descriptor.enabled {
                continue;
            }
            let Ok(resolved) = self
                .inner
                .instance_resolver
                .resolve_instance(&descriptor.instance_id)
            else {
                continue;
            };
            let Ok(adapter) = self.provider(&resolved.runtime_launch.spec.provider) else {
                continue;
            };
            let Ok(normalized) = normalize_catalog_launch(&*adapter, resolved.runtime_launch)
            else {
                continue;
            };
            let key = provider_instance_key(&normalized);
            let seed_token = {
                let cache = self.inner.catalog_cache.lock().expect("lock poisoned");
                if cache.buckets.contains(&key) {
                    continue;
                }
                cache.instance_invalidation_token(&key)
            };
            let adapter_for_disk = std::sync::Arc::clone(&adapter);
            let normalized_for_disk = normalized.clone();
            let Some(disk_catalog) = tokio::task::spawn_blocking(move || {
                adapter_for_disk.load_cached_catalog(&normalized_for_disk)
            })
            .await
            .ok()
            .flatten() else {
                continue;
            };
            let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
            if cache.instance_invalidation_token(&key) != seed_token || cache.buckets.contains(&key)
            {
                continue;
            }
            let _ = cache.hydrate_instance_catalog(key, disk_catalog);
        }
    }

    /// Invalidates cached provider catalogs and cached probe capabilities for one `instance_id` (or all when `None`).
    pub async fn invalidate_provider_catalog(&self, instance_id: Option<&str>) {
        self.inner.usage.invalidate_probe_capabilities(instance_id);
        self.inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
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
        self.list_provider_catalog_resolved(resolved.runtime_launch, workspace, force_refresh)
            .await
    }

    /// Returns the cached or freshly probed model and slash-command catalog for `(spec, workspace)`.
    /// Uses persisted disk-cache seeds when available without spawning CLIs on cold startup, and
    /// preserves previous non-empty data on refresh error or empty result.
    pub async fn list_provider_catalog(
        &self,
        spec: ProviderLaunchSpec,
        workspace: PathBuf,
        force_refresh: bool,
    ) -> Result<ProviderCatalogSnapshot, RuntimeError> {
        let effective_launch = self.hydrate_launch_if_resolved(spec)?;
        self.list_provider_catalog_resolved(effective_launch, workspace, force_refresh)
            .await
    }

    /// Runs the on-demand catalog cache check and adapter probe for an already-hydrated `ResolvedProviderLaunch`.
    async fn list_provider_catalog_resolved(
        &self,
        launch: ResolvedProviderLaunch,
        workspace: PathBuf,
        force_refresh: bool,
    ) -> Result<ProviderCatalogSnapshot, RuntimeError> {
        let adapter = self.provider(&launch.spec.provider)?;
        let normalized = normalize_catalog_launch(&*adapter, launch)?;
        if workspace.as_os_str().is_empty() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ));
        }
        let resolved_workspace = match adapter.workspace_binding(&normalized.spec) {
            WorkspaceBinding::Remote => workspace,
            WorkspaceBinding::Local => canonicalize_local_workspace(&workspace)
                .map(|canonical| canonical.path)
                .unwrap_or(workspace),
        };
        let key = build_catalog_cache_key(&normalized, &resolved_workspace);

        if !force_refresh
            && let Some(cached) = self.try_cached_or_disk_catalog(&normalized, &key).await
        {
            return Ok(cached);
        }

        let probe_token = {
            let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
            cache.begin_probe(&key, force_refresh)
        };

        // Probe external provider CLIs outside the catalog lock so active turns and reads stay responsive.
        let secret_values = normalized.runtime.secret_values.clone();
        let probe_result = adapter.list_catalog(resolved_workspace, normalized).await;
        let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
        let persist_instance_fallback =
            probe_result.is_ok() && adapter.persists_instance_catalog_cache();
        if cache.is_probe_stale(&key, probe_token) {
            return Ok(cache
                .get_fresh(&key)
                .unwrap_or_else(|| stale_probe_snapshot(probe_result, &secret_values)));
        }
        let snapshot = match probe_result {
            Ok(catalog) => cache.record_probe_success(&key, catalog, persist_instance_fallback),
            Err(error) => {
                let scrubbed = crate::redaction::redact_secrets_with_values(
                    &error.to_string(),
                    &secret_values,
                );
                cache.record_probe_error(&key, scrubbed)
            }
        };
        Ok(snapshot)
    }

    /// Returns a fresh in-memory catalog entry or hydrates once from the adapter's disk seed off-lock,
    /// coalescing concurrent cold-start callers so none race into an unrequested live CLI probe.
    async fn try_cached_or_disk_catalog(
        &self,
        normalized: &ResolvedProviderLaunch,
        key: &super::cache::CatalogCacheKey,
    ) -> Option<ProviderCatalogSnapshot> {
        loop {
            let acquired = {
                let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
                if let Some(cached) = cache.get_fresh(key) {
                    return Some(cached);
                }
                if let Some(existing) = cache.disk_seed_inflight.get(&key.provider_instance_key) {
                    Err(existing.subscribe())
                } else if cache.has_disk_seed(&key.provider_instance_key) {
                    return None;
                } else {
                    let (tx, _rx) = tokio::sync::watch::channel(false);
                    let tx = std::sync::Arc::new(tx);
                    cache.disk_seed_inflight.insert(
                        key.provider_instance_key.clone(),
                        std::sync::Arc::clone(&tx),
                    );
                    let token = cache.instance_invalidation_token(&key.provider_instance_key);
                    Ok((token, tx))
                }
            };
            let (seed_invalidation_token, tx) = match acquired {
                Ok(pair) => pair,
                Err(mut waiter) => {
                    let _ = waiter.wait_for(|&done| done).await;
                    continue;
                }
            };
            let _guard = DiskSeedInflightGuard {
                cache: &self.inner.catalog_cache,
                key: key.provider_instance_key.clone(),
                tx,
            };
            let adapter_for_disk = self.provider(&normalized.spec.provider).ok()?;
            let normalized_for_disk = normalized.clone();
            let disk_catalog = tokio::task::spawn_blocking(move || {
                adapter_for_disk.load_cached_catalog(&normalized_for_disk)
            })
            .await
            .ok()
            .flatten();
            let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
            if cache.instance_invalidation_token(&key.provider_instance_key)
                != seed_invalidation_token
            {
                return None;
            }
            cache.mark_disk_seeded(&key.provider_instance_key);
            if let Some(fresh) = cache.get_fresh(key) {
                return Some(fresh);
            }
            if cache.buckets.contains(&key.provider_instance_key) {
                return None;
            }
            return disk_catalog.and_then(|catalog| {
                cache.hydrate_instance_catalog(key.provider_instance_key.clone(), catalog)
            });
        }
    }

    /// Reads cached or disk-hydrated provider-native slash commands for passive extension discovery.
    pub(in crate::runtime) fn lookup_catalog_native_commands(
        &self,
        instance_id: Option<&str>,
        spec: Option<&ProviderLaunchSpec>,
        execution_path: Option<&Path>,
    ) -> Vec<SlashCommandInfo> {
        let Some(instance_id) = instance_id else {
            return Vec::new();
        };
        let ws_key = execution_path
            .map(|path| crate::workspace::identity_key_for_stored_path(&path.to_string_lossy()).1);
        self.inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
            .lookup_slash_commands(instance_id, spec, ws_key.as_deref())
    }
}

/// RAII guard clearing the per-instance disk-seed singleflight slot and waking waiting callers
/// even when the seeding task returns early or is cancelled.
struct DiskSeedInflightGuard<'a> {
    cache: &'a std::sync::Mutex<super::cache::ProviderCatalogCache>,
    key: String,
    tx: std::sync::Arc<tokio::sync::watch::Sender<bool>>,
}

impl Drop for DiskSeedInflightGuard<'_> {
    fn drop(&mut self) {
        let mut cache = self.cache.lock().expect("lock poisoned");
        if cache
            .disk_seed_inflight
            .get(&self.key)
            .is_some_and(|existing| std::sync::Arc::ptr_eq(existing, &self.tx))
        {
            cache.disk_seed_inflight.remove(&self.key);
        }
        drop(cache);
        let _ = self.tx.send(true);
    }
}

/// Normalizes a superseded probe outcome into a stale snapshot without mutating the cache.
fn stale_probe_snapshot(
    probe_result: Result<pamu_provider_api::ProviderCatalog, pamu_provider_api::ProviderError>,
    secret_values: &[String],
) -> ProviderCatalogSnapshot {
    match probe_result {
        Ok(catalog) => ProviderCatalogSnapshot {
            models: super::cache::normalize_models(catalog.models),
            slash_commands: super::cache::normalize_slash_commands(catalog.slash_commands),
            fetched_at: None,
            stale: true,
            error: None,
        },
        Err(error) => ProviderCatalogSnapshot {
            models: Vec::new(),
            slash_commands: Vec::new(),
            fetched_at: None,
            stale: true,
            error: Some(crate::redaction::redact_secrets_with_values(
                &error.to_string(),
                secret_values,
            )),
        },
    }
}
