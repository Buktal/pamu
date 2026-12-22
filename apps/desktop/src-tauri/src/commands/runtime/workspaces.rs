//! Runtime Tauri IPC command handlers for local workspace listing, registration, relocation, and removal.

use std::path::PathBuf;

use pamu_agent_runtime::model::Workspace;
use pamu_provider_api::PermissionMode;
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Lists all registered local workspaces with live availability and Git branch metadata.
#[tauri::command]
pub async fn agent_workspaces(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Vec<Workspace>> {
    host.require_services()?
        .runtime
        .workspaces()
        .await
        .map_err(HostCommandError::from)
}

/// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
#[tauri::command]
pub async fn agent_register_workspace(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    path: PathBuf,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .register_workspace(path)
        .await
        .map_err(HostCommandError::from)
}

/// Relocates a moved workspace directory and updates its bound threads in SQLite.
#[tauri::command]
pub async fn agent_relocate_workspace(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    path: PathBuf,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .relocate_workspace(workspace_id, path)
        .await
        .map_err(HostCommandError::from)
}

/// Updates persisted workspace-scoped default instance, model, and permission mode presets.
#[tauri::command]
pub async fn agent_update_workspace_defaults(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    default_instance_id: Option<String>,
    default_model_id: Option<String>,
    default_permission_mode: Option<PermissionMode>,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .update_workspace_defaults(
            workspace_id,
            default_instance_id,
            default_model_id,
            default_permission_mode,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Removes an empty workspace from the recent list while refusing workspaces that hold threads.
#[tauri::command]
pub async fn agent_remove_workspace(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .remove_workspace(workspace_id)
        .await
        .map_err(HostCommandError::from)
}
