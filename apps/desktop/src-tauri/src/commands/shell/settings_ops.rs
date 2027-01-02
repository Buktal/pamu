//! Thin shell IPC command wrappers for desktop settings, host info, and log directory opening.
//! Settings patch validation, proxy rollback transactions, and catalog invalidation scoping live in
//! `host_store::settings_patch`.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    host_contracts::{DesktopSettingsPatch, HostInfo, HostPlatform, ManagedWorktreeRootsInfo},
    resolve_terminal_shell,
    terminal::TerminalShellInfo,
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::DesktopHost,
    host_store::{
        settings::{DesktopSettings, resolve_is_english},
        settings_patch::commit_desktop_settings_patch,
    },
    lifecycle::{local_logs::LocalLogs, window::to_tauri_theme},
};

/// Returns the current persisted desktop shell settings to the main WebView.
#[tauri::command]
pub fn shell_get_settings(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<DesktopSettings> {
    Ok(host.require_services()?.settings.current())
}

/// Persists a settings patch atomically off the async runtime thread, updates native window state,
/// and invalidates provider catalog caches when provider configuration changes.
#[tauri::command]
pub async fn shell_update_settings(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    patch: DesktopSettingsPatch,
) -> HostResult<DesktopSettings> {
    let services = host.require_services()?;
    let language_changed = patch.language.is_some();
    let close_to_tray_update = patch.close_to_tray;
    let launch_at_login_update = patch.launch_at_login;
    let auto_download_turned_on = patch.auto_download_updates == Some(true);
    let auto_archive_changed =
        patch.auto_archive_enabled.is_some() || patch.auto_archive_after_days.is_some();
    let settings = Arc::clone(&services.settings);
    let secrets = Arc::clone(&services.secrets);
    let app_for_autostart = main.app_handle().clone();
    let commit = run_blocking_command(
        CommandFailureCode::SettingsIoError,
        stage::HOST,
        "保存桌面设置失败",
        move || {
            let previous_launch_at_login = settings.current().launch_at_login;
            if let Some(enabled) = launch_at_login_update {
                crate::lifecycle::autostart::sync_os_autostart(&app_for_autostart, enabled)
                    .map_err(|detail| {
                        HostCommandError::host_with_detail(
                            CommandFailureCode::HostCommandFailed,
                            stage::HOST,
                            "无法更新系统开机自启设置",
                            detail,
                        )
                    })?;
            }
            match commit_desktop_settings_patch(&settings, &secrets, patch) {
                Ok(commit) => Ok(commit),
                Err(error) => {
                    if launch_at_login_update.is_some() {
                        let _ = crate::lifecycle::autostart::sync_os_autostart(
                            &app_for_autostart,
                            previous_launch_at_login,
                        );
                    }
                    Err(HostCommandError::from(error))
                }
            }
        },
    )
    .await?;

    let updated = commit.updated;
    let _ = main.window().set_theme(to_tauri_theme(updated.theme));
    let _ = main
        .webview()
        .set_zoom(f64::from(updated.ui_zoom_percent) / 100.0);
    if let Some(enabled) = close_to_tray_update {
        if enabled {
            crate::lifecycle::tray::ensure_system_tray(main.app_handle());
        } else {
            crate::lifecycle::tray::remove_system_tray(main.app_handle());
        }
    }
    if language_changed {
        let english = resolve_is_english(updated.language);
        crate::lifecycle::tray::refresh_tray_menu_language(main.app_handle(), english);
        crate::lifecycle::window::refresh_macos_menu_language(main.app_handle(), english);
    }
    commit.effects.apply(services).await;
    if auto_download_turned_on && let Some(updater) = host.updater() {
        updater.maybe_trigger_auto_download();
    }
    if auto_archive_changed && updated.auto_archive_enabled {
        services.auto_archive.trigger_scan();
    }
    Ok(updated)
}

/// Returns resolved managed worktree root directory info (default, configured, effective, and history).
#[tauri::command]
pub fn shell_get_worktrees_directory_info(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<ManagedWorktreeRootsInfo> {
    Ok(host
        .require_services()?
        .settings
        .managed_worktree_roots_info())
}

/// Returns resolved default terminal shell precedence info (env override, setting, and auto-detect).
#[tauri::command]
pub fn shell_get_terminal_shell_info(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<TerminalShellInfo> {
    let configured = host.require_services()?.settings.current().terminal_shell;
    Ok(resolve_terminal_shell(configured.as_deref()))
}

/// Returns application version, runtime OS identifier, and the writable log directory if available.
#[tauri::command]
pub fn shell_host_info(main: MainWindow, host: State<'_, DesktopHost>) -> HostResult<HostInfo> {
    let app = main.app_handle();
    let log_dir = host
        .local_logs()
        .and_then(|logs| logs.directory.as_ref())
        .map(|path| path.to_string_lossy().into_owned());
    Ok(HostInfo {
        version: app.package_info().version.to_string(),
        platform: HostPlatform::current(),
        log_dir,
    })
}

/// Resolves the host-owned diagnostic log directory or returns `HostOpenFailed` when file logging is unavailable.
pub(in crate::commands) fn resolve_openable_log_dir(
    logs: &LocalLogs,
) -> HostResult<std::path::PathBuf> {
    logs.directory.clone().ok_or_else(|| {
        HostCommandError::host(
            CommandFailureCode::HostOpenFailed,
            stage::LOGGING,
            "本地日志目录当前不可用",
        )
    })
}

/// Opens the host-owned diagnostic log directory in the system file manager.
#[tauri::command]
pub fn shell_open_log_dir(main: MainWindow, host: State<'_, DesktopHost>) -> HostResult<()> {
    let path = resolve_openable_log_dir(host.require_local_logs()?)?;
    main.app_handle()
        .opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::LOGGING,
                "无法打开本地日志目录",
            )
        })
}
