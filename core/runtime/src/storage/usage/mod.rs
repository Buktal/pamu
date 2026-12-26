//! SQLite persistence for single-source Pamu usage telemetry (`usage_records`) and
//! midnight-aligned long-term rollups (`usage_daily_rollups`) (ADR 0016).

mod dashboard_accumulator;
mod queries;
mod records;
mod rollup;

use uuid::Uuid;

/// Input payload for idempotently inserting or updating one Pamu turn row in `usage_records`.
#[derive(Clone, Debug)]
pub struct NewUsageRecordInput {
    pub turn_id: Uuid,
    pub thread_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub thread_title_snapshot: Option<String>,
    pub instance_id: Option<String>,
    pub provider: String,
    pub native_session_id: Option<String>,
    pub model_id: Option<String>,
    pub started_at: i64,
    pub completed_at: i64,
    pub duration_ms: Option<u64>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
    pub reported_cost_nanodollars: Option<i64>,
}

/// Summary returned after one atomic midnight-aligned rollup-and-prune pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UsageRollupOutcome {
    pub rolled_up_records: u64,
    pub pruned_records: u64,
    pub upserted_rollup_buckets: u64,
}
