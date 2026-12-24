//! Least-privilege Tauri IPC commands exposing the host-owned desktop auto-updater.
//! All commands verify the caller is the primary desktop window via `MainWindow` before delegating to `UpdateManager`.

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    updater::{DesktopUpdateInstallOutcome, DesktopUpdateState},
};
use tauri::State;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::{host::DesktopHost, updater::UpdateManager};

const UPDATER_UNINITIALIZED_SUMMARY: &str = "更新服务尚未初始化";

/// Returns the initialized `UpdateManager` from `DesktopHost` or a controlled unavailable error.
fn require_updater(host: &DesktopHost) -> HostResult<&UpdateManager> {
    host.updater().ok_or_else(|| {
        HostCommandError::host(
            CommandFailureCode::UpdaterUnavailable,
            stage::UPDATER,
            UPDATER_UNINITIALIZED_SUMMARY,
        )
    })
}

/// Returns the current host-owned desktop auto-updater state snapshot.
#[tauri::command]
pub fn shell_get_update_state(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<DesktopUpdateState> {
    Ok(require_updater(&host)?.get_state())
}

/// Checks the configured update manifest endpoint for a newer signed Pamu release.
#[tauri::command]
pub async fn shell_check_for_updates(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<DesktopUpdateState> {
    Ok(require_updater(&host)?.check_for_updates().await)
}

/// Downloads the discovered update artifact and verifies its Ed25519 signature before marking it ready.
#[tauri::command]
pub async fn shell_download_update(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<DesktopUpdateState> {
    Ok(require_updater(&host)?.download_update().await)
}

/// Runs safe-exit confirmation/settlement and installs a verified update before restarting Pamu.
#[tauri::command]
pub async fn shell_install_update_and_restart(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    confirmed: Option<bool>,
) -> HostResult<DesktopUpdateInstallOutcome> {
    Ok(require_updater(&host)?
        .install_update_and_restart(confirmed.unwrap_or(false))
        .await)
}
