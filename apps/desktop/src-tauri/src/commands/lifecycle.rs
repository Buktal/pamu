//! Thin Tauri IPC command handlers for desktop startup readiness, UI failure reporting,
//! unified safe-exit confirmation/settlement, unsaved buffer sync, and startup turn recovery.

use pamu_agent_runtime::{
    AgentRuntime,
    host_contracts::UiFailure,
    model::{ReconciledTurn, UnsavedFileBufferSummary},
};
use tauri::Manager;
use uuid::Uuid;

use super::{HostResult, MainWindow};
use crate::lifecycle::{exit, startup};

/// Acknowledges the first React render and its round trip to the desktop host.
#[tauri::command]
pub fn main_window_ready(main: MainWindow) -> HostResult<()> {
    startup::handle_main_window_ready(main.app_handle())
}

/// Records a UI failure without retaining exception data from scripts or React.
#[tauri::command]
pub fn report_ui_failure(main: MainWindow, kind: UiFailure) -> HostResult<Uuid> {
    startup::handle_report_ui_failure(main.app_handle(), kind)
}

/// Initiates the unified exit barrier from explicit UI actions or `Mod+Q`.
#[tauri::command]
pub fn shell_request_exit(main: MainWindow) -> HostResult<()> {
    exit::request_exit(main.app_handle());
    Ok(())
}

/// Dismisses an active exit confirmation prompt so the user stays in the workbench.
#[tauri::command]
pub fn shell_cancel_exit(main: MainWindow) -> HostResult<()> {
    main.app_handle()
        .state::<exit::ExitCoordinator>()
        .cancel_prompt();
    Ok(())
}

/// Confirms exit from the confirmation dialog and starts bounded 15-second shutdown.
#[tauri::command]
pub fn shell_confirm_exit(main: MainWindow) -> HostResult<()> {
    exit::execute_shutdown(main.app_handle().clone());
    Ok(())
}

/// Synchronizes the main window's bounded list of unsaved editor buffers into the host exit and update barriers.
#[tauri::command]
pub fn shell_sync_unsaved_buffers(
    main: MainWindow,
    files: Vec<UnsavedFileBufferSummary>,
) -> HostResult<()> {
    main.app_handle()
        .state::<exit::ExitCoordinator>()
        .set_unsaved_files(files);
    Ok(())
}

/// Returns turns reconciled from unfinished states to `interrupted` when this run opened SQLite.
#[tauri::command]
pub fn shell_startup_recovery(main: MainWindow) -> HostResult<Vec<ReconciledTurn>> {
    let app = main.app_handle();
    Ok(app
        .try_state::<AgentRuntime>()
        .map(|runtime| runtime.reconciled_turns())
        .unwrap_or_default())
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        main_window_ready,
        report_ui_failure,
        shell_request_exit,
        shell_cancel_exit,
        shell_confirm_exit,
        shell_sync_unsaved_buffers,
        shell_startup_recovery,
    ]
);
