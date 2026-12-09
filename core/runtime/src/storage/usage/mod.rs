//! SQLite persistence for single-source Pamu usage telemetry (`usage_records`) and
//! midnight-aligned long-term rollups (`usage_daily_rollups`) (ADR 0016).

mod queries;
mod records;
mod rollup;

use rusqlite::Transaction;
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
    pub native_session: Option<String>,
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

/// Creates the 1.0 `usage_records` (17 cols, STRICT) and `usage_daily_rollups` (18 cols,
/// STRICT, WITHOUT ROWID) tables and B-Tree range/filter indexes.
pub(in crate::storage) fn migrate_to_v9(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE turns ADD COLUMN model_id TEXT;
         CREATE TABLE usage_records (
             turn_id BLOB PRIMARY KEY NOT NULL,
             thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL,
             workspace_id BLOB REFERENCES workspaces(id) ON DELETE SET NULL,
             thread_title_snapshot TEXT,
             instance_id TEXT,
             provider TEXT NOT NULL,
             native_session TEXT,
             model_id TEXT,
             started_at INTEGER NOT NULL,
             completed_at INTEGER NOT NULL,
             duration_ms INTEGER,
             input_tokens INTEGER NOT NULL DEFAULT 0,
             output_tokens INTEGER NOT NULL DEFAULT 0,
             cache_read_tokens INTEGER NOT NULL DEFAULT 0,
             cache_write_tokens INTEGER NOT NULL DEFAULT 0,
             reasoning_tokens INTEGER NOT NULL DEFAULT 0,
             reported_cost_nanodollars INTEGER
         ) STRICT;
         CREATE INDEX idx_usage_records_completed_at
             ON usage_records(completed_at DESC);
         CREATE INDEX idx_usage_records_workspace_completed
             ON usage_records(workspace_id, completed_at DESC);
         CREATE INDEX idx_usage_records_thread
             ON usage_records(thread_id, completed_at DESC);
         CREATE INDEX idx_usage_records_provider_session
             ON usage_records(provider, native_session);
         CREATE TABLE usage_daily_rollups (
             date_local TEXT NOT NULL,
             workspace_id TEXT NOT NULL DEFAULT '',
             provider TEXT NOT NULL,
             instance_id TEXT NOT NULL DEFAULT '',
             model_id TEXT NOT NULL DEFAULT '',
             turn_count INTEGER NOT NULL DEFAULT 0,
             input_tokens INTEGER NOT NULL DEFAULT 0,
             output_tokens INTEGER NOT NULL DEFAULT 0,
             cache_read_tokens INTEGER NOT NULL DEFAULT 0,
             cache_write_tokens INTEGER NOT NULL DEFAULT 0,
             reasoning_tokens INTEGER NOT NULL DEFAULT 0,
             known_cost_nanodollars INTEGER NOT NULL DEFAULT 0,
             estimated_cost_nanodollars INTEGER NOT NULL DEFAULT 0,
             cache_savings_nanodollars INTEGER NOT NULL DEFAULT 0,
             known_cost_turns INTEGER NOT NULL DEFAULT 0,
             estimated_cost_turns INTEGER NOT NULL DEFAULT 0,
             unknown_cost_turns INTEGER NOT NULL DEFAULT 0,
             duration_ms_sum INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (date_local, workspace_id, provider, instance_id, model_id)
         ) STRICT, WITHOUT ROWID;
         CREATE INDEX idx_usage_daily_rollups_date
             ON usage_daily_rollups(date_local DESC, workspace_id);",
    )
}
