//! Runtime Tauri IPC command handlers for provider listing, live probes, and model/command catalogs.

use std::path::PathBuf;

use pamu_provider_api::{ProviderCatalogSnapshot, ProviderDescription, ProviderStatus};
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
/// Triggers zero-token quota window refresh only when `refresh_quota` is explicitly `Some(true)`.
#[tauri::command]
pub async fn agent_probe_instance(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
    refresh_quota: Option<bool>,
) -> HostResult<ProviderStatus> {
    host.require_services()?
        .runtime
        .probe_instance(&instance_id, refresh_quota.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}

/// Returns the cached or freshly probed model and native slash-command catalog for one configured
/// provider instance and workspace, hydrating all settings and secrets strictly server-side.
#[tauri::command]
pub async fn agent_list_provider_catalog(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    instance_id: String,
    workspace_path: Option<String>,
    force_refresh: bool,
) -> HostResult<ProviderCatalogSnapshot> {
    let services = host.require_services()?;
    let workspace = workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| services.settings.data_directory());
    services
        .runtime
        .list_instance_catalog(&instance_id, workspace, force_refresh)
        .await
        .map_err(HostCommandError::from)
}
