//! Runtime Tauri IPC command handlers for usage telemetry, dynamic pricing catalog
//! synchronization, external CLI log scanning, local usage reset, and runtime status views.

use pamu_agent_runtime::{
    AgentRuntime,
    usage::{
        ExternalScanStatus, PricingSyncStatus, RuntimeStatusSnapshot, ThreadUsageSummary,
        UsageDashboardQuery, UsageDashboardSnapshot, UsageResetResult,
    },
};
use tauri::State;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};

/// Queries the reconciled Settings Usage Stats dashboard across `usage_records` and `usage_daily_rollups`.
#[tauri::command]
pub async fn agent_get_usage_dashboard(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    query: Option<UsageDashboardQuery>,
) -> HostResult<UsageDashboardSnapshot> {
    runtime
        .get_usage_dashboard(query.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Queries cumulative token, cache-hit, and three-state cost metrics for a single active thread.
#[tauri::command]
pub async fn agent_get_thread_usage_summary(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<ThreadUsageSummary> {
    runtime
        .get_thread_usage_summary(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Returns the Runtime Status snapshot covering enabled instances, latest probe readiness, and failures.
#[tauri::command]
pub async fn agent_get_runtime_status(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<RuntimeStatusSnapshot> {
    runtime
        .get_runtime_status()
        .await
        .map_err(HostCommandError::from)
}

/// Explicitly clears all local usage telemetry tables on user confirmation.
#[tauri::command]
pub async fn agent_reset_usage_stats(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<UsageResetResult> {
    runtime
        .reset_usage_stats()
        .await
        .map_err(HostCommandError::from)
}

/// Triggers an explicit manual sync of the remote dynamic model pricing catalog.
#[tauri::command]
pub async fn agent_sync_model_pricing(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<PricingSyncStatus> {
    runtime
        .sync_model_pricing()
        .await
        .map_err(HostCommandError::from)
}

/// Triggers an incremental scan of external local CLI session logs into `usage_records`.
#[tauri::command]
pub async fn agent_scan_external_usage(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<ExternalScanStatus> {
    runtime
        .scan_external_usage()
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_get_usage_dashboard,
        agent_get_thread_usage_summary,
        agent_get_runtime_status,
        agent_reset_usage_stats,
        agent_sync_model_pricing,
        agent_scan_external_usage,
    ]
);
