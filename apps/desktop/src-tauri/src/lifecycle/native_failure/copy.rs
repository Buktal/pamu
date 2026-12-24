//! Bilingual native failure copy mapping, startup storage error classification, and
//! pure dialog-body / dialog-action decoding helpers.

use std::path::Path;

use pamu_agent_runtime::{
    CommandFailureCode, RuntimeError, StorageError, StorageFailureKind, diagnostics,
};
use tauri_plugin_dialog::MessageDialogResult;
use uuid::Uuid;

use crate::host_store::settings::SettingsError;

const OPEN_DATA_DIRECTORY: &str = "打开数据目录并退出";
const OPEN_DATA_DIRECTORY_EN: &str = "Open Data Folder & Quit";
const REBUILD_DATABASE: &str = "隔离数据库并重启";
const REBUILD_DATABASE_EN: &str = "Quarantine Database & Restart";
const EXIT_ACTION: &str = "退出";
const EXIT_ACTION_EN: &str = "Quit";

/// Bilingual static copy pair rendered by native OS failure dialogs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::lifecycle) struct LocalizedText {
    pub(in crate::lifecycle) zh: &'static str,
    pub(in crate::lifecycle) en: &'static str,
}

impl LocalizedText {
    /// Creates a new Chinese/English text pair.
    pub(in crate::lifecycle) const fn new(zh: &'static str, en: &'static str) -> Self {
        Self { zh, en }
    }

    /// Selects the localized text for `english`.
    pub(in crate::lifecycle) const fn get(self, english: bool) -> &'static str {
        if english { self.en } else { self.zh }
    }
}

pub(in crate::lifecycle) const TITLE_STARTUP_FAILURE: LocalizedText =
    LocalizedText::new("Pamu 启动失败", "Pamu Startup Failed");
pub(in crate::lifecycle) const TITLE_UI_ERROR: LocalizedText =
    LocalizedText::new("Pamu 界面错误", "Pamu UI Error");
pub(in crate::lifecycle) const TITLE_LOGS_UNAVAILABLE: LocalizedText =
    LocalizedText::new("Pamu 日志不可用", "Pamu Logs Unavailable");

/// Localized labels for native OS startup and cold-failure dialogs.
pub(super) struct NativeDialogLabels {
    pub(super) open_data_dir: &'static str,
    pub(super) rebuild_db: &'static str,
    pub(super) exit: &'static str,
    pub(super) continue_action: &'static str,
    pub(super) open_log_dir: &'static str,
    pub(super) cold_failure_title: &'static str,
    pub(super) cold_failure_note: &'static str,
    pub(super) data_dir_heading: &'static str,
    pub(super) log_dir_heading: &'static str,
    pub(super) open_failure_title: &'static str,
    pub(super) stage_prefix: &'static str,
    pub(super) logs_unwritable: &'static str,
}

/// Formats a native dialog body with a localized incident identifier line.
pub(in crate::lifecycle) fn format_native_numbered_message(
    message: impl std::fmt::Display,
    id: Uuid,
    english: bool,
) -> String {
    if english {
        format!("{message}\nError ID: {id}")
    } else {
        diagnostics::numbered_message(message, id)
    }
}

/// Returns localized button labels, titles, and headings for native OS dialogs.
pub(super) fn native_dialog_labels(english: bool) -> NativeDialogLabels {
    if english {
        NativeDialogLabels {
            open_data_dir: OPEN_DATA_DIRECTORY_EN,
            rebuild_db: REBUILD_DATABASE_EN,
            exit: EXIT_ACTION_EN,
            continue_action: "Continue",
            open_log_dir: "Open Log Folder",
            cold_failure_title: "Pamu Data Operation Failed",
            cold_failure_note: "The data operation did not finish and Pamu will exit. Inspect your original files before restarting.",
            data_dir_heading: "User data directory:",
            log_dir_heading: "Log directory:",
            open_failure_title: "Failed to Open Pamu Data",
            stage_prefix: "Stage: ",
            logs_unwritable: "\nLocal diagnostic logs are unavailable.",
        }
    } else {
        NativeDialogLabels {
            open_data_dir: OPEN_DATA_DIRECTORY,
            rebuild_db: REBUILD_DATABASE,
            exit: EXIT_ACTION,
            continue_action: "继续",
            open_log_dir: "打开日志目录",
            cold_failure_title: "Pamu 数据操作失败",
            cold_failure_note: "数据操作未完成，Pamu 将退出。请检查原始文件后重新启动。",
            data_dir_heading: "用户数据目录：",
            log_dir_heading: "日志目录：",
            open_failure_title: "Pamu 用户数据打开失败",
            stage_prefix: "阶段：",
            logs_unwritable: "\n本地日志不可写。",
        }
    }
}

