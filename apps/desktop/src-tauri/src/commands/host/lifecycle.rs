//! Thin Tauri IPC command handlers for desktop startup readiness, UI failure reporting,
//! unified safe-exit confirmation/settlement, and startup recovery reporting.

use std::sync::Arc;

use pamu_agent_runtime::{
    diagnostics::{self, stage},
    host_contracts::{
        PendingDeepLinkEvent, StartupRecoveryState, StartupVaultError, UiFailure,
        WorkspaceLaunchRequestedEvent,
    },
    model::RuntimeExitSummary,
};
use tauri::State;
use uuid::Uuid;

use crate::commands::{HostResult, MainWindow};
use crate::{
    host::DesktopHost,
    lifecycle::{exit, run_marker::RunMarker, startup},
};

/// Acknowledges the first React render and its round trip to the desktop host.
#[tauri::command]
pub fn shell_main_window_ready(main: MainWindow) -> HostResult<()> {
    startup::handle_main_window_ready(main.app_handle())
}

/// Marks the frontend CLI workspace-launch listener ready and atomically consumes any buffered launch.
#[tauri::command]
pub fn shell_take_pending_workspace_launch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Option<WorkspaceLaunchRequestedEvent>> {
    Ok(host.startup.mark_workspace_launch_ready_and_take())
}

/// Non-destructively peeks the oldest pending validated OS deep link (React StrictMode-safe).
#[tauri::command]
pub fn shell_peek_pending_deep_link(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Option<PendingDeepLinkEvent>> {
    Ok(host.startup.peek_pending_deep_link())
}

/// Monotonically acknowledges pending deep links up to `seq` and returns the next queued item.
#[tauri::command]
pub fn shell_ack_pending_deep_link(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    seq: u64,
) -> HostResult<Option<PendingDeepLinkEvent>> {
    Ok(host.startup.ack_pending_deep_link(seq))
}

/// Records a UI failure without retaining exception data from scripts or React.
#[tauri::command]
pub fn shell_report_ui_failure(main: MainWindow, kind: UiFailure) -> HostResult<Uuid> {
    startup::handle_report_ui_failure(main.app_handle(), kind)
}

/// Initiates the unified exit barrier from explicit UI actions or `Mod+Q`.
#[tauri::command]
pub fn shell_request_exit(main: MainWindow) -> HostResult<()> {
    exit::request_exit(main.app_handle());
    Ok(())
}

/// Dismisses an active exit confirmation prompt matching `prompt_id` so the user stays in the workbench.
#[tauri::command]
pub fn shell_cancel_exit(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    prompt_id: u64,
) -> HostResult<()> {
    host.exit.cancel_prompt_for(prompt_id);
    Ok(())
}

/// Confirms an active exit confirmation prompt matching `prompt_id` and starts bounded 15-second shutdown.
/// Verifies an exit prompt is actively open so stale or unsolicited confirmations never trigger shutdown.
#[tauri::command]
pub fn shell_confirm_exit(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    prompt_id: u64,
) -> HostResult<()> {
    if !host.exit.try_confirm_prompt(prompt_id) {
        return Ok(());
    }
    exit::execute_shutdown_confirmed(main.app_handle().clone());
    Ok(())
}

/// Acknowledges that the frontend rendered the exit confirmation prompt matching `prompt_id`.
#[tauri::command]
pub fn shell_ack_exit_prompt(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    prompt_id: u64,
) -> HostResult<()> {
    host.exit.ack_exit_prompt(prompt_id);
    Ok(())
}

/// Acknowledges that pending frontend composer drafts finished flushing before shutdown.
#[tauri::command]
pub fn shell_ack_drafts_flushed(_main: MainWindow, host: State<'_, DesktopHost>) -> HostResult<()> {
    host.exit.ack_draft_flush();
    Ok(())
}

/// Collects startup recovery state (reconciled interrupted turns, optional unclean exit info,
/// any tolerant `settings.json` recovery notice, and any active startup credential-vault error).
pub(crate) fn collect_startup_recovery(host: &DesktopHost) -> StartupRecoveryState {
    let vault_error = host.startup.vault_error().map(|err| StartupVaultError {
        code: err.code,
        error_id: err.error_id.to_string(),
    });
    let mut state = host
        .services()
        .map(|services| StartupRecoveryState {
            reconciled_turns: services.runtime.reconciled_turns(),
            unclean_exit: services
                .run_marker
                .as_ref()
                .and_then(RunMarker::unclean_exit),
            settings_recovery: services.settings.recovery_notice(),
            vault_error: None,
        })
        .unwrap_or_default();
    state.vault_error = vault_error;
    state
}

/// Refreshes startup recovery state, re-probing the OS keyring on user-initiated retries
/// whenever a startup `vault_error` is active without triggering a duplicate probe on first load.
pub(crate) async fn refresh_startup_recovery_for_host(host: &DesktopHost) -> StartupRecoveryState {
    let is_initial = host.startup.claim_initial_recovery_fetch();
    if !is_initial
        && host.startup.vault_error().is_some()
        && let Some(services) = host.services()
    {
        let secrets = Arc::clone(&services.secrets);
        if let Ok(probe_result) =
            tokio::task::spawn_blocking(move || startup::probe_secret_vault(&secrets)).await
        {
            match probe_result {
                Ok(()) => host.startup.clear_vault_error(),
                Err(err) => {
                    let error_id = diagnostics::failure(stage::STORAGE, err.summary());
                    host.startup.record_vault_error(&err, error_id);
                }
            }
        }
    }
    collect_startup_recovery(host)
}

/// Returns startup recovery metadata combining reconciled interrupted turns, any unclean previous
/// host exit, tolerant settings recovery, and active startup credential-vault errors.
#[tauri::command]
pub async fn shell_startup_recovery(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<StartupRecoveryState> {
    Ok(refresh_startup_recovery_for_host(&host).await)
}

/// Acknowledges and clears the in-memory unclean exit recovery notice for the current run.
#[tauri::command]
pub fn shell_dismiss_unclean_exit(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<()> {
    if let Some(marker) = host
        .services()
        .and_then(|services| services.run_marker.as_ref())
    {
        marker.acknowledge_unclean_exit();
    }
    Ok(())
}

/// Returns a live snapshot of all active exit-barrier work for restore and reset confirmation dialogs.
#[tauri::command]
pub async fn shell_get_pending_exit_summary(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<RuntimeExitSummary> {
    let runtime = host.services().map(|services| services.runtime.clone());
    let runtime_summary = match runtime {
        Some(runtime) => runtime.exit_summary().await,
        None => RuntimeExitSummary::default(),
    };
    Ok(runtime_summary)
}
