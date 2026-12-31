//! Runtime Tauri IPC command handlers for local workspace listing, registration, relocation, and removal.

use std::path::PathBuf;

use pamu_agent_runtime::{
    model::{Workspace, WorkspaceRemovePreview},
    worktrees::WorkspaceScriptDefinition,
};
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

/// Persists an explicit user-arranged workspace order and returns the hydrated workspace list.
#[tauri::command]
pub async fn agent_reorder_workspaces(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_ids: Vec<Uuid>,
) -> HostResult<Vec<Workspace>> {
    host.require_services()?
        .runtime
        .reorder_workspaces(workspace_ids)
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

/// Updates the workspace-level preference controlling automatic worktree setup script execution.
#[tauri::command]
pub async fn agent_set_workspace_auto_run_worktree_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    auto_run_worktree_setup: bool,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .set_workspace_auto_run_worktree_setup(workspace_id, auto_run_worktree_setup)
        .await
        .map_err(HostCommandError::from)
}

/// Validates and persists local SQLite workspace script overrides for `workspace_id`.
#[tauri::command]
pub async fn agent_save_workspace_local_scripts(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    scripts: Vec<WorkspaceScriptDefinition>,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .save_workspace_local_scripts(workspace_id, scripts)
        .await
        .map_err(HostCommandError::from)
}

/// Updates the workspace-level trust preference for repository-defined scripts.
#[tauri::command]
pub async fn agent_set_workspace_trusted_repo_scripts(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    trusted: bool,
) -> HostResult<Workspace> {
    host.require_services()?
        .runtime
        .set_workspace_trusted_repo_scripts(workspace_id, trusted)
        .await
        .map_err(HostCommandError::from)
}

/// Returns affected active thread, archived thread, and scheduled task counts before removing a workspace.
#[tauri::command]
pub async fn agent_preview_workspace_remove(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<WorkspaceRemovePreview> {
    host.require_services()?
        .runtime
        .preview_workspace_remove(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Removes a registered workspace and cascades its threads, scheduled tasks, attachments, and checkpoint refs.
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
