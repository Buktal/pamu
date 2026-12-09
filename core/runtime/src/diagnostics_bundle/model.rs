//! Data models, capacity bounds, and `ts-rs` exported contracts for the offline diagnostic bundle.
//! Defines strict whitelist archive payloads, preview/export DTOs, and controlled error summaries.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use ts_rs::TS;

use crate::{extensions::DiagnosticExternalMcpSnapshot, model::CONTRACTS_FILE};

/// Schema version embedded inside `manifest.json` and diagnostic bundle previews.
pub const DIAGNOSTIC_BUNDLE_SCHEMA_VERSION: u32 = 1;

/// Strict upper bound (10 MiB) on the final compressed `.zip` diagnostic bundle.
pub const DIAGNOSTIC_BUNDLE_MAX_BYTES: u64 = 10 * 1024 * 1024;

/// Maximum UTF-8 byte length for a single file excerpt shown in the pre-export preview dialog.
pub const DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES: usize = 32 * 1024;

/// Explicit list of sensitive local stores that are hard-excluded from every diagnostic bundle.
pub const DIAGNOSTIC_BUNDLE_EXCLUDED_STORES: &[&str] = &[
    "secrets/",
    "agent.sqlite3*",
    "workspace source code",
    "terminal scrollback",
];

/// Inclusive millisecond Unix timestamp range covered by included log events.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundleTimeRange {
    #[ts(type = "number")]
    pub start_ms: u64,
    #[ts(type = "number")]
    pub end_ms: u64,
}

/// Size metadata for one whitelisted file entry inside the diagnostic `.zip` archive.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundleFileEntry {
    pub path: String,
    #[ts(type = "number")]
    pub uncompressed_bytes: u64,
    #[ts(type = "number")]
    pub compressed_bytes: u64,
}

/// Bounded redacted text excerpt shown in the pre-export preview dialog for one archive file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundleFileExcerpt {
    pub path: String,
    pub content: String,
    pub truncated: bool,
    #[ts(type = "number")]
    pub total_bytes: u64,
}

/// Aggregated redaction counters and active privacy rules recorded in `manifest.json` and previews.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundleRedactionSummary {
    #[ts(type = "number")]
    pub secret_replacements: u64,
    #[ts(type = "number")]
    pub home_path_replacements: u64,
    #[ts(type = "number")]
    pub workspace_path_replacements: u64,
    #[ts(type = "number")]
    pub sensitive_field_replacements: u64,
    pub rules: Vec<String>,
}

/// Full pre-export preview payload surfaced to the desktop UI before the user confirms saving `.zip`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundlePreview {
    #[ts(type = "number")]
    pub schema_version: u32,
    #[ts(type = "number")]
    pub generated_at_ms: u64,
    pub app_version: String,
    pub run_id: String,
    pub suggested_file_name: String,
    #[ts(type = "number")]
    pub max_bytes: u64,
    #[ts(type = "number")]
    pub total_compressed_bytes: u64,
    #[ts(type = "number")]
    pub total_uncompressed_bytes: u64,
    pub truncated: bool,
    #[ts(type = "number")]
    pub included_events: u64,
    #[ts(type = "number")]
    pub omitted_events: u64,
    #[ts(type = "number")]
    pub included_error_warn_events: u64,
    #[ts(type = "number")]
    pub omitted_error_warn_events: u64,
    pub included_time_range: Option<DiagnosticBundleTimeRange>,
    pub files: Vec<DiagnosticBundleFileEntry>,
    pub excluded_stores: Vec<String>,
    pub redaction_summary: DiagnosticBundleRedactionSummary,
    pub excerpts: Vec<DiagnosticBundleFileExcerpt>,
}

/// Outcome returned by the host after the user confirms or cancels saving the diagnostic `.zip`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DiagnosticBundleExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    #[ts(type = "number")]
    pub bytes_written: u64,
    pub truncated: bool,
    #[ts(type = "number")]
    pub included_events: u64,
    #[ts(type = "number")]
    pub omitted_events: u64,
}

/// Sanitized desktop settings snapshot provided by the host to generate `settings.redacted.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticSettingsSnapshot {
    pub version: u32,
    pub theme: String,
    pub language: String,
    pub window_maximized: Option<bool>,
    pub default_provider_instance_id: Option<String>,
    pub onboarding_dismissed: bool,
    pub terminal_shell: Option<String>,
    pub auto_check_updates: bool,
    pub provider_instance_count: usize,
}

/// Secret-free probe readiness summary recorded for one provider instance inside `providers.redacted.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticProviderProbeSummary {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diagnostic_codes: Vec<String>,
}

