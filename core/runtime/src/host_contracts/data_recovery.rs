//! Desktop host IPC DTOs for Startup Recovery Mode, database snapshot management,
//! local storage breakdown, whitelisted quick cleanup, and cross-platform pre-uninstall cleanup.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::HOST_CONTRACTS_FILE;
use crate::storage::{DatabaseBackupEntry, StorageOpenFailure};

/// Read-only payload exposed to the main window when startup storage initialization fails.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct StartupRecoveryState {
    pub error_id: String,
    pub data_dir: String,
    pub failure: StorageOpenFailure,
    pub backups: Vec<DatabaseBackupEntry>,
}

/// Fixed Pamu-owned local directory buckets summarized in Settings -> Data & Backup.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum StorageDirectoryCategory {
    Database,
    Backups,
    Logs,
    Cache,
    SettingsAndSecrets,
    ManagedWorktrees,
}

/// Disk footprint summary for one Pamu-owned fixed local directory or file group.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct StorageBucketSummary {
    pub category: StorageDirectoryCategory,
    pub path: String,
    #[ts(type = "number")]
    pub bytes: u64,
    #[ts(type = "number")]
    pub file_count: u64,
    pub cleanable: bool,
}

/// Combined local storage breakdown and managed backup inventory shown in Settings -> Data & Backup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct LocalStorageOverview {
    pub data_dir: String,
    #[ts(type = "number | null")]
    pub available_disk_bytes: Option<u64>,
    pub buckets: Vec<StorageBucketSummary>,
    pub backups: Vec<DatabaseBackupEntry>,
}

/// Whitelisted non-core local data bucket eligible for one-click safe cleanup.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum QuickCleanupTarget {
    Cache,
    OldLogs,
    OldBackups,
}

/// Outcome returned after executing one whitelisted quick cleanup operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct QuickCleanupResult {
    #[ts(type = "number")]
    pub freed_bytes: u64,
    #[ts(type = "number")]
    pub removed_items: u64,
}

/// Outcome returned after exporting a consistent `.sqlite3` database snapshot via native save dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DataExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    #[ts(type = "number")]
    pub bytes_written: u64,
}

/// Request specifying whether to restore from a managed backup filename or pick an external `.sqlite3` file.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DatabaseRestoreRequest {
    #[serde(default)]
    pub backup_filename: Option<String>,
    #[serde(default)]
    pub custom_path: Option<String>,
}

/// Outcome returned after cold-replacing `agent.sqlite3` from a validated snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DatabaseRestoreResult {
    pub restored: bool,
    pub restarting: bool,
    pub pre_restore_backup: Option<String>,
    pub quarantined_original: Option<String>,
}

/// Outcome returned after quarantining a damaged database and starting fresh in Startup Recovery Mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct QuarantineFreshStartResult {
    pub quarantined_original: Option<String>,
    pub restarting: bool,
}

/// Explicit bucket selection for cross-platform in-app reset or pre-uninstall Pamu data cleanup.
/// Never touches user workspaces, Managed Worktrees, or external CLI binaries/credentials.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct PreUninstallCleanupRequest {
    pub delete_database_and_backups: bool,
    pub delete_cache_and_logs: bool,
    pub delete_settings_and_secrets: bool,
    pub exit_after_cleanup: bool,
}

/// Outcome returned after executing a guarded in-app reset or pre-uninstall cleanup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct PreUninstallCleanupResult {
    pub cleaned: bool,
    #[ts(type = "number")]
    pub freed_bytes: u64,
    pub exiting: bool,
    pub preserved_worktrees_path: Option<String>,
}
