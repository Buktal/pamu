//! Main-window-guarded `agent_*` IPC commands for local scheduled task CRUD,
//! manual runs, and run history inspection.

use pamu_agent_runtime::scheduled_tasks::{
    CreateScheduledTaskInput, ScheduledTask, ScheduledTaskRun, UpdateScheduledTaskInput,
};
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Lists all persisted scheduled tasks, optionally filtered to one workspace.
#[tauri::command]
pub async fn agent_list_scheduled_tasks(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
) -> HostResult<Vec<ScheduledTask>> {
    host.require_services()?
        .scheduled_tasks
        .list(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Validates and creates a new local scheduled task definition.
#[tauri::command]
pub async fn agent_create_scheduled_task(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateScheduledTaskInput,
) -> HostResult<ScheduledTask> {
    host.require_services()?
        .scheduled_tasks
        .create(input)
        .await
        .map_err(HostCommandError::from)
}

/// Validates and updates an existing local scheduled task definition.
#[tauri::command]
pub async fn agent_update_scheduled_task(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: UpdateScheduledTaskInput,
) -> HostResult<ScheduledTask> {
    host.require_services()?
        .scheduled_tasks
        .update(input)
        .await
        .map_err(HostCommandError::from)
}

/// Enables or pauses a scheduled task and recomputes its next scheduled slot.
#[tauri::command]
pub async fn agent_set_scheduled_task_enabled(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    task_id: Uuid,
    enabled: bool,
) -> HostResult<ScheduledTask> {
    host.require_services()?
        .scheduled_tasks
        .set_enabled(task_id, enabled)
        .await
        .map_err(HostCommandError::from)
}

/// Hard-deletes a scheduled task and cascades its persisted run ledger.
#[tauri::command]
pub async fn agent_delete_scheduled_task(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    task_id: Uuid,
) -> HostResult<bool> {
    host.require_services()?
        .scheduled_tasks
        .delete(task_id)
        .await
        .map_err(HostCommandError::from)
}

/// Starts an immediate manual run without consuming one-shot schedules or advancing `next_run_at`.
#[tauri::command]
pub async fn agent_run_scheduled_task_now(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    task_id: Uuid,
) -> HostResult<Uuid> {
    host.require_services()?
        .scheduled_tasks
        .run_now(task_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists run history entries for one scheduled task newest first.
#[tauri::command]
pub async fn agent_list_scheduled_task_runs(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    task_id: Uuid,
) -> HostResult<Vec<ScheduledTaskRun>> {
    host.require_services()?
        .scheduled_tasks
        .list_runs(task_id)
        .await
        .map_err(HostCommandError::from)
}
