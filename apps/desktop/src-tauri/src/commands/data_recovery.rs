//! Tauri IPC handlers for local storage analysis,
//! SQLite snapshot backup/export/cold-replace restore, and owned-data cleanup.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, DataExportResult, DatabaseBackupEntry, DatabaseBackupReason,
    DatabaseRestoreRequest, DatabaseRestoreResult, LocalStorageOverview,
    PreUninstallCleanupRequest, PreUninstallCleanupResult, QuickCleanupResult, QuickCleanupTarget,
    StorageError, SystemDiskSpaceProbe, default_worktrees_directory, delete_managed_backup,
    diagnostics::{self, stage},
    format_utc_compact_timestamp,
    model::RuntimeExitSummary,
    prepare_database_restore, resolve_managed_backup_path,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

use super::{
    HostCommandError, HostResult, MainWindow,
    dialogs::{file_path_to_string, pick_save_file_path},
};
use crate::{
    host_store::{
        data_recovery::{
            collect_local_storage_overview, run_pre_uninstall_cleanup, run_quick_cleanup,
        },
        data_reset::reset_local_data,
        settings::SettingsStore,
    },
    lifecycle::{
        exit::{self, ExitCoordinator},
        local_logs::LocalLogs,
        startup::DATABASE_FILE_NAME,
    },
    providers::installer::InstallerManager,
};

/// Returns a live snapshot of all active exit-barrier work for pre-restore and pre-uninstall confirmation dialogs.
#[tauri::command]
pub async fn shell_get_pending_exit_summary(main: MainWindow) -> HostResult<RuntimeExitSummary> {
    let app = main.app_handle();
    let mut runtime_summary = match app.try_state::<AgentRuntime>() {
        Some(runtime) => runtime.exit_summary().await,
        None => RuntimeExitSummary::default(),
    };
    let active_installers = app
        .try_state::<InstallerManager>()
        .map(|installer| installer.active_exit_summaries())
        .unwrap_or_default();
    runtime_summary.active_installer_tasks = active_installers;
    Ok(runtime_summary)
}

/// Opens Pamu's OS user data directory in the native file manager.
#[tauri::command]
pub fn shell_open_user_data_directory(main: MainWindow) -> HostResult<()> {
    let data_dir = resolve_data_dir(main.app_handle())?;
    crate::lifecycle::open_data_directory(main.app_handle(), &data_dir).map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STORAGE,
            "无法打开 Pamu 用户数据目录",
        )
    })
}

/// Summarizes Pamu's six fixed local storage buckets, available disk space, and managed snapshots.
#[tauri::command]
pub async fn shell_get_local_storage_overview(
    main: MainWindow,
) -> HostResult<LocalStorageOverview> {
    let app = main.app_handle();
    let data_dir = resolve_data_dir(app)?;
    let log_dir = app.state::<LocalLogs>().directory.clone();
    let worktrees_dir = resolve_worktrees_dir(app, &data_dir);
    tokio::task::spawn_blocking(move || {
        collect_local_storage_overview(
            &data_dir,
            log_dir.as_deref(),
            &worktrees_dir,
            &SystemDiskSpaceProbe,
        )
    })
    .await
    .map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STORAGE,
            "无法读取本地存储概览",
        )
    })
}

/// Creates a verified manual binary snapshot of `agent.sqlite3` inside `<data_dir>/backups/`.
#[tauri::command]
pub async fn shell_create_database_backup(main: MainWindow) -> HostResult<DatabaseBackupEntry> {
    let app = main.app_handle();
    let Some(runtime) = app.try_state::<AgentRuntime>() else {
        return Err(HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STORAGE,
            "会话数据库当前不可用，无法创建备份",
        ));
    };
    runtime
        .create_database_backup(DatabaseBackupReason::Manual)
        .await
        .map_err(HostCommandError::from)
}

/// Prompts for a native Save path and exports a verified atomic `.sqlite3` snapshot of `agent.sqlite3`.
#[tauri::command]
pub async fn shell_export_database_snapshot(main: MainWindow) -> HostResult<DataExportResult> {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let suggested_name = format!(
        "pamu-backup-{}.sqlite3",
        format_utc_compact_timestamp(now_secs)
    );
    let target_path = pick_save_file_path(
        &main,
        &suggested_name,
        "SQLite Database",
        &["sqlite3", "db"],
        stage::STORAGE,
        "无法读取数据库快照保存路径",
    )
    .await?;

    let Some(target_path) = target_path else {
        return Ok(DataExportResult {
            saved: false,
            file_path: None,
            bytes_written: 0,
        });
    };

    let app = main.app_handle();
    let bytes_written = app
        .state::<AgentRuntime>()
        .export_database_snapshot(&target_path)
        .await
        .map_err(HostCommandError::from)?;

    diagnostics::info(stage::STORAGE, "已导出 SQLite 一致性快照");
    Ok(DataExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written,
    })
}

