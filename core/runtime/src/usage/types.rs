//! Domain DTOs, aggregation accumulators, retention policy, and pricing resolver trait
//! for usage telemetry and runtime status (ADR 0016).

use pamu_provider_api::{
    CostConfidence, DEFAULT_PRICING_CATALOG_URL, FailureCategory, ProviderUnavailableKind,
    USAGE_RAW_MAX_ROWS, USAGE_RAW_RETENTION_DAYS, USAGE_THREAD_RANKING_LIMIT, UsageOrigin,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::model::CONTRACTS_FILE;

/// Runtime policy bounding raw usage retention, row cap, and thread ranking size.
/// Production hosts use `Default`; tests may tighten limits through `RuntimeOptions`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsagePolicy {
    pub raw_retention_days: u32,
    pub raw_max_rows: usize,
    pub thread_ranking_limit: usize,
}

impl Default for UsagePolicy {
    /// Returns the authoritative usage telemetry upper-bound constants (90d / 200,000 rows / Top 100).
    fn default() -> Self {
        Self {
            raw_retention_days: USAGE_RAW_RETENTION_DAYS,
            raw_max_rows: USAGE_RAW_MAX_ROWS,
            thread_ranking_limit: USAGE_THREAD_RANKING_LIMIT,
        }
    }
}

/// Origin filter applied across the unified `usage_records` + `usage_daily_rollups` dataset.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum UsageOriginFilter {
    #[default]
    All,
    Pamu,
    ExternalCli,
}

impl UsageOriginFilter {
    /// Returns whether `origin` is included under this filter.
    pub fn matches(self, origin: UsageOrigin) -> bool {
        match self {
            Self::All => true,
            Self::Pamu => origin == UsageOrigin::Pamu,
            Self::ExternalCli => origin == UsageOrigin::ExternalCli,
        }
    }
}

/// Date range selector for the Settings Usage Stats dashboard.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum UsageDateRange {
    #[serde(rename = "today")]
    Today,
    #[serde(rename = "7d")]
    Days7,
    #[default]
    #[serde(rename = "30d")]
    Days30,
    #[serde(rename = "all")]
    All,
}

impl UsageDateRange {
    /// Returns the number of local calendar days covered (inclusive of today), or `None` for `All`.
    pub fn window_days(self) -> Option<i64> {
        match self {
            Self::Today => Some(1),
            Self::Days7 => Some(7),
            Self::Days30 => Some(30),
            Self::All => None,
        }
    }
}

/// Query parameters for `agent_get_usage_dashboard`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageDashboardQuery {
    #[serde(default)]
    pub origin_filter: UsageOriginFilter,
    #[serde(default)]
    pub date_range: UsageDateRange,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub thread_limit: Option<u32>,
}

/// Non-overlapping five-bucket token totals plus their saturating sum.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageTokenBuckets {
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[ts(type = "number")]
    pub cache_read_tokens: u64,
    #[ts(type = "number")]
    pub cache_write_tokens: u64,
    #[ts(type = "number")]
    pub reasoning_tokens: u64,
    #[ts(type = "number")]
    pub total_tokens: u64,
}

impl UsageTokenBuckets {
    /// Constructs a normalized bucket struct with computed `total_tokens`.
    pub fn new(
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_write_tokens: u64,
        reasoning_tokens: u64,
    ) -> Self {
        let total_tokens = input_tokens
            .saturating_add(output_tokens)
            .saturating_add(cache_read_tokens)
            .saturating_add(cache_write_tokens)
            .saturating_add(reasoning_tokens);
        Self {
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            reasoning_tokens,
            total_tokens,
        }
    }

    /// Accumulates another token bucket into `self` with saturating arithmetic.
    pub fn add_assign(&mut self, other: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(other.cache_write_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(other.reasoning_tokens);
        self.total_tokens = self
            .input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
            .saturating_add(self.reasoning_tokens);
    }

    /// Computes prompt cache hit ratio `cache_read / (input + cache_read + cache_write)` when input > 0.
    pub fn cache_hit_rate(&self) -> Option<f64> {
        let denom = self
            .input_tokens
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens);
        if denom == 0 || self.cache_read_tokens == 0 {
            return None;
        }
        Some((self.cache_read_tokens as f64) / (denom as f64))
    }
}