/// Describes the native action selected after a startup storage failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::lifecycle) enum StorageFailureAction {
    OpenDirectory,
    Rebuild,
    Exit,
}

/// Keeps database failures distinct from host settings and filesystem failures.
#[derive(Debug)]
pub(in crate::lifecycle) enum StartupStorageFailure {
    Database {
        kind: StorageFailureKind,
        summary: String,
        summary_en: String,
    },
    Host {
        summary: String,
        summary_en: String,
    },
}

impl StartupStorageFailure {
    /// Returns the controlled failure text localized for the native host dialog.
    pub(in crate::lifecycle) fn summary_for_locale(&self, english: bool) -> &str {
        match self {
            Self::Database {
                summary,
                summary_en,
                ..
            }
            | Self::Host {
                summary,
                summary_en,
            } => {
                if english {
                    summary_en
                } else {
                    summary
                }
            }
        }
    }

    /// Returns whether the failed database may be quarantined before a fresh restart.
    /// Only `CorruptDatabase` permits quarantine/rebuild; `DatabaseLocked` never mutates files.
    pub(in crate::lifecycle) fn supports_rebuild(&self) -> bool {
        matches!(
            self,
            Self::Database {
                kind: StorageFailureKind::CorruptDatabase,
                ..
            }
        )
    }
}

/// Describes one host failure for diagnostics records and native prompts.
pub(in crate::lifecycle) struct FailureNotice {
    pub(in crate::lifecycle) stage: &'static str,
    pub(in crate::lifecycle) phase: LocalizedText,
    pub(in crate::lifecycle) summary: LocalizedText,
}

/// Chooses whether a native prompt ends the run or lets the session continue.
pub(in crate::lifecycle) enum IssueSeverity {
    Fatal,
    Warning,
}

/// Decodes one native dialog result without permitting destructive higher-version actions.
pub(in crate::lifecycle) fn storage_failure_action(
    failure: &StartupStorageFailure,
    result: MessageDialogResult,
) -> StorageFailureAction {
    match result {
        MessageDialogResult::Ok | MessageDialogResult::Yes => StorageFailureAction::OpenDirectory,
        MessageDialogResult::Custom(label)
            if label == OPEN_DATA_DIRECTORY || label == OPEN_DATA_DIRECTORY_EN =>
        {
            StorageFailureAction::OpenDirectory
        }
        MessageDialogResult::No if failure.supports_rebuild() => StorageFailureAction::Rebuild,
        MessageDialogResult::Custom(label)
            if (label == REBUILD_DATABASE || label == REBUILD_DATABASE_EN)
                && failure.supports_rebuild() =>
        {
            StorageFailureAction::Rebuild
        }
        _ => StorageFailureAction::Exit,
    }
}

/// Maps a cold data-operation failure code to a controlled English summary.
fn cold_data_failure_summary_en(code: CommandFailureCode) -> &'static str {
    match code {
        CommandFailureCode::InvalidBackup => {
            "The selected database snapshot is invalid, incompatible, or failed integrity verification."
        }
        CommandFailureCode::BackupFileUnreadable => {
            "The selected snapshot file does not exist or cannot be read."
        }
        CommandFailureCode::BackupPathNotRegularFile => {
            "The selected snapshot path is not a regular file."
        }
        CommandFailureCode::BackupFileTruncated => {
            "The selected snapshot file is empty or truncated."
        }
        CommandFailureCode::BackupFileTooLarge => {
            "The selected snapshot exceeds the 2 GiB restore limit."
        }
        CommandFailureCode::BackupInvalidMagic => {
            "The selected snapshot does not have a valid SQLite database header."
        }
        CommandFailureCode::BackupSqliteOpenFailed => {
            "Could not open the selected snapshot as a SQLite database."
        }
        CommandFailureCode::BackupIncompatibleVersion => {
            "The selected snapshot schema version does not match the current database baseline."
        }
        CommandFailureCode::BackupIntegrityCheckFailed => {
            "The selected snapshot failed SQLite integrity verification."
        }
        CommandFailureCode::BackupMissingBaselineTables => {
            "The selected snapshot is missing required baseline tables."
        }
        CommandFailureCode::SnapshotRetentionExceeded => {
            "Protected snapshots exceed the backup retention limit."
        }
        CommandFailureCode::DatabaseInUse => "Another Pamu process already has this database open.",
        CommandFailureCode::UnsupportedDataVersion => {
            "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening."
        }
        CommandFailureCode::CorruptDatabase => "The thread database is corrupted or unreadable.",
        CommandFailureCode::DiskFull => {
            "Not enough disk space to complete the local data operation."
        }
        _ => "Could not complete the local data operation.",
    }
}

