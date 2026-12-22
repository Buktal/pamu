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
use pamu_platform::http::{OutboundProxyConfig, configure_outbound_proxy, current_outbound_proxy};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
    host_store::settings::{
        DesktopSettings, SettingsError, SettingsStore, apply_worktrees_directory_update,
        validate_settings,
    },
    lifecycle::{local_logs::LocalLogs, window::to_tauri_theme},
};

/// Committed settings update outcome carrying optional provider catalog invalidation scope.
pub(in crate::commands) struct SettingsPatchCommit {
    pub updated: DesktopSettings,
    pub catalog_invalidation: Option<Option<String>>,
}

/// Returns the current persisted desktop shell settings to the main WebView.
#[tauri::command]
pub fn shell_get_settings(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<DesktopSettings> {
    Ok(host.require_services()?.settings.current())
}

/// Persists a settings patch atomically off the async runtime thread, validating and applying any
/// outbound proxy update before touching `settings.json`, then updates native window state and
/// invalidates provider catalog caches when provider configuration changes.
#[tauri::command]
pub async fn shell_update_settings(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    patch: DesktopSettingsPatch,
) -> HostResult<DesktopSettings> {
    let services = host.require_services()?;
    let language_changed = patch.language.is_some();
    let settings = Arc::clone(&services.settings);
    let commit =
        tokio::task::spawn_blocking(move || commit_desktop_settings_patch(&settings, patch))
            .await
            .map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::SettingsIoError,
                    stage::HOST,
                    "保存桌面设置失败",
                )
            })??;

    let updated = commit.updated;
    let _ = main
        .webview_window()
        .set_theme(to_tauri_theme(updated.theme));
    let _ = main
        .webview_window()
        .set_zoom(f64::from(updated.ui_zoom_percent) / 100.0);
    if language_changed {
        let english = crate::lifecycle::window::resolve_is_english(updated.language);
        crate::lifecycle::tray::refresh_tray_menu_language(main.app_handle(), english);
        crate::lifecycle::window::refresh_macos_menu_language(main.app_handle(), english);
    }
    if let Some(target) = commit.catalog_invalidation {
        services
            .runtime
            .invalidate_provider_catalog(target.as_deref())
            .await;
    }
    Ok(updated)
}

/// Applies and persists `patch` using the production global outbound proxy builder.
pub(in crate::commands) fn commit_desktop_settings_patch(
    settings: &SettingsStore,
    patch: DesktopSettingsPatch,
) -> HostResult<SettingsPatchCommit> {
    commit_desktop_settings_patch_with_proxy(settings, patch, configure_outbound_proxy)
}

/// Applies, validates, builds any updated outbound proxy client BEFORE atomic disk persistence,
/// and commits `patch` under `settings.lock_mutation()` whenever provider fields are modified.
pub(in crate::commands) fn commit_desktop_settings_patch_with_proxy(
    settings: &SettingsStore,
    patch: DesktopSettingsPatch,
    mut apply_proxy: impl FnMut(OutboundProxyConfig) -> Result<(), String>,
) -> HostResult<SettingsPatchCommit> {
    let touches_providers = patch.default_provider_instance_id.is_some()
        || patch.provider_path.is_some()
        || patch.provider_defaults.is_some();
    let _mutation_guard = touches_providers.then(|| settings.lock_mutation());
    let catalog_invalidation = resolve_catalog_invalidation(&patch);
    let proxy_changed = patch.outbound_proxy.is_some();
    let prev_proxy = proxy_changed.then(current_outbound_proxy);
    let mut proxy_applied = false;

    let result = settings.try_update::<(), HostCommandError>(|current| {
        apply_desktop_settings_patch(current, patch)?;
        validate_settings(current).map_err(HostCommandError::from)?;
        if proxy_changed {
            if apply_proxy(current.outbound_proxy.clone().into()).is_err() {
                diagnostics::failure(stage::HOST, "应用全局出站代理配置失败");
                return Err(HostCommandError::host(
                    CommandFailureCode::InvalidSettings,
                    stage::HOST,
                    "应用全局出站代理配置失败",
                ));
            }
            proxy_applied = true;
        }
        Ok(())
    });

    match result {
        Ok((updated, ())) => Ok(SettingsPatchCommit {
            updated,
            catalog_invalidation,
        }),
        Err(err) => {
            if proxy_applied && let Some(prev) = prev_proxy {
                let _ = apply_proxy(prev);
            }
            Err(err)
        }
    }
}

