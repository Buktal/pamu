//! `AgentRuntime` catalog hydration, on-demand probing, invalidation, and extension slash-command lookups.

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

use pamu_provider_api::{
    NativeWorkspaceConfigNoticeRule, ProviderCatalogSnapshot, ProviderKind, ProviderLaunchSpec,
    ResolvedProviderLaunch, SlashCommandInfo, WorkspaceBinding,
};

use crate::{
    RuntimeError, extensions::ExtensionProviderPolicy, runtime::AgentRuntime,
    workspace::canonicalize_local_workspace,
};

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

    /// Resolves adapter-declared extension capabilities, native notice rules, and sanitized launch
    /// spec for `provider_instance_id` without branching on provider names.
    pub(in crate::runtime) fn resolve_extension_provider_policy(
        &self,
        provider_instance_id: Option<&str>,
    ) -> (ExtensionProviderPolicy, Option<ProviderLaunchSpec>) {
        let native_override_providers: BTreeSet<String> = self
            .inner
            .providers
            .iter()
            .filter(|(_, adapter)| adapter.overrides_native_mcp_by_name())
            .map(|(id, _)| (*id).to_string())
            .collect();

        let Some(instance_id) = provider_instance_id else {
            return (
                ExtensionProviderPolicy {
                    active_provider: None,
                    provider_supports_external_mcp: true,
                    active_overrides_native_mcp: false,
                    native_override_providers,
                    native_config_notice_rules: self.collect_all_provider_notice_rules(),
                },
                None,
            );
        };

        let (provider_id, cached_external_mcp, sanitized_spec, notice_spec) =
            match self.inner.instance_resolver.resolve_instance(instance_id) {
                Ok(resolved) => {
                    let cached = self
                        .cached_probe_capabilities(&resolved.runtime_launch)
                        .map(|caps| caps.external_mcp);
                    let spec = resolved.sanitized_spec;
                    (spec.provider.clone(), cached, Some(spec.clone()), spec)
                }
                Err(_) => (
                    instance_id.to_string(),
                    None,
                    None,
                    ProviderLaunchSpec::new(instance_id),
                ),
            };
        let adapter = self.inner.providers.get(provider_id.as_str());
        let provider_supports_external_mcp = cached_external_mcp
            .or_else(|| adapter.map(|a| a.description().capabilities.external_mcp))
            .unwrap_or_else(|| {
                ProviderKind::parse(&provider_id)
                    .is_none_or(|kind| kind.baseline_capabilities().external_mcp)
            });
        let active_overrides_native_mcp = adapter.is_some_and(|a| a.overrides_native_mcp_by_name());
        let native_config_notice_rules = adapter
            .map(|a| {
                a.native_workspace_config_notice_rules(&notice_spec)
                    .to_vec()
            })
            .unwrap_or_default();
        (
            ExtensionProviderPolicy {
                active_provider: Some(provider_id),
                provider_supports_external_mcp,
                active_overrides_native_mcp,
                native_override_providers,
                native_config_notice_rules,
            },
            sanitized_spec,
        )
    }

    /// Aggregates deterministic workspace native config notice rules across all registered adapters.
    fn collect_all_provider_notice_rules(&self) -> Vec<NativeWorkspaceConfigNoticeRule> {
        let mut seen_paths = BTreeSet::new();
        let mut rules = Vec::new();
        for (&id, adapter) in &self.inner.providers {
            let default_spec = ProviderLaunchSpec::new(id);
            for &rule in adapter.native_workspace_config_notice_rules(&default_spec) {
                if seen_paths.insert(rule.relative_path) {
                    rules.push(rule);
                }
            }
        }
        rules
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