/// Maps a cold data-operation failure code to a controlled Simplified Chinese summary.
fn cold_data_failure_summary_zh(code: CommandFailureCode, fallback: &str) -> &str {
    match code {
        CommandFailureCode::InvalidBackup => "数据库快照无效、版本不兼容或完整性校验失败。",
        CommandFailureCode::BackupFileUnreadable => "指定的快照文件不存在或无法读取。",
        CommandFailureCode::BackupPathNotRegularFile => "指定的路径不是有效的快照文件。",
        CommandFailureCode::BackupFileTruncated => "快照文件为空或已截断。",
        CommandFailureCode::BackupFileTooLarge => "快照文件超过 2 GiB 恢复上限。",
        CommandFailureCode::BackupInvalidMagic => {
            "快照文件头部校验失败，不是有效的 SQLite 数据库。"
        }
        CommandFailureCode::BackupSqliteOpenFailed => "无法以 SQLite 数据库打开该快照。",
        CommandFailureCode::BackupIncompatibleVersion => "快照版本与当前数据库基线不一致。",
        CommandFailureCode::BackupIntegrityCheckFailed => "快照数据库完整性校验失败。",
        CommandFailureCode::BackupMissingBaselineTables => "快照数据库缺少必需的基础表。",
        CommandFailureCode::SnapshotRetentionExceeded => {
            "受保护快照超过备份保留上限，无法创建恢复安全点。"
        }
        CommandFailureCode::DatabaseInUse => "另一个 Pamu 进程正在使用该数据库。",
        CommandFailureCode::UnsupportedDataVersion => {
            "本地数据来自更高版本的 Pamu，请升级 Pamu 后再打开。"
        }
        CommandFailureCode::CorruptDatabase => "线程数据库已损坏或无法读取。",
        CommandFailureCode::DiskFull => "磁盘可用空间不足，无法完成本地数据操作。",
        _ => fallback,
    }
}

/// Formats the localized body for a cold data-operation failure dialog.
pub(in crate::lifecycle) fn format_cold_data_failure_message(
    code: CommandFailureCode,
    summary_fallback: &str,
    data_dir: &Path,
    id: Uuid,
    english: bool,
) -> String {
    let labels = native_dialog_labels(english);
    let summary = if english {
        cold_data_failure_summary_en(code)
    } else {
        cold_data_failure_summary_zh(code, summary_fallback)
    };
    format_native_numbered_message(
        format_args!(
            "{summary}\n\n{}\n\n{}\n{}",
            labels.cold_failure_note,
            labels.data_dir_heading,
            data_dir.display(),
        ),
        id,
        english,
    )
}

/// Formats the localized body for a startup storage open-failure dialog.
pub(in crate::lifecycle) fn format_storage_open_failure_message(
    failure: &StartupStorageFailure,
    data_dir: &Path,
    log_dir: Option<&Path>,
    id: Uuid,
    english: bool,
) -> String {
    let labels = native_dialog_labels(english);
    let mut message = format_native_numbered_message(
        format_args!(
            "{}\n\n{}\n{}",
            failure.summary_for_locale(english),
            labels.data_dir_heading,
            data_dir.display()
        ),
        id,
        english,
    );
    if let Some(dir) = log_dir {
        message.push_str(&format!(
            "\n\n{}\n{}",
            labels.log_dir_heading,
            dir.display()
        ));
    }
    message
}

/// Formats the localized body for a generic native host issue dialog.
pub(in crate::lifecycle) fn format_issue_message(
    notice: &FailureNotice,
    id: Uuid,
    fatal: bool,
    logs_unwritable: bool,
    log_dir: Option<&Path>,
    english: bool,
) -> String {
    let labels = native_dialog_labels(english);
    let mut message = format_native_numbered_message(
        format_args!(
            "{}{}\n{}",
            labels.stage_prefix,
            notice.phase.get(english),
            notice.summary.get(english),
        ),
        id,
        english,
    );
    if fatal && logs_unwritable {
        message.push_str(labels.logs_unwritable);
    }
    if let Some(path) = log_dir {
        message.push_str(&format!(
            "\n\n{}\n{}",
            labels.log_dir_heading,
            path.display()
        ));
    }
    message
}

