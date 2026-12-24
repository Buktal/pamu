//! Tauri IPC command handlers for workspace checkpoints: bounded turn/restore diff inspection,
//! pre-flight restore conflict classification preview, and selective file restore.

use pamu_agent_runtime::checkpoints::{
    CheckpointDiffRequest, CheckpointDiffResult, CheckpointRestorePreview,
    PreviewCheckpointRestoreRequest, RestoreCheckpointRequest, RestoreCheckpointResult,
};
use tauri::State;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Returns a bounded unified diff (<= 8 MiB) for one turn's checkpoint or restore impact preview.
#[tauri::command]
pub async fn agent_get_checkpoint_diff(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: CheckpointDiffRequest,
) -> HostResult<CheckpointDiffResult> {
    host.require_services()?
        .checkpoints
        .get_checkpoint_diff(request)
        .await
        .map_err(HostCommandError::from)
}

/// Computes per-file safety and external-modification conflict classifications before checkpoint restore.
#[tauri::command]
pub async fn agent_preview_checkpoint_restore(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: PreviewCheckpointRestoreRequest,
) -> HostResult<CheckpointRestorePreview> {
    host.require_services()?
        .checkpoints
        .preview_checkpoint_restore(request)
        .await
        .map_err(HostCommandError::from)
}

/// Executes a transactional worktree-only checkpoint restore for the user-confirmed file selection.
#[tauri::command]
pub async fn agent_restore_checkpoint(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: RestoreCheckpointRequest,
) -> HostResult<RestoreCheckpointResult> {
    host.require_services()?
        .checkpoints
        .restore_checkpoint(request)
        .await
        .map_err(HostCommandError::from)
}
