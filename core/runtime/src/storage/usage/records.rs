//! Idempotent writes for `usage_records`, `turns.model_id`, and explicit local usage reset.

use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, storage::Store, usage::UsageResetResult};

use super::NewUsageRecordInput;

/// Normalizes an optional string by trimming whitespace and dropping empty values.
fn clean_opt(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// Normalizes an optional nanodollar cost (`> 0` only).
fn clean_cost_nanodollars(value: Option<i64>) -> Option<i64> {
    value.filter(|cost| *cost > 0)
}

/// Normalized SQL-ready field projection for inserting or updating a `usage_records` row.
struct PreparedUsageFields<'a> {
    provider: &'a str,
    workspace_id: Option<Uuid>,
    thread_title_snapshot: Option<String>,
    instance_id: Option<&'a str>,
    native_session: Option<&'a str>,
    model_id: Option<&'a str>,
    duration_ms: Option<i64>,
    reported_cost_nanodollars: Option<i64>,
}

/// Resolves normalized fields and backfills `workspace_id` / `thread_title_snapshot` from `threads` when absent.
fn prepare_usage_fields<'a>(
    tx: &Transaction<'_>,
    input: &'a NewUsageRecordInput,
    provider: &'a str,
) -> Result<PreparedUsageFields<'a>, rusqlite::Error> {
    let mut workspace_id = input.workspace_id;
    let mut thread_title_snapshot =
        clean_opt(input.thread_title_snapshot.as_deref()).map(str::to_string);
    if (workspace_id.is_none() || thread_title_snapshot.is_none())
        && let Some(thread_id) = input.thread_id
        && let Some((ws_id, title)) = tx
            .query_row(
                "SELECT workspace_id, title FROM threads WHERE id = ?",
                [thread_id],
                |r| Ok((r.get::<_, Option<Uuid>>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?
    {
        if workspace_id.is_none() {
            workspace_id = ws_id;
        }
        if thread_title_snapshot.is_none() {
            thread_title_snapshot = clean_opt(title.as_deref()).map(str::to_string);
        }
    }
    Ok(PreparedUsageFields {
        provider,
        workspace_id,
        thread_title_snapshot,
        instance_id: clean_opt(input.instance_id.as_deref()),
        native_session: clean_opt(input.native_session.as_deref()),
        model_id: clean_opt(input.model_id.as_deref()),
        duration_ms: input.duration_ms.map(|ms| ms.min(i64::MAX as u64) as i64),
        reported_cost_nanodollars: clean_cost_nanodollars(input.reported_cost_nanodollars),
    })
}

impl Store {
    /// Persists the observed `model_id` on a single `turns` row when non-empty.
    pub fn set_turn_model_id(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        model_id: &str,
    ) -> Result<(), RuntimeError> {
        let trimmed = model_id.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let tx = self.connection.transaction()?;
        tx.execute(
            "UPDATE turns SET model_id = ? WHERE thread_id = ? AND id = ?",
            params![trimmed, thread_id, turn_id],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }

    /// Idempotently upserts one row into `usage_records` keyed by `turn_id`.
    /// Returns `true` when a brand-new row was inserted, `false` when an existing turn was updated.
    pub fn upsert_usage_record(
        &mut self,
        input: &NewUsageRecordInput,
    ) -> Result<bool, RuntimeError> {
        let provider = input.provider.trim();
        if provider.is_empty() {
            return Ok(false);
        }
        let tx = self.connection.transaction()?;
        let existed = tx
            .query_row(
                "SELECT 1 FROM usage_records WHERE turn_id = ?",
                [input.turn_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        let f = prepare_usage_fields(&tx, input, provider)?;
        tx.execute(
            "INSERT INTO usage_records (
                 turn_id, thread_id, workspace_id, thread_title_snapshot, instance_id,
                 provider, native_session, model_id, started_at, completed_at, duration_ms,
                 input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                 reasoning_tokens, reported_cost_nanodollars
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(turn_id) DO UPDATE SET
                 thread_id = COALESCE(excluded.thread_id, thread_id),
                 workspace_id = COALESCE(excluded.workspace_id, workspace_id),
                 thread_title_snapshot = COALESCE(excluded.thread_title_snapshot, thread_title_snapshot),
                 instance_id = COALESCE(excluded.instance_id, instance_id),
                 native_session = COALESCE(excluded.native_session, native_session),
                 model_id = COALESCE(excluded.model_id, model_id),
                 started_at = MIN(started_at, excluded.started_at),
                 completed_at = MAX(completed_at, excluded.completed_at),
                 duration_ms = COALESCE(excluded.duration_ms, duration_ms),
                 input_tokens = excluded.input_tokens,
                 output_tokens = excluded.output_tokens,
                 cache_read_tokens = excluded.cache_read_tokens,
                 cache_write_tokens = excluded.cache_write_tokens,
                 reasoning_tokens = excluded.reasoning_tokens,
                 reported_cost_nanodollars = COALESCE(excluded.reported_cost_nanodollars, reported_cost_nanodollars)",
            params![
                input.turn_id,
                input.thread_id,
                f.workspace_id,
                &f.thread_title_snapshot,
                f.instance_id,
                f.provider,
                f.native_session,
                f.model_id,
                input.started_at,
                input.completed_at,
                f.duration_ms,
                input.input_tokens.min(i64::MAX as u64) as i64,
                input.output_tokens.min(i64::MAX as u64) as i64,
                input.cache_read_tokens.min(i64::MAX as u64) as i64,
                input.cache_write_tokens.min(i64::MAX as u64) as i64,
                input.reasoning_tokens.min(i64::MAX as u64) as i64,
                f.reported_cost_nanodollars,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(!existed)
    }

    /// Atomically clears all local usage telemetry tables (`usage_records`, `usage_daily_rollups`)
    /// on explicit user confirmation.
    pub fn reset_local_usage_stats(&mut self) -> Result<UsageResetResult, RuntimeError> {
        let tx = self.connection.transaction()?;
        let deleted_raw_records = tx.execute("DELETE FROM usage_records", [])? as u64;
        let deleted_rollup_rows = tx.execute("DELETE FROM usage_daily_rollups", [])? as u64;
        tx.commit()?;
        self.record_write_tx();
        Ok(UsageResetResult {
            deleted_raw_records,
            deleted_rollup_rows,
        })
    }

    /// Returns the most recently recorded non-empty `model_id` for a given `instance_id`.
    pub fn latest_observed_model_for_instance(
        &self,
        instance_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        self.connection
            .query_row(
                "SELECT model_id FROM usage_records
                 WHERE instance_id = ? AND model_id IS NOT NULL AND model_id != ''
                 ORDER BY completed_at DESC LIMIT 1",
                [instance_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(RuntimeError::from)
    }

    /// Returns `(raw_record_count, rollup_row_count)` across `usage_records` and `usage_daily_rollups`.
    pub fn usage_table_counts(&self) -> Result<(u64, u64), RuntimeError> {
        let raw: i64 =
            self.connection
                .query_row("SELECT COUNT(*) FROM usage_records", [], |r| r.get(0))?;
        let rollup: i64 =
            self.connection
                .query_row("SELECT COUNT(*) FROM usage_daily_rollups", [], |r| r.get(0))?;
        Ok((raw.max(0) as u64, rollup.max(0) as u64))
    }
}