/// Three-state cost summary keeping known, estimated, and unknown turn counts explicitly separated.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageCostSummary {
    pub confidence: CostConfidence,
    pub known_cost_usd: f64,
    pub estimated_cost_usd: f64,
    pub total_priced_cost_usd: Option<f64>,
    pub cache_savings_usd: f64,
    #[ts(type = "number")]
    pub known_cost_turns: u64,
    #[ts(type = "number")]
    pub estimated_cost_turns: u64,
    #[ts(type = "number")]
    pub unknown_cost_turns: u64,
}

impl UsageCostSummary {
    /// Finalizes `confidence` and `total_priced_cost_usd` from accumulated turn counts and amounts.
    /// Strict three-state honesty: when all turns are unknown (or zero priced turns), returns
    /// `CostConfidence::Unknown` and `total_priced_cost_usd = None` (never `$0`).
    pub fn finalize(&mut self) {
        let priced_turns = self
            .known_cost_turns
            .saturating_add(self.estimated_cost_turns);
        if priced_turns == 0 {
            self.confidence = CostConfidence::Unknown;
            self.total_priced_cost_usd = None;
        } else if self.estimated_cost_turns == 0 && self.unknown_cost_turns == 0 {
            self.confidence = CostConfidence::Known;
            self.total_priced_cost_usd = Some(self.known_cost_usd);
        } else {
            self.confidence = CostConfidence::Estimated;
            self.total_priced_cost_usd = Some(self.known_cost_usd + self.estimated_cost_usd);
        }
    }

    /// Merges one resolved single-record cost into this summary.
    pub fn add_resolved(&mut self, resolved: ResolvedRecordCost) {
        self.cache_savings_usd += resolved.cache_savings_usd.max(0.0);
        match resolved.confidence {
            CostConfidence::Known => {
                self.known_cost_usd += resolved.cost_usd.unwrap_or(0.0).max(0.0);
                self.known_cost_turns = self.known_cost_turns.saturating_add(1);
            }
            CostConfidence::Estimated => {
                self.estimated_cost_usd += resolved.cost_usd.unwrap_or(0.0).max(0.0);
                self.estimated_cost_turns = self.estimated_cost_turns.saturating_add(1);
            }
            CostConfidence::Unknown => {
                self.unknown_cost_turns = self.unknown_cost_turns.saturating_add(1);
            }
        }
    }

    /// Merges a pre-aggregated rollup cost row into this summary.
    pub fn add_rollup_costs(
        &mut self,
        known_cost_usd: f64,
        estimated_cost_usd: f64,
        cache_savings_usd: f64,
        known_cost_turns: u64,
        estimated_cost_turns: u64,
        unknown_cost_turns: u64,
    ) {
        self.known_cost_usd += known_cost_usd.max(0.0);
        self.estimated_cost_usd += estimated_cost_usd.max(0.0);
        self.cache_savings_usd += cache_savings_usd.max(0.0);
        self.known_cost_turns = self.known_cost_turns.saturating_add(known_cost_turns);
        self.estimated_cost_turns = self
            .estimated_cost_turns
            .saturating_add(estimated_cost_turns);
        self.unknown_cost_turns = self.unknown_cost_turns.saturating_add(unknown_cost_turns);
    }

    /// Merges another accumulated `UsageCostSummary` into `self`.
    pub fn merge_summary(&mut self, other: &Self) {
        self.add_rollup_costs(
            other.known_cost_usd,
            other.estimated_cost_usd,
            other.cache_savings_usd,
            other.known_cost_turns,
            other.estimated_cost_turns,
            other.unknown_cost_turns,
        );
    }
}

/// Top-level five-card summary metrics for the selected origin filter and date range.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageSummary {
    #[ts(type = "number")]
    pub total_turns: u64,
    pub active_days: u32,
    pub active_providers: u32,
    pub active_models: u32,
    pub tokens: UsageTokenBuckets,
    pub cache_hit_rate: Option<f64>,
    pub cost: UsageCostSummary,
    #[ts(type = "number")]
    pub duration_ms_sum: u64,
}

/// One local calendar day data point in the daily trend chart.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageDailyPoint {
    pub date: String,
    #[ts(type = "number")]
    pub turns: u64,
    pub tokens: UsageTokenBuckets,
    pub cost: UsageCostSummary,
}