impl Default for DiagnosticProviderProbeSummary {
    /// Defaults to `"not_probed"` when the instance has not yet been probed in the current session.
    fn default() -> Self {
        Self {
            status: "not_probed".to_string(),
            version: None,
            auth_state: None,
            reason: None,
            diagnostic_codes: Vec::new(),
        }
    }
}

/// Whitelisted environment variable metadata for one provider instance.
/// Sensitive variables carry only `name`, `sensitive: true`, and `configured`, never raw values or `secret_ref`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticProviderEnvSnapshot {
    pub name: String,
    pub sensitive: bool,
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

/// Whitelisted provider instance metadata provided by the host to generate `providers.redacted.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticProviderSnapshot {
    pub id: String,
    pub driver: String,
    pub display_name: String,
    pub enabled: bool,
    pub builtin_default: bool,
    pub executable_path: Option<String>,
    pub home_path: Option<String>,
    pub shadow_home_path: Option<String>,
    pub server_url: Option<String>,
    pub auth_method: Option<String>,
    pub has_api_key: bool,
    pub has_server_password: bool,
    pub launch_args: Vec<String>,
    pub custom_models: Vec<String>,
    pub environment: Vec<DiagnosticProviderEnvSnapshot>,
    #[serde(default)]
    pub probe_summary: DiagnosticProviderProbeSummary,
}

/// Host-decoupled input structure consumed by `DiagnosticBundleBuilder::build`.
/// `known_secrets` is held transiently in memory for scrubbing and never written to output.
pub struct DiagnosticBundleInput {
    pub app_version: String,
    pub run_id: String,
    pub os: String,
    pub arch: String,
    pub packaging: String,
    pub generated_at_ms: u64,
    pub home_dir: Option<PathBuf>,
    pub log_dir: Option<PathBuf>,
    pub log_failure_id: Option<String>,
    pub workspace_roots: Vec<PathBuf>,
    pub known_secrets: Vec<String>,
    pub settings: DiagnosticSettingsSnapshot,
    pub providers: Vec<DiagnosticProviderSnapshot>,
    pub external_mcp_servers: Vec<DiagnosticExternalMcpSnapshot>,
    pub max_bytes: u64,
}

/// Manifest JSON document embedded at the root of every diagnostic `.zip` as `manifest.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleManifest {
    pub schema_version: u32,
    pub generated_at_ms: u64,
    pub app_version: String,
    pub run_id: String,
    pub max_bytes: u64,
    pub total_uncompressed_bytes: u64,
    pub truncated: bool,
    pub included_events: u64,
    pub omitted_events: u64,
    pub included_error_warn_events: u64,
    pub included_info_events: u64,
    pub omitted_error_warn_events: u64,
    pub omitted_info_events: u64,
    pub included_time_range: Option<DiagnosticBundleTimeRange>,
    pub files: Vec<String>,
    pub excluded_stores: Vec<String>,
    pub redaction_summary: DiagnosticBundleRedactionSummary,
}

/// Environment summary JSON document embedded as `environment.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEnvironmentReport {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub packaging: String,
    pub log_dir_available: bool,
    pub log_dir_redacted: Option<String>,
    pub log_failure_id: Option<String>,
    pub registered_workspace_count: usize,
}

/// Result of assembling a diagnostic bundle in memory: preview DTO plus exact `.zip` bytes.
pub struct BuiltDiagnosticBundle {
    pub preview: DiagnosticBundlePreview,
    pub zip_bytes: Vec<u8>,
}

/// Controlled failure variants returned by the diagnostic bundle builder.
#[derive(Debug, Error)]
pub enum DiagnosticBundleError {
    #[error("diagnostic bundle size budget is too small to hold base metadata")]
    BudgetTooSmall,
    #[error("failed to serialize diagnostic bundle payload: {0}")]
    Serialize(#[from] serde_json::Error),
    #[error("failed to package diagnostic bundle zip archive: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("diagnostic bundle I/O failure: {0}")]
    Io(#[from] std::io::Error),
}

impl DiagnosticBundleError {
    /// Maps this diagnostic bundle failure exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> crate::host_contracts::CommandFailureCode {
        match self {
            Self::BudgetTooSmall => {
                crate::host_contracts::CommandFailureCode::DiagnosticBundleBudgetTooSmall
            }
            Self::Serialize(_) | Self::Zip(_) | Self::Io(_) => {
                crate::host_contracts::CommandFailureCode::DiagnosticBundleFailed
            }
        }
    }

    /// Returns a controlled Chinese summary safe for IPC errors and diagnostic logs.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::BudgetTooSmall => "诊断包体积上限过小，无法写入基础诊断清单",
            Self::Serialize(_) => "无法序列化诊断包内容",
            Self::Zip(_) => "无法打包诊断包 ZIP 归档",
            Self::Io(_) => "读取本地诊断日志或写入归档失败",
        }
    }
}
