//! Shell IPC commands and patch helpers for desktop settings, host info, and log directory opening.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::{self, stage},
    host_contracts::{
        DesktopSettingsPatch, HostInfo, HostPlatform, ManagedWorktreeRootsInfo,
        ProviderDefaultsPatch, ProviderPathPatch,
    },
    normalize_terminal_shell_input, resolve_terminal_shell, strip_outer_quotes,
    terminal::TerminalShellInfo,
};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

use super::super::{HostCommandError, HostResult, MainWindow};
use crate::{
    host_store::settings::{
        DesktopSettings, SettingsError, SettingsStore, apply_worktrees_directory_update,
    },
    lifecycle::{local_logs::LocalLogs, window::to_tauri_theme},
};

/// Returns the current persisted desktop shell settings to the main WebView.
#[tauri::command]
pub fn shell_get_settings(main: MainWindow) -> HostResult<DesktopSettings> {
    Ok(main.app_handle().state::<Arc<SettingsStore>>().current())
}

/// Persists a settings patch atomically and updates native window theme, zoom, and outbound proxy immediately.
#[tauri::command]
pub fn shell_update_settings(
    main: MainWindow,
    patch: DesktopSettingsPatch,
) -> HostResult<DesktopSettings> {
    let language_changed = patch.language.is_some();
    let (updated, ()) = main
        .app_handle()
        .state::<Arc<SettingsStore>>()
        .try_update::<(), SettingsError>(|settings| apply_desktop_settings_patch(settings, patch))
        .map_err(HostCommandError::from)?;
    let _ = main
        .webview_window()
        .set_theme(to_tauri_theme(updated.theme));
    let _ = main
        .webview_window()
        .set_zoom(f64::from(updated.ui_zoom_percent) / 100.0);
    if pamu_adapter_support::http::configure_outbound_proxy(updated.outbound_proxy.clone().into())
        .is_err()
    {
        diagnostics::failure(stage::HOST, "应用全局出站代理配置失败");
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidSettings,
            stage::HOST,
            "应用全局出站代理配置失败",
        ));
    }
    if language_changed {
        let english = crate::lifecycle::window::resolve_is_english(updated.language);
        crate::lifecycle::tray::refresh_tray_menu_language(main.app_handle(), english);
        crate::lifecycle::window::refresh_macos_menu_language(main.app_handle(), english);
    }
    Ok(updated)
}

