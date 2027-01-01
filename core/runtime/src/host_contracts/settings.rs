//! Persisted desktop shell settings and partial update patch contracts (schema v1).
//! Shared between the Tauri host settings store and the desktop frontend via `@pamu/contracts`.

use std::collections::BTreeMap;

use pamu_provider_api::{
    ExternalMcpServerConfig, PermissionMode, ProviderInstanceConfig, default_builtin_instances,
};
use serde::{Deserialize, Serialize};

use super::double_option;

/// Current settings schema version supported by this desktop build.
pub const CURRENT_SETTINGS_VERSION: u32 = 1;

/// Default WebView UI zoom percentage (100% = 1.0x).
pub const DEFAULT_UI_ZOOM_PERCENT: u16 = 100;

/// Minimum allowed WebView UI zoom percentage (50% = 0.5x).
pub const MIN_UI_ZOOM_PERCENT: u16 = 50;

/// Maximum allowed WebView UI zoom percentage (250% = 2.5x).
pub const MAX_UI_ZOOM_PERCENT: u16 = 250;

/// Default UI typography base size in CSS pixels (`--ui-font-size`).
pub const DEFAULT_UI_FONT_SIZE: u16 = 14;

/// Minimum allowed UI typography base size in CSS pixels.
pub const MIN_UI_FONT_SIZE: u16 = 10;

/// Maximum allowed UI typography base size in CSS pixels.
pub const MAX_UI_FONT_SIZE: u16 = 36;

/// Default code/diff typography size in CSS pixels (`--code-font-size`).
pub const DEFAULT_CODE_FONT_SIZE: u16 = 13;

/// Minimum allowed code/diff typography size in CSS pixels.
pub const MIN_CODE_FONT_SIZE: u16 = 10;

/// Maximum allowed code/diff typography size in CSS pixels.
pub const MAX_CODE_FONT_SIZE: u16 = 36;

/// Maximum number of globally disabled user-level skill names persisted in `settings.json`.
pub const MAX_DISABLED_USER_SKILLS: usize = 256;

/// Maximum number of `<workspaceId>:<instanceId>` reasoning effort memories persisted in `settings.json`.
pub const MAX_WORKSPACE_REASONING_EFFORT_ENTRIES: usize = 256;

/// Maximum number of canonical repository root scopes holding persisted command rules in `settings.json`.
pub const MAX_WORKSPACE_COMMAND_RULE_SCOPES: usize = 128;

/// Maximum number of allow/deny command rules persisted per repository root scope.
pub const MAX_COMMAND_RULES_PER_WORKSPACE: usize = 128;

/// Maximum character length for a single persisted command rule pattern.
pub const MAX_COMMAND_RULE_PATTERN_CHARS: usize = 512;

/// Maximum character length for a canonical repository root key in `workspaceCommandRules`.
pub const MAX_WORKSPACE_RULE_KEY_CHARS: usize = 1024;

/// Maximum character length for a persisted external editor identifier or custom command path.
pub const MAX_EXTERNAL_EDITOR_CHARS: usize = 512;

/// Default inactivity retention period (in days) for automatic thread archiving.
pub const DEFAULT_AUTO_ARCHIVE_AFTER_DAYS: u16 = 30;

/// Supported preset retention periods (in days) surfaced in Settings -> Archive.
pub const AUTO_ARCHIVE_ALLOWED_DAYS: &[u16] = &[3, 7, 14, 30, 60, 90];

/// Initial delay (milliseconds) after window creation before the first background auto-archive scan.
pub const AUTO_ARCHIVE_STARTUP_DELAY_MS: u64 = 10_000;

/// Fixed interval (milliseconds) between periodic background auto-archive scans (5 minutes).
pub const AUTO_ARCHIVE_SCAN_INTERVAL_MS: u64 = 5 * 60 * 1000;

/// Maximum number of inactive candidate threads processed per auto-archive sweep pass.
pub const AUTO_ARCHIVE_MAX_BATCH_THREADS: usize = 256;

/// Outbound network proxy policy persisted in `settings.json` and mirrored to `@pamu/contracts`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum OutboundProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

/// Composer keyboard submission mode persisted in `settings.json` and mirrored to `@pamu/contracts`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ComposerSendKey {
    #[default]
    Enter,
    ModEnter,
}

