//! Thin Tauri IPC command handlers for Startup Recovery Mode, runtime disk-full recovery,
//! local storage breakdown, SQLite snapshot backup/export/cold-replace restore, and pre-uninstall cleanup.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, DataExportResult, DatabaseBackupEntry, DatabaseBackupReason,
    DatabaseRestoreRequest, DatabaseRestoreResult, DiskSpaceProbe, LocalStorageOverview,
    MIGRATION_FREE_SPACE_MARGIN_BYTES, PreUninstallCleanupRequest, PreUninstallCleanupResult,
    QuarantineFreshStartResult, QuickCleanupResult, QuickCleanupTarget, RuntimeDiskFullStatus,
    StartupRecoveryState, StorageError, StorageFailureKind, SystemDiskSpaceProbe, check_free_space,
    database_footprint_bytes, default_worktrees_directory, delete_managed_backup,
    diagnostics::{self, stage},
    export_database_snapshot_from_path, format_utc_compact_timestamp, list_managed_backups,
    model::RuntimeExitSummary,
    quarantine_database_files, replace_database_from_snapshot, resolve_managed_backup_path,
    validate_restore_snapshot,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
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
        settings::SettingsStore,
    },
    lifecycle::{
        exit::{self, ExitCoordinator},
        local_logs::LocalLogs,
        startup::{DATABASE_FILE_NAME, StartupRecoverySlot},
    },
    providers::installer::InstallerManager,
};

const RESTART_DELAY: Duration = Duration::from_millis(120);

/// Returns the active Startup Recovery Mode payload (refreshed with current disk space & backup list),
/// or `None` when Pamu booted normally.
#[tauri::command]
pub fn shell_get_startup_recovery_state(
    main: MainWindow,
) -> HostResult<Option<StartupRecoveryState>> {
    let Some(mut state) = main.app_handle().state::<StartupRecoverySlot>().get() else {
        return Ok(None);
    };
    let data_dir = PathBuf::from(&state.data_dir);
    state.backups = list_managed_backups(&data_dir);
    state.failure.available_bytes = SystemDiskSpaceProbe.available_bytes(&data_dir);
    Ok(Some(state))
}

/// Returns a live snapshot of all active exit-barrier work for pre-restore and pre-uninstall confirmation dialogs.
#[tauri::command]
pub async fn shell_get_pending_exit_summary(main: MainWindow) -> HostResult<RuntimeExitSummary> {
    let app = main.app_handle();
    let runtime_summary = match app.try_state::<AgentRuntime>() {
        Some(runtime) => runtime.exit_summary().await,
        None => RuntimeExitSummary::default(),
    };
    let active_installers = app
        .try_state::<InstallerManager>()
        .map(|installer| installer.active_exit_summaries())
        .unwrap_or_default();
    Ok(app
        .state::<ExitCoordinator>()
        .merge_host_exit_summary(runtime_summary, active_installers))
}

/// Opens Pamu's OS user data directory in the native file manager.
#[tauri::command]
pub fn shell_open_user_data_directory(main: MainWindow) -> HostResult<()> {
    let data_dir = resolve_data_dir(main.app_handle())?;
    let target = if data_dir.exists() {
        data_dir
    } else if let Some(parent) = data_dir.parent() {
        parent.to_path_buf()
    } else {
        data_dir
    };
    main.app_handle()
        .opener()
        .open_path(target.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::STORAGE,
                "无法打开 Pamu 用户数据目录",
            )
        })
}

/// Returns the current runtime physical disk-full degradation status.
#[tauri::command]
pub fn shell_get_disk_full_status(main: MainWindow) -> HostResult<RuntimeDiskFullStatus> {
    Ok(main
        .app_handle()
        .try_state::<AgentRuntime>()
        .map(|runtime| runtime.disk_full_status())
        .unwrap_or_default())
}

