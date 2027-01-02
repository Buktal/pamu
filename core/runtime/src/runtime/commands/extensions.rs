//! `AgentRuntime` workspace extensions and external MCP delegation methods.

use std::{collections::BTreeSet, sync::Arc};

use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, ProviderAdapter, ProviderKind,
    ProviderLaunchSpec, ResolvedProviderLaunch,
};
use uuid::Uuid;

use crate::{
    ExecutionRoot, RuntimeError,
    extensions::{
        ExtensionProviderPolicy, ExternalMcpProber, GetWorkspaceExtensionsRequest,
        ImportLocalSkillRequest, ImportLocalSkillResult, ImportNativeMcpServerRequest,
        InstallRemoteSkillRequest, McpProbeResult, ProbeExternalMcpRequest,
        SearchRemoteSkillsRequest, SearchRemoteSkillsResult, SetWorkspaceExtensionOverrideRequest,
        SkillManageScope, SyncSkillRequest, UninstallSkillRequest, UninstallSkillResult,
        WorkspaceExtensionOverride, WorkspaceExtensionsSnapshot,
    },
};

use crate::runtime::AgentRuntime;

impl AgentRuntime {
    /// Returns the coordinator-owned unified external MCP prober handle.
    pub fn external_mcp_prober(&self) -> Arc<ExternalMcpProber> {
        self.inner.extensions.external_mcp_prober()
    }