/// User-defined keyboard shortcut chord overriding a single rebindable desktop action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutBindingOverride {
    pub key: String,
    pub requires_mod: bool,
    #[serde(default)]
    pub requires_alt: bool,
    #[serde(default)]
    pub requires_shift: bool,
}

/// Configured outbound network proxy settings applied to shared HTTP clients and spawned CLI processes.
/// Plaintext passwords are never stored here; only opaque `sec_*` vault references may be persisted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OutboundProxySettings {
    #[serde(default)]
    pub mode: OutboundProxyMode,
    #[serde(default)]
    pub custom_url: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password_secret_ref: Option<String>,
}

/// Partial update patch for outbound proxy settings accepting an optional plaintext password
/// written exclusively into `InstanceSecretStore` (`secrets.enc`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OutboundProxySettingsPatch {
    #[serde(default)]
    pub mode: OutboundProxyMode,
    #[serde(default)]
    pub custom_url: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub password: Option<Option<String>>,
}

impl From<OutboundProxySettings> for pamu_platform::http::OutboundProxyConfig {
    /// Converts persisted desktop proxy settings into the shared HTTP pool configuration.
    fn from(value: OutboundProxySettings) -> Self {
        Self {
            mode: match value.mode {
                OutboundProxyMode::System => pamu_platform::http::OutboundProxyMode::System,
                OutboundProxyMode::Direct => pamu_platform::http::OutboundProxyMode::Direct,
                OutboundProxyMode::Custom => pamu_platform::http::OutboundProxyMode::Custom,
            },
            custom_url: value.custom_url,
            no_proxy: value.no_proxy,
        }
    }
}

impl OutboundProxySettings {
    /// Returns all opaque `sec_*` references owned by this proxy configuration.
    pub fn owned_secret_refs(&self) -> Vec<String> {
        self.password_secret_ref.iter().cloned().collect()
    }

    /// Clears owned `sec_*` references and returns the count cleared.
    pub fn clear_secret_refs(&mut self) -> usize {
        usize::from(self.password_secret_ref.take().is_some())
    }

    /// Normalizes blank optional fields to `None` and validates proxy URL, username, and `secretRef`.
    pub fn normalize_and_validate(self) -> Result<Self, String> {
        let trim_opt = |raw: Option<String>| {
            raw.as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let normalized = Self {
            mode: self.mode,
            custom_url: trim_opt(self.custom_url)
                .map(|raw| pamu_platform::http::normalize_custom_proxy_url(&raw)),
            no_proxy: trim_opt(self.no_proxy),
            username: trim_opt(self.username),
            password_secret_ref: trim_opt(self.password_secret_ref),
        };
        if let Some(username) = normalized.username.as_deref()
            && (username.chars().any(char::is_control) || username.len() > 256)
        {
            return Err("Proxy username must be at most 256 non-control characters".to_string());
        }
        if let Some(secret_ref) = normalized.password_secret_ref.as_deref()
            && !pamu_provider_api::is_valid_secret_ref(secret_ref)
        {
            return Err("Invalid proxy password secret reference".to_string());
        }
        let config: pamu_platform::http::OutboundProxyConfig = normalized.clone().into();
        config.validate()?;
        Ok(normalized)
    }
}

/// User-selected theme mode restored before the main window's first paint.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

/// User-selected interface locale restored when the desktop shell boots.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum LanguagePreference {
    #[default]
    System,
    ZhCn,
    EnUs,
}

/// Persisted geometry and maximized flag for the primary desktop window.
/// Both width and height must remain positive to be accepted as valid settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

/// Effect of a persisted per-workspace command rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CommandRuleEffect {
    Allow,
    Deny,
}

/// One persisted command allow or deny rule scoped to a canonical repository root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCommandRule {
    pub id: String,
    pub effect: CommandRuleEffect,
    pub pattern: String,
    pub created_at: i64,
}

/// Mutation action applied to one canonical repository root's persisted command rules.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum WorkspaceCommandRuleAction {
    Upsert { rule: WorkspaceCommandRule },
    Delete { rule_id: String },
    Replace { rules: Vec<WorkspaceCommandRule> },
}

/// Partial update patch mutating persisted command rules for a workspace or Git worktree path.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCommandRulesPatch {
    pub workspace_path: String,
    pub action: WorkspaceCommandRuleAction,
}

