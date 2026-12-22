//! Multi-instance provider configuration contracts, typed per-driver configs, semantic accent presets,
//! secret-free patch DTOs, validation helpers, and the `ProviderInstanceResolver` runtime seam.
//!
//! Plaintext credentials NEVER appear in serialized `ProviderInstanceConfig` or `ProviderLaunchSpec`;
//! they live strictly inside `ResolvedRuntimeContext` on in-memory `ResolvedProviderLaunch` (redacted in Debug).

mod configs;
mod patch;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{CONTRACTS_FILE, PermissionMode, ProviderCapabilities};

pub use configs::{
    AcpInstanceConfig, AntigravityAuthEvent, AntigravityInstanceConfig, ClaudeInstanceConfig,
    CodexInstanceConfig, OpenCodeInstanceConfig, PiInstanceConfig, ProviderDriverConfig,
};
pub use patch::{
    AcpRegistryLaunchHint, CreateProviderInstanceInput, InstanceResolveError, ProviderEnvVarEntry,
    ProviderEnvVarPatch, ProviderInstanceDescriptor, ProviderInstanceResolver,
    ResolvedProviderInstance, ResolvedRuntimeContext, SecretFieldPatch,
    UpdateProviderInstanceInput, compute_config_fingerprint, is_valid_env_var_name,
    is_valid_instance_id, is_valid_secret_ref, validate_provider_instance_config,
};

/// Upper bound on total persisted provider instances across built-in and generic ACP drivers.
pub const MAX_PROVIDER_INSTANCES: usize = 64;

/// Maximum length in bytes/chars of a provider instance identifier.
pub const MAX_INSTANCE_ID_LEN: usize = 64;

/// Maximum character count of a provider instance display name.
pub const MAX_DISPLAY_NAME_CHARS: usize = 64;

/// Maximum length of an environment variable name.
pub const MAX_ENV_VAR_NAME_LEN: usize = 128;

/// Maximum number of environment variable entries on a single provider instance.
pub const MAX_ENV_VARS_PER_INSTANCE: usize = 64;

/// Maximum length of a single path field inside driver config.
pub const MAX_CONFIG_PATH_LEN: usize = 4096;

/// Maximum number of custom model entries on a single provider instance.
pub const MAX_CUSTOM_MODELS_PER_INSTANCE: usize = 64;

/// Maximum number of literal command arguments on a generic ACP instance.
pub const MAX_ACP_COMMAND_ARGS: usize = 128;

/// Prefix shared by opaque 1:1 secret reference handles managed by `InstanceSecretStore`.
pub const SECRET_REF_PREFIX: &str = "sec_";

/// Ordered list of the five first-class built-in provider drivers that ship with default instances.
pub const BUILTIN_DRIVER_KINDS: &[ProviderDriverKind] = &[
    ProviderDriverKind::Claude,
    ProviderDriverKind::Codex,
    ProviderDriverKind::Antigravity,
    ProviderDriverKind::OpenCode,
    ProviderDriverKind::Pi,
];

/// Exhaustive ordered list of all supported provider driver kinds (5 built-in + generic ACP).
pub const ALL_DRIVER_KINDS: &[ProviderDriverKind] = &[
    ProviderDriverKind::Claude,
    ProviderDriverKind::Codex,
    ProviderDriverKind::Antigravity,
    ProviderDriverKind::OpenCode,
    ProviderDriverKind::Pi,
    ProviderDriverKind::Acp,
];

/// Supported provider driver kinds converged to 5 built-in first-class drivers + 1 generic ACP driver.
#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
    Deserialize,
    Serialize,
    TS,
    specta::Type,
)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderDriverKind {
    Claude,
    Codex,
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    Pi,
    Acp,
}