/// Re-checks same-volume free space on `<data_dir>` and clears runtime disk-full degradation when safe.
#[tauri::command]
pub fn shell_retry_disk_space_check(main: MainWindow) -> HostResult<RuntimeDiskFullStatus> {
    let app = main.app_handle();
    let data_dir = resolve_data_dir(app)?;
    let available = SystemDiskSpaceProbe.available_bytes(&data_dir);
    let has_margin = available.is_none_or(|free| free >= MIGRATION_FREE_SPACE_MARGIN_BYTES);
    if has_margin {
        if let Some(runtime) = app.try_state::<AgentRuntime>() {
            return Ok(runtime.clear_disk_full_status());
        }
        return Ok(RuntimeDiskFullStatus::default());
    }
    Ok(RuntimeDiskFullStatus {
        disk_full: true,
        message: Some("磁盘可用空间仍然不足，请继续清理空间后重试".into()),
        required_bytes: Some(MIGRATION_FREE_SPACE_MARGIN_BYTES),
        available_bytes: available,
        detected_at_ms: Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64,
        ),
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
        .map_err(|err| HostCommandError::from_runtime_app(app, err))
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
    let bytes_written = if let Some(runtime) = app.try_state::<AgentRuntime>() {
        runtime
            .export_database_snapshot(&target_path)
            .await
            .map_err(|err| HostCommandError::from_runtime_app(app, err))?
    } else {
        let db_path = resolve_data_dir(app)?.join(DATABASE_FILE_NAME);
        let export_target = target_path.clone();
        tokio::task::spawn_blocking(move || {
            export_database_snapshot_from_path(&db_path, &export_target)
        })
        .await
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::IoError,
                stage::STORAGE,
                "数据库快照导出任务异常中止",
            )
        })?
        .map_err(map_storage_error)?
    };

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

/// Quarantines a corrupt or failed-migration database in Startup Recovery Mode and restarts fresh.
/// Strictly refuses `HigherSchemaVersion` so newer-version data is never mutated.
#[tauri::command]
pub async fn shell_recovery_quarantine_and_fresh_start(
    main: MainWindow,
) -> HostResult<QuarantineFreshStartResult> {
    let app = main.app_handle();
    let Some(state) = app.state::<StartupRecoverySlot>().get() else {
        return Err(HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STORAGE,
            "仅可在启动排障模式下执行数据库隔离重建",
        ));
    };
    if state.failure.kind == StorageFailureKind::HigherSchemaVersion {
        return Err(HostCommandError::host(
            CommandFailureCode::UnsupportedDataVersion,
            stage::STORAGE,
            "当前数据库来自更高版本 Pamu，请先升级 Pamu，禁止隔离或覆盖",
        ));
    }
    if app.try_state::<AgentRuntime>().is_some() {
        return Err(HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STORAGE,
            "运行时处于活跃状态，无法隔离重建数据库",
        ));
    }

    let db_path = PathBuf::from(&state.data_dir).join(DATABASE_FILE_NAME);
    let quarantined = tokio::task::spawn_blocking(move || quarantine_database_files(&db_path))
        .await
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::IoError,
                stage::STORAGE,
                "隔离损坏数据库任务异常中止",
            )
        })?
        .map_err(map_storage_error)?;

    diagnostics::info(stage::STORAGE, "已隔离损坏数据库并准备重新启动");
    schedule_host_transition(app, false);
    Ok(QuarantineFreshStartResult {
        quarantined_original: quarantined.map(|p| p.to_string_lossy().into_owned()),
        restarting: true,
    })
}

