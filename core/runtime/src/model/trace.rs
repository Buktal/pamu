//! Bounded read-only call-trace snapshot DTOs combining the latest retained preview-capped
//! turns with per-turn usage, cache-hit ratio, and three-state cost metrics.

use pamu_provider_api::CostConfidence;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::model::{Thread, Turn};
use crate::usage::{ThreadUsageSummary, UsageTokenBuckets};

/// Maximum number of most-recent turns returned in a single `ThreadTraceSnapshot`.
pub const MAX_THREAD_TRACE_TURNS: usize = 500;

/// Maximum number of clickable segments rendered in the dual-track Call Trace waterfall bar.
pub const MAX_THREAD_TRACE_WATERFALL_SEGMENTS: usize = 400;

/// Per-turn usage, latency, cache-hit ratio, and cost row attached to a `ThreadTraceSnapshot`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TurnTraceUsage {
    pub turn_id: Uuid,
    pub provider: String,
    pub model_id: Option<String>,
    pub duration_ms: Option<i64>,
    pub tokens: UsageTokenBuckets,
    pub cache_hit_rate: Option<f64>,
    pub cost_confidence: CostConfidence,
    pub cost_nanodollars: Option<i64>,
    pub cache_savings_nanodollars: i64,
}

/// Complete bounded chronological call-trace projection for one visible thread.
/// Completed reasoning and tool payloads stay capped to compact previews (`hasMoreDetail`)
/// so full bodies load on demand via `agent_get_turn_item_detail`.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTraceSnapshot {
    pub thread: Thread,
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub total_turn_count: u64,
    pub omitted_older_turn_count: u64,
    pub usage_summary: ThreadUsageSummary,
    pub turn_usage: Vec<TurnTraceUsage>,
}