impl ProviderDriverKind {
    /// Returns the canonical lowercase driver identifier shared across settings, SQLite, and adapters.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Acp => "acp",
        }
    }

    /// Parses a driver identifier string into its strongly typed `ProviderDriverKind`.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            "opencode" => Some(Self::OpenCode),
            "pi" => Some(Self::Pi),
            "acp" => Some(Self::Acp),
            _ => None,
        }
    }

    /// Returns whether this driver is one of the five built-in first-class providers.
    pub const fn is_builtin(self) -> bool {
        !matches!(self, Self::Acp)
    }

    /// Returns the canonical default instance ID for built-in drivers, or `None` for generic ACP.
    pub const fn default_instance_id(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("claude"),
            Self::Codex => Some("codex"),
            Self::Antigravity => Some("antigravity"),
            Self::OpenCode => Some("opencode"),
            Self::Pi => Some("pi"),
            Self::Acp => None,
        }
    }

    /// Returns the default user-facing display name for this driver.
    pub const fn default_display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Google Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
            Self::Acp => "Generic ACP",
        }
    }

    /// Returns the default semantic accent color token assigned when seeding a built-in instance.
    pub const fn default_accent_color(self) -> ProviderAccentColor {
        match self {
            Self::Claude => ProviderAccentColor::Orange,
            Self::Codex => ProviderAccentColor::Emerald,
            Self::Antigravity => ProviderAccentColor::Blue,
            Self::OpenCode => ProviderAccentColor::Violet,
            Self::Pi => ProviderAccentColor::Amber,
            Self::Acp => ProviderAccentColor::Slate,
        }
    }
}

const MIB: u64 = 1024 * 1024;

const CLAUDE_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    image_inline: true,
    pdf_inline: true,
    max_inline_attachment_bytes: Some(28 * MIB),
    max_inline_total_bytes: Some(28 * MIB),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
    compact: true,
    compact_custom_instructions: true,
    fork_session: true,
    fork_at_turn: true,
    list_native_sessions: true,
    subagents: true,
    subagent_cancel: true,
    context_usage: true,
    dynamic_capabilities: false,
};

const CODEX_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(20 * MIB),
    max_inline_total_bytes: Some(50 * MIB),
    model_catalog: true,
    slash_commands: false,
    hot_switch_model: true,
    hot_switch_permission: true,
    compact: true,
    compact_custom_instructions: false,
    fork_session: true,
    fork_at_turn: true,
    list_native_sessions: true,
    subagents: true,
    subagent_cancel: true,
    context_usage: true,
    dynamic_capabilities: false,
};

const ANTIGRAVITY_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(20 * MIB),
    max_inline_total_bytes: Some(50 * MIB),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
    compact: false,
    compact_custom_instructions: false,
    fork_session: false,
    fork_at_turn: false,
    list_native_sessions: false,
    subagents: false,
    subagent_cancel: false,
    context_usage: false,
    dynamic_capabilities: true,
};

const OPENCODE_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(10 * MIB),
    max_inline_total_bytes: Some(20 * MIB),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
    compact: true,
    compact_custom_instructions: false,
    fork_session: true,
    fork_at_turn: true,
    list_native_sessions: true,
    subagents: true,
    subagent_cancel: true,
    context_usage: true,
    dynamic_capabilities: false,
};

const PI_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(10 * MIB),
    max_inline_total_bytes: Some(20 * MIB),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: false,
    compact: true,
    compact_custom_instructions: true,
    fork_session: true,
    fork_at_turn: true,
    list_native_sessions: true,
    subagents: true,
    subagent_cancel: false,
    context_usage: true,
    dynamic_capabilities: false,
};

const ACP_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: false,
    interrupt: true,
    approval: true,
    question: true,
    resume: false,
    image_inline: false,
    pdf_inline: false,
    max_inline_attachment_bytes: None,
    max_inline_total_bytes: None,
    model_catalog: false,
    slash_commands: false,
    hot_switch_model: false,
    hot_switch_permission: false,
    compact: false,
    compact_custom_instructions: false,
    fork_session: false,
    fork_at_turn: false,
    list_native_sessions: false,
    subagents: false,
    subagent_cancel: false,
    context_usage: false,
    dynamic_capabilities: true,
};

impl ProviderDriverKind {
    /// Returns the authoritative static capability baseline for this driver kind before live handshake refinement.
    pub const fn baseline_capabilities(self) -> ProviderCapabilities {
        match self {
            Self::Claude => CLAUDE_BASELINE_CAPABILITIES,
            Self::Codex => CODEX_BASELINE_CAPABILITIES,
            Self::Antigravity => ANTIGRAVITY_BASELINE_CAPABILITIES,
            Self::OpenCode => OPENCODE_BASELINE_CAPABILITIES,
            Self::Pi => PI_BASELINE_CAPABILITIES,
            Self::Acp => ACP_BASELINE_CAPABILITIES,
        }
    }

