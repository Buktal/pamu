//! Typed per-driver configuration structs and discriminated `ProviderDriverConfig` union.
//! Plaintext credentials never appear here; sensitive fields carry only opaque `sec_*` references.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{AcpDistributionKind, AcpSourceKind, AntigravityAuthMethod, ProviderDriverKind};
use crate::{CONTRACTS_FILE, ProviderAuthStatus};

/// Typed persisted configuration for a Claude Code provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ClaudeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Codex provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CodexInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub shadow_home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Google Antigravity provider instance.
/// `api_key_secret_ref` holds only an opaque reference into `InstanceSecretStore`, never plaintext.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    pub custom_models: Vec<String>,
}

/// Live lifecycle event streamed during an in-app Google Antigravity OAuth login session.
/// Single canonical contract shared by `pamu-adapter-antigravity`, `pamu-agent-runtime`, and desktop IPC.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct OpenCodeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub server_password_secret_ref: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Pi provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PiInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub launch_args: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a generic ACP provider instance (`local` and `registry` slots).
/// `command_args` is always an explicit literal argument vector and never shell-split.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    pub custom_models: Vec<String>,
}

/// Discriminated union holding the strongly typed configuration block for one provider driver.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS, specta::Type)]
#[serde(tag = "driver", rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderDriverConfig {
    Claude(ClaudeInstanceConfig),
    Codex(CodexInstanceConfig),
    Antigravity(AntigravityInstanceConfig),
    #[serde(rename = "opencode")]
    OpenCode(OpenCodeInstanceConfig),
    Pi(PiInstanceConfig),
    Acp(AcpInstanceConfig),
}

impl ProviderDriverConfig {
    /// Returns the driver kind corresponding to this typed config variant.
    pub const fn driver(&self) -> ProviderDriverKind {
        match self {
            Self::Claude(_) => ProviderDriverKind::Claude,
            Self::Codex(_) => ProviderDriverKind::Codex,
            Self::Antigravity(_) => ProviderDriverKind::Antigravity,
            Self::OpenCode(_) => ProviderDriverKind::OpenCode,
            Self::Pi(_) => ProviderDriverKind::Pi,
            Self::Acp(_) => ProviderDriverKind::Acp,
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

    /// Sets or clears the primary binary/command path override on this typed config.
    pub fn set_binary_or_command_path(&mut self, path: Option<String>) {
        match self {
            Self::Claude(cfg) => cfg.binary_path = path,
            Self::Codex(cfg) => cfg.binary_path = path,
            Self::Antigravity(cfg) => cfg.binary_path = path,
            Self::OpenCode(cfg) => cfg.binary_path = path,
            Self::Pi(cfg) => cfg.binary_path = path,
            Self::Acp(cfg) => cfg.command_path = path,
        }
    }

    /// Returns the configured external server URL (OpenCode only).
    pub fn server_url(&self) -> Option<&str> {
        match self {
            Self::OpenCode(cfg) => cfg.server_url.as_deref(),
            _ => None,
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
