//! Native OS failure dialog orchestration, data-directory opening, and corrupt database
//! quarantine/restart transitions independent of WebView or runtime initialization.

use std::path::{Path, PathBuf};

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::{self, stage},
    quarantine_database_files,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use crate::{
    host::DesktopHost,
    host_store::settings::{LanguagePreference, peek_persisted_language, resolve_is_english},
    lifecycle::{MAIN_WINDOW, exit},
};

use super::copy::{
    FailureNotice, IssueSeverity, LocalizedText, StartupStorageFailure, StorageFailureAction,
    TITLE_STARTUP_FAILURE, format_cold_data_failure_message, format_issue_message,
    format_storage_open_failure_message, native_dialog_labels, storage_failure_action,
};

/// Resolves whether native failure dialogs should render in English, checking live settings first
/// and falling back to a read-only peek of persisted `settings.json` before `SettingsStore` commits.
fn resolve_native_english(app: &AppHandle, data_dir: Option<&Path>) -> bool {
    let pref = app
        .try_state::<DesktopHost>()
        .and_then(|host| host.services().map(|s| s.settings.current().language))
        .or_else(|| data_dir.and_then(peek_persisted_language))
        .or_else(|| {
            app.path()
                .app_data_dir()
                .ok()
                .as_deref()
                .and_then(peek_persisted_language)
        })
        .unwrap_or(LanguagePreference::System);
    resolve_is_english(pref)
}

/// Opens the owned data directory or its existing parent through the native opener.
fn open_data_directory(app: &AppHandle, data_dir: &Path) -> Result<(), tauri_plugin_opener::Error> {
    let target = if data_dir.exists() {
        data_dir
    } else {
        data_dir
            .parent()
            .expect("the user data directory has a parent")
    };
    app.opener()
        .open_path(target.to_string_lossy(), None::<&str>)
}

/// Reports whether the host is running headless in `--background` mode and must suppress modal dialogs.
fn suppress_native_dialogs(app: &AppHandle) -> bool {
    app.try_state::<DesktopHost>()
        .is_some_and(|host| host.startup.should_suppress_native_dialogs())
}

/// Shows a cold data-operation failure with its existing incident number and then exits the host.
pub(crate) fn show_cold_data_failure(
    app: &AppHandle,
    data_dir: &Path,
    code: CommandFailureCode,
    summary: &str,
    id: Uuid,
) {
    if suppress_native_dialogs(app) {
        diagnostics::failure(stage::STORAGE, "后台模式已抑制数据操作失败模态窗");
        exit::schedule_host_transition(app, true);
        return;
    }
    if let Some(window) = app.get_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let english = resolve_native_english(app, Some(data_dir));
    let labels = native_dialog_labels(english);
    let message = format_cold_data_failure_message(code, summary, data_dir, id, english);
    let host = app.clone();
    let directory = data_dir.to_path_buf();
    app.dialog()
        .message(message)
        .title(labels.cold_failure_title)
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            labels.open_data_dir.into(),
            labels.exit.into(),
        ))
        .show(move |open| {
            if open && open_data_directory(&host, &directory).is_err() {
                diagnostics::failure(stage::STORAGE, "无法打开 Pamu 用户数据目录");
            }
            exit::schedule_host_transition(&host, true);
        });
}

/// Shows storage failure actions before any main WebView or runtime state is installed.
pub(in crate::lifecycle) fn handle_storage_open_failure(
    app: &AppHandle,
    database_path: PathBuf,
    failure: StartupStorageFailure,
) {
    if suppress_native_dialogs(app) {
        let error_id = diagnostics::failure(stage::STORAGE, "后台模式无法打开 Pamu 用户数据");
        if let Some(host) = app.try_state::<DesktopHost>() {
            host.startup.record_startup_error(
                crate::lifecycle::startup::HostStartupError::from_storage_failure(
                    &failure, error_id,
                ),
            );
        }
        return;
    }
    let id = diagnostics::failure(stage::STORAGE, "无法打开 Pamu 用户数据");
    let data_dir = database_path
        .parent()
        .expect("the database path has a parent");
    let english = resolve_native_english(app, Some(data_dir));
    let labels = native_dialog_labels(english);
    let log_dir = app
        .try_state::<DesktopHost>()
        .and_then(|host| host.local_logs().and_then(|logs| logs.directory.clone()));
    let message =
        format_storage_open_failure_message(&failure, data_dir, log_dir.as_deref(), id, english);
    let buttons = if failure.supports_rebuild() {
        MessageDialogButtons::YesNoCancelCustom(
            labels.open_data_dir.into(),
            labels.rebuild_db.into(),
            labels.exit.into(),
        )
    } else {
        MessageDialogButtons::OkCancelCustom(labels.open_data_dir.into(), labels.exit.into())
    };
    let host = app.clone();
    app.dialog()
        .message(message)
        .title(labels.open_failure_title)
        .kind(MessageDialogKind::Error)
        .buttons(buttons)
        .show_with_result(move |result| {
            perform_storage_failure_action(
                host,
                database_path,
                storage_failure_action(&failure, result),
            );
        });
}

