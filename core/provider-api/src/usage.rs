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

/// Hard upper bound on passive in-band quota windows retained per provider instance.
pub const QUOTA_WINDOWS_MAX_SLOTS: usize = 8;

/// Passive in-band quota window reported by a provider (e.g. Claude `rate_limit_event`,
/// Codex `account/rateLimits/updated`, or on-demand `agy usage --json`), never populated via background polling.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct QuotaWindowSlot {
    pub window_id: String,
    pub label: String,
    pub used_percent: Option<f64>,
    #[ts(type = "number | null")]
    pub reset_at_ms: Option<i64>,
}

/// Hard response size ceiling (16 MiB) when downloading the remote pricing catalog.
pub const PRICING_CATALOG_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Time-to-live (24 hours) for a cached remote model pricing catalog before automatic refresh.
pub const PRICING_CATALOG_TTL_SECS: u64 = 24 * 60 * 60;

/// Cooldown window (60 seconds) after a failed remote pricing fetch before retrying.
pub const PRICING_SYNC_COOLDOWN_SECS: u64 = 60;

/// Request timeout (15 seconds) for fetching the remote model pricing catalog.
pub const PRICING_FETCH_TIMEOUT_SECS: u64 = 15;

/// Default open remote pricing catalog URL (overridable via `PAMU_PRICING_CATALOG_URL`).
pub const DEFAULT_PRICING_CATALOG_URL: &str = "https://models.dev/api.json";

/// Environment variable overriding the remote model pricing catalog URL for mirrors or tests.
pub const PRICING_CATALOG_URL_ENV_VAR: &str = "PAMU_PRICING_CATALOG_URL";

/// Three-state cost confidence level distinguishing provider-reported spend, catalog-estimated
/// spend, and unpriced/unknown usage (never disguising unpriced records as `$0`).
#[derive(
    Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Hash, Serialize, TS, specta::Type,
)]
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
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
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

    /// Accumulates another step or message usage report into `self` using saturating token sums,
    /// latest non-empty `model_id`, additive `provider_reported_cost_usd`, and saturating `duration_ms`.
    pub fn accumulate(&mut self, other: Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(other.cache_write_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        if let Some(model) = other.model_id {
            self.model_id = Some(model);
        }
        if let Some(cost) = other.provider_reported_cost_usd {
            let prev = self.provider_reported_cost_usd.unwrap_or(0.0);
            self.provider_reported_cost_usd = Some(prev + cost);
        }
        if let Some(duration) = other.duration_ms {
            let prev = self.duration_ms.unwrap_or(0);
            self.duration_ms = Some(prev.saturating_add(duration));
        }
    }
}