    /// Returns the active `ExternalMcpResolver` bound to this runtime.
    pub fn external_mcp_resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        self.inner.extensions.external_mcp_resolver()
    }

    /// Notifies the external MCP prober that a user-level server was disabled, updated, or deleted.
    pub async fn notify_user_external_mcp_changed(&self, server_id: &str) {
        self.inner
            .extensions
            .notify_user_external_mcp_changed(server_id)
            .await;
    }

    /// Returns a passive, secret-free snapshot of workspace rules, skills, external MCP servers, and diagnostics.
    pub async fn get_workspace_extensions(
        &self,
        request: GetWorkspaceExtensionsRequest,
    ) -> Result<WorkspaceExtensionsSnapshot, RuntimeError> {
        let resolved_root = match request.workspace_id {
            Some(workspace_id) => Some(
                self.workspace_roots()
                    .resolve_execution_root(ExecutionRoot::new(
                        workspace_id,
                        request.worktree_path.clone(),
                    ))
                    .await?,
            ),
            None => None,
        };
        let (provider_policy, provider_settings) =
            self.resolve_extension_provider_policy(request.provider_instance_id.as_deref());
        let catalog_commands = self.lookup_catalog_native_commands(
            request.provider_instance_id.as_deref(),
            provider_settings.as_ref(),
            resolved_root.as_ref().map(|r| r.execution_path.as_path()),
        );
        self.inner
            .extensions
            .get_workspace_extensions(request, resolved_root, provider_policy, &catalog_commands)
            .await
    }

    /// Sets a workspace-level enable/disable override normalized to the parent workspace ID.
    pub async fn set_workspace_extension_override(
        &self,
        request: SetWorkspaceExtensionOverrideRequest,
    ) -> Result<WorkspaceExtensionOverride, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        self.inner
            .extensions
            .set_workspace_extension_override(
                parent_workspace_id,
                request.extension_kind,
                request.extension_key,
                request.is_enabled,
            )
            .await
    }

    /// Explicitly probes an enabled external MCP server under the global concurrency cap.
    pub async fn probe_external_mcp(
        &self,
        request: ProbeExternalMcpRequest,
    ) -> Result<McpProbeResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let resolved_root = match request.workspace_id {
            Some(workspace_id) => Some(
                self.workspace_roots()
                    .resolve_execution_root(ExecutionRoot::new(workspace_id, request.worktree_path))
                    .await?,
            ),
            None => None,
        };
        self.inner
            .extensions
            .probe_external_mcp(
                &request.server_id,
                resolved_root,
                self.inner.internal_mcp_bridge.get(),
            )
            .await
    }

    /// Resolves and sanitizes one read-only native provider MCP entry into a secret-safe create input.
    pub async fn prepare_native_mcp_import(
        &self,
        request: ImportNativeMcpServerRequest,
    ) -> Result<(CreateExternalMcpServerInput, Vec<String>), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let (policy, _) =
            self.resolve_extension_provider_policy(request.provider_instance_id.as_deref());
        self.inner
            .extensions
            .prepare_native_mcp_import(request, policy.config_roots)
            .await
    }

    /// Imports a local skill folder or `.zip` archive into `.agents/skills` and syncs non-native CLIs.
    pub async fn import_local_skill(
        &self,
        request: ImportLocalSkillRequest,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let resolved_root = self
            .resolve_skill_manage_root(
                request.scope,
                request.workspace_id,
                request.worktree_path.clone(),
            )
            .await?;
        let (policy, _) = self.resolve_extension_provider_policy(None);
        self.inner
            .extensions
            .import_local_skill(request, resolved_root, policy.config_roots)
            .await
    }

    /// Syncs an existing canonical `.agents/skills/<slug>` entry to all non-native CLIs.
    pub async fn sync_skill(
        &self,
        request: SyncSkillRequest,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let resolved_root = self
            .resolve_skill_manage_root(
                request.scope,
                request.workspace_id,
                request.worktree_path.clone(),
            )
            .await?;
        let (policy, _) = self.resolve_extension_provider_policy(None);
        self.inner
            .extensions
            .sync_skill(request, resolved_root, policy.config_roots)
            .await
    }

    /// Cleans up managed CLI sync targets and moves a canonical `.agents/skills/<slug>` directory to OS Trash.
    pub async fn uninstall_skill(
        &self,
        request: UninstallSkillRequest,
    ) -> Result<UninstallSkillResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let resolved_root = self
            .resolve_skill_manage_root(
                request.scope,
                request.workspace_id,
                request.worktree_path.clone(),
            )
            .await?;
        let (policy, _) = self.resolve_extension_provider_policy(None);
        self.inner
            .extensions
            .uninstall_skill(request, resolved_root, policy.config_roots)
            .await
    }

    /// Searches the public skills directory (`skills.sh` or `PAMU_SKILLS_REGISTRY_URL`).
    pub async fn search_remote_skills(
        &self,
        request: SearchRemoteSkillsRequest,
    ) -> Result<SearchRemoteSkillsResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner.extensions.search_remote_skills(request).await
    }

    /// Downloads a public GitHub/GitLab repository archive and installs it into `.agents/skills`.
    pub async fn install_remote_skill(
        &self,
        request: InstallRemoteSkillRequest,
    ) -> Result<ImportLocalSkillResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let resolved_root = self
            .resolve_skill_manage_root(
                request.scope,
                request.workspace_id,
                request.worktree_path.clone(),
            )
            .await?;
        let (policy, _) = self.resolve_extension_provider_policy(None);
        self.inner
            .extensions
            .install_remote_skill(request, resolved_root, policy.config_roots)
            .await
    }

    /// Resolves the optional workspace execution root required for workspace-scoped skill mutations.
    async fn resolve_skill_manage_root(
        &self,
        scope: SkillManageScope,
        workspace_id: Option<Uuid>,
        worktree_path: Option<String>,
    ) -> Result<Option<crate::workspace::ResolvedExecutionRoot>, RuntimeError> {
        match scope {
            SkillManageScope::UserGlobal => Ok(None),
            SkillManageScope::Workspace => {
                let id = workspace_id.ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::WorkspaceNotFound,
                ))?;
                let resolved = self
                    .workspace_roots()
                    .resolve_execution_root(ExecutionRoot::new(id, worktree_path))
                    .await?;
                Ok(Some(resolved))
            }
        }
    }

    /// Validates `workspace_id` + optional `worktree_path` and normalizes to the parent workspace ID.
    async fn resolve_parent_workspace_id(
        &self,
        workspace_id: Uuid,
        worktree_path: Option<&str>,
    ) -> Result<Uuid, RuntimeError> {
        let resolved = self
            .workspace_roots()
            .resolve_execution_root(ExecutionRoot::new(
                workspace_id,
                worktree_path.map(str::to_string),
            ))
            .await?;
        Ok(resolved.workspace_id)
    }

    /// Collects deduplicated `ProviderConfigRoots` across the default user home and all configured
    /// provider instances so host commands can validate custom config roots safely.
    pub fn collect_configured_provider_config_roots(
        &self,
    ) -> Vec<crate::extensions::ProviderConfigRoots> {
        let home = pamu_platform::paths::user_home_dir();
        let mut collected = vec![crate::extensions::ProviderConfigRoots::from_home(
            home.as_deref(),
        )];
        for descriptor in self.inner.instance_resolver.list_descriptors() {
            let (policy, _) = self.resolve_extension_provider_policy(Some(&descriptor.instance_id));
            if !collected.contains(&policy.config_roots) {
                collected.push(policy.config_roots);
            }
        }
        collected
    }

    /// Resolves extension capabilities and launch spec for `provider_instance_id`, using descriptor metadata when disabled or invalid.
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
            let home = pamu_platform::paths::user_home_dir();
            return (
                ExtensionProviderPolicy {
                    active_provider: None,
                    provider_supports_external_mcp: true,
                    active_overrides_native_mcp: false,
                    native_override_providers,
                    config_roots: crate::extensions::ProviderConfigRoots::from_home(
                        home.as_deref(),
                    ),
                },
                None,
            );
        };

        let home = pamu_platform::paths::user_home_dir();
        let (provider_id, cached_external_mcp, sanitized_spec, config_roots) =
            match self.inner.instance_resolver.resolve_instance(instance_id) {
                Ok(resolved) => {
                    let cached = self
                        .cached_probe_capabilities(&resolved.runtime_launch)
                        .map(|caps| caps.external_mcp);
                    let spec = resolved.sanitized_spec;
                    let adapter = self
                        .inner
                        .providers
                        .get(spec.provider.as_str())
                        .map(|a| a.as_ref());
                    let roots = provider_config_roots_for_launch(&resolved.runtime_launch, adapter);
                    (spec.provider.clone(), cached, Some(spec), roots)
                }
                Err(crate::RuntimeError::Core(
                    crate::error::RuntimeCoreError::ProviderInstanceDisabled(_)
                    | crate::error::RuntimeCoreError::ProviderAuthFailed(_),
                )) => {
                    let fallback_provider = self
                        .inner
                        .instance_resolver
                        .list_descriptors()
                        .into_iter()
                        .find(|desc| desc.instance_id == instance_id)
                        .map(|desc| desc.provider)
                        .unwrap_or_else(|| instance_id.to_string());
                    (
                        fallback_provider,
                        None,
                        None,
                        crate::extensions::ProviderConfigRoots::from_home(home.as_deref()),
                    )
                }
                Err(_) => (
                    instance_id.to_string(),
                    None,
                    None,
                    crate::extensions::ProviderConfigRoots::from_home(home.as_deref()),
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
        (
            ExtensionProviderPolicy {
                active_provider: Some(provider_id),
                provider_supports_external_mcp,
                active_overrides_native_mcp,
                native_override_providers,
                config_roots,
            },
            sanitized_spec,
        )
    }
}

/// Resolves per-instance `ProviderConfigRoots` from a launch spec and non-sensitive runtime env.
pub(in crate::runtime) fn provider_config_roots_for_launch(
    runtime_launch: &ResolvedProviderLaunch,
    adapter: Option<&dyn ProviderAdapter>,
) -> crate::extensions::ProviderConfigRoots {
    let home = pamu_platform::paths::user_home_dir();
    let secrets = &runtime_launch.runtime.secret_values;
    let non_sensitive_env: Vec<(String, String)> = runtime_launch
        .runtime
        .environment
        .iter()
        .filter(|(k, v)| {
            !crate::redaction::is_sensitive_key(k)
                && !secrets.iter().any(|s| !s.is_empty() && s == v)
        })
        .cloned()
        .collect();
    let adapter_config_dir = adapter.and_then(|a| a.native_config_dir(runtime_launch));
    crate::extensions::ProviderConfigRoots::from_home(home.as_deref()).with_instance(
        &runtime_launch.spec.provider,
        runtime_launch.spec.provider_config.as_ref(),
        &non_sensitive_env,
        adapter_config_dir.as_deref(),
    )
}
