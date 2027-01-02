//! Wire DTOs, domain enums, and capacity upper bounds for the Agent Marketplace,
//! official ACP Registry catalog, and read-only official-channel CLI command guidance
//! (`packages/contracts/bindings.ts` and `constants.ts`).

use std::collections::BTreeMap;

use pamu_provider_api::{AcpDistributionKind, ProviderAuthStatus, ProviderKind};
use serde::{Deserialize, Serialize};

/// Official ACP Registry JSON endpoint consumed by the Agent Marketplace.
pub const ACP_REGISTRY_URL: &str =
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/// Strict HTTPS origin prefix allowlisted for official ACP Registry agent icons.
pub const ACP_REGISTRY_ICON_PREFIX: &str = "https://cdn.agentclientprotocol.com/";

/// Maximum accepted raw byte size (1 MiB) for an official `registry.json` response or disk cache.
pub const ACP_REGISTRY_MAX_BYTES: usize = 1024 * 1024;

/// Maximum accepted number of entries in an official `registry.json` catalog.
pub const ACP_REGISTRY_MAX_AGENTS: usize = 512;

/// Network request timeout (ms) for fetching the official ACP Registry catalog.
pub const ACP_REGISTRY_FETCH_TIMEOUT_MS: u64 = 15_000;

/// Freshness TTL (ms) for cached ACP Registry metadata and marketplace version probes (10 minutes).
pub const MARKETPLACE_CACHE_TTL_MS: u64 = 10 * 60 * 1_000;

/// Per-CLI local `--version` discovery/probe timeout (ms).
pub const MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS: u64 = 15_000;

/// Per-provider remote latest-version metadata fetch timeout (ms).
pub const MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS: u64 = 10_000;

/// Maximum concurrent local/remote probes executed while refreshing marketplace state.
pub const MARKETPLACE_PROBE_MAX_CONCURRENCY: usize = 6;

/// Built-in first-class providers with official-channel CLI discovery and command guidance.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinProvider {
    Claude,
    Codex,
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    Pi,
}

impl BuiltinProvider {
    /// Parses a provider identifier into one of the five supported built-in providers.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "antigravity" => Ok(Self::Antigravity),
            "opencode" => Ok(Self::OpenCode),
            "pi" => Ok(Self::Pi),
            "acp" => {
                Err("Generic ACP instances require an explicit local executable command".into())
            }
            other => Err(format!("Unsupported built-in provider: {other}")),
        }
    }

    /// Returns the canonical lowercase provider identifier string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
        }
    }

    /// Returns the corresponding `ProviderKind` enum value.
    pub const fn provider_kind(self) -> ProviderKind {
        match self {
            Self::Claude => ProviderKind::Claude,
            Self::Codex => ProviderKind::Codex,
            Self::Antigravity => ProviderKind::Antigravity,
            Self::OpenCode => ProviderKind::OpenCode,
            Self::Pi => ProviderKind::Pi,
        }
    }

    /// Returns the human-readable display name used in marketplace cards and command guidance.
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

    /// Returns the official npm package name for drivers distributed through npm.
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

/// Lifecycle operation for which Pamu surfaces read-only official-channel terminal commands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum CliGuidanceAction {
    Install,
    Upgrade,
    Uninstall,
}

/// Official distribution channel category for CLI installation, upgrade, or uninstallation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CliGuidanceChannelKind {
    OfficialPowerShell,
    OfficialShell,
    CliSelfUpdate,
    OfficialDocs,
    NpmGlobal,
    OpenCodeCli,
    NpmNpx,
    UvTool,
    OfficialWebsite,
}

/// Structured guidance template identifier rendered into full bilingual copy by frontend `ui/i18n/`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CliGuidanceTemplateKind {
    ClaudeInstallPowerShell,
    ClaudeInstallShell,
    ClaudeUpgrade,
    ClaudeUninstall,
    CodexInstall,
    CodexUpgrade,
    CodexUninstall,
    AntigravityInstallPowerShell,
    AntigravityInstallShell,
    AntigravityUninstall,
    OpenCodeInstallPowerShell,
    OpenCodeInstallShell,
    OpenCodeUpgrade,
    OpenCodeUninstall,
    PiInstall,
    PiUpgrade,
    PiUninstall,
    RegistryNpxInstall,
    RegistryNpxUpgrade,
    RegistryNpxUninstall,
    RegistryUvxInstall,
    RegistryUvxUpgrade,
    RegistryUvxUninstall,
    RegistryBinaryWebsite,
}

/// Read-only official-channel CLI command guidance for copying or running in Pamu's terminal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CliCommandGuidance {
    pub target_id: String,
    pub display_name: String,
    pub action: CliGuidanceAction,
    pub channel_kind: CliGuidanceChannelKind,
    pub template_kind: CliGuidanceTemplateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prerequisite_tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_url: Option<String>,
}

/// Origin category distinguishing Pamu's 5 first-class native integrations from ACP Registry entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum MarketplaceOrigin {
    Builtin,
    AcpRegistry,
}

/// Honest local-vs-remote version comparison state surfaced on every marketplace card and detail view.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum MarketplaceVersionState {
    NotInstalled,
    UpToDate,
    UpdateAvailable,
    InstalledUnknownVersion,
    InstalledButBroken,
}

/// Validated package-runner (`npx` or `uvx`) distribution descriptor extracted from an official ACP Registry entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryPackageDist {
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Validated `binary` distribution descriptor for the current platform (discover-and-reuse only; never downloaded).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryBinaryDist {
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub platform: String,
}

/// Aggregated validated distribution channels available for one official ACP Registry agent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryDistribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npx: Option<AcpRegistryPackageDist>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uvx: Option<AcpRegistryPackageDist>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<AcpRegistryBinaryDist>,
}

/// Validated metadata record for one external agent published in the official ACP Registry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpRegistryEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub distribution: AcpRegistryDistribution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_distribution: Option<AcpDistributionKind>,
}

/// Unified Agent Marketplace catalog entry merging built-in native drivers and ACP Registry agents
/// with live local CLI discovery, version comparison, and configured Pamu instances.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceAgentEntry {
    pub id: String,
    pub origin: MarketplaceOrigin,
    pub provider_kind: ProviderKind,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_distribution: Option<AcpDistributionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<AcpRegistryDistribution>,
    pub version_state: MarketplaceVersionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub has_cli_command: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broken_reason: Option<String>,
    #[serde(default)]
    pub configured_instance_ids: Vec<String>,
}

/// Complete Agent Marketplace snapshot returned to the desktop UI, including offline cache indicators.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceCatalogSnapshot {
    pub entries: Vec<MarketplaceAgentEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at_ms: Option<u64>,
    pub stale_offline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_error: Option<String>,
    pub skipped_malformed_count: usize,
    pub deduped_builtin_count: usize,
}

/// Outcome returned after executing standard ACP `agent` authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthenticateResult {
    pub instance_id: String,
    pub auth: ProviderAuthStatus,
}

/// Read-only terminal launch descriptor produced for ACP `terminal` interactive authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpTerminalAuthCommand {
    pub instance_id: String,
    pub method_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub display_command: String,
}
