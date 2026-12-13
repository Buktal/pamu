//! Exposes desktop shell IPC commands for settings, host metadata, local logs, allowlisted provider docs, and controlled external URLs.

use std::sync::Arc;

pub use pamu_agent_runtime::host_contracts::{
    DesktopSettingsPatch, HostInfo, HostPlatform, ManagedWorktreeRootsInfo, ProviderDefaultsPatch,
    ProviderPathPatch,
};
use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, WorkspaceFilesService, diagnostics::stage,
    normalize_terminal_shell_input, resolve_terminal_shell, strip_outer_quotes,
    terminal::TerminalShellInfo,
};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};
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
    let _ =
        pamu_adapter_support::http::configure_outbound_proxy(updated.outbound_proxy.clone().into());
    if language_changed {
        let english = crate::lifecycle::window::resolve_is_english(updated.language);
        crate::lifecycle::tray::refresh_tray_menu_language(main.app_handle(), english);
        crate::lifecycle::window::refresh_macos_menu_language(main.app_handle(), english);
    }
    Ok(updated)
}

/// Applies a validated `DesktopSettingsPatch` in memory before atomic disk persistence.
pub(super) fn apply_desktop_settings_patch(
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
pub(super) fn apply_provider_path_patch(settings: &mut DesktopSettings, patch: ProviderPathPatch) {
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
pub(super) fn apply_provider_defaults_patch(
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

/// Opens the host-owned diagnostic log directory in the system file manager.
#[tauri::command]
pub fn shell_open_log_dir(main: MainWindow) -> HostResult<()> {
    let app = main.app_handle();
    let Some(path) = app.state::<LocalLogs>().directory.clone() else {
        return Err(HostCommandError::host(
            CommandFailureCode::HostOpenFailed,
            stage::LOGGING,
            "本地日志目录当前不可用",
        ));
    };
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

/// Opens a workspace file or directory inside a validated execution root with the OS default application.
#[tauri::command]
pub async fn shell_open_workspace_path(
    main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<()> {
    let canonical = workspace_files
        .resolve_entry_path(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)?;
    main.app_handle()
        .opener()
        .open_path(canonical.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::HOST,
                "无法使用系统默认应用打开该路径",
            )
        })
}

/// Reveals a workspace file or directory inside a validated execution root in the OS file manager.
#[tauri::command]
pub async fn shell_reveal_workspace_path(
    main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<()> {
    let canonical = workspace_files
        .resolve_entry_path(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)?;
    main.app_handle()
        .opener()
        .reveal_item_in_dir(&canonical)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::HOST,
                "无法在系统文件管理器中定位该路径",
            )
        })
}

/// Builds editor-specific CLI arguments for opening `target` with optional 1-based `line` jump.
pub(super) fn build_external_editor_args(
    editor_name_or_path: &str,
    target: &std::path::Path,
    line: Option<u32>,
) -> Vec<String> {
    let target_str = target.to_string_lossy().into_owned();
    let stem = std::path::Path::new(editor_name_or_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(editor_name_or_path)
        .to_ascii_lowercase();
    let Some(line_num) = line.filter(|n| *n > 0) else {
        return vec![target_str];
    };
    match stem.as_str() {
        "code" | "code-insiders" | "cursor" | "windsurf" | "codium" | "trae" => {
            vec!["--goto".to_string(), format!("{target_str}:{line_num}")]
        }
        "zed" | "subl" | "sublime_text" => {
            vec![format!("{target_str}:{line_num}")]
        }
        "idea" | "webstorm" | "rustrover" | "pycharm" | "goland" | "clion" | "rider" => {
            vec!["--line".to_string(), line_num.to_string(), target_str]
        }
        _ => vec![target_str],
    }
}

/// Returns whether `path` has a Windows `.cmd` or `.bat` batch shim extension.
#[cfg(windows)]
fn is_windows_batch_script(path: &std::path::Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

/// Accepts native executables plus `.cmd`/`.bat` CLI shims on Windows (e.g. VS Code `code.cmd`).
pub(super) fn external_editor_entry(path: &std::path::Path) -> Option<std::path::PathBuf> {
    if let Some(native) = pamu_adapter_support::process::native_entry(path) {
        return Some(native);
    }
    #[cfg(windows)]
    if is_windows_batch_script(path) && path.is_file() {
        return std::path::absolute(path).ok();
    }
    None
}

/// Resolves the user's explicitly configured external editor, returning an error when configured but invalid.
/// When unconfigured (`None` / blank), probes mainstream desktop IDE CLIs on `PATH`.
pub(super) fn resolve_external_editor(
    preferred: Option<&str>,
) -> Result<Option<std::path::PathBuf>, &'static str> {
    use pamu_adapter_support::process::resolve_executable;
    if let Some(configured) = preferred.map(str::trim).filter(|v| !v.is_empty()) {
        let candidate = std::path::Path::new(configured);
        if candidate.is_file() {
            return Ok(Some(candidate.to_path_buf()));
        }
        return resolve_executable(configured, None, external_editor_entry)
            .map(Some)
            .map_err(|_| "找不到已配置的外部编辑器，请检查设置中的编辑器路径");
    }
    for cli in ["code", "cursor", "zed", "windsurf"] {
        if let Ok(found) = resolve_executable(cli, None, external_editor_entry) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// Resolves a Windows `.cmd`/`.bat` IDE shim (such as `bin\code.cmd`) to its native `.exe` binary
/// without invoking `cmd.exe`, preventing BatBadBut argument injection and double-quoted path failures.
#[cfg(windows)]
pub(super) fn resolve_windows_batch_shim_target(
    shim_path: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let shim_dir = shim_path.parent()?;
    let stem = shim_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    // 1. Check standard VS Code / Electron IDE parent-directory native `.exe` layout (`<root>\bin\<cli>.cmd` -> `<root>\<App>.exe`).
    let electron_exe = match stem.as_str() {
        "code" => Some("Code.exe"),
        "code-insiders" => Some("Code - Insiders.exe"),
        "cursor" => Some("Cursor.exe"),
        "windsurf" => Some("Windsurf.exe"),
        "codium" => Some("VSCodium.exe"),
        "trae" => Some("Trae.exe"),
        _ => None,
    };
    if let Some(exe_name) = electron_exe
        && let Some(parent_root) = shim_dir.parent()
    {
        let candidate = parent_root.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    // 2. Check standard JetBrains same-directory / parent-directory `64.exe` launchers.
    let jetbrains_exe = match stem.as_str() {
        "idea" => Some("idea64.exe"),
        "webstorm" => Some("webstorm64.exe"),
        "rustrover" => Some("rustrover64.exe"),
        "pycharm" => Some("pycharm64.exe"),
        "goland" => Some("goland64.exe"),
        "clion" => Some("clion64.exe"),
        "rider" => Some("rider64.exe"),
        _ => None,
    };
    if let Some(exe_name) = jetbrains_exe {
        for base in [Some(shim_dir), shim_dir.parent()].into_iter().flatten() {
            let candidate = base.join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 3. Parse a static `.exe` target referenced inside the batch shim (e.g. `"%~dp0\..\MyEditor.exe"`).
    let content = std::fs::read(shim_path).ok()?;
    let text = String::from_utf8_lossy(&content[..content.len().min(8 * 1024)]);
    let shim_dir_with_sep = format!(
        "{}\\",
        shim_dir.to_string_lossy().trim_end_matches(['\\', '/'])
    );
    for segment in text.split('"') {
        let trimmed = segment.trim();
        if !trimmed.to_ascii_lowercase().ends_with(".exe") {
            continue;
        }
        let expanded = trimmed
            .replace("%~dp0\\", &shim_dir_with_sep)
            .replace("%~dp0/", &shim_dir_with_sep)
            .replace("%~dp0", &shim_dir_with_sep);
        if expanded.contains('%') {
            continue;
        }
        let candidate = std::path::PathBuf::from(expanded);
        if candidate.is_file() {
            return dunce::canonicalize(&candidate).ok().or(Some(candidate));
        }
    }
    None
}

/// Builds a detached OS command for launching `editor_path` directly without invoking `cmd.exe`.
pub(super) fn build_external_editor_command(
    editor_path: &std::path::Path,
    args: &[String],
) -> Result<std::process::Command, &'static str> {
    #[cfg(windows)]
    let resolved_path = if is_windows_batch_script(editor_path) {
        resolve_windows_batch_shim_target(editor_path)
            .ok_or("外部编辑器脚本无法解析到原生可执行程序，请在设置中直接选择 .exe 路径")?
    } else {
        editor_path.to_path_buf()
    };
    #[cfg(not(windows))]
    let resolved_path = editor_path.to_path_buf();

    let mut cmd = pamu_adapter_support::process::std_command(&resolved_path);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    Ok(cmd)
}

/// Validates and canonicalizes a `~/...` user-global rule or `SKILL.md` file strictly within
/// the allowlisted roots exported by `pamu_agent_runtime::extensions`, rejecting symlinks and escapes.
pub(super) fn resolve_allowlisted_user_extension_path(
    home_dir: &std::path::Path,
    display_path: &str,
) -> Result<std::path::PathBuf, &'static str> {
    let trimmed = display_path.trim();
    let Some(rel) = trimmed.strip_prefix("~/") else {
        return Err("仅允许打开已白名单授权的用户全局规则或技能文件");
    };
    if rel.is_empty()
        || rel.contains('\0')
        || rel.contains('\\')
        || rel
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("无效的用户全局扩展文件路径");
    }

    let expected_file_name = std::path::Path::new(rel)
        .file_name()
        .ok_or("无效的用户全局扩展文件路径")?;
    let allowed_root =
        if pamu_agent_runtime::extensions::USER_GLOBAL_RULE_RELATIVE_PATHS.contains(&rel) {
            let mut parent = home_dir.to_path_buf();
            if let Some(dir) = std::path::Path::new(rel).parent() {
                parent.push(dir);
            }
            parent
        } else if let Some(root_prefix) =
            pamu_agent_runtime::extensions::USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS
                .iter()
                .find(|prefix| {
                    rel.strip_prefix(**prefix)
                        .is_some_and(|rest| rest.starts_with('/'))
                })
        {
            if expected_file_name != std::ffi::OsStr::new("SKILL.md") {
                return Err("仅允许打开技能目录下的 SKILL.md 文件");
            }
            home_dir.join(root_prefix)
        } else {
            return Err("仅允许打开已白名单授权的用户全局规则或技能文件");
        };

    let candidate = home_dir.join(rel);
    let candidate_meta =
        std::fs::symlink_metadata(&candidate).map_err(|_| "目标规则或技能文件不存在或不可访问")?;
    if candidate_meta.file_type().is_symlink() || !candidate_meta.file_type().is_file() {
        return Err("已阻止符号链接或无效的用户全局扩展文件路径");
    }
    let canonical_root =
        dunce::canonicalize(&allowed_root).map_err(|_| "用户全局扩展目录不存在或不可访问")?;
    let canonical_target =
        dunce::canonicalize(&candidate).map_err(|_| "目标规则或技能文件不存在或不可访问")?;
    if !canonical_target.starts_with(&canonical_root)
        || canonical_target.file_name() != Some(expected_file_name)
    {
        return Err("已阻止越界或无效的用户全局扩展文件路径");
    }
    Ok(canonical_target)
}

/// Opens a validated workspace directory/file or allowlisted user-global rule/skill file (optionally
/// at a 1-based line) in the preferred external IDE/editor, falling back to the OS default handler.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shell_open_in_external_editor(
    main: MainWindow,
    settings: State<'_, Arc<SettingsStore>>,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Option<Uuid>,
    relative_path: Option<String>,
    line: Option<u32>,
    worktree_path: Option<String>,
    user_extension_path: Option<String>,
) -> HostResult<()> {
    let canonical = if let Some(ws_id) = workspace_id {
        let target_rel = relative_path.unwrap_or_default();
        workspace_files
            .resolve_entry_path(ExecutionRoot::new(ws_id, worktree_path), target_rel)
            .await
            .map_err(HostCommandError::from)?
    } else if let Some(ext_path) = user_extension_path {
        let home_dir =
            pamu_agent_runtime::extensions::resolve_user_home_dir().ok_or_else(|| {
                HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    "无法定位当前用户主目录",
                )
            })?;
        resolve_allowlisted_user_extension_path(&home_dir, &ext_path).map_err(|summary| {
            HostCommandError::host(CommandFailureCode::InvalidPath, stage::HOST, summary)
        })?
    } else {
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidPath,
            stage::HOST,
            "缺少有效的工作区或用户扩展文件路径",
        ));
    };
    let preferred = settings
        .current()
        .preferred_external_editor
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let editor_path = resolve_external_editor(preferred.as_deref()).map_err(|summary| {
        HostCommandError::host(CommandFailureCode::HostOpenFailed, stage::HOST, summary)
    })?;
    if let Some(editor_path) = editor_path {
        let editor_label = editor_path.to_string_lossy().into_owned();
        let args = build_external_editor_args(&editor_label, &canonical, line);
        let launch_result =
            build_external_editor_command(&editor_path, &args).and_then(|mut cmd| {
                cmd.spawn()
                    .map_err(|_| "无法启动已配置的外部编辑器，请检查设置中的编辑器路径")
            });
        match launch_result {
            Ok(_child) => {
                #[cfg(unix)]
                {
                    let mut child = _child;
                    let _ = std::thread::Builder::new()
                        .name("pamu-editor-reap".into())
                        .spawn(move || {
                            let _ = child.wait();
                        });
                }
                return Ok(());
            }
            Err(summary) if preferred.is_some() => {
                return Err(HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    summary,
                ));
            }
            Err(_) => {}
        }
    }
    main.app_handle()
        .opener()
        .open_path(canonical.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::HOST,
                "无法使用外部编辑器或系统默认应用打开该路径",
            )
        })
}

