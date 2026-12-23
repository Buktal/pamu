//! `AgentRuntime` workspace extensions, trust policy, and external MCP delegation methods.

use std::sync::Arc;

use pamu_provider_api::{CreateExternalMcpServerInput, ExternalMcpResolver};
use uuid::Uuid;

use crate::{
    ExecutionRoot, RuntimeError,
    extensions::{
        ExternalMcpProber, GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest,
        ImportNativeMcpServerRequest, McpProbeResult, PreparedSessionMcps, ProbeExternalMcpRequest,
        RevokeWorkspaceExtensionTrustRequest, SetWorkspaceExtensionOverrideRequest,
        WorkspaceExtensionOverride, WorkspaceExtensionTrustRecord, WorkspaceExtensionsSnapshot,
    },
    model::Thread,
};

use super::AgentRuntime;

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
        let (active_provider, is_remote_opencode, provider_settings) =
            self.resolve_extension_provider(request.provider_instance_id.as_deref());
        let catalog_commands = self.lookup_catalog_native_commands(
            request.provider_instance_id.as_deref(),
            provider_settings.as_ref(),
            resolved_root.as_ref().map(|r| r.execution_path.as_path()),
        );
        self.inner
            .extensions
            .get_workspace_extensions(
                request,
                resolved_root,
                active_provider.as_deref(),
                is_remote_opencode,
                &catalog_commands,
            )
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
                request.item_key,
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
                request.item_key,
                request.enabled,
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
}
