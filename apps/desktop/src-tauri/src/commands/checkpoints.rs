//! Tauri IPC command handlers for workspace checkpoints: bounded turn/restore diff inspection,
//! pre-flight restore conflict classification preview, and selective file restore.

use pamu_agent_runtime::{
    CheckpointService,
    checkpoints::{
        CheckpointDiffRequest, CheckpointDiffResult, CheckpointRestorePreview,
        PreviewCheckpointRestoreRequest, RestoreCheckpointRequest, RestoreCheckpointResult,
    },
};
use tauri::State;

use super::{HostCommandError, HostResult, MainWindow};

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
    request: PreviewCheckpointRestoreRequest,
) -> HostResult<CheckpointRestorePreview> {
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
    request: RestoreCheckpointRequest,
) -> HostResult<RestoreCheckpointResult> {
    checkpoints
        .restore_checkpoint(request)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_get_checkpoint_diff,
        agent_preview_checkpoint_restore,
        agent_restore_checkpoint,
    ]
);