/// Opens an allowlisted official provider documentation URL in the default system browser.
#[tauri::command]
pub fn shell_open_provider_docs(main: MainWindow, provider_id: String) -> HostResult<()> {
    let Some(url) = allowlisted_provider_docs_url(&provider_id) else {
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidExternalUrl,
            stage::HOST,
            "不支持的 Provider 文档入口",
        ));
    };
    main.app_handle()
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::HOST,
                "无法打开官方文档链接",
            )
        })
}

/// Validates and opens an external `http:`, `https:`, or `mailto:` URL in the OS default handler.
#[tauri::command]
pub fn shell_open_external_url(main: MainWindow, url: String) -> HostResult<()> {
    let validated = validate_external_url(&url).map_err(|summary| {
        HostCommandError::host(CommandFailureCode::InvalidExternalUrl, stage::HOST, summary)
    })?;
    main.app_handle()
        .opener()
        .open_url(validated, None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::HOST,
                "无法在系统浏览器中打开外部链接",
            )
        })
}

/// Validates that an untrusted URL string uses only `http`, `https`, or `mailto` with a well-formed target.
pub fn validate_external_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("仅允许打开格式有效的 http、https 或 mailto 链接");
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "仅允许打开格式有效的 http、https 或 mailto 链接")?;
    match parsed.scheme() {
        "http" | "https" => {
            if !parsed.has_host() {
                return Err("仅允许打开包含有效域名的 http 或 https 链接");
            }
        }
        "mailto" => {
            if parsed.path().trim().is_empty() {
                return Err("仅允许打开包含收件地址的 mailto 链接");
            }
        }
        _ => return Err("仅允许打开 http、https 或 mailto 协议链接"),
    }
    Ok(parsed.into())
}

