//! Top-level `AgentRuntime` assembly, configuration options, coordinator accessors,
//! shared internal helpers, and submodule re-exports.

mod activity;
mod builder;
mod catalog;
mod commands;
mod compaction;
mod connection;
mod dispatch;
mod hooks;
mod lifecycle;
mod resolver;
mod services;
mod session_ops;
pub(crate) mod state;
mod thread_ops;
mod worktree_ops;
mod write_lease;

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpResolver, ProviderAdapter, ProviderDescription,
    ProviderLaunchSpec, ResolvedProviderLaunch,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    ExecutionRoot, RuntimeError,
    extensions::{
        ExtensionsCoordinator, ExternalMcpRouter, GetWorkspaceExtensionsRequest,
        GrantWorkspaceExtensionTrustRequest, ImportNativeMcpServerRequest, McpProbeResult,
        PreparedSessionMcps, ProbeExternalMcpRequest, RevokeWorkspaceExtensionTrustRequest,
        SetWorkspaceExtensionOverrideRequest, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, WorkspaceExtensionsSnapshot,
    },
    model::{ReconciledTurn, Thread, ThreadEvent, ThreadSnapshot},
    storage::{HistoryPagePolicy, NewUsageRecordInput, SearchPolicy, UsageRollupOutcome},
    turn::live::StreamingConfig,
    usage::{
        PricingSyncStatus, RuntimeQuotaUpdatedEvent, RuntimeStatusSnapshot, ThreadUsageSummary,
        UsageCoordinator, UsageDashboardQuery, UsageDashboardSnapshot, UsagePolicy,
        UsageResetResult,
    },
};

pub use self::builder::RuntimeBuilder;
pub use self::catalog::{CatalogCachePolicy, MAX_CATALOG_PROVIDER_BUCKETS};
pub use self::compaction::{CompactionPolicy, MAX_POST_COMPACTION_TURNS_PER_THREAD};
pub use self::connection::INTERRUPT_DEADLINE;
pub(crate) use self::hooks::{CheckpointHookFuture, CheckpointLifecycleHook};
pub use self::resolver::DefaultProviderInstanceResolver;
pub use self::services::{RuntimeServices, RuntimeServicesOptions};
pub(crate) use self::session_ops::ForkWorktreeDestination;
pub use self::session_ops::{ForkPolicy, ImportPolicy};
use self::state::RuntimeInner;

/// Per-thread broadcast buffer upper bound for live subscribers.
/// Slow subscribers that lag beyond this limit must re-fetch a sequenced snapshot.
pub const SUBSCRIPTION_BUFFER_CAPACITY: usize = 512;

/// Maximum graceful wait for active provider sessions to settle during runtime shutdown.
pub const RUNTIME_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(9);

/// Reports whether runtime shutdown completed gracefully or required forced turn settlement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShutdownOutcome {
    pub graceful: bool,
    pub forced_turns: usize,
}

/// Configurable conversation-core policies injected when opening `AgentRuntime`.
/// Production hosts use `Default`; tests configure tighter limits
/// through the same public seam without touching internal state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuntimeOptions {
    pub streaming: StreamingConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub catalog: CatalogCachePolicy,
    pub compaction: CompactionPolicy,
    pub fork: ForkPolicy,
    pub import: ImportPolicy,
    pub usage: UsagePolicy,
}

/// Primary host-independent runtime handle shared across Tauri IPC and integration tests.
#[derive(Clone)]
pub struct AgentRuntime {
    pub(in crate::runtime) inner: Arc<RuntimeInner>,
}

/// Sequenced latest-page snapshot paired with a live broadcast receiver for subsequent thread events.
pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}

impl AgentRuntime {
    /// Returns the sibling `UsageCoordinator` owning usage dashboards, pricing, status, and quotas.
    pub fn usage(&self) -> &Arc<UsageCoordinator> {
        &self.inner.usage
    }

    /// Returns the sibling `ExtensionsCoordinator` owning rules/skills discovery, trust, and MCP routing.
    pub fn extensions(&self) -> &Arc<ExtensionsCoordinator> {
        &self.inner.extensions
    }

    /// Subscribes to throttled live provider quota-window updates emitted when passive or refreshed quotas change.
    pub fn subscribe_quota_updates(&self) -> broadcast::Receiver<RuntimeQuotaUpdatedEvent> {
        self.inner.usage.subscribe_quota_updates()
    }

    /// Subscribes to non-sensitive lightweight thread activity transitions across all workspaces.
    pub fn subscribe_thread_activity(
        &self,
    ) -> broadcast::Receiver<crate::host_contracts::ThreadActivityEvent> {
        self.inner.thread_activity_tx.subscribe()
    }

    /// Returns turns reconciled from unfinished states to `interrupted` when this runtime opened SQLite.
    pub fn reconciled_turns(&self) -> Vec<ReconciledTurn> {
        self.inner.reconciled_turns.clone()
    }

    /// Lists all registered provider descriptions.
    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    /// Returns the coordinator-owned unified external MCP router handle.
    pub fn external_mcp_router(&self) -> Arc<ExternalMcpRouter> {
        self.inner.extensions.external_mcp_router()
    }

    /// Returns the active `ExternalMcpResolver` bound to this runtime.
    pub fn external_mcp_resolver(&self) -> Arc<dyn ExternalMcpResolver> {
        self.inner.extensions.external_mcp_resolver()
    }

    /// Notifies the external MCP router that a user-level server was disabled, updated, or deleted.
    pub async fn notify_user_external_mcp_changed(&self, server_id: &str) {
        self.inner
            .extensions
            .notify_user_external_mcp_changed(server_id)
            .await;
    }