    /// Builds a default empty `ProviderDriverConfig` matching this driver kind.
    pub fn default_config(self) -> ProviderDriverConfig {
        match self {
            Self::Claude => ProviderDriverConfig::Claude(ClaudeInstanceConfig::default()),
            Self::Codex => ProviderDriverConfig::Codex(CodexInstanceConfig::default()),
            Self::Antigravity => {
                ProviderDriverConfig::Antigravity(AntigravityInstanceConfig::default())
            }
            Self::OpenCode => ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig::default()),
            Self::Pi => ProviderDriverConfig::Pi(PiInstanceConfig::default()),
            Self::Acp => ProviderDriverConfig::Acp(AcpInstanceConfig::default()),
        }
    }
}

/// Semantic accent color preset IDs mapped to CSS design tokens in `apps/desktop/ui/App.css`.
/// Never uses raw hex literals so `bun run check:design` stays strictly enforced.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderAccentColor {
    Blue,
    Emerald,
    Amber,
    Rose,
    Violet,
    Cyan,
    Orange,
    Slate,
}

impl ProviderAccentColor {
    /// Returns the lowercase persisted token string for this accent preset.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blue => "blue",
            Self::Emerald => "emerald",
            Self::Amber => "amber",
            Self::Rose => "rose",
            Self::Violet => "violet",
            Self::Cyan => "cyan",
            Self::Orange => "orange",
            Self::Slate => "slate",
        }
    }

    /// Parses a persisted accent color string back into its semantic enum variant.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "blue" => Some(Self::Blue),
            "emerald" => Some(Self::Emerald),
            "amber" => Some(Self::Amber),
            "rose" => Some(Self::Rose),
            "violet" => Some(Self::Violet),
            "cyan" => Some(Self::Cyan),
            "orange" => Some(Self::Orange),
            "slate" => Some(Self::Slate),
            _ => None,
        }
    }
}

/// Supported authentication methods for Google Antigravity instances.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type,
)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum AntigravityAuthMethod {
    #[default]
    OauthPersonal,
    OauthBusiness,
    GeminiApiKey,
    AgentPlatform,
}

/// Source mode of a generic ACP instance (`Local` for user-configured commands, `Registry` for official ACP Registry entries).
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type,
)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum AcpSourceKind {
    #[default]
    Local,
    Registry,
}

/// Distribution channel for official ACP Registry entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum AcpDistributionKind {
    Binary,
    Npx,
    Uvx,
}

/// Helper returning `true` for serde defaults on `ProviderInstanceConfig::enabled`.
pub(super) const fn default_true() -> bool {
    true
}

/// Persisted, secret-free configuration of one named Provider Instance in `settings.json` and IPC responses.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderInstanceConfig {
    pub id: String,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    #[serde(default)]
    pub accent_color: Option<ProviderAccentColor>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub builtin_default: bool,
    #[serde(default)]
    pub environment: Vec<ProviderEnvVarEntry>,
    pub config: ProviderDriverConfig,
    #[serde(default)]
    pub last_permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub last_model_id: Option<String>,
    #[serde(default)]
    pub last_reasoning_effort: Option<String>,
}

impl ProviderInstanceConfig {
    /// Collects every opaque `secretRef` owned by this instance (both driver-specific and env entries).
    pub fn owned_secret_refs(&self) -> Vec<String> {
        let mut refs: Vec<String> = self
            .config
            .secret_refs()
            .into_iter()
            .map(str::to_string)
            .collect();
        for entry in &self.environment {
            if let Some(secret_ref) = &entry.secret_ref {
                refs.push(secret_ref.clone());
            }
        }
        refs
    }

    /// Clears all persisted opaque `secretRef` handles on this instance and returns the number cleared.
    pub fn clear_secret_refs(&mut self) -> usize {
        let count = self.owned_secret_refs().len();
        if count == 0 {
            return 0;
        }
        self.config = self.config.without_secret_refs();
        for entry in &mut self.environment {
            entry.secret_ref = None;
        }
        count
    }
}

/// Builds the five default built-in provider instances seeded on fresh initialization (never seeds `acp`).
pub fn default_builtin_instances() -> BTreeMap<String, ProviderInstanceConfig> {
    let mut map = BTreeMap::new();
    for &driver in BUILTIN_DRIVER_KINDS {
        let id = driver
            .default_instance_id()
            .expect("built-in drivers always have a default instance ID")
            .to_string();
        map.insert(
            id.clone(),
            ProviderInstanceConfig {
                id,
                driver,
                display_name: driver.default_display_name().to_string(),
                accent_color: Some(driver.default_accent_color()),
                enabled: true,
                builtin_default: true,
                environment: Vec::new(),
                config: driver.default_config(),
                last_permission_mode: None,
                last_model_id: None,
                last_reasoning_effort: None,
            },
        );
    }
    map
}
