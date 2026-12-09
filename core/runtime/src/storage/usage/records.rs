//! Idempotent writes for `usage_records`, `turns.model_id`, Pamu session ownership lookup,
//! Fail-Closed `usage_scan_cursors` access, and explicit local usage reset.

use std::collections::{HashMap, HashSet};

use pamu_provider_api::UsageOrigin;
use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, storage::Store, usage::UsageResetResult};

use super::{NewUsageRecordInput, UsageScanCursor};

/// Normalizes an optional string by trimming whitespace and dropping empty values.
fn clean_opt(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// Validates and normalizes an optional provider-reported USD cost (`> 0` and finite only).
fn clean_cost(value: Option<f64>) -> Option<f64> {
    value.filter(|cost| cost.is_finite() && *cost > 0.0)
}

/// Normalized SQL-ready field projection for inserting or updating a `usage_records` row.
struct PreparedUsageFields<'a> {
    dedup_key: &'a str,
    provider: &'a str,
    thread_title_snapshot: Option<String>,
    turn_id: Option<&'a str>,
    instance_id: Option<&'a str>,
    native_session: Option<&'a str>,
    model_id: Option<&'a str>,
    duration_ms: Option<i64>,
    cost: Option<f64>,
}

/// Resolves normalized fields and backfills `thread_title_snapshot` from `threads` when absent.
fn prepare_usage_fields<'a>(
    tx: &Transaction<'_>,
    input: &'a NewUsageRecordInput,
    dedup_key: &'a str,
    provider: &'a str,
) -> Result<PreparedUsageFields<'a>, rusqlite::Error> {
    let mut thread_title_snapshot =
        clean_opt(input.thread_title_snapshot.as_deref()).map(str::to_string);
    if thread_title_snapshot.is_none()
        && let Some(thread_id) = input.thread_id
    {
        thread_title_snapshot = tx
            .query_row("SELECT title FROM threads WHERE id = ?", [thread_id], |r| {
                r.get::<_, Option<String>>(0)
            })
            .optional()?
            .flatten();
    }
    Ok(PreparedUsageFields {
        dedup_key,
        provider,
        thread_title_snapshot,
        turn_id: clean_opt(input.turn_id.as_deref()),
        instance_id: clean_opt(input.instance_id.as_deref()),
        native_session: clean_opt(input.native_session.as_deref()),
        model_id: clean_opt(input.model_id.as_deref()),
        duration_ms: input.duration_ms.map(|ms| ms.min(i64::MAX as u64) as i64),
        cost: clean_cost(input.provider_reported_cost_usd),
    })
}

/// Inserts a brand-new `usage_records` row inside an open transaction.
fn insert_usage_record_tx(
    tx: &Transaction<'_>,
    input: &NewUsageRecordInput,
    f: &PreparedUsageFields<'_>,
) -> Result<(), rusqlite::Error> {
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO usage_records (
             id, dedup_key, origin, thread_id, thread_title_snapshot, turn_id,
             instance_id, provider, native_session, model_id, started_at, completed_at,
             duration_ms, input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, reasoning_tokens, provider_reported_cost_usd
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            f.dedup_key,
            input.origin.as_str(),
            input.thread_id,
            &f.thread_title_snapshot,
            f.turn_id,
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
            f.cost,
        ],
    )?;
    Ok(())
}

