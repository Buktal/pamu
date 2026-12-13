//! Native failure dialogs, controlled data-directory actions, and startup storage classification.
//! Failure handling remains independent of WebView creation and runtime startup assembly.

use std::path::{Path, PathBuf};

use pamu_agent_runtime::{
    RuntimeError, StorageError, StorageFailureKind,
    diagnostics::{self, stage},
    quarantine_database_files,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use super::{exit, local_logs::LocalLogs};
use crate::host_store::settings::SettingsError;

const OPEN_DATA_DIRECTORY: &str = "打开数据目录并退出";
const REBUILD_DATABASE: &str = "隔离数据库并重启";
const EXIT_ACTION: &str = "退出";

/// Describes the native action selected after a startup storage failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StorageFailureAction {
    OpenDirectory,
    Rebuild,
    Exit,
}

/// Keeps database failures distinct from host settings and filesystem failures.
#[derive(Debug)]
pub(super) enum StartupStorageFailure {
    Database {
        kind: StorageFailureKind,
        summary: String,
    },
    Host {
        summary: String,
    },
}

impl StartupStorageFailure {
    /// Returns the controlled failure text displayed by the native host.
    fn summary(&self) -> &str {
        match self {
            Self::Database { summary, .. } | Self::Host { summary } => summary,
        }
    }

    /// Returns whether the failed database may be quarantined before a fresh restart.
    fn supports_rebuild(&self) -> bool {
        matches!(
            self,
            Self::Database {
                kind: StorageFailureKind::CorruptDatabase | StorageFailureKind::DatabaseLocked,
                ..
            }
        )
    }
}

/// Decodes one native dialog result without permitting destructive higher-version actions.
pub(super) fn storage_failure_action(
    failure: &StartupStorageFailure,
    result: MessageDialogResult,
) -> StorageFailureAction {
    match result {
        MessageDialogResult::Ok | MessageDialogResult::Yes => StorageFailureAction::OpenDirectory,
        MessageDialogResult::Custom(label) if label == OPEN_DATA_DIRECTORY => {
            StorageFailureAction::OpenDirectory
        }
        MessageDialogResult::No if failure.supports_rebuild() => StorageFailureAction::Rebuild,
        MessageDialogResult::Custom(label)
            if label == REBUILD_DATABASE && failure.supports_rebuild() =>
        {
            StorageFailureAction::Rebuild
        }
        _ => StorageFailureAction::Exit,
    }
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

/// Shows a cold data-operation failure with its existing incident number and then exits the host.
pub(crate) fn show_cold_data_failure(app: &AppHandle, data_dir: &Path, summary: &str, id: Uuid) {
    if let Some(window) = app.get_webview_window(super::MAIN_WINDOW) {
        let _ = window.hide();
    }
    let message = diagnostics::numbered_message(
        format_args!(
            "{summary}\n\n数据操作未完成，Pamu 将退出。请检查原始文件后重新启动。\n\n用户数据目录：\n{}",
            data_dir.display(),
        ),
        id,
    );
    let host = app.clone();
    let directory = data_dir.to_path_buf();
    app.dialog()
        .message(message)
        .title("Pamu 数据操作失败")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            OPEN_DATA_DIRECTORY.into(),
            EXIT_ACTION.into(),
        ))
        .show(move |open| {
            if open && open_data_directory(&host, &directory).is_err() {
                diagnostics::failure(stage::STORAGE, "无法打开 Pamu 用户数据目录");
            }
            exit::schedule_host_transition(&host, true);
        });
}

