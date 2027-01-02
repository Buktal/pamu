//! Shell IPC commands for opening workspace files, external editors, allowlisted URLs, and OS notifications.

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, OpenInExternalEditorRequest, diagnostics::stage,
};
use tauri::State;
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use super::external_editor::{
    build_external_editor_args, build_external_editor_command,
    resolve_allowlisted_user_extension_path_with_roots, resolve_external_editor,
};
use crate::{
    commands::{HostCommandError, HostResult, MainWindow, entry::run_blocking_command},
    host::DesktopHost,
};

/// Reveals a workspace file or directory inside a validated execution root in the OS file manager.
#[tauri::command]
pub async fn shell_reveal_workspace_path(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<()> {
    let canonical = host
        .require_services()?
        .workspace_files
        .resolve_entry_path(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)?;
    let app = main.app_handle().clone();
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::HOST,
        "无法在系统文件管理器中定位该路径",
        move || {
            app.opener().reveal_item_in_dir(&canonical).map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    "无法在系统文件管理器中定位该路径",
                )
            })
        },
    )
    .await
}

/// Opens a validated workspace directory/file or allowlisted user-global rule/skill file (optionally
/// at a 1-based line and column) in the preferred external IDE/editor, falling back to the OS default handler.
#[tauri::command]
pub async fn shell_open_in_external_editor(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    request: OpenInExternalEditorRequest,
) -> HostResult<()> {
    let OpenInExternalEditorRequest {
        workspace_id,
        relative_path,
        line,
        column,
        worktree_path,
        user_extension_path,
    } = request;
    let services = host.require_services()?;
    let canonical = if let Some(ws_id) = workspace_id {
        let target_rel = relative_path.unwrap_or_default();
        services
            .workspace_files
            .resolve_entry_path(ExecutionRoot::new(ws_id, worktree_path), target_rel)
            .await
            .map_err(HostCommandError::from)?
    } else if let Some(ext_path) = user_extension_path {
        let runtime = services.runtime.clone();
        run_blocking_command(
            CommandFailureCode::HostOpenFailed,
            stage::HOST,
            "无法解析用户扩展文件路径",
            move || {
                let roots = runtime.collect_configured_provider_config_roots();
                resolve_allowlisted_user_extension_path_with_roots(&roots, &ext_path).map_err(
                    |summary| {
                        HostCommandError::host(
                            CommandFailureCode::InvalidPath,
                            stage::HOST,
                            summary,
                        )
                    },
                )
            },
        )
        .await?
    } else {
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidPath,
            stage::HOST,
            "缺少有效的工作区或用户扩展文件路径",
        ));
    };
    let preferred = services.settings.with_current(|cfg| {
        cfg.preferred_external_editor
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    });
    let opened_in_editor =
        try_launch_external_editor(canonical.clone(), preferred, line, column).await?;
    if opened_in_editor {
        return Ok(());
    }
    let app = main.app_handle().clone();
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::HOST,
        "无法使用外部编辑器或系统默认应用打开该路径",
        move || {
            app.opener()
                .open_path(canonical.to_string_lossy(), None::<&str>)
                .map_err(|_| {
                    HostCommandError::host(
                        CommandFailureCode::HostOpenFailed,
                        stage::HOST,
                        "无法使用外部编辑器或系统默认应用打开该路径",
                    )
                })
        },
    )
    .await
}

/// Attempts to launch the configured or discovered external editor for a resolved target path.
async fn try_launch_external_editor(
    canonical: std::path::PathBuf,
    preferred: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
) -> HostResult<bool> {
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::HOST,
        "无法启动外部编辑器",
        move || {
            let Some(editor_path) =
                resolve_external_editor(preferred.as_deref()).map_err(|summary| {
                    HostCommandError::host(CommandFailureCode::HostOpenFailed, stage::HOST, summary)
                })?
            else {
                return Ok(false);
            };
            let editor_label = editor_path.to_string_lossy().into_owned();
            let args = build_external_editor_args(&editor_label, &canonical, line, column);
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
                    Ok(true)
                }
                Err(summary) if preferred.is_some() => Err(HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    summary,
                )),
                Err(_) => Ok(false),
            }
        },
    )
    .await
}

/// Opens an allowlisted official provider documentation URL in the default system browser.
#[tauri::command]
pub async fn shell_open_provider_docs(main: MainWindow, provider_id: String) -> HostResult<()> {
    let Some(url) = allowlisted_provider_docs_url(&provider_id) else {
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidExternalUrl,
            stage::HOST,
            "不支持的 Provider 文档入口",
        ));
    };
    let app = main.app_handle().clone();
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::HOST,
        "无法打开官方文档链接",
        move || {
            app.opener().open_url(url, None::<&str>).map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    "无法打开官方文档链接",
                )
            })
        },
    )
    .await
}

/// Validates and opens an external `http:`, `https:`, or `mailto:` URL in the OS default handler.
#[tauri::command]
pub async fn shell_open_external_url(main: MainWindow, url: String) -> HostResult<()> {
    let validated = validate_external_url(&url).map_err(|summary| {
        HostCommandError::host(CommandFailureCode::InvalidExternalUrl, stage::HOST, summary)
    })?;
    let app = main.app_handle().clone();
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::HOST,
        "无法在系统浏览器中打开外部链接",
        move || {
            app.opener().open_url(validated, None::<&str>).map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::HostOpenFailed,
                    stage::HOST,
                    "无法在系统浏览器中打开外部链接",
                )
            })
        },
    )
    .await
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
    let window = main.window();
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

/// Returns the static official documentation URL for a supported provider identifier from the
/// shared provider metadata table.
pub(in crate::commands) fn allowlisted_provider_docs_url(
    provider_id: &str,
) -> Option<&'static str> {
    crate::providers::marketplace::allowlisted_provider_docs_url(provider_id)
}