/// Deletes one managed backup snapshot by filename inside `<data_dir>/backups/`.
#[tauri::command]
pub async fn shell_delete_database_backup(main: MainWindow, filename: String) -> HostResult<u64> {
    let data_dir = resolve_data_dir(main.app_handle())?;
    tokio::task::spawn_blocking(move || delete_managed_backup(&data_dir, &filename))
        .await
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::IoError,
                stage::STORAGE,
                "删除备份任务异常中止",
            )
        })?
        .map_err(map_storage_error)
}

/// Executes one whitelisted safe cleanup target (`Cache`, `OldLogs`, or `OldBackups`).
#[tauri::command]
pub async fn shell_run_quick_cleanup(
    main: MainWindow,
    target: QuickCleanupTarget,
) -> HostResult<QuickCleanupResult> {
    let app = main.app_handle();
    let data_dir = resolve_data_dir(app)?;
    let log_dir = app.state::<LocalLogs>().directory.clone();
    let active_log_file = log_dir.as_ref().map(|dir| dir.join("pamu.log"));
    tokio::task::spawn_blocking(move || {
        run_quick_cleanup(
            &data_dir,
            log_dir.as_deref(),
            active_log_file.as_deref(),
            target,
        )
    })
    .await
    .map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "快捷清理任务异常中止",
        )
    })?
    .map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "执行快捷清理失败",
        )
    })
}

/// Opens a native single-file picker filtered for SQLite snapshot files (`.sqlite3` / `.db`).
#[tauri::command]
pub async fn shell_pick_database_snapshot(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.webview_window())
        .add_filter("SQLite Database", &["sqlite3", "db"])
        .add_filter("All Files", &["*"])
        .pick_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::DialogFailed,
            stage::STORAGE,
            "无法读取快照文件选择结果",
        )
    })?;
    Ok(selection.and_then(file_path_to_string))
}

/// Prepares one frozen snapshot, runs the exit barrier, cold-replaces the database, and restarts.
#[tauri::command]
pub async fn shell_restore_database_snapshot(
    main: MainWindow,
    request: DatabaseRestoreRequest,
) -> HostResult<DatabaseRestoreResult> {
    let app = main.app_handle();
    let _action = app
        .state::<ExitCoordinator>()
        .try_begin_data_action()
        .ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::CommandConflict,
                stage::STORAGE,
                "已有退出、恢复或重置操作正在进行，请稍候",
            )
        })?;
    let data_dir = resolve_data_dir(app)?;
    let source_path = resolve_restore_source(&data_dir, &request)?;
    let prepare_db = data_dir.join(DATABASE_FILE_NAME);
    let prepared =
        tokio::task::spawn_blocking(move || prepare_database_restore(&prepare_db, &source_path))
            .await
            .map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::InvalidBackup,
                    stage::STORAGE,
                    "快照准备任务异常中止",
                )
            })?
            .map_err(map_storage_error)?;

    settle_and_release_live_runtime(app, &data_dir).await?;

    let outcome = tokio::task::spawn_blocking(move || prepared.commit())
        .await
        .map_err(|_| {
            report_cold_data_failure(
                app,
                &data_dir,
                HostCommandError::host(
                    CommandFailureCode::IoError,
                    stage::STORAGE,
                    "数据库冷替换任务异常中止",
                ),
            )
        })?
        .map_err(|err| report_cold_data_failure(app, &data_dir, map_storage_error(err)))?;

    diagnostics::info(stage::STORAGE, "已完成数据库快照冷替换，正在重启 Pamu");
    exit::schedule_host_transition(app, false);
    Ok(DatabaseRestoreResult {
        restored: true,
        pre_restore_backup: outcome.pre_restore_backup.map(|entry| entry.filename),
        quarantined_original: outcome
            .quarantined_original
            .map(|p| p.to_string_lossy().into_owned()),
        restarting: true,
    })
}

/// Runs the exit barrier, releases SQLite handles, clears owned history, and restarts the host.
#[tauri::command]
pub async fn shell_reset_local_data(main: MainWindow) -> HostResult<()> {
    let app = main.app_handle();
    let _action = app
        .state::<ExitCoordinator>()
        .try_begin_data_action()
        .ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::CommandConflict,
                stage::STORAGE,
                "已有退出、恢复或重置操作正在进行，请稍候",
            )
        })?;
    let data_dir = resolve_data_dir(app)?;
    settle_and_release_live_runtime(app, &data_dir).await?;

    let owned_dir = data_dir.clone();
    tokio::task::spawn_blocking(move || reset_local_data(&owned_dir))
        .await
        .map_err(|_| {
            report_cold_data_failure(
                app,
                &data_dir,
                HostCommandError::host(
                    CommandFailureCode::IoError,
                    stage::STORAGE,
                    "本地数据重置任务异常中止",
                ),
            )
        })?
        .map_err(|error| {
            report_cold_data_failure(app, &data_dir, map_storage_error(StorageError::Io(error)))
        })?;

    diagnostics::info(stage::STORAGE, "已重置本地历史数据，正在重启 Pamu");
    exit::schedule_host_transition(app, false);
    Ok(())
}