/// Shows storage failure actions before any main WebView or runtime state is installed.
pub(super) fn handle_storage_open_failure(
    app: &AppHandle,
    database_path: PathBuf,
    failure: StartupStorageFailure,
) {
    let id = diagnostics::failure(stage::STORAGE, "无法打开 Pamu 用户数据");
    let data_dir = database_path
        .parent()
        .expect("the database path has a parent");
    let mut message = diagnostics::numbered_message(
        format_args!(
            "{}\n\n用户数据目录：\n{}",
            failure.summary(),
            data_dir.display()
        ),
        id,
    );
    if let Some(log_dir) = &app.state::<LocalLogs>().directory {
        message.push_str(&format!("\n\n日志目录：\n{}", log_dir.display()));
    }
    let buttons = if failure.supports_rebuild() {
        MessageDialogButtons::YesNoCancelCustom(
            OPEN_DATA_DIRECTORY.into(),
            REBUILD_DATABASE.into(),
            EXIT_ACTION.into(),
        )
    } else {
        MessageDialogButtons::OkCancelCustom(OPEN_DATA_DIRECTORY.into(), EXIT_ACTION.into())
    };
    let host = app.clone();
    app.dialog()
        .message(message)
        .title("Pamu 用户数据打开失败")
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
                    "打开用户数据目录",
                    "无法打开 Pamu 用户数据目录",
                );
                return;
            }
            exit::allow_immediate_exit(&app);
            app.exit(1);
        }
        StorageFailureAction::Rebuild => {
            let coordinator = app.state::<exit::ExitCoordinator>();
            let shutdown = coordinator.shutdown_token();
            let host = app.clone();
            coordinator.track_background_task(async move {
                let result = tokio::select! {
                    _ = shutdown.cancelled() => return,
                    result = tokio::task::spawn_blocking(move || {
                        quarantine_database_files(&database_path)
                    }) => result,
                };
                match result {
                    Ok(Ok(_)) => {
                        if !host.state::<exit::ExitCoordinator>().begin_shutdown() {
                            return;
                        }
                        diagnostics::info(stage::STORAGE, "已隔离损坏数据库并准备重新启动");
                        exit::schedule_host_transition(&host, false);
                    }
                    _ => report_storage_action_failure(
                        &host,
                        "隔离数据库",
                        "无法隔离损坏数据库，请从数据目录检查原始文件",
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
fn report_storage_action_failure(app: &AppHandle, phase: &'static str, summary: &'static str) {
    let id = diagnostics::failure(stage::STORAGE, summary);
    show_issue(
        app,
        "Pamu 启动失败",
        &FailureNotice {
            stage: stage::STORAGE,
            phase,
            summary,
        },
        id,
        IssueSeverity::Fatal,
    );
}

/// Describes one host failure for diagnostics records and native prompts.
pub(super) struct FailureNotice {
    pub(super) stage: &'static str,
    pub(super) phase: &'static str,
    pub(super) summary: &'static str,
}

/// Chooses whether a native prompt ends the run or lets the session continue.
pub(super) enum IssueSeverity {
    Fatal,
    Warning,
}

/// Shows a native prompt with the incident number and an available system log directory.
pub(super) fn show_issue(
    app: &AppHandle,
    title: &str,
    notice: &FailureNotice,
    id: Uuid,
    severity: IssueSeverity,
) {
    let fatal = matches!(severity, IssueSeverity::Fatal);
    let logs = app.state::<LocalLogs>();
    let mut message = diagnostics::numbered_message(
        format_args!("阶段：{}\n{}", notice.phase, notice.summary),
        id,
    );
    if fatal && logs.log_failure_id.is_some() {
        message.push_str("\n本地日志不可写。");
    }
    let directory = logs.directory.clone();
    let dismiss = if fatal { "退出" } else { "继续" };
    let buttons = if let Some(path) = &directory {
        message.push_str(&format!("\n\n日志目录：\n{}", path.display()));
        MessageDialogButtons::OkCancelCustom("打开日志目录".into(), dismiss.into())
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
        .title(title)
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

/// Classifies host filesystem failures without offering database mutation.
pub(super) fn classify_host_io_open_failure(
    error: &std::io::Error,
    summary: &'static str,
) -> StartupStorageFailure {
    StartupStorageFailure::Host {
        summary: if StorageError::is_disk_full_io(error) {
            "磁盘空间不足，无法初始化 Pamu 数据目录".into()
        } else {
            summary.into()
        },
    }
}

/// Classifies settings failures without offering database mutation.
pub(super) fn classify_settings_open_failure(error: &SettingsError) -> StartupStorageFailure {
    StartupStorageFailure::Host {
        summary: error.summary().into(),
    }
}

/// Preserves database failure classifications returned by the runtime storage boundary.
pub(super) fn classify_runtime_open_failure(error: RuntimeError) -> StartupStorageFailure {
    match error {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            StartupStorageFailure::Database {
                kind: failure.kind,
                summary: failure.summary,
            }
        }
        RuntimeError::Storage(StorageError::CorruptDatabase) => StartupStorageFailure::Database {
            kind: StorageFailureKind::CorruptDatabase,
            summary: StorageError::CorruptDatabase.summary().into(),
        },
        RuntimeError::Storage(StorageError::UnsupportedDatabaseVersion) => {
            StartupStorageFailure::Database {
                kind: StorageFailureKind::HigherSchemaVersion,
                summary: StorageError::UnsupportedDatabaseVersion.summary().into(),
            }
        }
        error => StartupStorageFailure::Host {
            summary: error.summary().into(),
        },
    }
}