/// Requests OS taskbar/dock attention and dispatches a native OS notification when the main window is unfocused.
/// Returns `true` if the window was unfocused and attention was requested, `false` when already focused.
#[tauri::command]
pub fn shell_request_unfocused_attention(
    main: MainWindow,
    critical: bool,
    title: Option<String>,
    body: Option<String>,
) -> HostResult<bool> {
    let window = main.webview_window();
    if window.is_focused().unwrap_or(false) && window.is_visible().unwrap_or(true) {
        return Ok(false);
    }
    let kind = if critical {
        tauri::UserAttentionType::Critical
    } else {
        tauri::UserAttentionType::Informational
    };
    let _ = window.request_user_attention(Some(kind));
    if let Some(title) = title
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        use tauri_plugin_notification::NotificationExt;
        let mut builder = main.app_handle().notification().builder().title(title);
        if let Some(body) = body.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            builder = builder.body(body);
        }
        let _ = builder.show();
    }
    Ok(true)
}

/// Returns the static official documentation URL for a supported provider identifier.
pub(super) fn allowlisted_provider_docs_url(provider_id: &str) -> Option<&'static str> {
    match provider_id {
        "codex" => Some("https://developers.openai.com/codex/cli"),
        "claude" => Some("https://docs.anthropic.com/en/docs/claude-code/overview"),
        "antigravity" => Some("https://antigravity.google/docs/cli/acp"),
        "opencode" => Some("https://opencode.ai/docs"),
        "pi" => Some("https://github.com/badlogic/pi-mono"),
        _ => None,
    }
}