/// One day cell in the 365-day annual activity heatmap.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageHeatmapDay {
    pub date: String,
    #[ts(type = "number")]
    pub turns: u64,
    #[ts(type = "number")]
    pub total_tokens: u64,
    pub cost_confidence: CostConfidence,
    pub total_priced_cost_usd: Option<f64>,
}

/// Aggregated usage row grouped by provider (and optional instance ID).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageProviderBreakdown {
    pub provider: String,
    pub instance_id: Option<String>,
    #[ts(type = "number")]
    pub turns: u64,
    pub tokens: UsageTokenBuckets,
    pub cache_hit_rate: Option<f64>,
    pub cost: UsageCostSummary,
    #[ts(type = "number")]
    pub pamu_turns: u64,
    #[ts(type = "number")]
    pub external_cli_turns: u64,
}

/// Aggregated usage row grouped by observed model ID and provider.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageModelBreakdown {
    pub model_id: String,
    pub provider: String,
    #[ts(type = "number")]
    pub turns: u64,
    pub tokens: UsageTokenBuckets,
    pub token_share: f64,
    pub cache_hit_rate: Option<f64>,
    pub cost: UsageCostSummary,
}

/// Per-thread usage ranking entry (capped at `USAGE_THREAD_RANKING_LIMIT`), retaining deleted threads
/// via `thread_title_snapshot` and `thread_deleted = true`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageThreadBreakdown {
    pub thread_id: Option<Uuid>,
    pub thread_title: Option<String>,
    pub thread_deleted: bool,
    pub provider: String,
    pub instance_id: Option<String>,
    pub origin: UsageOrigin,
    #[ts(type = "number")]
    pub turns: u64,
    pub tokens: UsageTokenBuckets,
    pub cost: UsageCostSummary,
    #[ts(type = "number")]
    pub last_completed_at: i64,
}

/// Status of the remote dynamic model pricing catalog and local disk cache.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PricingSyncStatus {
    #[ts(type = "number | null")]
    pub synced_at_ms: Option<i64>,
    pub model_count: u32,
    pub source_url: String,
    pub using_cached_fallback: bool,
    #[ts(type = "number | null")]
    pub cooldown_until_ms: Option<i64>,
    pub last_error: Option<String>,
}

impl Default for PricingSyncStatus {
    /// Returns an initial unsynced pricing status pointing at the default LiteLLM catalog URL.
    fn default() -> Self {
        Self {
            synced_at_ms: None,
            model_count: 0,
            source_url: DEFAULT_PRICING_CATALOG_URL.to_string(),
            using_cached_fallback: false,
            cooldown_until_ms: None,
            last_error: None,
        }
    }
}

/// Status summary of the incremental external CLI log scanner.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExternalScanStatus {
    #[ts(type = "number | null")]
    pub last_scanned_at_ms: Option<i64>,
    pub scanned_files: u32,
    #[ts(type = "number")]
    pub imported_records: u64,
    #[ts(type = "number")]
    pub skipped_malformed_lines: u64,
    pub timed_out: bool,
    pub aborted_fail_closed: bool,
    pub last_error: Option<String>,
}

/// Complete Settings Usage Stats payload combining raw `usage_records` and `usage_daily_rollups`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageDashboardSnapshot {
    pub origin_filter: UsageOriginFilter,
    pub date_range: UsageDateRange,
    pub summary: UsageSummary,
    pub daily_series: Vec<UsageDailyPoint>,
    pub heatmap_days: Vec<UsageHeatmapDay>,
    pub providers: Vec<UsageProviderBreakdown>,
    pub models: Vec<UsageModelBreakdown>,
    pub threads: Vec<UsageThreadBreakdown>,
    pub pricing_status: PricingSyncStatus,
    pub scan_status: ExternalScanStatus,
    #[ts(type = "number")]
    pub raw_record_count: u64,
    #[ts(type = "number")]
    pub rollup_row_count: u64,
}

/// Lightweight per-thread cumulative usage summary rendered inside the composer popover.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadUsageSummary {
    pub thread_id: Uuid,
    #[ts(type = "number")]
    pub turns: u64,
    pub tokens: UsageTokenBuckets,
    pub cache_hit_rate: Option<f64>,
    pub cost: UsageCostSummary,
    pub latest_model_id: Option<String>,
    #[ts(type = "number | null")]
    pub last_completed_at: Option<i64>,
}

