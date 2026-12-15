//! Desktop IPC contracts for consistent database snapshot export and cold restore.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::HOST_CONTRACTS_FILE;

/// Reports whether the user exported a consistent database snapshot through a native save dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DataExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    #[ts(type = "number")]
    pub bytes_written: u64,
}

/// Identifies the selected snapshot for validation and cold replacement.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DatabaseRestoreRequest {
    pub snapshot_path: String,
}

/// Reports the completed cold replacement and its retained safety copies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DatabaseRestoreResult {
    pub restored: bool,
    pub restarting: bool,
    pub pre_restore_backup: Option<String>,
    pub quarantined_original: Option<String>,
}

/// Reports the outcome of resetting `<data_dir>/secrets.enc` and clearing dangling `sec_*` refs in `settings.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct CredentialsVaultResetResult {
    pub removed_vault_file: bool,
    pub cleared_secret_refs: usize,
}