/// Determines which provider catalog cache entry (or all entries) must be invalidated for `patch`.
fn resolve_catalog_invalidation(patch: &DesktopSettingsPatch) -> Option<Option<String>> {
    let mut targets: Vec<Option<String>> = Vec::new();
    if let Some(path_patch) = &patch.provider_path {
        targets.push(Some(path_patch.provider.trim().to_string()));
    }
    if let Some(defaults_patch) = &patch.provider_defaults {
        targets.push(Some(defaults_patch.provider.trim().to_string()));
    }
    if let Some(default_id) = &patch.default_provider_instance_id {
        let trimmed = default_id.trim();
        targets.push((!trimmed.is_empty()).then(|| trimmed.to_string()));
    }
    let first = targets.first()?.clone();
    if targets.iter().all(|target| target == &first) {
        Some(first)
    } else {
        Some(None)
    }
}

/// Builds a controlled `ProviderInstanceNotFound` host error matching `providers/instances.rs`.
fn provider_instance_not_found(instance_id: &str) -> HostCommandError {
    HostCommandError::host_with_message(
        CommandFailureCode::ProviderInstanceNotFound,
        stage::PROVIDER,
        "更新 Provider 设置失败",
        format!("找不到 Provider 实例：{instance_id}"),
    )
}

/// Applies a validated `DesktopSettingsPatch` in memory before atomic disk persistence.
pub(in crate::commands) fn apply_desktop_settings_patch(
    settings: &mut DesktopSettings,
    patch: DesktopSettingsPatch,
) -> HostResult<()> {
    if let Some(theme) = patch.theme {
        settings.theme = theme;
    }
    if let Some(language) = patch.language {
        settings.language = language;
    }
    if let Some(provider_patch) = patch.provider_path {
        apply_provider_path_patch(settings, provider_patch)?;
    }
    if let Some(defaults_patch) = patch.provider_defaults {
        apply_provider_defaults_patch(settings, defaults_patch)?;
    }
    if let Some(default_id) = patch.default_provider_instance_id {
        let trimmed = default_id.trim();
        if trimmed.is_empty() {
            settings.default_provider_instance_id = None;
        } else if !settings.provider_instances.contains_key(trimmed) {
            return Err(provider_instance_not_found(trimmed));
        } else {
            settings.default_provider_instance_id = Some(trimmed.to_string());
        }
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
        settings.outbound_proxy = proxy_update.normalize_and_validate().map_err(|_| {
            diagnostics::failure(stage::HOST, "应用全局出站代理配置失败");
            HostCommandError::host(
                CommandFailureCode::InvalidSettings,
                stage::HOST,
                "应用全局出站代理配置失败",
            )
        })?;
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

/// Normalizes and applies a single provider executable path patch onto the matching provider instance.
pub(in crate::commands) fn apply_provider_path_patch(
    settings: &mut DesktopSettings,
    patch: ProviderPathPatch,
) -> HostResult<()> {
    let instance_id = patch.provider.trim();
    let cleaned = patch
        .executable_path
        .as_deref()
        .map(strip_outer_quotes)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let Some(instance) = settings.provider_instances.get_mut(instance_id) else {
        return Err(provider_instance_not_found(instance_id));
    };
    instance.config.set_binary_or_command_path(cleaned);
    Ok(())
}

/// Applies per-instance last successful turn defaults (permission mode, model, reasoning effort).
pub(in crate::commands) fn apply_provider_defaults_patch(
    settings: &mut DesktopSettings,
    patch: ProviderDefaultsPatch,
) -> HostResult<()> {
    let instance_id = patch.provider.trim();
    let Some(entry) = settings.provider_instances.get_mut(instance_id) else {
        return Err(provider_instance_not_found(instance_id));
    };
    if let Some(mode_update) = patch.last_permission_mode {
        entry.last_permission_mode = mode_update;
    }
    if let Some(model_update) = patch.last_model_id {
        entry.last_model_id = model_update.and_then(|model_id| {
            let trimmed = model_id.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    if let Some(effort_update) = patch.last_reasoning_effort {
        entry.last_reasoning_effort = effort_update.and_then(|effort| {
            let trimmed = effort.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    Ok(())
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