/// Validates a snapshot, runs the Exit Barrier when live, cold-replaces `agent.sqlite3`, and restarts.
#[tauri::command]
pub async fn shell_restore_database_snapshot(
    main: MainWindow,
    request: DatabaseRestoreRequest,
) -> HostResult<DatabaseRestoreResult> {
    let app = main.app_handle();
    if let Some(recovery) = app.state::<StartupRecoverySlot>().get()
        && recovery.failure.kind == StorageFailureKind::HigherSchemaVersion
    {
        return Err(HostCommandError::host(
            CommandFailureCode::UnsupportedDataVersion,
            stage::STORAGE,
            "当前数据库来自更高版本 Pamu，请先升级 Pamu，禁止恢复覆盖",
        ));
    }

    let data_dir = resolve_data_dir(app)?;
    let source_path = resolve_restore_source(&data_dir, &request)?;
    let validate_path = source_path.clone();
    let validated = tokio::task::spawn_blocking(move || validate_restore_snapshot(&validate_path))
        .await
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::InvalidBackup,
                stage::STORAGE,
                "备份校验任务异常中止",
            )
        })?
        .map_err(map_storage_error)?;

    // Pre-check disk space BEFORE shutting down a live runtime so disk-full fails non-destructively.
    let db_footprint = database_footprint_bytes(&data_dir.join(DATABASE_FILE_NAME));
    let required = db_footprint
        .saturating_add(validated.size_bytes)
        .saturating_add(MIGRATION_FREE_SPACE_MARGIN_BYTES);
    check_free_space(&data_dir, required, &SystemDiskSpaceProbe).map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::DiskFull,
            stage::STORAGE,
            "磁盘空间不足，无法在恢复前安全备份并替换数据库",
        )
    })?;

    settle_and_release_live_runtime(app).await?;

    let replace_db = data_dir.join(DATABASE_FILE_NAME);
    let replace_src = source_path.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        replace_database_from_snapshot(&replace_db, &replace_src, &SystemDiskSpaceProbe)
    })
    .await
    .map_err(|_| {
        exit::allow_immediate_exit(app);
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "数据库冷替换任务异常中止",
        )
    })?
    .map_err(|err| {
        // Release shutdown guard so the user is never trapped if post-settlement I/O fails.
        exit::allow_immediate_exit(app);
        map_storage_error(err)
    })?;

    diagnostics::info(stage::STORAGE, "已完成数据库快照冷替换，正在重启 Pamu");
    schedule_host_transition(app, false);
    Ok(DatabaseRestoreResult {
        restored: true,
        pre_restore_backup: outcome.pre_restore_backup.map(|entry| entry.filename),
        quarantined_original: outcome
            .quarantined_original
            .map(|p| p.to_string_lossy().into_owned()),
        restarting: true,
    })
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

    settle_and_release_live_runtime(app).await?;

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
    schedule_host_transition(app, request.exit_after_cleanup);
    Ok(result)
}

/// Releases the single-instance lock and restarts Pamu cleanly from Startup Recovery Mode.
#[tauri::command]
pub fn shell_recovery_retry_restart(main: MainWindow) -> HostResult<()> {
    schedule_host_transition(main.app_handle(), false);
    Ok(())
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
async fn settle_and_release_live_runtime(app: &AppHandle) -> HostResult<()> {
    let Some(runtime) = app.try_state::<AgentRuntime>() else {
        return Ok(());
    };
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
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "无法释放数据库文件句柄",
        )
    })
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

/// Flushes logs, releases the single-instance lock, marks ready to exit, and either exits or restarts.
fn schedule_host_transition(app: &AppHandle, exit_only: bool) {
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESTART_DELAY).await;
        log::logger().flush();
        tauri_plugin_single_instance::destroy(&host);
        exit::allow_immediate_exit(&host);
        if exit_only {
            host.exit(0);
        } else {
            host.restart();
        }
    });
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        shell_get_startup_recovery_state,
        shell_get_pending_exit_summary,
        shell_open_user_data_directory,
        shell_get_disk_full_status,
        shell_retry_disk_space_check,
        shell_get_local_storage_overview,
        shell_create_database_backup,
        shell_export_database_snapshot,
        shell_delete_database_backup,
        shell_run_quick_cleanup,
        shell_pick_database_snapshot,
        shell_recovery_quarantine_and_fresh_start,
        shell_restore_database_snapshot,
        shell_run_pre_uninstall_cleanup,
        shell_recovery_retry_restart,
    ]
);
