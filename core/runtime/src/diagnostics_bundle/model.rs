//! Data models, capacity bounds, and `specta` exported contracts for the offline diagnostic bundle.
//! Defines strict whitelist archive payloads, streaming write summary, and controlled error summaries.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{extensions::DiagnosticExternalMcpSnapshot, host_contracts::OutboundProxyMode};

/// Schema version embedded inside `manifest.json`.
pub const DIAGNOSTIC_BUNDLE_SCHEMA_VERSION: u32 = 1;

/// Strict upper bound (10 MiB) on the final compressed `.zip` diagnostic bundle.
pub const DIAGNOSTIC_BUNDLE_MAX_BYTES: u64 = 10 * 1024 * 1024;

/// Explicit list of sensitive local stores that are hard-excluded from every diagnostic bundle.
pub const DIAGNOSTIC_BUNDLE_EXCLUDED_STORES: &[&str] = &[
    "secrets.enc",
    "agent.sqlite3*",
    "workspace source code",
    "terminal scrollback",
];

/// Inclusive millisecond Unix timestamp range covered by included log events.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleTimeRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Aggregated redaction counters and active privacy rules recorded in `manifest.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleRedactionSummary {
    pub secret_replacements: u64,
    pub home_path_replacements: u64,
    pub workspace_path_replacements: u64,
    pub sensitive_field_replacements: u64,
    pub rules: Vec<String>,
}

/// Outcome returned by the host after the user confirms or cancels saving the diagnostic `.zip`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    pub bytes_written: u64,
    pub truncated: bool,
    pub included_events: u64,
    pub omitted_events: u64,
}

/// Summary returned by streaming diagnostic bundle generation once `.zip` writing completes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiagnosticBundleWriteSummary {
    pub bytes_written: u64,
    pub truncated: bool,
    pub included_events: u64,
    pub omitted_events: u64,
}

/// Sanitized desktop settings snapshot provided by the host to generate `settings.redacted.json`.
/// Mirrors every non-sensitive `settings.json` v1 field; per-instance and external MCP details
/// are projected separately into `providers.redacted.json` and `external_mcp.redacted.json`.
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
    pub auto_download_updates: bool,
    pub auto_archive_enabled: bool,
    pub auto_archive_after_days: u16,
    pub worktrees_directory: Option<String>,
    pub previous_worktrees_directories: Vec<String>,
    pub close_to_tray: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default)]
    pub start_minimized_to_tray: bool,
    pub ui_zoom_percent: u16,
    pub ui_font_size: u16,
    pub ui_font_family: Option<String>,
    pub code_font_size: u16,
    pub code_font_family: Option<String>,
    pub code_word_wrap: bool,
    pub terminal_font_size: u16,
    pub terminal_font_family: Option<String>,
    pub preferred_external_editor: Option<String>,
    pub outbound_proxy_mode: OutboundProxyMode,
    pub outbound_proxy_custom_url: Option<String>,
    pub outbound_proxy_no_proxy: Option<String>,
    pub outbound_proxy_has_password: bool,
    #[serde(default)]
    pub outbound_proxy_custom_ca_cert_path: Option<String>,
    pub disabled_user_skills: Vec<String>,
    pub provider_instance_count: usize,
    pub external_mcp_server_count: usize,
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
    pub provider_kind: String,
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
}

/// Host-decoupled input structure consumed by `DiagnosticBundleBuilder`.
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

impl Drop for DiagnosticBundleInput {
    /// Zeroizes any remaining transient secrets held in `known_secrets` before deallocation.
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for secret in &mut self.known_secrets {
            secret.zeroize();
        }
    }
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
