//! Tauri IPC command handlers for Pamu-managed Git worktrees: live reconciliation listing,
//! start-ref discovery, creation progress and cancellation, synchronous removal gate execution,
//! stale metadata pruning, and explicit branch rebuild recovery.

use pamu_agent_runtime::worktrees::{
    ManagedWorktreeListResult, PruneManagedWorktreesResult, RebuildThreadWorktreeResult,
    RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult, StartWorkspaceScriptRequest,
    StartWorktreeSetupRequest, WorkspaceScriptStartResult, WorkspaceScriptsSnapshot,
    WorktreeCreationRecord, WorktreeProbeUpdate, WorktreeSetupStartResult, WorktreeSetupWaitResult,
    WorktreeStartRefsResult,
};
use tauri::{State, ipc::Channel};
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Lists all Pamu-managed worktrees for `workspace_id` in two phases: returns fast metadata immediately
/// and streams bounded-parallel dirty/submodule probe updates keyed by `request_seq` over `on_probe`.
#[tauri::command]
pub async fn agent_list_managed_worktrees(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    request_seq: u32,
    on_probe: Channel<WorktreeProbeUpdate>,
) -> HostResult<ManagedWorktreeListResult> {
    let services = host.require_services()?;
    let (result, probe_targets) = services
        .worktrees
        .list_metadata(workspace_id)
        .await
        .map_err(HostCommandError::from)?;
    if !probe_targets.is_empty() {
        let worktrees = services.worktrees.clone();
        let shutdown = host.exit.shutdown_token();
        host.exit.track_background_task(async move {
            worktrees
                .stream_worktree_probes(
                    workspace_id,
                    request_seq,
                    probe_targets,
                    shutdown,
                    |update| on_probe.send(update).is_ok(),
                )
                .await;
        });
    }
    Ok(result)
}

/// Lists local branches, remote-tracking branches, and current HEAD available as start refs without fetching.
#[tauri::command]
pub async fn agent_list_worktree_start_refs(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<WorktreeStartRefsResult> {
    host.require_services()?
        .worktrees
        .list_start_refs(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Requests cancellation of an in-flight managed worktree creation operation and rolls back partial artifacts.
#[tauri::command]
pub async fn agent_cancel_worktree_creation(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    operation_id: Uuid,
) -> HostResult<bool> {
    Ok(host
        .require_services()?
        .worktrees
        .cancel_creation(operation_id))
}

/// Returns active and recently settled in-memory worktree creation records (optionally filtered by workspace).
#[tauri::command]
pub async fn agent_list_worktree_creations(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
) -> HostResult<Vec<WorktreeCreationRecord>> {
    Ok(host
        .require_services()?
        .worktrees
        .list_creations(workspace_id))
}

/// Removes a managed worktree through the synchronous removal gate while preserving its Git local branch.
#[tauri::command]
pub async fn agent_remove_managed_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: RemoveManagedWorktreeRequest,
) -> HostResult<RemoveManagedWorktreeResult> {
    host.require_services()?
        .worktrees
        .remove(request)
        .await
        .map_err(HostCommandError::from)
}

/// Prunes stale `prunable` managed worktree metadata records for `workspace_id`.
#[tauri::command]
pub async fn agent_prune_managed_worktrees(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
) -> HostResult<PruneManagedWorktreesResult> {
    host.require_services()?
        .worktrees
        .prune(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Rebuilds a missing managed worktree for `thread_id` from its preserved local branch and restores writability.
#[tauri::command]
pub async fn agent_rebuild_thread_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<RebuildThreadWorktreeResult> {
    host.require_services()?
        .worktrees
        .rebuild_thread_worktree(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Spawns a dedicated Setup PTY executing the verified worktree's `.pamu/worktree-setup.json` script.
#[tauri::command]
pub async fn agent_start_worktree_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: StartWorktreeSetupRequest,
) -> HostResult<WorktreeSetupStartResult> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .worktrees
        .start_setup(request, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Awaits settlement of a Setup PTY session and returns its authoritative OS exit code and cancel flag.
#[tauri::command]
pub async fn agent_wait_worktree_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<WorktreeSetupWaitResult> {
    host.require_services()?
        .worktrees
        .wait_setup(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists merged repository and local SQLite workspace scripts plus optional `archiveCommand`.
#[tauri::command]
pub async fn agent_list_workspace_scripts(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceScriptsSnapshot> {
    host.require_services()?
        .worktrees
        .list_workspace_scripts(workspace_id, worktree_path)
        .await
        .map_err(HostCommandError::from)
}

/// Spawns a dedicated PTY session running a named workspace script for a workspace or worktree.
#[tauri::command]
pub async fn agent_start_workspace_script(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: StartWorkspaceScriptRequest,
) -> HostResult<WorkspaceScriptStartResult> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .worktrees
        .start_workspace_script(request, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Spawns a dedicated Archive PTY executing the verified worktree's configured `archiveCommand`.
#[tauri::command]
pub async fn agent_start_worktree_archive(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: StartWorktreeSetupRequest,
) -> HostResult<WorktreeSetupStartResult> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .worktrees
        .start_archive(request, configured_shell)
        .await
        .map_err(HostCommandError::from)
}