/// Runs the Exit Barrier, releases storage locks, deletes user-selected Pamu-owned local data,
/// and exits (for uninstall) or restarts (for clean reset). Never touches Managed Worktrees or user workspaces.
#[tauri::command]
pub async fn shell_run_pre_uninstall_cleanup(
    main: MainWindow,
    request: PreUninstallCleanupRequest,
) -> HostResult<PreUninstallCleanupResult> {
    let app = main.app_handle();
    let data_dir = resolve_data_dir(app)?;
    let log_dir = app.state::<LocalLogs>().directory.clone();
    let worktrees_dir = resolve_worktrees_dir(app, &data_dir);

    settle_and_release_live_runtime(app, &data_dir).await?;

    let req_clone = request.clone();
    let result = tokio::task::spawn_blocking(move || {
        run_pre_uninstall_cleanup(&data_dir, log_dir.as_deref(), &worktrees_dir, &req_clone)
    })
    .await
    .map_err(|_| {
        exit::allow_immediate_exit(app);
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "本地数据清理任务异常中止",
        )
    })?
    .map_err(|_| {
        exit::allow_immediate_exit(app);
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "清理本地数据时发生文件系统错误",
        )
    })?;

    diagnostics::info(stage::STORAGE, "已完成受控本地数据清理");
    exit::schedule_host_transition(app, request.exit_after_cleanup);
    Ok(result)
}

/// Resolves Pamu's OS user data directory.
fn resolve_data_dir(app: &AppHandle) -> HostResult<PathBuf> {
    app.path().app_data_dir().map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "无法确定 Pamu 用户数据目录",
        )
    })
}

/// Resolves the active Managed Worktrees directory from `SettingsStore` or default `<data_dir>/worktrees`.
fn resolve_worktrees_dir(app: &AppHandle, data_dir: &Path) -> PathBuf {
    app.try_state::<Arc<SettingsStore>>()
        .map(|store| PathBuf::from(store.managed_worktree_roots_info().effective_directory))
        .unwrap_or_else(|| default_worktrees_directory(data_dir))
}

/// Resolves the snapshot file path from either a managed backup filename or an explicit external path.
fn resolve_restore_source(
    data_dir: &Path,
    request: &DatabaseRestoreRequest,
) -> HostResult<PathBuf> {
    if let Some(filename) = request
        .backup_filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return resolve_managed_backup_path(data_dir, filename).map_err(map_storage_error);
    }
    if let Some(custom) = request
        .custom_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(PathBuf::from(custom));
    }
    Err(HostCommandError::host(
        CommandFailureCode::InvalidBackup,
        stage::STORAGE,
        "请先选择一个有效的数据库快照文件",
    ))
}

/// Settles live runtime resources through the Exit Barrier and releases SQLite OS file handles.
async fn settle_and_release_live_runtime(app: &AppHandle, data_dir: &Path) -> HostResult<()> {
    let runtime = app.state::<AgentRuntime>();
    let coordinator = app.state::<ExitCoordinator>();
    if !coordinator.begin_shutdown() {
        return Err(HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::EXIT,
            "退出或恢复流程正在进行中，请稍候",
        ));
    }
    exit::settle_host_resources_bounded(app, exit::EXIT_TOTAL_BUDGET).await;
    runtime.release_storage_handles().await.map_err(|_| {
        report_cold_data_failure(
            app,
            data_dir,
            HostCommandError::host(
                CommandFailureCode::IoError,
                stage::STORAGE,
                "无法释放数据库文件句柄",
            ),
        )
    })
}

/// Presents the existing failure incident natively once the live runtime has stopped.
fn report_cold_data_failure(
    app: &AppHandle,
    data_dir: &Path,
    error: HostCommandError,
) -> HostCommandError {
    crate::lifecycle::show_cold_data_failure(
        app,
        data_dir,
        &error.envelope().message,
        error.error_id(),
    );
    error
}

/// Maps a `StorageError` to a structured `HostCommandError` preserving controlled messages.
fn map_storage_error(error: StorageError) -> HostCommandError {
    match &error {
        StorageError::InvalidBackup(detail) => HostCommandError::host_with_message(
            CommandFailureCode::InvalidBackup,
            stage::STORAGE,
            error.summary(),
            detail.clone(),
        ),
        _ => HostCommandError::host(error.code(), stage::STORAGE, error.summary()),
    }
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        shell_get_pending_exit_summary,
        shell_open_user_data_directory,
        shell_get_local_storage_overview,
        shell_create_database_backup,
        shell_export_database_snapshot,
        shell_delete_database_backup,
        shell_run_quick_cleanup,
        shell_pick_database_snapshot,
        shell_restore_database_snapshot,
        shell_reset_local_data,
        shell_run_pre_uninstall_cleanup,
    ]
);
