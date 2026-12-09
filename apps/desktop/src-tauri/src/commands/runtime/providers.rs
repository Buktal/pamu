//! Runtime Tauri IPC command handlers for provider listing, live probes, and model/command catalogs.

use std::path::PathBuf;

use pamu_agent_runtime::{
    AgentRuntime,
    model::{ProviderCatalogSnapshot, ProviderDescription, ProviderSettings, ProviderStatus},
};
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    diagnostics_bundle::ProviderProbeSummaryCache,
};

/// Lists all built-in provider descriptors exposed by `AgentRuntime`.
#[tauri::command]
pub fn agent_providers(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<Vec<ProviderDescription>> {
    Ok(runtime.providers())
}

/// Probes an ad-hoc provider configuration for executable availability and auth status.
#[tauri::command]
pub async fn agent_probe(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
) -> HostResult<ProviderStatus> {
    runtime
        .probe(settings)
        .await
        .map_err(HostCommandError::from)
}

/// Probes one configured provider instance by ID, hydrating secrets and `data_dir` strictly server-side.
#[tauri::command]
pub async fn agent_probe_instance(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    probe_cache: State<'_, ProviderProbeSummaryCache>,
    instance_id: String,
) -> HostResult<ProviderStatus> {
    let status = runtime
        .probe_instance(&instance_id)
        .await
        .map_err(HostCommandError::from)?;
    probe_cache.record(&instance_id, &status);
    Ok(status)
}

/// Returns the cached or freshly probed model and native slash-command catalog for one provider + workspace.
#[tauri::command]
pub async fn agent_list_provider_catalog(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> HostResult<ProviderCatalogSnapshot> {
    runtime
        .list_provider_catalog(settings, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}

/// Returns the cached or freshly probed model and slash-command catalog for one configured instance ID + workspace.
#[tauri::command]
pub async fn agent_list_instance_catalog(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> HostResult<ProviderCatalogSnapshot> {
    runtime
        .list_instance_catalog(&instance_id, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_providers,
        agent_probe,
        agent_probe_instance,
        agent_list_provider_catalog,
        agent_list_instance_catalog,
    ]
);
