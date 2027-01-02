//! Typed per-provider configuration structs and discriminated `ProviderConfig` union.
//! Plaintext credentials never appear here; sensitive fields carry only opaque `sec_*` references.

use serde::{Deserialize, Serialize};

use super::{AcpDistributionKind, AcpSourceKind, AntigravityAuthMethod, ProviderKind};
use crate::ProviderAuthStatus;

/// Orthogonal three-state pricing override configured on a custom model entry.
/// Manual rates are stored as exact integer nanodollars per 1M tokens so configs retain `Eq`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "mode",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum CustomModelPricing {
    /// Follow the remote model pricing catalog (default).
    #[default]
    Catalog,
    /// Explicitly settle at `$0` (`CostConfidence::Estimated`), overriding reported costs.
    Free,
    /// Apply explicit per-1M-token rates (scaled by instance multiplier), overriding reported costs.
    Custom {
        input_nanodollars_per_million: i64,
        output_nanodollars_per_million: i64,
        #[serde(default)]
        cache_read_nanodollars_per_million: Option<i64>,
        #[serde(default)]
        cache_write_nanodollars_per_million: Option<i64>,
    },
}

/// Structured custom model entry persisted on a provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CustomModelConfig {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub pricing: CustomModelPricing,
}

/// Typed persisted configuration for a Claude Code provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Typed persisted configuration for a Codex provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CodexInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub shadow_home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Typed persisted configuration for a Google Antigravity provider instance.
/// `api_key_secret_ref` holds only an opaque reference into `InstanceSecretStore`, never plaintext.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub auth_method: AntigravityAuthMethod,
    #[serde(default)]
    pub api_key_secret_ref: Option<String>,
    #[serde(default)]
    pub gcp_project: Option<String>,
    #[serde(default)]
    pub gcp_location: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Live lifecycle event streamed during an in-app Google Antigravity OAuth login session.
/// Single canonical contract shared by `pamu-adapter-antigravity`, `pamu-agent-runtime`, and desktop IPC.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AntigravityAuthEvent {
    Started {
        instance_id: String,
    },
    AuthUrl {
        instance_id: String,
        url: String,
    },
    Hint {
        instance_id: String,
        code: String,
        message: String,
    },
    Completed {
        instance_id: String,
        auth: ProviderAuthStatus,
    },
    Cancelled {
        instance_id: String,
    },
    Failed {
        instance_id: String,
        reason: String,
    },
}

/// Typed persisted configuration for an OpenCode 2.x provider instance.
/// `server_password_secret_ref` holds only an opaque reference into `InstanceSecretStore`, never plaintext.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub server_password_secret_ref: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Typed persisted configuration for a Pi provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PiInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub launch_args: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Typed persisted configuration for a generic ACP provider instance (`local` and `registry` slots).
/// `command_args` is always an explicit literal argument vector and never shell-split.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpInstanceConfig {
    #[serde(default)]
    pub source: AcpSourceKind,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub command_path: Option<String>,
    #[serde(default)]
    pub command_args: Vec<String>,
    #[serde(default)]
    pub auth_method_id: Option<String>,
    #[serde(default)]
    pub distribution: Option<AcpDistributionKind>,
    #[serde(default)]
    pub custom_models: Vec<CustomModelConfig>,
}

/// Discriminated union holding the strongly typed configuration block for one provider kind.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(tag = "providerKind", rename_all = "lowercase")]
pub enum ProviderConfig {
    Claude(ClaudeInstanceConfig),
    Codex(CodexInstanceConfig),
    Antigravity(AntigravityInstanceConfig),
    #[serde(rename = "opencode")]
    OpenCode(OpenCodeInstanceConfig),
    Pi(PiInstanceConfig),
    Acp(AcpInstanceConfig),
}

impl ProviderConfig {
    /// Returns the provider kind corresponding to this typed config variant.
    pub const fn provider_kind(&self) -> ProviderKind {
        match self {
            Self::Claude(_) => ProviderKind::Claude,
            Self::Codex(_) => ProviderKind::Codex,
            Self::Antigravity(_) => ProviderKind::Antigravity,
            Self::OpenCode(_) => ProviderKind::OpenCode,
            Self::Pi(_) => ProviderKind::Pi,
            Self::Acp(_) => ProviderKind::Acp,
        }
    }

    /// Returns the configured binary or local ACP command path override, if any.
    pub fn binary_or_command_path(&self) -> Option<&str> {
        match self {
            Self::Claude(cfg) => cfg.binary_path.as_deref(),
            Self::Codex(cfg) => cfg.binary_path.as_deref(),
            Self::Antigravity(cfg) => cfg.binary_path.as_deref(),
            Self::OpenCode(cfg) => cfg.binary_path.as_deref(),
            Self::Pi(cfg) => cfg.binary_path.as_deref(),
            Self::Acp(cfg) => cfg.command_path.as_deref(),
        }
    }

    /// Returns the configured external server URL (OpenCode only).
    pub fn server_url(&self) -> Option<&str> {
        match self {
            Self::OpenCode(cfg) => cfg.server_url.as_deref(),
            _ => None,
        }
    }

    /// Returns the structured custom models configured on this instance.
    pub fn custom_models(&self) -> &[CustomModelConfig] {
        match self {
            Self::Claude(cfg) => &cfg.custom_models,
            Self::Codex(cfg) => &cfg.custom_models,
            Self::Antigravity(cfg) => &cfg.custom_models,
            Self::OpenCode(cfg) => &cfg.custom_models,
            Self::Pi(cfg) => &cfg.custom_models,
            Self::Acp(cfg) => &cfg.custom_models,
        }
    }

    /// Replaces the structured custom models configured on this instance.
    pub fn set_custom_models(&mut self, models: Vec<CustomModelConfig>) {
        match self {
            Self::Claude(cfg) => cfg.custom_models = models,
            Self::Codex(cfg) => cfg.custom_models = models,
            Self::Antigravity(cfg) => cfg.custom_models = models,
            Self::OpenCode(cfg) => cfg.custom_models = models,
            Self::Pi(cfg) => cfg.custom_models = models,
            Self::Acp(cfg) => cfg.custom_models = models,
        }
    }

    /// Collects any opaque `secretRef` handles owned directly inside this driver config.
    pub fn secret_refs(&self) -> Vec<&str> {
        match self {
            Self::Antigravity(cfg) => cfg.api_key_secret_ref.as_deref().into_iter().collect(),
            Self::OpenCode(cfg) => cfg
                .server_password_secret_ref
                .as_deref()
                .into_iter()
                .collect(),
            _ => Vec::new(),
        }
    }

    /// Returns a cloned copy with all `secretRef` fields cleared (used when persisting snapshots).
    pub fn without_secret_refs(&self) -> Self {
        let mut cloned = self.clone();
        match &mut cloned {
            Self::Antigravity(cfg) => cfg.api_key_secret_ref = None,
            Self::OpenCode(cfg) => cfg.server_password_secret_ref = None,
            _ => {}
        }
        cloned
    }
}