/// Executes the selected owned-storage action without mounting a recovery WebView.
fn perform_storage_failure_action(
    app: AppHandle,
    database_path: PathBuf,
    action: StorageFailureAction,
) {
    match action {
        StorageFailureAction::OpenDirectory => {
            let data_dir = database_path
                .parent()
                .expect("the database path has a parent");
            if open_data_directory(&app, data_dir).is_err() {
                report_storage_action_failure(
                    &app,
                    Some(data_dir),
                    LocalizedText::new("打开用户数据目录", "Open User Data Folder"),
                    LocalizedText::new(
                        "无法打开 Pamu 用户数据目录",
                        "Could not open the Pamu user data folder.",
                    ),
                );
                return;
            }
            exit::allow_immediate_exit(&app);
            app.exit(1);
        }
        StorageFailureAction::Rebuild => {
            let host_state = app.state::<DesktopHost>();
            let shutdown = host_state.exit.shutdown_token();
            let host = app.clone();
            host_state.exit.track_background_task(async move {
                let data_dir = database_path.parent().map(Path::to_path_buf);
                let result = tokio::select! {
                    _ = shutdown.cancelled() => return,
                    result = tokio::task::spawn_blocking(move || {
                        quarantine_database_files(&database_path)
                    }) => result,
                };
                match result {
                    Ok(Ok(_)) => {
                        if !host.state::<DesktopHost>().exit.begin_shutdown() {
                            return;
                        }
                        diagnostics::info(stage::STORAGE, "已隔离损坏数据库并准备重新启动");
                        exit::schedule_host_transition(&host, false);
                    }
                    _ => report_storage_action_failure(
                        &host,
                        data_dir.as_deref(),
                        LocalizedText::new("隔离数据库", "Quarantine Database"),
                        LocalizedText::new(
                            "无法隔离损坏数据库，请从数据目录检查原始文件",
                            "Could not quarantine the corrupted database. Inspect the original files in the data folder.",
                        ),
                    ),
                }
            });
        }
        StorageFailureAction::Exit => {
            exit::allow_immediate_exit(&app);
            app.exit(1);
        }
    }
}

/// Reports a failed native storage action with the incident number and log-directory entry.
fn report_storage_action_failure(
    app: &AppHandle,
    data_dir: Option<&Path>,
    phase: LocalizedText,
    summary: LocalizedText,
) {
    let id = diagnostics::failure(stage::STORAGE, summary.zh);
    show_issue_with_data_dir(
        app,
        data_dir,
        TITLE_STARTUP_FAILURE,
        &FailureNotice {
            stage: stage::STORAGE,
            phase,
            summary,
        },
        id,
        IssueSeverity::Fatal,
    );
}

/// Shows a native prompt with the incident number and an available system log directory.
pub(in crate::lifecycle) fn show_issue(
    app: &AppHandle,
    title: LocalizedText,
    notice: &FailureNotice,
    id: Uuid,
    severity: IssueSeverity,
) {
    show_issue_with_data_dir(app, None, title, notice, id, severity);
}

