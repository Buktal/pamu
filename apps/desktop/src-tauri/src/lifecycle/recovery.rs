//! Startup Recovery Mode state holder, storage failure classification, and recovery WebView launcher.
//! Keeps startup recovery concerns isolated from normal workspace boot in `startup.rs`.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, DiskSpaceProbe, RuntimeError, StartupRecoveryState, StorageError,
    StorageFailureKind, StorageOpenFailure, SystemDiskSpaceProbe,
    diagnostics::{self, stage},
    list_managed_backups,
};
use tauri::{AppHandle, Manager};

use super::{
    startup::{FailureNotice, arm_ui_ready_timeout, fail_startup},
    window::{
        MAIN_WINDOW, attach_window_state_listener, available_monitor_rects, build_main_window,
        resolve_window_placement,
    },
};
use crate::host_store::settings::{DesktopSettings, SettingsError};

/// Holds the active Startup Recovery Mode state when storage fails to open during boot.
#[derive(Default)]
pub struct StartupRecoverySlot(Mutex<Option<StartupRecoveryState>>);

impl StartupRecoverySlot {
    /// Records the active startup recovery context before opening the recovery WebView.
    pub fn set(&self, state: StartupRecoveryState) {
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(state);
    }

    /// Returns a cloned snapshot of the active startup recovery context, if any.
    pub fn get(&self) -> Option<StartupRecoveryState> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

/// Enters Startup Recovery Mode without mounting `AgentRuntime` so the user can inspect errors,
/// export offline diagnostics, clear cache/logs, or restore from a verified snapshot.
pub(super) fn enter_startup_recovery(
    app: &AppHandle,
    data_dir: PathBuf,
    failure: StorageOpenFailure,
) {
    let error_id = diagnostics::failure(stage::STORAGE, "用户数据打开失败，已进入启动排障模式");
    let backups = list_managed_backups(&data_dir);
    app.state::<StartupRecoverySlot>()
        .set(StartupRecoveryState {
            error_id: error_id.to_string(),
            data_dir: data_dir.to_string_lossy().into_owned(),
            failure,
            backups,
        });

    let initial = DesktopSettings::default();
    let monitors = available_monitor_rects(app);
    let placement = resolve_window_placement(None, &monitors);
    #[cfg(target_os = "macos")]
    super::window::install_macos_menu(app);

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == MAIN_WINDOW);
    let window = config.and_then(|config| build_main_window(app, config, &initial, placement));
    let Some(window) = window else {
        fail_startup(
            app,
            FailureNotice {
                stage: stage::WINDOW,
                phase: "启动排障窗口",
                summary: "无法创建 Pamu 启动排障窗口",
            },
        );
        return;
    };
    attach_window_state_listener(&window);
    diagnostics::info(stage::WINDOW, "已创建启动排障窗口");
    arm_ui_ready_timeout(app);
}

/// Classifies a host filesystem error during startup into `DiskFull` or `DatabaseLocked`.
pub(super) fn classify_host_io_open_failure(
    err: &std::io::Error,
    data_dir: &Path,
    summary: &'static str,
) -> StorageOpenFailure {
    let is_disk_full = StorageError::is_disk_full_io(err);
    StorageOpenFailure {
        kind: if is_disk_full {
            StorageFailureKind::DiskFull
        } else {
            StorageFailureKind::DatabaseLocked
        },
        summary: if is_disk_full {
            "磁盘空间不足，无法初始化 Pamu 数据目录".into()
        } else {
            summary.into()
        },
        required_bytes: None,
        available_bytes: SystemDiskSpaceProbe.available_bytes(data_dir),
        pre_migration_backup: None,
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    }
}

/// Classifies a `SettingsError` during startup into `StorageOpenFailure`.
pub(super) fn classify_settings_open_failure(
    error: &SettingsError,
    data_dir: &Path,
) -> StorageOpenFailure {
    let kind = match error {
        SettingsError::UnsupportedVersion => StorageFailureKind::HigherSchemaVersion,
        _ => StorageFailureKind::DatabaseLocked,
    };
    StorageOpenFailure {
        kind,
        summary: error.summary().into(),
        required_bytes: None,
        available_bytes: SystemDiskSpaceProbe.available_bytes(data_dir),
        pre_migration_backup: None,
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    }
}

/// Extracts a structured `StorageOpenFailure` from a `RuntimeError` returned by `RuntimeServices::open`.
pub(super) fn classify_runtime_open_failure(
    error: RuntimeError,
    data_dir: &Path,
) -> StorageOpenFailure {
    if let RuntimeError::Storage(StorageError::OpenFailed(failure)) = error {
        return *failure;
    }
    let kind = match &error {
        RuntimeError::Storage(err) if err.is_disk_full() => StorageFailureKind::DiskFull,
        RuntimeError::Storage(StorageError::CorruptDatabase) => StorageFailureKind::CorruptDatabase,
        RuntimeError::Storage(StorageError::UnsupportedDatabaseVersion) => {
            StorageFailureKind::HigherSchemaVersion
        }
        _ => StorageFailureKind::DatabaseLocked,
    };
    StorageOpenFailure {
        kind,
        summary: error.summary().into(),
        required_bytes: None,
        available_bytes: SystemDiskSpaceProbe.available_bytes(data_dir),
        pre_migration_backup: None,
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    }
}
