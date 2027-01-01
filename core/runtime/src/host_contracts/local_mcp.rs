//! Host-independent IPC DTOs for Pamu's Local MCP Service settings, live external HTTP status,
//! Bearer token inspection/rotation, and external AI client config preview/write operations.

use pamu_provider_api::PermissionMode;
use serde::{Deserialize, Serialize};

use super::{
    double_option,
    settings::{LocalMcpHttpBindMode, LocalMcpSettings},
};

/// Supported external AI coding clients for safe single-entry Pamu MCP configuration preview & write.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum LocalMcpClientTarget {
    Antigravity,
    ClaudeCode,
    Codex,
    Cursor,
}

/// Serialization format used by an external client's MCP configuration file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum LocalMcpClientConfigFormat {
    Json,
    Toml,
}

/// Live snapshot of Pamu's Local MCP Service settings, external HTTP listener state, masked token,
/// and resolved stdio bridge command. Never carries plaintext Bearer tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpStateSnapshot {
    pub settings: LocalMcpSettings,
    pub http_running: bool,
    pub http_url: Option<String>,
    pub http_bound_port: Option<u16>,
    pub has_http_auth_token: bool,
    pub http_auth_token_masked: Option<String>,
    pub http_error: Option<String>,
    pub http_port_in_use: Option<u16>,
    pub stdio_command: String,
    pub stdio_args: Vec<String>,
}

/// Partial update patch mutating `DesktopSettings.local_mcp` via `shell_update_local_mcp_settings`.
/// Uses double-option fields so JSON distinguishes omitted keys from explicit `null` resets.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpSettingsPatch {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub http_enabled: Option<bool>,
    #[serde(default)]
    pub http_bind_mode: Option<LocalMcpHttpBindMode>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<u16>)]
    pub http_port: Option<Option<u16>>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub default_provider_instance_id: Option<Option<String>>,
    #[serde(default)]
    pub allow_model_override: Option<bool>,
    #[serde(default)]
    pub max_permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub default_use_worktree: Option<bool>,
    #[serde(default)]
    pub internal_agent_bridge_enabled: Option<bool>,
}

/// Transient plaintext + masked Bearer token returned strictly on explicit user copy requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpTokenReadResult {
    pub token: String,
    pub masked_token: String,
}

/// Read-only preview of the single Pamu entry targeting one external client config file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpClientConfigPreview {
    pub client: LocalMcpClientTarget,
    pub config_path: String,
    pub format: LocalMcpClientConfigFormat,
    pub snippet: String,
    pub already_configured: bool,
}

/// Outcome returned after atomically writing Pamu's single entry into an external client config file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpClientConfigWriteResult {
    pub client: LocalMcpClientTarget,
    pub config_path: String,
    pub backup_path: Option<String>,
    pub created: bool,
}
