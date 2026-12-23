//! Top-level `AgentRuntime` assembly, configuration options, coordinator accessors,
//! shared internal helpers, and submodule re-exports.

mod activity;
mod builder;
mod catalog;
mod commands;
mod compaction;
mod connection;
mod dispatch;
mod extensions_ops;
mod hooks;
mod lifecycle;
mod resolver;
mod services;
mod session_ops;
pub(crate) mod state;
mod thread_ops;
mod worktree_ops;
mod write_lease;

use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_provider_api::{
    ProviderAdapter, ProviderDescription, ProviderLaunchSpec, ResolvedProviderLaunch,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    extensions::ExtensionsCoordinator,
    model::{ReconciledTurn, ThreadEvent, ThreadSnapshot},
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

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(in crate::runtime) fn hydrate_launch_if_resolved(
        &self,
        spec: ProviderLaunchSpec,
    ) -> Result<ResolvedProviderLaunch, RuntimeError> {
        self.inner.instance_resolver.hydrate_launch(spec)
    }

    /// Returns a cloned handle to the immutable synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        Arc::clone(&self.inner.worktree_removal_gate)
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
