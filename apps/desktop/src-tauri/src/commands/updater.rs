//! Least-privilege Tauri IPC commands exposing the host-owned desktop auto-updater.
//! All commands verify the caller is the primary desktop window via `MainWindow` before delegating to `UpdateManager`.

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    updater::{DesktopUpdateInstallOutcome, DesktopUpdateState},
};
use tauri::Manager;

use super::{HostCommandError, HostResult, MainWindow};
use crate::updater::UpdateManager;

const UPDATER_UNINITIALIZED_SUMMARY: &str = "更新服务尚未初始化";

/// Returns the current host-owned desktop auto-updater state snapshot.
#[tauri::command]
pub fn shell_get_update_state(main: MainWindow) -> HostResult<DesktopUpdateState> {
    let Some(manager) = main.app_handle().try_state::<UpdateManager>() else {
        return Err(HostCommandError::host(
            CommandFailureCode::UpdaterUnavailable,
            stage::UPDATER,
            UPDATER_UNINITIALIZED_SUMMARY,
        ));
    };
    Ok(manager.get_state())
}

/// Checks the configured update manifest endpoint for a newer signed Pamu release.
#[tauri::command]
pub async fn shell_check_for_updates(main: MainWindow) -> HostResult<DesktopUpdateState> {
    let Some(manager) = main.app_handle().try_state::<UpdateManager>() else {
        return Err(HostCommandError::host(
            CommandFailureCode::UpdaterUnavailable,
            stage::UPDATER,
            UPDATER_UNINITIALIZED_SUMMARY,
        ));
    };
    Ok(manager.check_for_updates().await)
}

/// Downloads the discovered update artifact and verifies its Ed25519 signature before marking it ready.
#[tauri::command]
pub async fn shell_download_update(main: MainWindow) -> HostResult<DesktopUpdateState> {
    let Some(manager) = main.app_handle().try_state::<UpdateManager>() else {
        return Err(HostCommandError::host(
            CommandFailureCode::UpdaterUnavailable,
            stage::UPDATER,
            UPDATER_UNINITIALIZED_SUMMARY,
        ));
    };
    Ok(manager.download_update().await)
}

/// Runs safe-exit confirmation/settlement and installs a verified update before restarting Pamu.
#[tauri::command]
pub async fn shell_install_update_and_restart(
    main: MainWindow,
    confirmed: Option<bool>,
) -> HostResult<DesktopUpdateInstallOutcome> {
    let Some(manager) = main.app_handle().try_state::<UpdateManager>() else {
        return Err(HostCommandError::host(
            CommandFailureCode::UpdaterUnavailable,
            stage::UPDATER,
            UPDATER_UNINITIALIZED_SUMMARY,
        ));
    };
    Ok(manager
        .install_update_and_restart(confirmed.unwrap_or(false))
        .await)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        shell_get_update_state,
        shell_check_for_updates,
        shell_download_update,
        shell_install_update_and_restart,
    ]
);
