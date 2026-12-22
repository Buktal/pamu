//! Runtime Tauri IPC command handlers for provider listing, live probes, and model/command catalogs.

use std::path::PathBuf;

use pamu_provider_api::{
    ProviderCatalogSnapshot, ProviderDescription, ProviderLaunchSpec, ProviderStatus,
};
use tauri::State;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Lists all built-in provider descriptors exposed by `AgentRuntime`.
#[tauri::command]
pub fn agent_providers(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Vec<ProviderDescription>> {
    Ok(host.require_services()?.runtime.providers())
}

/// Probes one configured provider instance by ID, hydrating secrets and `data_dir` strictly server-side.
#[tauri::command]
pub async fn agent_probe_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
) -> HostResult<ProviderStatus> {
    host.require_services()?
        .runtime
        .probe_instance(&instance_id)
        .await
        .map_err(HostCommandError::from)
}

/// Returns the cached or freshly probed model and native slash-command catalog for one provider + workspace.
#[tauri::command]
pub async fn agent_list_provider_catalog(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    settings: ProviderLaunchSpec,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> HostResult<ProviderCatalogSnapshot> {
    host.require_services()?
        .runtime
        .list_provider_catalog(settings, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}