/// Applies a validated `DesktopSettingsPatch` in memory before atomic disk persistence.
pub(in crate::commands) fn apply_desktop_settings_patch(
    settings: &mut DesktopSettings,
    patch: DesktopSettingsPatch,
) -> Result<(), SettingsError> {
    if let Some(theme) = patch.theme {
        settings.theme = theme;
    }
    if let Some(language) = patch.language {
        settings.language = language;
    }
    if let Some(provider_patch) = patch.provider_path {
        apply_provider_path_patch(settings, provider_patch);
    }
    if let Some(defaults_patch) = patch.provider_defaults {
        apply_provider_defaults_patch(settings, defaults_patch);
    }
    if let Some(default_id) = patch.default_provider_instance_id {
        let trimmed = default_id.trim();
        settings.default_provider_instance_id = (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    if let Some(dismissed) = patch.onboarding_dismissed {
        settings.onboarding_dismissed = dismissed;
    }
    if let Some(terminal_shell_update) = patch.terminal_shell {
        settings.terminal_shell = normalize_terminal_shell_input(terminal_shell_update.as_deref())
            .map_err(|_| SettingsError::InvalidSettings)?;
    }
    if let Some(auto_check_updates) = patch.auto_check_updates {
        settings.auto_check_updates = auto_check_updates;
    }
    if let Some(worktrees_dir_update) = patch.worktrees_directory {
        apply_worktrees_directory_update(settings, worktrees_dir_update.as_deref())?;
    }
    if let Some(close_to_tray) = patch.close_to_tray {
        settings.close_to_tray = close_to_tray;
    }
    if let Some(ui_zoom_percent) = patch.ui_zoom_percent {
        settings.ui_zoom_percent = ui_zoom_percent;
    }
    if let Some(ui_font_size) = patch.ui_font_size {
        settings.ui_font_size = ui_font_size;
    }
    if let Some(code_font_size) = patch.code_font_size {
        settings.code_font_size = code_font_size;
    }
    if let Some(editor_update) = patch.preferred_external_editor {
        settings.preferred_external_editor = editor_update
            .as_deref()
            .map(strip_outer_quotes)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
    }
    if let Some(proxy_update) = patch.outbound_proxy {
        settings.outbound_proxy = proxy_update
            .normalize_and_validate()
            .map_err(|_| SettingsError::InvalidSettings)?;
    }
    if let Some(disabled_skills) = patch.disabled_user_skills {
        let mut normalized: Vec<String> = disabled_skills
            .into_iter()
            .map(|entry| entry.trim().to_string())
            .filter(|entry| !entry.is_empty())
            .collect();
        normalized.sort();
        normalized.dedup();
        settings.disabled_user_skills = normalized;
    }
    Ok(())
}

/// Returns resolved managed worktree root directory info (default, configured, effective, and history).
#[tauri::command]
pub fn shell_get_worktrees_directory_info(
    main: MainWindow,
) -> HostResult<ManagedWorktreeRootsInfo> {
    Ok(main
        .app_handle()
        .state::<Arc<SettingsStore>>()
        .managed_worktree_roots_info())
}

/// Returns resolved default terminal shell precedence info (env override, setting, and auto-detect).
#[tauri::command]
pub fn shell_get_terminal_shell_info(main: MainWindow) -> HostResult<TerminalShellInfo> {
    let configured = main
        .app_handle()
        .state::<Arc<SettingsStore>>()
        .current()
        .terminal_shell;
    Ok(resolve_terminal_shell(configured.as_deref()))
}

/// Normalizes and applies a single provider executable path patch onto the matching provider instance.
pub(in crate::commands) fn apply_provider_path_patch(
    settings: &mut DesktopSettings,
    patch: ProviderPathPatch,
) {
    let instance_id = patch.provider.trim();
    let cleaned = patch
        .executable_path
        .as_deref()
        .map(strip_outer_quotes)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(instance) = settings.provider_instances.get_mut(instance_id) {
        instance.config.set_binary_or_command_path(cleaned);
    }
}

/// Applies per-instance last successful turn defaults (permission mode, model, reasoning effort).
pub(in crate::commands) fn apply_provider_defaults_patch(
    settings: &mut DesktopSettings,
    patch: ProviderDefaultsPatch,
) {
    let instance_id = patch.provider.trim();
    let Some(entry) = settings.provider_instances.get_mut(instance_id) else {
        return;
    };
    if let Some(mode) = patch.last_permission_mode {
        entry.last_permission_mode = Some(mode);
    }
    if patch.clear_model_id {
        entry.last_model_id = None;
    } else if let Some(model_update) = patch.last_model_id {
        entry.last_model_id = model_update.and_then(|model_id| {
            let trimmed = model_id.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    if patch.clear_reasoning_effort {
        entry.last_reasoning_effort = None;
    } else if let Some(effort_update) = patch.last_reasoning_effort {
        entry.last_reasoning_effort = effort_update.and_then(|effort| {
            let trimmed = effort.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
}

/// Returns application version, runtime OS identifier, and the writable log directory if available.
#[tauri::command]
pub fn shell_host_info(main: MainWindow) -> HostResult<HostInfo> {
    let app = main.app_handle();
    let log_dir = app
        .state::<LocalLogs>()
        .directory
        .as_ref()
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
pub fn shell_open_log_dir(main: MainWindow) -> HostResult<()> {
    let app = main.app_handle();
    let path = resolve_openable_log_dir(&app.state::<LocalLogs>())?;
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::LOGGING,
                "无法打开本地日志目录",
            )
        })
}
