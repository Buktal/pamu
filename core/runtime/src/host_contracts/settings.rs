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

/// Default WebView UI zoom percentage (100% = 1.0x).
pub const DEFAULT_UI_ZOOM_PERCENT: u16 = 100;

/// Minimum allowed WebView UI zoom percentage (80% = 0.8x).
pub const MIN_UI_ZOOM_PERCENT: u16 = 80;

/// Maximum allowed WebView UI zoom percentage (150% = 1.5x).
pub const MAX_UI_ZOOM_PERCENT: u16 = 150;

/// Default UI typography base size in CSS pixels (`--ui-font-size`).
pub const DEFAULT_UI_FONT_SIZE: u16 = 14;

/// Minimum allowed UI typography base size in CSS pixels.
pub const MIN_UI_FONT_SIZE: u16 = 12;

/// Maximum allowed UI typography base size in CSS pixels.
pub const MAX_UI_FONT_SIZE: u16 = 20;

/// Default code/diff typography size in CSS pixels (`--code-font-size`).
pub const DEFAULT_CODE_FONT_SIZE: u16 = 13;

/// Minimum allowed code/diff typography size in CSS pixels.
pub const MIN_CODE_FONT_SIZE: u16 = 12;

/// Maximum allowed code/diff typography size in CSS pixels.
pub const MAX_CODE_FONT_SIZE: u16 = 20;

/// Maximum number of globally disabled user-level skill names persisted in `settings.json`.
pub const MAX_DISABLED_USER_SKILLS: usize = 256;

/// Maximum character length for a persisted external editor identifier or custom command path.
pub const MAX_EXTERNAL_EDITOR_CHARS: usize = 512;

/// Returns the default UI zoom percentage for `serde(default)` deserialization.
const fn default_ui_zoom_percent() -> u16 {
    DEFAULT_UI_ZOOM_PERCENT
}

/// Returns the default UI font size in CSS pixels for `serde(default)` deserialization.
const fn default_ui_font_size() -> u16 {
    DEFAULT_UI_FONT_SIZE
}

/// Returns the default code font size in CSS pixels for `serde(default)` deserialization.
const fn default_code_font_size() -> u16 {
    DEFAULT_CODE_FONT_SIZE
}

/// Outbound network proxy policy persisted in `settings.json` and mirrored to `@pamu/contracts`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum OutboundProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

/// Configured outbound network proxy settings applied to shared HTTP clients and spawned CLI processes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct OutboundProxySettings {
    #[serde(default)]
    pub mode: OutboundProxyMode,
    #[serde(default)]
    pub custom_url: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
}

impl From<OutboundProxySettings> for pamu_adapter_support::http::OutboundProxyConfig {
    /// Converts persisted desktop proxy settings into the shared HTTP pool configuration.
    fn from(value: OutboundProxySettings) -> Self {
        Self {
            mode: match value.mode {
                OutboundProxyMode::System => pamu_adapter_support::http::OutboundProxyMode::System,
                OutboundProxyMode::Direct => pamu_adapter_support::http::OutboundProxyMode::Direct,
                OutboundProxyMode::Custom => pamu_adapter_support::http::OutboundProxyMode::Custom,
            },
            custom_url: value.custom_url,
            no_proxy: value.no_proxy,
        }
    }
}

impl OutboundProxySettings {
    /// Normalizes blank optional fields to `None` and validates proxy URL/scheme invariants.
    pub fn normalize_and_validate(self) -> Result<Self, String> {
        let normalized = Self {
            mode: self.mode,
            custom_url: self
                .custom_url
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            no_proxy: self
                .no_proxy
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
        };
        let config: pamu_adapter_support::http::OutboundProxyConfig = normalized.clone().into();
        config.validate()?;
        Ok(normalized)
    }
}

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
    pub terminal_shell: Option<String>,
    pub auto_check_updates: bool,
    pub worktrees_directory: Option<String>,
    pub previous_worktrees_directories: Vec<String>,
    pub external_mcp_servers: BTreeMap<String, ExternalMcpServerConfig>,
    #[serde(default)]
    pub close_to_tray: bool,
    #[serde(default = "default_ui_zoom_percent")]
    pub ui_zoom_percent: u16,
    #[serde(default = "default_ui_font_size")]
    pub ui_font_size: u16,
    #[serde(default = "default_code_font_size")]
    pub code_font_size: u16,
    #[serde(default)]
    pub preferred_external_editor: Option<String>,
    #[serde(default)]
    pub outbound_proxy: OutboundProxySettings,
    #[serde(default)]
    pub disabled_user_skills: Vec<String>,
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
            auto_check_updates: true,
            worktrees_directory: None,
            previous_worktrees_directories: Vec::new(),
            external_mcp_servers: BTreeMap::new(),
            close_to_tray: false,
            ui_zoom_percent: DEFAULT_UI_ZOOM_PERCENT,
            ui_font_size: DEFAULT_UI_FONT_SIZE,
            code_font_size: DEFAULT_CODE_FONT_SIZE,
            preferred_external_editor: None,
            outbound_proxy: OutboundProxySettings::default(),
            disabled_user_skills: Vec::new(),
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
    #[serde(default)]
    #[ts(optional)]
    pub close_to_tray: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub ui_zoom_percent: Option<u16>,
    #[serde(default)]
    #[ts(optional)]
    pub ui_font_size: Option<u16>,
    #[serde(default)]
    #[ts(optional)]
    pub code_font_size: Option<u16>,
    #[serde(default, with = "double_option")]
    #[ts(optional, type = "string | null")]
    pub preferred_external_editor: Option<Option<String>>,
    #[serde(default)]
    #[ts(optional)]
    pub outbound_proxy: Option<OutboundProxySettings>,
    #[serde(default)]
    #[ts(optional)]
    pub disabled_user_skills: Option<Vec<String>>,
}
