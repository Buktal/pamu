//! Wire DTOs, domain enums, and capacity upper bounds for the Agent Marketplace
//! and official ACP Registry catalog (`packages/contracts/host.ts` and `constants.ts`).

use std::collections::BTreeMap;

use pamu_provider_api::{AcpDistributionKind, ProviderAuthStatus, ProviderDriverKind};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    HOST_CONTRACTS_FILE,
    installer::{InstallSourceKind, InstallationConflictSummary, RecommendedInstallAction},
};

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
pub const MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS: u64 = 5_000;

/// Per-provider remote latest-version metadata fetch timeout (ms).
pub const MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS: u64 = 10_000;

/// Maximum concurrent local/remote probes executed while refreshing marketplace state.
pub const MARKETPLACE_PROBE_MAX_CONCURRENCY: usize = 6;

/// Maximum number of candidate local CLI locations recorded per agent for conflict detection.
pub const MAX_DETECTED_CLI_LOCATIONS: usize = 16;

/// Origin category distinguishing Pamu's 5 first-class native integrations from ACP Registry entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum MarketplaceOrigin {
    Builtin,
    AcpRegistry,
}

/// Honest local-vs-remote version comparison state surfaced on every marketplace card and detail view.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub enum MarketplaceVersionState {
    NotInstalled,
    UpToDate,
    UpdateAvailable,
    InstalledUnknownVersion,
    InstalledButBroken,
}

/// Validated `npx` distribution descriptor extracted from an official ACP Registry entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpRegistryNpxDist {
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Validated `uvx` distribution descriptor extracted from an official ACP Registry entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpRegistryUvxDist {
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

/// Validated `binary` distribution descriptor for the current platform (discover-and-reuse only; never downloaded).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpRegistryBinaryDist {
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub platform: String,
}

/// Aggregated validated distribution channels available for one official ACP Registry agent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpRegistryDistribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npx: Option<AcpRegistryNpxDist>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uvx: Option<AcpRegistryUvxDist>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<AcpRegistryBinaryDist>,
}

/// Validated metadata record for one external agent published in the official ACP Registry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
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
/// with live local CLI discovery, version comparison, conflict detection, and configured instances.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct MarketplaceAgentEntry {
    pub id: String,
    pub origin: MarketplaceOrigin,
    pub driver: ProviderDriverKind,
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
    pub source: InstallSourceKind,
    pub recommended_action: RecommendedInstallAction,
    pub can_uninstall_automatically: bool,
    pub conflicts: InstallationConflictSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broken_reason: Option<String>,
    #[serde(default)]
    pub configured_instance_ids: Vec<String>,
}

/// Complete Agent Marketplace snapshot returned to the desktop UI, including offline cache indicators.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct MarketplaceCatalogSnapshot {
    pub entries: Vec<MarketplaceAgentEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number | null")]
    pub fetched_at_ms: Option<u64>,
    pub stale_offline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_error: Option<String>,
    #[ts(type = "number")]
    pub skipped_malformed_count: usize,
    #[ts(type = "number")]
    pub deduped_builtin_count: usize,
}

/// Request payload for executing standard ACP `agent` authentication (`authenticate(methodId)`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpAuthenticateRequest {
    pub instance_id: String,
    pub method_id: String,
}

/// Outcome returned after executing standard ACP `agent` authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpAuthenticateResult {
    pub instance_id: String,
    pub auth: ProviderAuthStatus,
}

/// Read-only terminal launch descriptor produced for ACP `terminal` interactive authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AcpTerminalAuthCommand {
    pub instance_id: String,
    pub method_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub display_command: String,
}
