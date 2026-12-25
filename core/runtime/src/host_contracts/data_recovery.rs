//! Desktop IPC contracts for consistent database snapshot export and cold restore.

use serde::{Deserialize, Serialize};

/// Reports whether the user exported a consistent database snapshot through a native save dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DataExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    pub bytes_written: u64,
}

/// Identifies the selected snapshot for validation and cold replacement.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseRestoreRequest {
    pub snapshot_path: String,
}

/// Reports the completed cold replacement and its retained safety copies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseRestoreResult {
    pub restored: bool,
    pub restarting: bool,
    pub pre_restore_backup: Option<String>,
    pub quarantined_original: Option<String>,
}

/// Reports the outcome of resetting `<data_dir>/secrets.enc` and clearing dangling `sec_*` refs in `settings.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CredentialsVaultResetResult {
    pub removed_vault_file: bool,
    pub cleared_secret_refs: usize,
}

/// Read-only local database size and data-directory summary for Settings -> Backup & Reset.
/// Computed in O(1) from `agent.sqlite3` (including WAL/SHM sidecars) without recursive scanning.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalStorageInfo {
    pub data_dir: String,
    pub database_path: String,
    pub database_bytes: u64,
}
