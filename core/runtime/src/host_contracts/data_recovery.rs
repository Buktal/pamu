//! Desktop IPC contracts for consistent database snapshot export, cold restore,
//! and portable settings export/import.

use serde::{Deserialize, Serialize};

/// Mode selected when importing a portable `settings.json` file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SettingsImportMode {
    #[default]
    Merge,
    Replace,
}

/// Reports whether the user exported a redacted portable `settings.json` through a native save dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    pub bytes_written: u64,
    pub redacted_secret_refs: usize,
}

/// Identifies a candidate settings JSON file and import mode for read-only validation and preview.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsImportPreviewRequest {
    pub file_path: String,
    pub mode: SettingsImportMode,
}

/// Structured read-only diff and sanitization preview shown before committing a settings import.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsImportPreview {
    pub file_path: String,
    pub mode: SettingsImportMode,
    pub changed_preference_count: usize,
    pub changed_provider_count: usize,
    pub changed_external_mcp_count: usize,
    pub changed_shortcut_count: usize,
    pub changed_command_rule_scope_count: usize,
    pub skipped_keys: Vec<String>,
    pub skipped_entries: Vec<String>,
    pub stripped_secret_refs: usize,
    pub preserved_local_secret_refs: usize,
}

/// Identifies a validated settings JSON file and mode to commit atomically after backup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsImportRequest {
    pub file_path: String,
    pub mode: SettingsImportMode,
}

/// Reports the committed settings import summary and the automatic pre-import backup filename.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SettingsImportResult {
    pub imported: bool,
    pub mode: SettingsImportMode,
    pub backup_file: Option<String>,
    pub changed_preference_count: usize,
    pub changed_provider_count: usize,
    pub changed_external_mcp_count: usize,
    pub changed_shortcut_count: usize,
    pub changed_command_rule_scope_count: usize,
    pub skipped_keys: Vec<String>,
    pub skipped_entries: Vec<String>,
    pub stripped_secret_refs: usize,
    pub preserved_local_secret_refs: usize,
}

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
