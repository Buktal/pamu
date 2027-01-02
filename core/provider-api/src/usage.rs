//! Shared usage telemetry and pricing upper-bound contracts exchanged between protocol adapters,
//! the agent runtime, and desktop frontend projections (ADR 0016).

use serde::{Deserialize, Serialize};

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
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindowSlot {
    pub window_id: String,
    pub label: String,
    pub used_percent: Option<f64>,
    pub reset_at_ms: Option<i64>,
}

/// Hard response size ceiling (16 MiB) when downloading the remote pricing catalog.
pub const PRICING_CATALOG_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Time-to-live (24 hours) for a cached remote model pricing catalog before automatic refresh.
pub const PRICING_CATALOG_TTL_SECS: u64 = 24 * 60 * 60;

/// Cooldown window (60 seconds) after a failed remote pricing fetch before retrying.
pub const PRICING_SYNC_COOLDOWN_SECS: u64 = 60;

/// Request timeout (60 seconds) for fetching the remote model pricing catalog.
pub const PRICING_FETCH_TIMEOUT_SECS: u64 = 60;

/// Default fixed-point billing multiplier in basis points (`10_000` bps = `1.0x`).
pub const DEFAULT_COST_MULTIPLIER_BPS: u32 = 10_000;

/// Minimum allowed fixed-point billing multiplier in basis points (`100` bps = `0.01x`).
pub const MIN_COST_MULTIPLIER_BPS: u32 = 100;

/// Maximum allowed fixed-point billing multiplier in basis points (`1_000_000` bps = `100.0x`).
pub const MAX_COST_MULTIPLIER_BPS: u32 = 1_000_000;

/// Maximum allowed manual per-1M-token rate in nanodollars (`$1,000,000 / 1M tokens`,
/// exact in IEEE-754 numbers and overflow-free in `i128` multiplication).
pub const MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION: i64 = 1_000_000_000_000_000;

/// Strips common trailing date (`-20250514`, `@20250514`), `:thinking`, or `-latest` suffixes.
pub fn strip_model_version_suffix(model: &str) -> Option<&str> {
    for suffix in [":thinking", "-latest"] {
        if let Some(base) = model.strip_suffix(suffix) {
            return Some(base);
        }
    }
    if model.len() > 9 {
        let split = model.len() - 9;
        let bytes = model.as_bytes();
        if (bytes[split] == b'-' || bytes[split] == b'@')
            && bytes[split + 1..].iter().all(u8::is_ascii_digit)
        {
            return Some(&model[..split]);
        }
    }
    None
}

/// Default open remote pricing catalog URL (overridable via `PAMU_PRICING_CATALOG_URL`).
pub const DEFAULT_PRICING_CATALOG_URL: &str = "https://models.dev/api.json";

/// Environment variable overriding the remote model pricing catalog URL for mirrors or tests.
pub const PRICING_CATALOG_URL_ENV_VAR: &str = "PAMU_PRICING_CATALOG_URL";

/// Three-state cost confidence level distinguishing provider-reported spend, catalog-estimated
/// spend, and unpriced/unknown usage (never disguising unpriced records as `$0`).
#[derive(
    Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Hash, Serialize, specta::Type,
)]
#[serde(rename_all = "snake_case")]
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
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsageReport {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
    #[serde(default)]
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub provider_reported_cost_usd: Option<f64>,
    #[serde(default)]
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
