//! SQLite v9 persistence for unified usage telemetry (`usage_records`),
//! midnight-aligned long-term rollups (`usage_daily_rollups`), and Fail-Closed external
//! CLI scan cursors (`usage_scan_cursors`).

mod queries;
mod records;
mod rollup;

use pamu_provider_api::UsageOrigin;
use rusqlite::Transaction;
use uuid::Uuid;

/// Input payload for idempotently inserting or upgrading one `usage_records` row.
#[derive(Clone, Debug)]
pub struct NewUsageRecordInput {
    pub dedup_key: String,
    pub origin: UsageOrigin,
    pub thread_id: Option<Uuid>,
    pub thread_title_snapshot: Option<String>,
    pub turn_id: Option<String>,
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
    pub provider_reported_cost_usd: Option<f64>,
}

/// Persisted incremental byte-offset and tail-fingerprint cursor for one external CLI log file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UsageScanCursor {
    pub file_path: String,
    pub provider: String,
    pub last_modified_ms: i64,
    pub byte_offset: u64,
    pub tail_fingerprint: String,
    pub parser_state: Option<String>,
    pub last_synced_at: i64,
}

/// Summary returned after one atomic midnight-aligned rollup-and-prune pass.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UsageRollupOutcome {
    pub rolled_up_records: u64,
    pub pruned_records: u64,
    pub upserted_rollup_buckets: u64,
}

/// Upgrades a v8 database linearly to v9: adds `turns.model_id` plus `usage_records`,
/// `usage_daily_rollups`, and `usage_scan_cursors` tables and indexes.
pub(in crate::storage) fn migrate_to_v9(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE turns ADD COLUMN model_id TEXT;
         CREATE TABLE usage_records (
             id TEXT PRIMARY KEY NOT NULL,
             dedup_key TEXT NOT NULL UNIQUE,
             origin TEXT NOT NULL CHECK (origin IN ('pamu', 'external_cli')),
             thread_id BLOB REFERENCES threads(id) ON DELETE SET NULL,
             thread_title_snapshot TEXT,
             turn_id TEXT,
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
             provider_reported_cost_usd REAL
         );
         CREATE INDEX idx_usage_records_completed_at
             ON usage_records(completed_at DESC);
         CREATE INDEX idx_usage_records_origin_completed
             ON usage_records(origin, completed_at DESC);
         CREATE INDEX idx_usage_records_thread
             ON usage_records(thread_id, completed_at DESC);
         CREATE INDEX idx_usage_records_provider_session
             ON usage_records(provider, native_session);
         CREATE TABLE usage_daily_rollups (
             date_local TEXT NOT NULL,
             origin TEXT NOT NULL CHECK (origin IN ('pamu', 'external_cli')),
             provider TEXT NOT NULL,
             instance_id TEXT NOT NULL DEFAULT '',
             model_id TEXT NOT NULL DEFAULT '',
             turn_count INTEGER NOT NULL DEFAULT 0,
             input_tokens INTEGER NOT NULL DEFAULT 0,
             output_tokens INTEGER NOT NULL DEFAULT 0,
             cache_read_tokens INTEGER NOT NULL DEFAULT 0,
             cache_write_tokens INTEGER NOT NULL DEFAULT 0,
             reasoning_tokens INTEGER NOT NULL DEFAULT 0,
             known_cost_usd REAL NOT NULL DEFAULT 0.0,
             estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
             cache_savings_usd REAL NOT NULL DEFAULT 0.0,
             known_cost_turns INTEGER NOT NULL DEFAULT 0,
             estimated_cost_turns INTEGER NOT NULL DEFAULT 0,
             unknown_cost_turns INTEGER NOT NULL DEFAULT 0,
             duration_ms_sum INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (date_local, origin, provider, instance_id, model_id)
         );
         CREATE INDEX idx_usage_daily_rollups_date
             ON usage_daily_rollups(date_local DESC, origin);
         CREATE TABLE usage_scan_cursors (
             file_path TEXT PRIMARY KEY NOT NULL,
             provider TEXT NOT NULL,
             last_modified_ms INTEGER NOT NULL,
             byte_offset INTEGER NOT NULL,
             tail_fingerprint TEXT NOT NULL,
             parser_state TEXT,
             last_synced_at INTEGER NOT NULL
         );
         CREATE INDEX idx_usage_scan_cursors_provider
             ON usage_scan_cursors(provider);",
    )
}

/// Resolves an epoch millisecond timestamp into the host's local ISO date (`YYYY-MM-DD`) via SQLite.
pub(super) fn sqlite_local_date(
    conn: &rusqlite::Connection,
    epoch_ms: i64,
) -> Result<String, rusqlite::Error> {
    conn.query_row(
        "SELECT date(?1 / 1000, 'unixepoch', 'localtime')",
        [epoch_ms],
        |row| row.get(0),
    )
}
