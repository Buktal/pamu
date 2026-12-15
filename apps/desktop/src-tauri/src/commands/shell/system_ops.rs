//! Shell IPC commands for opening workspace files, external editors, allowlisted URLs, and OS notifications.

use std::sync::Arc;

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, WorkspaceFilesService, diagnostics::stage,
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use super::super::{HostCommandError, HostResult, MainWindow};
use super::external_editor::{
    build_external_editor_args, build_external_editor_command,
    resolve_allowlisted_user_extension_path, resolve_external_editor,
};
use crate::host_store::settings::SettingsStore;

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
    thread_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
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
        if let Some(tid) = thread_id {
            builder = builder.extra(
                crate::lifecycle::startup::NOTIFICATION_THREAD_ID_KEY,
                tid.to_string(),
            );
        }
        if let Some(wid) = workspace_id {
            builder = builder.extra(
                crate::lifecycle::startup::NOTIFICATION_WORKSPACE_ID_KEY,
                wid.to_string(),
            );
        }
        let _ = builder.show();
    }
    Ok(true)
}

/// Returns the static official documentation URL for a supported provider identifier.
pub(in crate::commands) fn allowlisted_provider_docs_url(
    provider_id: &str,
) -> Option<&'static str> {
    match provider_id {
        "codex" => Some("https://developers.openai.com/codex/cli"),
        "claude" => Some("https://docs.anthropic.com/en/docs/claude-code/overview"),
        "antigravity" => Some("https://antigravity.google/docs/cli/acp"),
        "opencode" => Some("https://opencode.ai/docs"),
        "pi" => Some("https://github.com/badlogic/pi-mono"),
        _ => None,
    }
}
