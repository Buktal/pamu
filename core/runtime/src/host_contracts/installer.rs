//! Wire DTOs and domain enums for the built-in provider installer and in-place updater engine.
//! Single source of truth exported into `@pamu/contracts` (`packages/contracts/host.ts`).

use pamu_provider_api::{ProviderDriverKind, ProviderStatus};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::HOST_CONTRACTS_FILE;

/// Built-in provider drivers supported by Pamu's one-click install and in-place upgrade engine.
/// Exported to TypeScript as `BuiltinInstallerDriver` to distinguish installer targets from generic ACP.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "BuiltinInstallerDriver", export_to = HOST_CONTRACTS_FILE)]
pub enum BuiltinDriver {
    Claude,
    Codex,
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    Pi,
}

impl BuiltinDriver {
    /// Parses a driver identifier into one of the five supported built-in providers.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "antigravity" => Ok(Self::Antigravity),
            "opencode" => Ok(Self::OpenCode),
            "pi" => Ok(Self::Pi),
            "acp" => Err("通用 ACP 实例不支持内置一键安装，请直接填写本地可执行命令".into()),
            other => Err(format!("不支持内置安装或升级的 Provider：{other}")),
        }
    }

    /// Returns the canonical lowercase driver identifier string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
        }
    }

    /// Returns the corresponding `ProviderDriverKind` enum value.
    pub const fn driver_kind(self) -> ProviderDriverKind {
        match self {
            Self::Claude => ProviderDriverKind::Claude,
            Self::Codex => ProviderDriverKind::Codex,
            Self::Antigravity => ProviderDriverKind::Antigravity,
            Self::OpenCode => ProviderDriverKind::OpenCode,
            Self::Pi => ProviderDriverKind::Pi,
        }
    }

    /// Returns the human-readable display name used in progress summaries and guidance messages.
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Google Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
        }
    }

    /// Returns the primary CLI executable base name for discovery on `PATH` and vendor directories.
    pub const fn binary_name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "agy",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
        }
    }

    /// Returns the official npm package name for drivers distributed through npm-compatible managers.
    pub const fn npm_package(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("@anthropic-ai/claude-code"),
            Self::Codex => Some("@openai/codex"),
            Self::Antigravity => None,
            Self::OpenCode => Some("opencode-ai"),
            Self::Pi => Some("@earendil-works/pi-coding-agent"),
        }
    }
}

/// Lifecycle action executed by the unified serial installer, updater, and uninstaller engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum InstallAction {
    Install,
    Upgrade,
    Uninstall,
}

/// Stage of an install or upgrade task reported across `pamu://provider-install-progress`.
/// Terminal stages are `Succeeded`, `Failed`, and `Cancelled`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum InstallStage {
    Queued,
    Running,
    Output,
    Succeeded,
    Failed,
    Cancelled,
}

/// Detected installation origin determining whether Pamu can upgrade/uninstall in place or must guide manually.
/// Preserves external package manager ownership instead of overwriting unmanaged binaries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum InstallSourceKind {
    NotInstalled,
    CliSelfUpdate,
    NpmGlobal,
    PnpmGlobal,
    BunGlobal,
    HomebrewFormula,
    HomebrewCask,
    UvTool,
    ManualExternal,
}

/// High-level action recommended by local discovery and install inspection.
/// Guides the UI to show install, in-place upgrade, website guidance, or read-only manual instructions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum RecommendedInstallAction {
    Install,
    Upgrade,
    ManualOnly,
    WebsiteOnly,
}

/// Prerequisite runtime check (such as `node`, `npm`, or `uv`) shown before executing an install/upgrade.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallPrerequisiteCheck {
    pub tool: String,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Single detected local CLI executable candidate enumerated during conflict discovery.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct DetectedCliLocation {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: InstallSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub is_path_default: bool,
}

/// Bounded summary of all candidate local installations for one agent (max 16 locations).
/// Flags shadowing conflicts when two or more distinct resolved targets exist on the machine.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallationConflictSummary {
    pub has_conflict: bool,
    pub shadowed_after_upgrade: bool,
    #[serde(default)]
    pub locations: Vec<DetectedCliLocation>,
    pub truncated: bool,
}

/// Read-only pre-execution plan preview surfaced in transparent confirmation dialogs before running
/// an install, in-place upgrade, or safe package-manager uninstall.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallExecutionPreview {
    pub target_id: String,
    pub display_name: String,
    pub action: InstallAction,
    pub can_execute: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_preview: Option<String>,
    pub channel_label: String,
    pub environment_note: String,
    #[serde(default)]
    pub prerequisites: Vec<InstallPrerequisiteCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_guidance: Option<ManualUpdateGuidance>,
}

/// Read-only fallback instructions surfaced when an installation is owned by an external manager.
/// Names the owning package manager, runnable command, and explanation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ManualUpdateGuidance {
    pub manager: String,
    pub command: String,
    pub reason: String,
}

/// Inspection result describing current CLI detection, upgrade source, and recommended action.
/// Produced by `inspect_provider_install_plan` before any mutation occurs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallPlan {
    pub driver: String,
    pub instance_id: Option<String>,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub resolved_path: Option<String>,
    pub source: InstallSourceKind,
    pub recommended_action: RecommendedInstallAction,
    pub install_channel_label: String,
    pub manual_guidance: Option<ManualUpdateGuidance>,
}

/// Immediate acknowledgement returned when enqueueing an install or upgrade task.
/// Carries the task identifier and initial serial queue position.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallTaskHandle {
    pub task_id: String,
    pub driver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    #[ts(type = "number")]
    pub queue_position: usize,
}

/// Summary of an active, queued, or recently finished installer task.
/// Included inside `InstallerSnapshot` for initial UI hydration and recovery.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallTaskSummary {
    pub task_id: String,
    pub driver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    pub last_message: Option<String>,
    pub error: Option<String>,
    pub manual_fallback: Option<ManualUpdateGuidance>,
    #[ts(type = "number")]
    pub started_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

/// Point-in-time snapshot of the global serial installer queue and bounded 64 KiB log tail.
/// Returned by `get_provider_install_status` so the Settings UI reflects live progress immediately.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct InstallerSnapshot {
    pub active: Option<InstallTaskSummary>,
    pub queued: Vec<InstallTaskSummary>,
    pub recent: Option<InstallTaskSummary>,
    pub log_lines: Vec<String>,
    pub log_truncated: bool,
}

/// Throttled progress event emitted on `pamu://provider-install-progress`.
/// Carries streaming output lines, terminal outcomes, manual fallbacks, and refreshed probe status.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct ProviderInstallProgressEvent {
    pub task_id: String,
    pub driver: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    pub message: Option<String>,
    pub error: Option<String>,
    pub manual_fallback: Option<ManualUpdateGuidance>,
    pub refreshed_status: Option<ProviderStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_upgrade_conflict: Option<InstallationConflictSummary>,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}