/// Versioned desktop shell preferences stored in `settings.json` (schema v1).
/// Never stores plaintext secrets; sensitive instance and external MCP fields carry only opaque `sec_*` references.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
    pub auto_download_updates: bool,
    pub auto_archive_enabled: bool,
    pub auto_archive_after_days: u16,
    pub worktrees_directory: Option<String>,
    pub previous_worktrees_directories: Vec<String>,
    pub external_mcp_servers: BTreeMap<String, ExternalMcpServerConfig>,
    pub close_to_tray: bool,
    pub ui_zoom_percent: u16,
    pub ui_font_size: u16,
    pub code_font_size: u16,
    pub preferred_external_editor: Option<String>,
    pub outbound_proxy: OutboundProxySettings,
    pub disabled_user_skills: Vec<String>,
    pub workspace_reasoning_efforts: BTreeMap<String, String>,
    #[serde(default)]
    pub workspace_command_rules: BTreeMap<String, Vec<WorkspaceCommandRule>>,
    #[serde(default)]
    pub composer_send_key: ComposerSendKey,
    #[serde(default)]
    pub shortcut_overrides: BTreeMap<String, ShortcutBindingOverride>,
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
            auto_download_updates: false,
            auto_archive_enabled: false,
            auto_archive_after_days: DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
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
            workspace_reasoning_efforts: BTreeMap::new(),
            workspace_command_rules: BTreeMap::new(),
            composer_send_key: ComposerSendKey::default(),
            shortcut_overrides: BTreeMap::new(),
        }
    }
}

/// Resolved managed worktree root directory summary surfaced in Settings -> General.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktreeRootsInfo {
    pub default_base_directory: String,
    pub default_directory: String,
    pub configured_directory: Option<String>,
    pub effective_directory: String,
    pub previous_directories: Vec<String>,
}

/// Per-instance last successful turn defaults updated only after a turn submits cleanly.
/// Distinguishes omitted keys (`None`), explicit JSON `null` (`Some(None)`), and concrete values (`Some(Some(T))`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefaultsPatch {
    pub instance_id: String,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<PermissionMode>)]
    pub last_permission_mode: Option<Option<PermissionMode>>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub last_model_id: Option<Option<String>>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub last_reasoning_effort: Option<Option<String>>,
}

/// Per-workspace, per-instance sticky reasoning effort update patch.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReasoningEffortPatch {
    pub scope_key: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Partial update sent by the UI when the user changes desktop shell preferences or turn defaults.
/// Only desktop shell fields are accepted; window geometry is tracked exclusively by the host.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPatch {
    #[serde(default)]
    pub theme: Option<ThemePreference>,
    #[serde(default)]
    pub language: Option<LanguagePreference>,
    #[serde(default)]
    pub provider_defaults: Option<ProviderDefaultsPatch>,
    #[serde(default)]
    pub default_provider_instance_id: Option<String>,
    #[serde(default)]
    pub onboarding_dismissed: Option<bool>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub terminal_shell: Option<Option<String>>,
    #[serde(default)]
    pub auto_check_updates: Option<bool>,
    #[serde(default)]
    pub auto_download_updates: Option<bool>,
    #[serde(default)]
    pub auto_archive_enabled: Option<bool>,
    #[serde(default)]
    pub auto_archive_after_days: Option<u16>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub worktrees_directory: Option<Option<String>>,
    #[serde(default)]
    pub close_to_tray: Option<bool>,
    #[serde(default)]
    pub ui_zoom_percent: Option<u16>,
    #[serde(default)]
    pub ui_font_size: Option<u16>,
    #[serde(default)]
    pub code_font_size: Option<u16>,
    #[serde(default, with = "double_option")]
    #[specta(optional, type = Option<String>)]
    pub preferred_external_editor: Option<Option<String>>,
    #[serde(default)]
    pub outbound_proxy: Option<OutboundProxySettingsPatch>,
    #[serde(default)]
    pub disabled_user_skills: Option<Vec<String>>,
    #[serde(default)]
    pub workspace_reasoning_effort: Option<WorkspaceReasoningEffortPatch>,
    #[serde(default)]
    pub workspace_command_rules: Option<WorkspaceCommandRulesPatch>,
    #[serde(default)]
    pub composer_send_key: Option<ComposerSendKey>,
    #[serde(default)]
    pub shortcut_overrides: Option<BTreeMap<String, ShortcutBindingOverride>>,
}