/// Row counts cleared by explicit user-triggered `reset_usage_stats`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UsageResetResult {
    #[ts(type = "number")]
    pub deleted_raw_records: u64,
    #[ts(type = "number")]
    pub deleted_rollup_rows: u64,
    #[ts(type = "number")]
    pub deleted_scan_cursors: u64,
}

/// Reserved optional contract slot for future opt-in subscription quota window probing (ADR 0016).
/// Remains empty while opt-in quota probing is disabled; never populated via unsolicited background network polling.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct QuotaWindowSlot {
    pub window_id: String,
    pub label: String,
    pub used_percent: Option<f64>,
    #[ts(type = "number | null")]
    pub reset_at_ms: Option<i64>,
}

/// Most recent structured turn failure observed on a provider instance for Runtime Status display.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RuntimeInstanceFailureSummary {
    pub category: FailureCategory,
    pub code: Option<String>,
    pub summary: String,
    pub error_id: Uuid,
    pub retryable: bool,
    #[ts(type = "number | null")]
    pub reset_at_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub retry_after_ms: Option<u64>,
    #[ts(type = "number")]
    pub occurred_at_ms: i64,
    pub thread_id: Option<Uuid>,
}

/// Runtime readiness and latest failure diagnostic card for one configured provider instance.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderRuntimeStatusItem {
    pub instance_id: String,
    pub display_name: String,
    pub provider: String,
    pub enabled: bool,
    pub available: bool,
    pub unavailable_kind: Option<ProviderUnavailableKind>,
    pub status_message: Option<String>,
    pub latest_model_id: Option<String>,
    #[ts(type = "number | null")]
    pub last_probe_at_ms: Option<i64>,
    pub last_failure: Option<RuntimeInstanceFailureSummary>,
    pub quota_windows: Vec<QuotaWindowSlot>,
}

/// Runtime status view snapshot listing all enabled provider instances, recent failures,
/// pricing catalog sync status, and external scan status.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RuntimeStatusSnapshot {
    #[ts(type = "number")]
    pub generated_at_ms: i64,
    pub instances: Vec<ProviderRuntimeStatusItem>,
    pub pricing_status: PricingSyncStatus,
    pub scan_status: ExternalScanStatus,
}

/// Resolved per-record cost calculation produced by `PricingResolver`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ResolvedRecordCost {
    pub confidence: CostConfidence,
    pub cost_usd: Option<f64>,
    pub cache_savings_usd: f64,
}

impl ResolvedRecordCost {
    /// Returns an honest unknown cost result (no `$0` fabrication).
    pub fn unknown() -> Self {
        Self {
            confidence: CostConfidence::Unknown,
            cost_usd: None,
            cache_savings_usd: 0.0,
        }
    }
}

/// Resolves per-record three-state cost (`known > estimated > unknown`) and cache savings
/// from provider-reported cost or a dynamic model pricing catalog.
pub trait PricingResolver: Send + Sync {
    /// Resolves cost confidence, USD amount, and prompt-cache savings for a single usage record.
    fn resolve_record_cost(
        &self,
        provider: &str,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        provider_reported_cost_usd: Option<f64>,
    ) -> ResolvedRecordCost;
}

/// Baseline resolver honoring provider-reported costs (`known`) and returning `unknown` otherwise.
/// Used before a remote pricing catalog is synced or in tests without pricing fixtures.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopPricingResolver;

impl PricingResolver for NoopPricingResolver {
    /// Returns `Known` when a positive/finite provider-reported cost exists, else `Unknown`.
    fn resolve_record_cost(
        &self,
        _provider: &str,
        _model_id: Option<&str>,
        _tokens: &UsageTokenBuckets,
        provider_reported_cost_usd: Option<f64>,
    ) -> ResolvedRecordCost {
        match provider_reported_cost_usd {
            Some(cost) if cost.is_finite() && cost > 0.0 => ResolvedRecordCost {
                confidence: CostConfidence::Known,
                cost_usd: Some(cost),
                cache_savings_usd: 0.0,
            },
            _ => ResolvedRecordCost::unknown(),
        }
    }
}