/// Updates an existing `usage_records` row in place without downgrading `pamu` attribution.
fn update_usage_record_tx(
    tx: &Transaction<'_>,
    input: &NewUsageRecordInput,
    f: &PreparedUsageFields<'_>,
) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE usage_records
         SET origin = ?,
             thread_id = COALESCE(?, thread_id),
             thread_title_snapshot = COALESCE(?, thread_title_snapshot),
             turn_id = COALESCE(?, turn_id),
             instance_id = COALESCE(?, instance_id),
             native_session = COALESCE(?, native_session),
             model_id = COALESCE(?, model_id),
             started_at = MIN(started_at, ?),
             completed_at = MAX(completed_at, ?),
             duration_ms = COALESCE(?, duration_ms),
             input_tokens = ?,
             output_tokens = ?,
             cache_read_tokens = ?,
             cache_write_tokens = ?,
             reasoning_tokens = ?,
             provider_reported_cost_usd = COALESCE(?, provider_reported_cost_usd)
         WHERE dedup_key = ?",
        params![
            input.origin.as_str(),
            input.thread_id,
            &f.thread_title_snapshot,
            f.turn_id,
            f.instance_id,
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
            f.cost,
            f.dedup_key,
        ],
    )?;
    Ok(())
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

    /// Idempotently upserts one row into `usage_records` keyed by `dedup_key`.
    /// Preserves `origin = 'pamu'` over `'external_cli'` so external scans never overwrite live Pamu facts.
    /// Returns `true` if a new row was inserted or an existing `external_cli` row was upgraded to `pamu`.
    pub fn upsert_usage_record(
        &mut self,
        input: &NewUsageRecordInput,
    ) -> Result<bool, RuntimeError> {
        let dedup_key = input.dedup_key.trim();
        let provider = input.provider.trim();
        if dedup_key.is_empty() || provider.is_empty() {
            return Ok(false);
        }
        let tx = self.connection.transaction()?;
        let existing_origin: Option<String> = tx
            .query_row(
                "SELECT origin FROM usage_records WHERE dedup_key = ?",
                [dedup_key],
                |row| row.get(0),
            )
            .optional()?;
        let fields = prepare_usage_fields(&tx, input, dedup_key, provider)?;
        let changed = match existing_origin.as_deref() {
            None => {
                insert_usage_record_tx(&tx, input, &fields)?;
                true
            }
            Some("pamu") if input.origin == UsageOrigin::ExternalCli => false,
            Some(prev) => {
                update_usage_record_tx(&tx, input, &fields)?;
                prev == "external_cli" && input.origin == UsageOrigin::Pamu
            }
        };
        tx.commit()?;
        self.record_write_tx();
        Ok(changed)
    }

    /// Returns all `(provider, native_session)` keys owned by Pamu across `threads`,
    /// `thread_session_bindings`, and live `usage_records` (`origin = 'pamu'`) to prevent
    /// external CLI scans from double-counting Pamu-generated sessions.
    pub fn list_pamu_owned_native_sessions(
        &self,
    ) -> Result<HashSet<(String, String)>, RuntimeError> {
        let mut owned = HashSet::new();
        let mut stmt = self.connection.prepare(
            "SELECT provider, native_session FROM threads WHERE native_session IS NOT NULL AND native_session != ''
             UNION
             SELECT provider, native_session FROM thread_session_bindings WHERE native_session IS NOT NULL AND native_session != ''
             UNION
             SELECT provider, native_session FROM usage_records WHERE origin = 'pamu' AND native_session IS NOT NULL AND native_session != ''",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            owned.insert(row?);
        }
        Ok(owned)
    }

    /// Loads all persisted external CLI scan cursors keyed by `file_path`.
    /// Propagates any SQLite or row-decoding error directly so callers enforce Fail-Closed semantics.
    pub fn load_usage_scan_cursors(
        &self,
    ) -> Result<HashMap<String, UsageScanCursor>, RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT file_path, provider, last_modified_ms, byte_offset, tail_fingerprint, parser_state, last_synced_at
             FROM usage_scan_cursors",
        )?;
        let rows = stmt.query_map([], |row| {
            let byte_offset: i64 = row.get(3)?;
            if byte_offset < 0 {
                return Err(rusqlite::Error::FromSqlConversionFailure(
                    3,
                    rusqlite::types::Type::Integer,
                    "negative byte_offset".into(),
                ));
            }
            Ok(UsageScanCursor {
                file_path: row.get(0)?,
                provider: row.get(1)?,
                last_modified_ms: row.get(2)?,
                byte_offset: byte_offset as u64,
                tail_fingerprint: row.get(4)?,
                parser_state: row.get(5)?,
                last_synced_at: row.get(6)?,
            })
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let cursor = row?;
            map.insert(cursor.file_path.clone(), cursor);
        }
        Ok(map)
    }

    /// Persists or advances one external CLI log file cursor inside `usage_scan_cursors`.
    pub fn upsert_usage_scan_cursor(
        &mut self,
        cursor: &UsageScanCursor,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO usage_scan_cursors (
                 file_path, provider, last_modified_ms, byte_offset, tail_fingerprint, parser_state, last_synced_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(file_path) DO UPDATE SET
                 provider = excluded.provider,
                 last_modified_ms = excluded.last_modified_ms,
                 byte_offset = excluded.byte_offset,
                 tail_fingerprint = excluded.tail_fingerprint,
                 parser_state = excluded.parser_state,
                 last_synced_at = excluded.last_synced_at",
            params![
                &cursor.file_path,
                &cursor.provider,
                cursor.last_modified_ms,
                cursor.byte_offset.min(i64::MAX as u64) as i64,
                &cursor.tail_fingerprint,
                &cursor.parser_state,
                cursor.last_synced_at,
            ],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }

    /// Atomically clears all local usage telemetry tables (`usage_records`, `usage_daily_rollups`,
    /// `usage_scan_cursors`) on explicit user confirmation.
    pub fn reset_local_usage_stats(&mut self) -> Result<UsageResetResult, RuntimeError> {
        let tx = self.connection.transaction()?;
        let deleted_raw_records = tx.execute("DELETE FROM usage_records", [])? as u64;
        let deleted_rollup_rows = tx.execute("DELETE FROM usage_daily_rollups", [])? as u64;
        let deleted_scan_cursors = tx.execute("DELETE FROM usage_scan_cursors", [])? as u64;
        tx.commit()?;
        self.record_write_tx();
        Ok(UsageResetResult {
            deleted_raw_records,
            deleted_rollup_rows,
            deleted_scan_cursors,
        })
    }

    /// Returns the most recently recorded non-empty `model_id` for a given `instance_id` or `provider`.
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
