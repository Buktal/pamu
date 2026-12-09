//! Tauri IPC command handlers for workspace checkpoints: bounded turn/restore diff inspection,
//! pre-flight restore conflict classification preview, transactional selective file restore,
//! and interrupted-restore rollback or dismissal.
//! Automatically merges live unsaved editor buffer paths from `ExitCoordinator` for the thread's
//! execution root into preview and restore requests.

use std::collections::HashSet;

use pamu_agent_runtime::{
    CheckpointService,
    checkpoints::{
        CheckpointDiffRequest, CheckpointDiffResult, CheckpointRestorePreview,
        PreviewCheckpointRestoreRequest, RestoreCheckpointRequest, RestoreCheckpointResult,
        RollbackInterruptedRestoreResult,
    },
};
use tauri::State;
use uuid::Uuid;

use crate::lifecycle::exit::ExitCoordinator;

use super::{HostCommandError, HostResult, MainWindow};

/// Merges `ExitCoordinator` unsaved editor paths for `thread_id`'s execution root into `unsaved_paths`.
async fn merge_host_unsaved_paths(
    checkpoints: &CheckpointService,
    exit_coordinator: &ExitCoordinator,
    thread_id: Uuid,
    unsaved_paths: &mut Vec<String>,
) {
    let Ok(Some((workspace_id, root_keys))) =
        checkpoints.resolve_thread_unsaved_scope(thread_id).await
    else {
        return;
    };
    let mut seen: HashSet<String> = unsaved_paths
        .iter()
        .map(|p| p.trim().replace('\\', "/"))
        .collect();
    for key in root_keys {
        for item in exit_coordinator.unsaved_files_for_execution_root(workspace_id, &key) {
            let normalized = item.relative_path.trim().replace('\\', "/");
            if !normalized.is_empty() && seen.insert(normalized.clone()) {
                unsaved_paths.push(normalized);
            }
        }
    }
}

/// Returns a bounded unified diff (<= 8 MiB) for one turn's checkpoint or restore impact preview.
#[tauri::command]
pub async fn agent_get_checkpoint_diff(
    _main: MainWindow,
    checkpoints: State<'_, CheckpointService>,
    request: CheckpointDiffRequest,
) -> HostResult<CheckpointDiffResult> {
    checkpoints
        .get_checkpoint_diff(request)
        .await
        .map_err(HostCommandError::from)
}

/// Computes per-file safety and external-modification conflict classifications before checkpoint restore.
#[tauri::command]
pub async fn agent_preview_checkpoint_restore(
    _main: MainWindow,
    checkpoints: State<'_, CheckpointService>,
    exit_coordinator: State<'_, ExitCoordinator>,
    mut request: PreviewCheckpointRestoreRequest,
) -> HostResult<CheckpointRestorePreview> {
    merge_host_unsaved_paths(
        &checkpoints,
        &exit_coordinator,
        request.thread_id,
        &mut request.unsaved_paths,
    )
    .await;
    checkpoints
        .preview_checkpoint_restore(request)
        .await
        .map_err(HostCommandError::from)
}

/// Executes a transactional worktree-only checkpoint restore for the user-confirmed file selection.
#[tauri::command]
pub async fn agent_restore_checkpoint(
    _main: MainWindow,
    checkpoints: State<'_, CheckpointService>,
    exit_coordinator: State<'_, ExitCoordinator>,
    mut request: RestoreCheckpointRequest,
) -> HostResult<RestoreCheckpointResult> {
    merge_host_unsaved_paths(
        &checkpoints,
        &exit_coordinator,
        request.thread_id,
        &mut request.unsaved_paths,
    )
    .await;
    checkpoints
        .restore_checkpoint(request)
        .await
        .map_err(HostCommandError::from)
}

/// Rolls back an interrupted checkpoint restore transaction to its captured `pre-restore` snapshot.
#[tauri::command]
pub async fn agent_rollback_interrupted_restore(
    _main: MainWindow,
    checkpoints: State<'_, CheckpointService>,
    thread_id: Uuid,
    tx_id: Uuid,
) -> HostResult<RollbackInterruptedRestoreResult> {
    checkpoints
        .rollback_interrupted_restore(thread_id, tx_id)
        .await
        .map_err(HostCommandError::from)
}

/// Dismisses an interrupted checkpoint restore banner, keeping the current working tree as-is.
#[tauri::command]
pub async fn agent_dismiss_interrupted_restore(
    _main: MainWindow,
    checkpoints: State<'_, CheckpointService>,
    thread_id: Uuid,
    tx_id: Uuid,
) -> HostResult<()> {
    checkpoints
        .dismiss_interrupted_restore(thread_id, tx_id)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_get_checkpoint_diff,
        agent_preview_checkpoint_restore,
        agent_restore_checkpoint,
        agent_rollback_interrupted_restore,
        agent_dismiss_interrupted_restore,
    ]
);