/// Classifies host filesystem failures without offering database mutation.
pub(in crate::lifecycle) fn classify_host_io_open_failure(
    error: &std::io::Error,
    summary: LocalizedText,
) -> StartupStorageFailure {
    if StorageError::is_disk_full_io(error) {
        StartupStorageFailure::Host {
            summary: "磁盘空间不足，无法初始化 Pamu 数据目录".into(),
            summary_en: "Not enough disk space to initialize the Pamu data folder.".into(),
        }
    } else {
        StartupStorageFailure::Host {
            summary: summary.zh.into(),
            summary_en: summary.en.into(),
        }
    }
}

/// Maps `SettingsError` to its controlled English native dialog summary.
fn settings_error_summary_en(error: &SettingsError) -> &'static str {
    match error {
        SettingsError::UnsupportedVersion => {
            "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening."
        }
        SettingsError::InstanceLimitReached => {
            "The maximum limit of 64 Provider instances has been reached."
        }
        SettingsError::ExternalMcpLimitReached => {
            "The maximum limit of 64 external MCP servers has been reached."
        }
        SettingsError::InvalidSettings => "Pamu settings are invalid.",
        SettingsError::InvalidWorktreeDirectory => {
            "The managed worktree root directory is invalid."
        }
        SettingsError::Io => "Could not read or write the Pamu settings file.",
    }
}

/// Classifies settings failures without offering database mutation.
pub(in crate::lifecycle) fn classify_settings_open_failure(
    error: &SettingsError,
) -> StartupStorageFailure {
    StartupStorageFailure::Host {
        summary: error.summary().into(),
        summary_en: settings_error_summary_en(error).into(),
    }
}

/// Maps `StorageFailureKind` to its controlled English native dialog summary.
fn storage_failure_kind_summary_en(kind: StorageFailureKind) -> &'static str {
    match kind {
        StorageFailureKind::HigherSchemaVersion => {
            "Local data was created by a newer version of Pamu. Please upgrade Pamu before opening."
        }
        StorageFailureKind::CorruptDatabase => "The thread database is corrupted or unreadable.",
        StorageFailureKind::DiskFull => "Not enough disk space to open the thread database.",
        StorageFailureKind::DatabaseLocked => {
            "The thread database is locked by another process or inaccessible."
        }
        StorageFailureKind::DatabaseError => "Could not open the thread database.",
    }
}

/// Maps `StorageFailureKind` to its controlled Chinese native dialog summary.
fn storage_failure_kind_summary_zh(kind: StorageFailureKind) -> &'static str {
    match kind {
        StorageFailureKind::HigherSchemaVersion => diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY,
        StorageFailureKind::CorruptDatabase => "线程数据库已损坏或无法读取。",
        StorageFailureKind::DiskFull => "磁盘空间不足，无法打开线程数据库。",
        StorageFailureKind::DatabaseLocked => "线程数据库正被其他进程占用或无读写权限。",
        StorageFailureKind::DatabaseError => "无法打开线程数据库。",
    }
}

/// Preserves database failure classifications returned by the runtime storage boundary.
pub(in crate::lifecycle) fn classify_runtime_open_failure(
    error: RuntimeError,
) -> StartupStorageFailure {
    match error {
        RuntimeError::Storage(StorageError::OpenFailed(failure)) => {
            StartupStorageFailure::Database {
                kind: failure.kind,
                summary: storage_failure_kind_summary_zh(failure.kind).into(),
                summary_en: storage_failure_kind_summary_en(failure.kind).into(),
            }
        }
        RuntimeError::Storage(StorageError::CorruptDatabase) => StartupStorageFailure::Database {
            kind: StorageFailureKind::CorruptDatabase,
            summary: storage_failure_kind_summary_zh(StorageFailureKind::CorruptDatabase).into(),
            summary_en: storage_failure_kind_summary_en(StorageFailureKind::CorruptDatabase).into(),
        },
        RuntimeError::Storage(StorageError::UnsupportedDatabaseVersion) => {
            StartupStorageFailure::Database {
                kind: StorageFailureKind::HigherSchemaVersion,
                summary: storage_failure_kind_summary_zh(StorageFailureKind::HigherSchemaVersion)
                    .into(),
                summary_en: storage_failure_kind_summary_en(
                    StorageFailureKind::HigherSchemaVersion,
                )
                .into(),
            }
        }
        _ => StartupStorageFailure::Host {
            summary: "无法打开 Pamu 运行时存储。".into(),
            summary_en: "Could not open Pamu runtime storage.".into(),
        },
    }
}
