//! Persisted desktop shell settings and partial update patch contracts (schema v5).
//! Shared between the Tauri host settings store and the desktop frontend via `@pamu/contracts`.

use std::collections::BTreeMap;

use pamu_provider_api::{
    ExternalMcpServerConfig, PermissionMode, ProviderInstanceConfig, default_builtin_instances,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{HOST_CONTRACTS_FILE, double_option};

/// Current settings schema version supported by this desktop build.
pub const CURRENT_SETTINGS_VERSION: u32 = 5;

/// User-selected theme mode restored before the main window's first paint.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

/// User-selected interface locale restored when the desktop shell boots.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum LanguagePreference {
    #[default]
    System,
    ZhCn,
    EnUs,
}

/// Persisted geometry and maximized flag for the primary desktop window.
/// Both width and height must remain positive to be accepted as valid settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

/// Returns the backward-compatible default for `autoCheckUpdates` in settings schema v4.
pub fn default_auto_check_updates() -> bool {
    true
}

/// Versioned desktop shell preferences stored in `settings.json` (schema v5).
/// Never stores plaintext secrets; sensitive instance and external MCP fields carry only opaque `sec_*` references.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DesktopSettings {
    pub version: u32,
    pub theme: ThemePreference,
    pub language: LanguagePreference,
    pub window: Option<WindowState>,
    pub provider_instances: BTreeMap<String, ProviderInstanceConfig>,
    pub default_provider_instance_id: Option<String>,
    pub onboarding_dismissed: bool,
    #[serde(default)]
    pub terminal_shell: Option<String>,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub worktrees_directory: Option<String>,
    #[serde(default)]
    pub previous_worktrees_directories: Vec<String>,
    #[serde(default)]
    pub external_mcp_servers: BTreeMap<String, ExternalMcpServerConfig>,
}

impl Default for DesktopSettings {
    /// Returns the baseline settings used on first launch or after quarantine, auto-seeding built-in instances.
    fn default() -> Self {
        Self {
            version: CURRENT_SETTINGS_VERSION,
            theme: ThemePreference::System,
            language: LanguagePreference::System,
            window: None,
            provider_instances: default_builtin_instances(),
            default_provider_instance_id: None,
            onboarding_dismissed: false,
            terminal_shell: None,
            auto_check_updates: default_auto_check_updates(),
            worktrees_directory: None,
            previous_worktrees_directories: Vec::new(),
            external_mcp_servers: BTreeMap::new(),
        }
    }
}

/// Resolved managed worktree root directory summary surfaced in Settings -> General.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ManagedWorktreeRootsInfo {
    pub default_directory: String,
    pub configured_directory: Option<String>,
    pub effective_directory: String,
    pub previous_directories: Vec<String>,
}

/// Single-provider executable path update sent from the UI to persist or reset a CLI override.
/// Passing `None` or a blank string removes the custom override and returns to PATH auto-detection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ProviderPathPatch {
    pub provider: String,
    pub executable_path: Option<String>,
}

/// Per-provider last successful turn defaults updated only after a turn submits cleanly.
/// Supports both explicit JSON `null` (`Some(None)`) and legacy `clear*` booleans to reset seeds back to default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ProviderDefaultsPatch {
    pub provider: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub last_permission_mode: Option<PermissionMode>,
    #[serde(default, with = "double_option")]
    #[ts(optional, type = "string | null")]
    pub last_model_id: Option<Option<String>>,
    #[serde(default, with = "double_option")]
    #[ts(optional, type = "string | null")]
    pub last_reasoning_effort: Option<Option<String>>,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub clear_model_id: bool,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub clear_reasoning_effort: bool,
}

/// Partial update sent by the UI when the user changes preferences or provider CLI overrides.
/// Only desktop shell fields are accepted; window geometry is tracked exclusively by the host.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DesktopSettingsPatch {
    #[serde(default)]
    #[ts(optional)]
    pub theme: Option<ThemePreference>,
    #[serde(default)]
    #[ts(optional)]
    pub language: Option<LanguagePreference>,
    #[serde(default)]
    #[ts(optional)]
    pub provider_path: Option<ProviderPathPatch>,
    #[serde(default)]
    #[ts(optional)]
    pub provider_defaults: Option<ProviderDefaultsPatch>,
    #[serde(default)]
    #[ts(optional)]
    pub default_provider_instance_id: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub onboarding_dismissed: Option<bool>,
    #[serde(default, with = "double_option")]
    #[ts(optional, type = "string | null")]
    pub terminal_shell: Option<Option<String>>,
    #[serde(default)]
    #[ts(optional)]
    pub auto_check_updates: Option<bool>,
    #[serde(default, with = "double_option")]
    #[ts(optional, type = "string | null")]
    pub worktrees_directory: Option<Option<String>>,
}
