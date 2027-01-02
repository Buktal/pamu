//! Main-window-guarded desktop IPC commands for admin-free user-level `pamu` CLI `PATH`
//! inspection, installation, and ownership-verified uninstallation.

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    host_contracts::{CliPathInstallState, CliPathStatus},
};
use pamu_platform::cli_path::{
    CliPathError, CliPathInspection, CliPathInstallKind, inspect_cli_path, install_cli_path,
    uninstall_cli_path,
};
use tauri::State;

use crate::{
    AUTOSTART_APP_NAME,
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::DesktopHost,
};

/// Maps platform `CliPathInspection` onto the typed IPC `CliPathStatus` contract.
fn map_cli_path_status(inspection: CliPathInspection) -> CliPathStatus {
    let state = match inspection.state {
        CliPathInstallKind::NotInstalled => CliPathInstallState::NotInstalled,
        CliPathInstallKind::InstalledManaged => CliPathInstallState::InstalledManaged,
        CliPathInstallKind::InstalledExternal => CliPathInstallState::InstalledExternal,
    };
    CliPathStatus {
        state,
        entry_path: inspection.entry_path,
        target_executable: inspection.target_executable,
        on_path: inspection.on_path,
        conflict_path: inspection.conflict_path,
        portable_mcp_ready: inspection.portable_mcp_ready,
        shell_path_hint: inspection.shell_path_hint,
    }
}

/// Maps platform `CliPathError` onto a structured `HostCommandError` without leaking raw secrets.
fn map_cli_path_error(summary: &'static str, err: CliPathError) -> HostCommandError {
    HostCommandError::host_with_detail(
        CommandFailureCode::HostCommandFailed,
        stage::HOST,
        summary,
        err.to_string(),
    )
}

/// Inspects current user-level `pamu` CLI `PATH` registration and conflict status.
#[tauri::command]
pub async fn shell_get_cli_path_status(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<CliPathStatus> {
    let data_dir = host.require_services()?.settings.data_directory();
    run_blocking_command(
        CommandFailureCode::HostCommandFailed,
        stage::HOST,
        "检测命令行 PATH 状态失败",
        move || {
            inspect_cli_path(AUTOSTART_APP_NAME, &data_dir)
                .map(map_cli_path_status)
                .map_err(|err| map_cli_path_error("检测命令行 PATH 状态失败", err))
        },
    )
    .await
}

/// Installs the admin-free user-level `pamu` CLI command on `PATH` and returns updated status.
#[tauri::command]
pub async fn shell_install_cli_path(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<CliPathStatus> {
    let data_dir = host.require_services()?.settings.data_directory();
    run_blocking_command(
        CommandFailureCode::HostCommandFailed,
        stage::HOST,
        "安装命令行 PATH 失败",
        move || {
            install_cli_path(AUTOSTART_APP_NAME, &data_dir)
                .map(map_cli_path_status)
                .map_err(|err| map_cli_path_error("安装命令行 PATH 失败", err))
        },
    )
    .await
}

/// Uninstalls Pamu's own user-level `pamu` CLI `PATH` registration and returns updated status.
#[tauri::command]
pub async fn shell_uninstall_cli_path(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<CliPathStatus> {
    let data_dir = host.require_services()?.settings.data_directory();
    run_blocking_command(
        CommandFailureCode::HostCommandFailed,
        stage::HOST,
        "卸载命令行 PATH 失败",
        move || {
            uninstall_cli_path(AUTOSTART_APP_NAME, &data_dir)
                .map(map_cli_path_status)
                .map_err(|err| map_cli_path_error("卸载命令行 PATH 失败", err))
        },
    )
    .await
}
