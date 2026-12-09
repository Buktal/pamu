//! Shared usage telemetry and pricing upper-bound contracts exchanged between protocol adapters,
//! the agent runtime, and desktop frontend projections (ADR 0016).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::CONTRACTS_FILE;

/// Maximum retention window (in local calendar days) for raw per-turn `usage_records` rows
/// before automatic midnight-aligned aggregation into `usage_daily_rollups`.
pub const USAGE_RAW_RETENTION_DAYS: u32 = 90;

/// Hard row ceiling for raw `usage_records`; oldest complete local days roll up and prune
/// whenever raw rows exceed this limit.
pub const USAGE_RAW_MAX_ROWS: usize = 200_000;

/// Default maximum number of threads returned in per-thread usage ranking views.
pub const USAGE_THREAD_RANKING_LIMIT: usize = 100;

/// Hard response size ceiling (16 MiB) when downloading the remote LiteLLM model pricing catalog.
pub const PRICING_CATALOG_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Time-to-live (24 hours) for a cached remote model pricing catalog before automatic refresh.
pub const PRICING_CATALOG_TTL_SECS: u64 = 24 * 60 * 60;

/// Cooldown window (60 seconds) after a failed remote pricing fetch before retrying.
pub const PRICING_SYNC_COOLDOWN_SECS: u64 = 60;

/// Request timeout (15 seconds) for fetching the remote model pricing catalog.
pub const PRICING_FETCH_TIMEOUT_SECS: u64 = 15;

/// Default open remote LiteLLM pricing catalog URL (overridable via `PAMU_PRICING_CATALOG_URL`).
pub const DEFAULT_PRICING_CATALOG_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/// Environment variable overriding the remote model pricing catalog URL for mirrors or tests.
pub const PRICING_CATALOG_URL_ENV_VAR: &str = "PAMU_PRICING_CATALOG_URL";

/// Maximum parallel file workers used while incrementally scanning external local CLI session logs.
pub const EXTERNAL_SCAN_CONCURRENCY: usize = 4;

/// Maximum wall-clock budget (30 seconds) for a single external CLI usage scan invocation.
pub const EXTERNAL_SCAN_TIMEOUT_SECS: u64 = 30;

/// Streaming read buffer chunk size (256 KiB) for incremental external CLI log parsing.
pub const EXTERNAL_SCAN_CHUNK_BYTES: usize = 256 * 1024;

/// Attribution tag identifying whether a usage record was captured live inside Pamu
/// or incrementally scanned from an external local CLI session log.
#[derive(
    Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, TS,
)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum UsageOrigin {
    #[default]
    Pamu,
    ExternalCli,
}

impl UsageOrigin {
    /// Returns the persisted lowercase snake_case identifier for this usage origin.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pamu => "pamu",
            Self::ExternalCli => "external_cli",
        }
    }

    /// Restores a usage origin from its persisted string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pamu" => Some(Self::Pamu),
            "external_cli" => Some(Self::ExternalCli),
            _ => None,
        }
    }
}

/// Three-state cost confidence level distinguishing provider-reported spend, catalog-estimated
/// spend, and unpriced/unknown usage (never disguising unpriced records as `$0`).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Hash, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CostConfidence {
    Known,
    Estimated,
    #[default]
    Unknown,
}

impl CostConfidence {
    /// Returns the persisted lowercase snake_case identifier for this cost confidence level.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Known => "known",
            Self::Estimated => "estimated",
            Self::Unknown => "unknown",
        }
    }

    /// Restores a cost confidence value from its persisted string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "known" => Some(Self::Known),
            "estimated" => Some(Self::Estimated),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// Normalized, non-overlapping per-turn token breakdown and optional provider-reported cost
/// emitted by provider adapters on `ProviderEvent::TurnUsageRecorded`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnUsageReport {
    #[serde(default)]
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[serde(default)]
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[serde(default)]
    #[ts(type = "number")]
    pub cache_read_tokens: u64,
    #[serde(default)]
    #[ts(type = "number")]
    pub cache_write_tokens: u64,
    #[serde(default)]
    #[ts(type = "number")]
    pub reasoning_tokens: u64,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub provider_reported_cost_usd: Option<f64>,
    #[serde(default)]
    #[ts(optional = nullable, type = "number | null")]
    pub duration_ms: Option<u64>,
}

impl TurnUsageReport {
    /// Returns the saturating sum across all five non-overlapping token buckets.
    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
            .saturating_add(self.reasoning_tokens)
    }

    /// Returns whether every token bucket is zero and no provider-reported cost was supplied.
    pub fn is_empty(&self) -> bool {
        self.total_tokens() == 0 && self.provider_reported_cost_usd.is_none()
    }
}