/// Shows a native prompt resolving persisted language from `data_dir` when settings are not yet managed.
fn show_issue_with_data_dir(
    app: &AppHandle,
    data_dir: Option<&Path>,
    title: LocalizedText,
    notice: &FailureNotice,
    id: Uuid,
    severity: IssueSeverity,
) {
    let fatal = matches!(severity, IssueSeverity::Fatal);
    if suppress_native_dialogs(app) {
        diagnostics::failure(notice.stage, notice.summary.zh);
        if fatal {
            exit::allow_immediate_exit(app);
            app.exit(1);
        }
        return;
    }
    let english = resolve_native_english(app, data_dir);
    let labels = native_dialog_labels(english);
    let (directory, logs_unwritable) = app
        .try_state::<DesktopHost>()
        .and_then(|host| {
            host.local_logs()
                .map(|logs| (logs.directory.clone(), logs.log_failure_id.is_some()))
        })
        .unwrap_or((None, false));
    let message = format_issue_message(
        notice,
        id,
        fatal,
        logs_unwritable,
        directory.as_deref(),
        english,
    );
    let dismiss = if fatal {
        labels.exit
    } else {
        labels.continue_action
    };
    let buttons = if directory.is_some() {
        MessageDialogButtons::OkCancelCustom(labels.open_log_dir.into(), dismiss.into())
    } else {
        MessageDialogButtons::OkCustom(dismiss.into())
    };
    let kind = if fatal {
        MessageDialogKind::Error
    } else {
        MessageDialogKind::Warning
    };
    let host = app.clone();
    app.dialog()
        .message(message)
        .title(title.get(english))
        .kind(kind)
        .buttons(buttons)
        .show(move |open| {
            if open && let Some(path) = directory {
                let _ = host
                    .opener()
                    .open_path(path.to_string_lossy(), None::<&str>);
            }
            if fatal {
                exit::allow_immediate_exit(&host);
                host.exit(1);
            }
        });
}

/// Presents a non-destructive native exit confirmation dialog bound to `prompt_id` when the WebView cannot confirm in time.
pub(in crate::lifecycle) fn show_native_exit_confirmation(
    app: &AppHandle,
    prompt_id: u64,
    active_turns: usize,
    pending_interactions: usize,
    other_background_jobs: usize,
) {
    let english = resolve_native_english(app, None);
    let (title, body, quit_label, stay_label) = if english {
        let detail = if other_background_jobs > 0 {
            format!(
                "{active_turns} active task(s), {pending_interactions} pending request(s), {other_background_jobs} background task(s)"
            )
        } else {
            format!("{active_turns} active task(s), {pending_interactions} pending request(s)")
        };
        (
            "Quit Pamu?",
            format!("Active work is still running ({detail}). Quit anyway?"),
            "Quit Anyway",
            "Stay",
        )
    } else {
        let detail = if other_background_jobs > 0 {
            format!(
                "{active_turns} 个运行中的任务，{pending_interactions} 个待处理请求，{other_background_jobs} 个后台任务"
            )
        } else {
            format!("{active_turns} 个运行中的任务，{pending_interactions} 个待处理请求")
        };
        (
            "确定退出 Pamu？",
            format!("仍有任务正在进行中（{detail}）。仍要退出吗？"),
            "仍要退出",
            "留在此处",
        )
    };
    let host = app.clone();
    app.dialog()
        .message(body)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit_label.into(),
            stay_label.into(),
        ))
        .show(move |quit_anyway| {
            if quit_anyway {
                if host
                    .state::<DesktopHost>()
                    .exit
                    .try_confirm_prompt(prompt_id)
                {
                    exit::execute_shutdown_confirmed(host);
                }
            } else {
                host.state::<DesktopHost>()
                    .exit
                    .cancel_prompt_for(prompt_id);
            }
        });
}

/// Presents a non-destructive bilingual prompt when the main WebView has not completed startup handshake.
#[cfg(not(debug_assertions))]
pub(in crate::lifecycle) fn show_ui_ready_timeout_dialog(
    app: &AppHandle,
    page_load_finished: bool,
) {
    let english = resolve_native_english(app, None);
    let (title, body, reload_label, wait_label) = if english {
        (
            "Pamu Is Taking Longer to Load",
            if page_load_finished {
                "The page finished loading, but the interface has not reported ready yet. Would you like to reload the window or keep waiting?"
            } else {
                "The interface is still loading. Would you like to reload the window or keep waiting?"
            },
            "Reload Window",
            "Keep Waiting",
        )
    } else {
        (
            "Pamu 启动加载较慢",
            if page_load_finished {
                "页面已加载完成，但界面尚未完成就绪确认。要重新加载窗口还是继续等待？"
            } else {
                "界面仍在加载中。要重新加载窗口还是继续等待？"
            },
            "重新加载",
            "继续等待",
        )
    };
    let host = app.clone();
    app.dialog()
        .message(body)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            reload_label.into(),
            wait_label.into(),
        ))
        .show(move |reload| {
            if reload {
                if let Some(webview) = host.get_webview_window(MAIN_WINDOW) {
                    host.state::<DesktopHost>()
                        .startup
                        .set_page_load_finished(false);
                    let _ = webview.reload();
                }
                crate::lifecycle::startup::arm_ui_ready_timeout(&host);
            } else {
                diagnostics::info(stage::UI, "首屏就绪等待超时后用户选择继续等待");
            }
        });
}
