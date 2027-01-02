//! Tauri IPC handlers for consistent database snapshot export, cold restore, and local-history reset.

use std::path::{Path, PathBuf};

use pamu_agent_runtime::{
    CommandFailureCode, CredentialsVaultResetResult, DataExportResult, DatabaseRestoreRequest,
    DatabaseRestoreResult, LocalStorageInfo, SettingsExportResult, SettingsImportPreview,
    SettingsImportPreviewRequest, SettingsImportRequest, SettingsImportResult, StorageError,
    diagnostics::{self, stage},
    format_utc_compact_timestamp, prepare_database_restore,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::{
    commands::{
        HostCommandError, HostResult, MainWindow,
        entry::{await_dialog_selection, run_blocking_command},
    },
    host::DesktopHost,
    host_store::{
        data_reset::{reset_credentials_vault_with_hook, reset_local_data},
        settings::resolve_is_english,
        settings_transfer::{
            commit_settings_import, export_settings_to_path, preview_settings_import,
        },
        transaction::run_serialized_host_mutation,
    },
    lifecycle::{
        exit::{self, DataActionGuard},
        startup::DATABASE_FILE_NAME,
        window::to_tauri_theme,
    },
};

use super::dialogs::{file_path_to_string, pick_save_file_path};

/// Computes the combined on-disk byte size of `agent.sqlite3` and its WAL/SHM sidecars in O(1).
pub(crate) fn compute_database_bytes(data_dir: &Path) -> u64 {
    let mut total = 0u64;
    for suffix in ["", "-wal", "-shm"] {
        let file_name = format!("{DATABASE_FILE_NAME}{suffix}");
        let size = std::fs::metadata(data_dir.join(file_name))
            .map(|meta| meta.len())
            .unwrap_or(0);
        total = total.saturating_add(size);
    }
    total
}

/// Returns the O(1) read-only local database size and data-directory path summary.
#[tauri::command]
pub async fn shell_get_storage_info(main: MainWindow) -> HostResult<LocalStorageInfo> {
    let data_dir = resolve_data_dir(main.app_handle())?;
    let database_path = data_dir.join(DATABASE_FILE_NAME);
    let stats_dir = data_dir.clone();
    let database_bytes = run_blocking_command(
        CommandFailureCode::IoError,
        stage::STORAGE,
        "无法读取本地数据库体积",
        move || Ok(compute_database_bytes(&stats_dir)),
    )
    .await?;
    Ok(LocalStorageInfo {
        data_dir: data_dir.to_string_lossy().into_owned(),
        database_path: database_path.to_string_lossy().into_owned(),
        database_bytes,
    })
}

/// Opens Pamu's host-owned local data directory in the system file manager.
#[tauri::command]
pub async fn shell_open_data_dir(main: MainWindow) -> HostResult<()> {
    let data_dir = resolve_data_dir(main.app_handle())?;
    let app = main.app_handle().clone();
    run_blocking_command(
        CommandFailureCode::HostOpenFailed,
        stage::STORAGE,
        "无法打开本地数据目录",
        move || {
            app.opener()
                .open_path(data_dir.to_string_lossy(), None::<&str>)
                .map_err(|_| {
                    HostCommandError::host(
                        CommandFailureCode::HostOpenFailed,
                        stage::STORAGE,
                        "无法打开本地数据目录",
                    )
                })
        },
    )
    .await
}

/// Ensures `settings.json` exists atomically on disk and opens it in the system default editor.
#[tauri::command]
pub async fn shell_open_settings_file(main: MainWindow) -> HostResult<()> {
    let app = main.app_handle();
    let settings = app
        .state::<DesktopHost>()
        .require_services()?
        .settings
        .clone();
    let settings_path = run_blocking_command(
        CommandFailureCode::SettingsIoError,
        stage::STORAGE,
        "无法初始化设置文件",
        move || {
            settings
                .ensure_persisted_file()
                .map_err(|err| HostCommandError::host(err.code(), stage::STORAGE, err.summary()))
        },
    )
    .await?;
    app.opener()
        .open_path(settings_path.to_string_lossy(), None::<&str>)
        .map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::HostOpenFailed,
                stage::STORAGE,
                "无法打开设置文件",
            )
        })
}