    /// Returns the currently recognized managed worktree root directories from the active provider.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner.worktree_roots_provider.managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees should be placed.
    pub fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner.worktree_roots_provider.active_worktree_root()
    }

    /// Idempotently persists one normalized Pamu turn usage record into `usage_records`.
    pub async fn record_usage(&self, input: NewUsageRecordInput) -> Result<bool, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner.usage.record_usage(input).await
    }

    /// Queries the reconciled Settings Usage Stats dashboard with cooldown-gated background pricing sync.
    pub async fn get_usage_dashboard(
        &self,
        query: UsageDashboardQuery,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        self.inner.usage.get_usage_dashboard(query).await
    }

    /// Queries the reconciled Settings Usage Stats dashboard anchored to an explicit `now_ms` clock.
    pub async fn get_usage_dashboard_at(
        &self,
        query: UsageDashboardQuery,
        now_ms: i64,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        self.inner.usage.get_usage_dashboard_at(query, now_ms).await
    }

    /// Queries cumulative token, cache-hit, and three-state cost metrics for a single visible thread.
    pub async fn get_thread_usage_summary(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner.usage.get_thread_usage_summary(thread_id).await
    }

    /// Builds the passive Runtime Status snapshot covering all configured provider instances.
    pub async fn get_runtime_status(&self) -> Result<RuntimeStatusSnapshot, RuntimeError> {
        let descriptors = self.inner.instance_resolver.list_descriptors();
        self.inner.usage.get_runtime_status(descriptors).await
    }

    /// Explicitly clears all local usage statistics (`usage_records`, `usage_daily_rollups`).
    pub async fn reset_usage_stats(&self) -> Result<UsageResetResult, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner.usage.reset_usage_stats().await
    }

    /// Runs one atomic midnight-aligned rollup-and-prune pass anchored to `now_ms`.
    pub async fn run_usage_rollup_now(
        &self,
        now_ms: i64,
    ) -> Result<UsageRollupOutcome, RuntimeError> {
        self.ensure_not_shutting_down().await?;
        self.inner.usage.run_usage_rollup_now(now_ms).await
    }

    /// Triggers manual remote model pricing catalog sync (`force = true`).
    pub async fn sync_model_pricing(&self) -> Result<PricingSyncStatus, RuntimeError> {
        self.inner.usage.sync_model_pricing().await
    }

    /// Synchronizes the remote pricing catalog with optional `force` override.
    pub async fn sync_model_pricing_mode(
        &self,
        force: bool,
    ) -> Result<PricingSyncStatus, RuntimeError> {
        self.inner.usage.sync_model_pricing_mode(force).await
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
        let (active_driver, is_remote_opencode, provider_settings) =
            self.resolve_extension_driver(request.provider_instance_id.as_deref());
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
                active_driver.as_deref(),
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

    /// Revokes one or all extension trust grants for the parent workspace and stops active MCP router bindings.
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

    /// Exports a verified atomic binary snapshot of `agent.sqlite3` to `target_path`.
    pub async fn export_database_snapshot(&self, target_path: &Path) -> Result<u64, RuntimeError> {
        if self.inner.state.lock().await.shutting_down {
            return Err(crate::RuntimeCoreError::ShuttingDown.into());
        }
        let target_path = target_path.to_path_buf();
        self.inner
            .store
            .read(move |store| store.export_snapshot(&target_path))
            .await
    }

    /// Releases OS handles to `agent.sqlite3` after shutdown for Windows-safe cold replacement.
    pub async fn release_storage_handles(&self) -> Result<(), RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
        }
        self.inner.store.release_handles().await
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

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(in crate::runtime) fn hydrate_launch_if_resolved(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError> {
        self.inner.instance_resolver.hydrate_launch(spec)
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

    /// Returns a cloned handle to the immutable synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        Arc::clone(&self.inner.worktree_removal_gate)
    }

    /// Rejects mutating operations if runtime shutdown has begun.
    pub(crate) async fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        self.inner.state.lock().await.ensure_not_shutting_down()
    }

    /// Resolves the registered filesystem root path of `workspace_id`.
    pub(crate) async fn workspace_path(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.inner
            .store
            .read(move |store| Ok(store.workspace(workspace_id)?.path))
            .await
    }

    /// Best-effort non-blocking workspace name lookup used when building exit-barrier summaries.
    pub(crate) fn cached_workspace_name_sync(&self, workspace_id: Uuid) -> Option<String> {
        self.inner
            .store
            .with_reader_sync(move |store| Ok(store.workspace(workspace_id).ok().map(|ws| ws.name)))
            .ok()
            .flatten()
    }

    /// Best-effort non-blocking thread title lookup used when building exit-barrier summaries.
    pub(crate) fn cached_thread_title_sync(&self, thread_id: Uuid) -> Option<String> {
        self.inner
            .store
            .with_reader_sync(move |store| Ok(store.thread(thread_id).ok().and_then(|t| t.title)))
            .ok()
            .flatten()
    }

    /// Loads one persisted thread record annotated with live instance and execution-root availability.
    pub(crate) async fn thread_record(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let mut thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        self.annotate_thread_instance_status(&mut thread);
        Ok(thread)
    }

    /// Marks `thread.instance_deleted` and live `thread.execution_root_available` status.
    pub(in crate::runtime) fn annotate_thread_instance_status(&self, thread: &mut Thread) {
        thread.instance_deleted = !self
            .inner
            .instance_resolver
            .instance_exists(&thread.instance_id);
        thread.execution_root_available = if thread.provider.server_url.is_some() {
            true
        } else {
            thread.execution_root().is_dir()
        };
    }

    /// Resolves a registered provider adapter by identifier.
    pub(in crate::runtime) fn provider(
        &self,
        id: &str,
    ) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner.providers.get(id).cloned().ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(id.into()))
        })
    }
}

#[cfg(test)]
mod tests;
