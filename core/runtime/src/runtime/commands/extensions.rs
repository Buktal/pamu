//! `AgentRuntime` workspace extensions, trust policy, and external MCP delegation methods.

use std::{collections::BTreeSet, sync::Arc};

use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, NativeWorkspaceConfigNoticeRule,
    ProviderKind, ProviderLaunchSpec,
};
use uuid::Uuid;

use crate::{
    ExecutionRoot, RuntimeError,
    extensions::{
        ExtensionProviderPolicy, ExternalMcpProber, GetWorkspaceExtensionsRequest,
        GrantWorkspaceExtensionTrustRequest, ImportNativeMcpServerRequest, McpProbeResult,
        PreparedSessionMcps, ProbeExternalMcpRequest, RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, WorkspaceExtensionsSnapshot,
    },
    model::Thread,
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

    /// Grants single or batch digest-anchored extension trust normalized to the parent workspace ID.
    pub async fn grant_workspace_extension_trust(
        &self,
        request: GrantWorkspaceExtensionTrustRequest,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        self.inner
            .extensions
            .grant_workspace_extension_trust(parent_workspace_id, request.items)
            .await
    }

    /// Revokes one or all extension trust grants for the parent workspace and stops active MCP prober bindings.
    pub async fn revoke_workspace_extension_trust(
        &self,
        request: RevokeWorkspaceExtensionTrustRequest,
    ) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        let parent_workspace_id = self
            .resolve_parent_workspace_id(request.workspace_id, request.worktree_path.as_deref())
            .await?;
        self.inner
            .extensions
            .revoke_workspace_extension_trust(
                parent_workspace_id,
                request.extension_kind,
                request.extension_key,
            )
            .await
    }

    /// Lists all persisted trust grants normalized to the parent workspace ID.
    pub async fn list_workspace_extension_trusts(
        &self,
        workspace_id: Uuid,
        worktree_path: Option<&str>,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        let parent_workspace_id = self
            .resolve_parent_workspace_id(workspace_id, worktree_path)
            .await?;
        self.inner
            .extensions
            .list_workspace_extension_trusts(parent_workspace_id)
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

    /// Explicitly probes an authorized and enabled external MCP server under the global concurrency cap.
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
            .probe_external_mcp(&request.server_id, resolved_root)
            .await
    }

    /// Resolves and sanitizes one read-only native provider MCP entry into a secret-safe create input.
    pub async fn prepare_native_mcp_import(
        &self,
        request: ImportNativeMcpServerRequest,
    ) -> Result<(CreateExternalMcpServerInput, Vec<String>), RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner
            .extensions
            .prepare_native_mcp_import(request)
            .await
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

    /// Resolves authorized external MCP servers for native session pass-through via `ExtensionsCoordinator`.
    pub(in crate::runtime) async fn prepare_session_mcp_servers(
        &self,
        record: &Thread,
    ) -> PreparedSessionMcps {
        self.inner
            .extensions
            .prepare_session_mcp_servers(record)
            .await
    }

    /// Resolves extension capabilities, notice rules, and launch spec for `provider_instance_id`, using descriptor metadata when disabled or invalid.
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
                    let spec = ProviderLaunchSpec::new(&fallback_provider);
                    (fallback_provider, None, None, spec)
                }
                Err(_) => {
                    let spec = ProviderLaunchSpec::new(instance_id);
                    (instance_id.to_string(), None, None, spec)
                }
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
}