/// Prompts for a native Save path and exports a secret-redacted portable `settings.json` file.
#[tauri::command]
pub async fn shell_export_settings(main: MainWindow) -> HostResult<SettingsExportResult> {
    let app = main.app_handle();
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let suggested_name = format!(
        "pamu-settings-{}.json",
        format_utc_compact_timestamp(now_secs)
    );
    let target_path = pick_save_file_path(
        &main,
        &suggested_name,
        "JSON Settings",
        &["json"],
        stage::STORAGE,
        "无法读取设置导出保存路径",
    )
    .await?;

    let Some(target_path) = target_path else {
        return Ok(SettingsExportResult {
            saved: false,
            file_path: None,
            bytes_written: 0,
            redacted_secret_refs: 0,
        });
    };

    let _action = claim_data_action(app)?;
    let settings = app
        .state::<DesktopHost>()
        .require_services()?
        .settings
        .clone();
    let result = run_blocking_command(
        CommandFailureCode::SettingsIoError,
        stage::STORAGE,
        "导出便携设置任务异常中止",
        move || {
            export_settings_to_path(&settings, &target_path)
                .map_err(|err| HostCommandError::host(err.code(), stage::STORAGE, err.summary()))
        },
    )
    .await?;

    diagnostics::info(stage::STORAGE, "已导出脱敏便携设置文件");
    Ok(result)
}

