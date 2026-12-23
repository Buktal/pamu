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
            let Some(disk_catalog) = adapter.load_cached_catalog(&normalized) else {
                continue;
            };
            let key = provider_instance_key(&normalized);
            let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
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
    /// Always runs on demand (never on cold startup) and preserves previous non-empty data on refresh error/empty result.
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

        if !force_refresh {
            let check_disk = {
                let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
                if let Some(cached) = cache.get_fresh(&key) {
                    return Ok(cached);
                }
                let needs_seed = !cache.has_disk_seed(&key.provider_instance_key);
                if needs_seed {
                    cache.mark_disk_seeded(&key.provider_instance_key);
                }
                needs_seed
            };
            if check_disk && let Some(disk_catalog) = adapter.load_cached_catalog(&normalized) {
                let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
                if let Some(seeded) =
                    cache.hydrate_instance_catalog(key.provider_instance_key.clone(), disk_catalog)
                {
                    return Ok(seeded);
                }
            }
        }

        // Probe external provider CLIs outside the catalog lock so active turns and reads stay responsive.
        let secret_values = normalized.runtime.secret_values.clone();
        let normalized_for_cache = normalized.clone();
        let probe_result = adapter.list_catalog(resolved_workspace, normalized).await;
        let has_disk_cache =
            probe_result.is_ok() && adapter.load_cached_catalog(&normalized_for_cache).is_some();

        let mut cache = self.inner.catalog_cache.lock().expect("lock poisoned");
        let snapshot = match probe_result {
            Ok(catalog) => cache.record_probe_success(&key, catalog, has_disk_cache),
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

    /// Resolves provider id, remote OpenCode flag, and sanitized launch spec for `provider_instance_id`.
    pub(in crate::runtime) fn resolve_extension_provider(
        &self,
        provider_instance_id: Option<&str>,
    ) -> (Option<String>, bool, Option<ProviderLaunchSpec>) {
        match provider_instance_id {
            Some(instance_id) => match self.inner.instance_resolver.resolve_instance(instance_id) {
                Ok(resolved) => {
                    let is_remote_oc = resolved.sanitized_spec.provider == "opencode"
                        && resolved
                            .sanitized_spec
                            .server_url
                            .as_deref()
                            .is_some_and(|u| !u.trim().is_empty());
                    (
                        Some(resolved.sanitized_spec.provider.clone()),
                        is_remote_oc,
                        Some(resolved.sanitized_spec),
                    )
                }
                Err(_) => (Some(instance_id.to_string()), false, None),
            },
            None => (None, false, None),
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
        self.inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
            .lookup_slash_commands(instance_id, spec, execution_path)
    }
}
