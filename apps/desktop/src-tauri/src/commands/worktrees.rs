//! Tauri IPC command handlers for Pamu-managed Git worktrees: live reconciliation listing,
//! start-ref discovery, bounded creation with progress streaming and cancellation,
//! synchronous removal gate execution, stale metadata pruning, and explicit branch rebuild recovery.

use pamu_agent_runtime::{
    ManagedWorktreeService,
    worktrees::{
        CreateManagedWorktreeRequest, CreateManagedWorktreeResult, ManagedWorktreeListResult,
        PruneManagedWorktreesResult, RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult, WorktreeCreationRecord, WorktreeStartRefsResult,
    },
};
use tauri::State;
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};

/// Lists all Pamu-managed worktrees for `workspace_id` reconciled against live Git metadata and threads.
#[tauri::command]
pub async fn agent_list_managed_worktrees(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    workspace_id: Uuid,
) -> HostResult<ManagedWorktreeListResult> {
    worktrees
        .list(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists local branches, remote-tracking branches, and current HEAD available as start refs without fetching.
#[tauri::command]
pub async fn agent_list_worktree_start_refs(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    workspace_id: Uuid,
) -> HostResult<WorktreeStartRefsResult> {
    worktrees
        .list_start_refs(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new Pamu-managed worktree enforcing workspace/global limits, branch naming, and 120s timeout.
#[tauri::command]
pub async fn agent_create_managed_worktree(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    request: CreateManagedWorktreeRequest,
) -> HostResult<CreateManagedWorktreeResult> {
    worktrees
        .create(request)
        .await
        .map_err(HostCommandError::from)
}

/// Requests cancellation of an in-flight managed worktree creation operation and rolls back partial artifacts.
#[tauri::command]
pub async fn agent_cancel_worktree_creation(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    operation_id: Uuid,
) -> HostResult<bool> {
    Ok(worktrees.cancel_creation(operation_id))
}

/// Returns active and recently settled in-memory worktree creation records (optionally filtered by workspace).
#[tauri::command]
pub async fn agent_list_worktree_creations(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    workspace_id: Option<Uuid>,
) -> HostResult<Vec<WorktreeCreationRecord>> {
    Ok(worktrees.list_creations(workspace_id))
}

/// Removes a managed worktree through the synchronous removal gate while preserving its Git local branch.
#[tauri::command]
pub async fn agent_remove_managed_worktree(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    request: RemoveManagedWorktreeRequest,
) -> HostResult<RemoveManagedWorktreeResult> {
    worktrees
        .remove(request)
        .await
        .map_err(HostCommandError::from)
}

/// Prunes stale `prunable` managed worktree metadata records for `workspace_id`.
#[tauri::command]
pub async fn agent_prune_managed_worktrees(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    workspace_id: Uuid,
) -> HostResult<PruneManagedWorktreesResult> {
    worktrees
        .prune(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Rebuilds a missing managed worktree for `thread_id` from its preserved local branch and restores writability.
#[tauri::command]
pub async fn agent_rebuild_thread_worktree(
    _main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    thread_id: Uuid,
) -> HostResult<RebuildThreadWorktreeResult> {
    worktrees
        .rebuild_thread_worktree(thread_id)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_list_managed_worktrees,
        agent_list_worktree_start_refs,
        agent_create_managed_worktree,
        agent_cancel_worktree_creation,
        agent_list_worktree_creations,
        agent_remove_managed_worktree,
        agent_prune_managed_worktrees,
        agent_rebuild_thread_worktree,
    ]
);