/// Opens a native single-file picker filtered for JSON settings files (`.json`).
#[tauri::command]
pub async fn shell_pick_settings_import(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .add_filter("JSON Settings", &["json"])
        .add_filter("All Files", &["*"])
        .pick_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::STORAGE, "无法读取设置文件选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Validates a candidate settings JSON file read-only and returns a structured import preview.
#[tauri::command]
pub async fn shell_preview_settings_import(
    main: MainWindow,
    request: SettingsImportPreviewRequest,
) -> HostResult<SettingsImportPreview> {
    let app = main.app_handle();
    let settings = app
        .state::<DesktopHost>()
        .require_services()?
        .settings
        .clone();
    let file_path = PathBuf::from(request.file_path);
    let mode = request.mode;
    run_blocking_command(
        CommandFailureCode::InvalidSettings,
        stage::STORAGE,
        "预览设置导入任务异常中止",
        move || {
            preview_settings_import(&settings, &file_path, mode)
                .map_err(|err| HostCommandError::host(err.code(), stage::STORAGE, err.summary()))
        },
    )
    .await
}

/// Backs up `settings.json`, commits validated imported settings atomically, and refreshes live host state.
#[tauri::command]
pub async fn shell_import_settings(
    main: MainWindow,
    request: SettingsImportRequest,
) -> HostResult<SettingsImportResult> {
    let app = main.app_handle();
    let _action = claim_data_action(app)?;
    let host = app.state::<DesktopHost>();
    let services = host.require_services()?;
    let previous = services.settings.current();
    let settings = services.settings.clone();
    let secrets = services.secrets.clone();
    let file_path = PathBuf::from(request.file_path);
    let mode = request.mode;

    let outcome = run_serialized_host_mutation(
        &services.settings,
        CommandFailureCode::SettingsIoError,
        stage::STORAGE,
        "导入便携设置任务异常中止",
        move || {
            commit_settings_import(&settings, &secrets, &file_path, mode)
                .map_err(|err| HostCommandError::host(err.code(), stage::STORAGE, err.summary()))
        },
    )
    .await?;

    let updated = outcome.updated;
    let _ = main.window().set_theme(to_tauri_theme(updated.theme));
    let _ = main
        .webview()
        .set_zoom(f64::from(updated.ui_zoom_percent) / 100.0);
    if previous.close_to_tray != updated.close_to_tray {
        if updated.close_to_tray {
            crate::lifecycle::tray::ensure_system_tray_async(app.clone()).await;
        } else {
            crate::lifecycle::tray::remove_system_tray(app);
        }
    }
    let language_changed = previous.language != updated.language;
    if language_changed {
        let english = resolve_is_english(updated.language);
        crate::lifecycle::tray::refresh_tray_menu_language(app, english);
    }
    if language_changed || previous.shortcut_overrides != updated.shortcut_overrides {
        crate::lifecycle::window::refresh_macos_menu(app, host.is_shortcut_recording());
    }
    outcome.effects.apply(services).await;
    if updated.auto_download_updates
        && !previous.auto_download_updates
        && let Some(updater) = host.updater()
    {
        updater.maybe_trigger_auto_download();
    }
    if updated.auto_archive_enabled
        && (!previous.auto_archive_enabled
            || previous.auto_archive_after_days != updated.auto_archive_after_days)
    {
        services.auto_archive.trigger_scan();
    }
    Ok(outcome.result)
}

/// Prompts for a native Save path and exports a verified atomic `.sqlite3` snapshot of `agent.sqlite3`.
#[tauri::command]
pub async fn shell_export_database_snapshot(main: MainWindow) -> HostResult<DataExportResult> {
    let app = main.app_handle();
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

    // Claim mutual exclusion only after the native Save dialog returns so an open OS dialog never blocks quit or updates.
    let _action = claim_data_action(app)?;

    let runtime = app
        .state::<DesktopHost>()
        .require_services()?
        .runtime
        .clone();
    let bytes_written = runtime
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

/// Opens a native single-file picker filtered for SQLite snapshot files (`.sqlite3` / `.db`).
#[tauri::command]
pub async fn shell_pick_database_snapshot(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .add_filter("SQLite Database", &["sqlite3", "db"])
        .add_filter("All Files", &["*"])
        .pick_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::STORAGE, "无法读取快照文件选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Prepares one frozen snapshot, runs the exit barrier, cold-replaces the database, and restarts.
#[tauri::command]
pub async fn shell_restore_database_snapshot(
    main: MainWindow,
    request: DatabaseRestoreRequest,
) -> HostResult<DatabaseRestoreResult> {
    let app = main.app_handle();
    let _action = claim_data_action(app)?;
    let data_dir = resolve_data_dir(app)?;
    let source_path = PathBuf::from(request.snapshot_path);
    let prepare_db = data_dir.join(DATABASE_FILE_NAME);
    let prepared = run_blocking_command(
        CommandFailureCode::InvalidBackup,
        stage::STORAGE,
        "快照准备任务异常中止",
        move || prepare_database_restore(&prepare_db, &source_path).map_err(map_storage_error),
    )
    .await?;

    settle_and_release_live_runtime(app, &data_dir).await?;

    let outcome = run_blocking_command(
        CommandFailureCode::IoError,
        stage::STORAGE,
        "数据库冷替换任务异常中止",
        move || prepared.commit().map_err(map_storage_error),
    )
    .await
    .map_err(|err| report_cold_data_failure(app, &data_dir, err))?;

    diagnostics::info(stage::STORAGE, "已完成数据库快照冷替换，正在重启 Pamu");
    exit::schedule_host_transition(app, false);
    Ok(DatabaseRestoreResult {
        restored: true,
        pre_restore_backup: outcome.pre_restore_backup.map(|path| {
            path.file_name()
                .expect("a safety snapshot has a filename")
                .to_string_lossy()
                .into_owned()
        }),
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
    let _action = claim_data_action(app)?;
    let data_dir = resolve_data_dir(app)?;
    settle_and_release_live_runtime(app, &data_dir).await?;

    let owned_dir = data_dir.clone();
    run_blocking_command(
        CommandFailureCode::IoError,
        stage::STORAGE,
        "本地数据重置任务异常中止",
        move || {
            reset_local_data(&owned_dir).map_err(|error| map_storage_error(StorageError::Io(error)))
        },
    )
    .await
    .map_err(|err| report_cold_data_failure(app, &data_dir, err))?;

    diagnostics::info(stage::STORAGE, "已重置本地历史数据，正在重启 Pamu");
    exit::schedule_host_transition(app, false);
    Ok(())
}

/// Removes `secrets.enc`, clears stale keyring entries, and strips dangling `sec_*` refs in `settings.json`
/// so users can recover cleanly from a missing master key or corrupt credential vault without losing history.
#[tauri::command]
pub async fn shell_reset_credentials_vault(
    main: MainWindow,
) -> HostResult<CredentialsVaultResetResult> {
    let app = main.app_handle();
    let _action = claim_data_action(app)?;
    let host = app.state::<DesktopHost>();
    let services = host.require_services()?;
    let (settings, secrets, mcp_host) = (
        services.settings.clone(),
        services.secrets.clone(),
        services.mcp_host.clone(),
    );

    let outcome = run_serialized_host_mutation(
        &services.settings,
        CommandFailureCode::IoError,
        stage::STORAGE,
        "本地凭据库重置任务异常中止",
        move || {
            reset_credentials_vault_with_hook(&settings, &secrets, mcp_host.as_ref())
                .map_err(|err| HostCommandError::host(err.code(), stage::STORAGE, err.summary()))
        },
    )
    .await?;

    outcome.effects.apply(services).await;
    host.startup.clear_vault_error();
    diagnostics::info(stage::STORAGE, "已重置本地凭据库并清理悬空凭据引用");
    Ok(outcome.result)
}

/// Admits one export, restore, or reset action before opening any native dialog.
fn claim_data_action(app: &AppHandle) -> HostResult<DataActionGuard> {
    app.state::<DesktopHost>()
        .exit
        .try_begin_data_action()
        .ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::DataActionInProgress,
                stage::STORAGE,
                "正在退出或执行导出、恢复、重置，请稍后重试",
            )
        })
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

/// Settles live runtime resources through the Exit Barrier and releases SQLite OS file handles.
async fn settle_and_release_live_runtime(app: &AppHandle, data_dir: &Path) -> HostResult<()> {
    let runtime = {
        let host = app.state::<DesktopHost>();
        let runtime = host.require_services()?.runtime.clone();
        if !host.exit.begin_shutdown() {
            return Err(HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::EXIT,
                "退出或恢复流程正在进行中，请稍候",
            ));
        }
        runtime
    };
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
        error.envelope().code,
        error.summary(),
        error.error_id(),
    );
    error
}

/// Maps a `StorageError` to a structured `HostCommandError` preserving granular failure codes.
fn map_storage_error(error: StorageError) -> HostCommandError {
    HostCommandError::host(error.code(), stage::STORAGE, error.summary())
}
