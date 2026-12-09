//! Atomic midnight-aligned daily rollup and pruning engine for `usage_records` (ADR 0016).
//! Enforces the 90-day retention window and 200,000-row hard cap while backfilling costs
//! from the active pricing catalog before raw rows are pruned.

use std::collections::BTreeMap;

use rusqlite::{Transaction, params};

use crate::{
    RuntimeError,
    storage::Store,
    support::time::shift_civil_date,
    usage::{PricingResolver, UsageCostSummary, UsagePolicy, UsageTokenBuckets},
};

use super::{UsageRollupOutcome, sqlite_local_date};

/// Raw row candidate selected for midnight-aligned aggregation into `usage_daily_rollups`.
struct RollupCandidateRow {
    id: String,
    date_local: String,
    origin: String,
    provider: String,
    instance_id: Option<String>,
    model_id: Option<String>,
    duration_ms: u64,
    tokens: UsageTokenBuckets,
    provider_reported_cost_usd: Option<f64>,
}

/// Composite aggregation key matching `usage_daily_rollups` PRIMARY KEY.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct RollupBucketKey {
    date_local: String,
    origin: String,
    provider: String,
    instance_id: String,
    model_id: String,
}

/// Aggregated numeric deltas to add to one `usage_daily_rollups` row.
#[derive(Default)]
struct RollupBucketDelta {
    turn_count: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    duration_ms_sum: u64,
}

/// Maps one SQLite candidate row into `RollupCandidateRow`.
fn read_candidate_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RollupCandidateRow> {
    let input_tokens = row.get::<_, i64>(7)?.max(0) as u64;
    let output_tokens = row.get::<_, i64>(8)?.max(0) as u64;
    let cache_read_tokens = row.get::<_, i64>(9)?.max(0) as u64;
    let cache_write_tokens = row.get::<_, i64>(10)?.max(0) as u64;
    let reasoning_tokens = row.get::<_, i64>(11)?.max(0) as u64;
    Ok(RollupCandidateRow {
        id: row.get(0)?,
        date_local: row.get(1)?,
        origin: row.get(2)?,
        provider: row.get(3)?,
        instance_id: row.get(4)?,
        model_id: row.get(5)?,
        duration_ms: row.get::<_, Option<i64>>(6)?.unwrap_or(0).max(0) as u64,
        tokens: UsageTokenBuckets::new(
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            reasoning_tokens,
        ),
        provider_reported_cost_usd: row.get(12)?,
    })
}

/// Selects rows older than `cutoff_date` plus oldest complete days (or oldest excess rows)
/// needed to keep remaining `usage_records` within `policy.raw_max_rows`.
fn select_rows_for_rollup(
    tx: &Transaction<'_>,
    today_local: &str,
    cutoff_date: &str,
    raw_max_rows: usize,
) -> Result<Vec<RollupCandidateRow>, rusqlite::Error> {
    let mut selected = Vec::new();
    let mut age_stmt = tx.prepare(
        "SELECT id, date(completed_at / 1000, 'unixepoch', 'localtime') AS date_local,
                origin, provider, instance_id, model_id, duration_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, provider_reported_cost_usd
         FROM usage_records
         WHERE date(completed_at / 1000, 'unixepoch', 'localtime') < ?1
         ORDER BY completed_at ASC, rowid ASC",
    )?;
    for row in age_stmt.query_map([cutoff_date], read_candidate_row)? {
        selected.push(row?);
    }
    drop(age_stmt);

    let total_rows: usize = tx
        .query_row("SELECT COUNT(*) FROM usage_records", [], |r| {
            r.get::<_, i64>(0)
        })?
        .max(0) as usize;
    let mut remaining = total_rows.saturating_sub(selected.len());
    if remaining <= raw_max_rows {
        return Ok(selected);
    }

    let mut day_counts_stmt = tx.prepare(
        "SELECT date(completed_at / 1000, 'unixepoch', 'localtime') AS date_local, COUNT(*)
         FROM usage_records
         WHERE date(completed_at / 1000, 'unixepoch', 'localtime') >= ?1
           AND date(completed_at / 1000, 'unixepoch', 'localtime') < ?2
         GROUP BY date_local
         ORDER BY date_local ASC",
    )?;
    let day_counts: Vec<(String, usize)> = day_counts_stmt
        .query_map(params![cutoff_date, today_local], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?.max(0) as usize,
            ))
        })?
        .collect::<Result<_, _>>()?;
    drop(day_counts_stmt);

    let mut extra_days = Vec::new();
    for (day, count) in day_counts {
        if remaining <= raw_max_rows {
            break;
        }
        extra_days.push(day);
        remaining = remaining.saturating_sub(count);
    }
    if !extra_days.is_empty() {
        append_complete_days_for_rollup(tx, &extra_days, &mut selected)?;
    }
    if remaining > raw_max_rows {
        append_today_excess_for_rollup(tx, today_local, remaining - raw_max_rows, &mut selected)?;
    }
    Ok(selected)
}

/// Appends every raw row belonging to the selected complete local days into `out`.
fn append_complete_days_for_rollup(
    tx: &Transaction<'_>,
    days: &[String],
    out: &mut Vec<RollupCandidateRow>,
) -> Result<(), rusqlite::Error> {
    let mut day_stmt = tx.prepare(
        "SELECT id, date(completed_at / 1000, 'unixepoch', 'localtime') AS date_local,
                origin, provider, instance_id, model_id, duration_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, provider_reported_cost_usd
         FROM usage_records
         WHERE date(completed_at / 1000, 'unixepoch', 'localtime') = ?1
         ORDER BY completed_at ASC, rowid ASC",
    )?;
    for day in days {
        for row in day_stmt.query_map([day], read_candidate_row)? {
            out.push(row?);
        }
    }
    Ok(())
}

/// Appends the oldest `excess` raw rows from `today_local` when today alone exceeds `raw_max_rows`.
fn append_today_excess_for_rollup(
    tx: &Transaction<'_>,
    today_local: &str,
    excess: usize,
    out: &mut Vec<RollupCandidateRow>,
) -> Result<(), rusqlite::Error> {
    let mut today_stmt = tx.prepare(
        "SELECT id, date(completed_at / 1000, 'unixepoch', 'localtime') AS date_local,
                origin, provider, instance_id, model_id, duration_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, provider_reported_cost_usd
         FROM usage_records
         WHERE date(completed_at / 1000, 'unixepoch', 'localtime') >= ?1
         ORDER BY completed_at ASC, rowid ASC
         LIMIT ?2",
    )?;
    for row in today_stmt.query_map(params![today_local, excess as i64], read_candidate_row)? {
        out.push(row?);
    }
    Ok(())
}

/// Resolves per-row pricing and aggregates candidates into daily rollup buckets and IDs to prune.
fn aggregate_rollup_buckets(
    candidates: Vec<RollupCandidateRow>,
    pricing: &dyn PricingResolver,
) -> (BTreeMap<RollupBucketKey, RollupBucketDelta>, Vec<String>) {
    let mut buckets: BTreeMap<RollupBucketKey, RollupBucketDelta> = BTreeMap::new();
    let mut ids_to_delete = Vec::with_capacity(candidates.len());
    for row in candidates {
        let resolved = pricing.resolve_record_cost(
            &row.provider,
            row.model_id.as_deref(),
            &row.tokens,
            row.provider_reported_cost_usd,
        );
        let key = RollupBucketKey {
            date_local: row.date_local,
            origin: row.origin,
            provider: row.provider,
            instance_id: row.instance_id.unwrap_or_default(),
            model_id: row.model_id.unwrap_or_default(),
        };
        let entry = buckets.entry(key).or_default();
        entry.turn_count = entry.turn_count.saturating_add(1);
        entry.tokens.add_assign(&row.tokens);
        entry.duration_ms_sum = entry.duration_ms_sum.saturating_add(row.duration_ms);
        entry.cost.add_resolved(resolved);
        ids_to_delete.push(row.id);
    }
    (buckets, ids_to_delete)
}

/// Upserts aggregated daily rollup deltas into `usage_daily_rollups` inside the caller's transaction.
fn upsert_rollup_buckets_tx(
    tx: &Transaction<'_>,
    buckets: &BTreeMap<RollupBucketKey, RollupBucketDelta>,
) -> Result<(), rusqlite::Error> {
    let mut upsert_stmt = tx.prepare(
        "INSERT INTO usage_daily_rollups (
             date_local, origin, provider, instance_id, model_id,
             turn_count, input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, reasoning_tokens, known_cost_usd,
             estimated_cost_usd, cache_savings_usd, known_cost_turns,
             estimated_cost_turns, unknown_cost_turns, duration_ms_sum
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_local, origin, provider, instance_id, model_id) DO UPDATE SET
             turn_count = turn_count + excluded.turn_count,
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
             cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
             reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
             known_cost_usd = known_cost_usd + excluded.known_cost_usd,
             estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd,
             cache_savings_usd = cache_savings_usd + excluded.cache_savings_usd,
             known_cost_turns = known_cost_turns + excluded.known_cost_turns,
             estimated_cost_turns = estimated_cost_turns + excluded.estimated_cost_turns,
             unknown_cost_turns = unknown_cost_turns + excluded.unknown_cost_turns,
             duration_ms_sum = duration_ms_sum + excluded.duration_ms_sum",
    )?;
    for (key, delta) in buckets {
        upsert_stmt.execute(params![
            &key.date_local,
            &key.origin,
            &key.provider,
            &key.instance_id,
            &key.model_id,
            delta.turn_count.min(i64::MAX as u64) as i64,
            delta.tokens.input_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.output_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.cache_read_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.cache_write_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.reasoning_tokens.min(i64::MAX as u64) as i64,
            delta.cost.known_cost_usd,
            delta.cost.estimated_cost_usd,
            delta.cost.cache_savings_usd,
            delta.cost.known_cost_turns.min(i64::MAX as u64) as i64,
            delta.cost.estimated_cost_turns.min(i64::MAX as u64) as i64,
            delta.cost.unknown_cost_turns.min(i64::MAX as u64) as i64,
            delta.duration_ms_sum.min(i64::MAX as u64) as i64,
        ])?;
    }
    Ok(())
}

impl Store {
    /// Atomically resolves pre-rollup prices, upserts `usage_daily_rollups`, and deletes rolled-up
    /// raw rows past `policy.raw_retention_days` or exceeding `policy.raw_max_rows`.
    pub fn rollup_and_prune_usage(
        &mut self,
        now_ms: i64,
        policy: UsagePolicy,
        pricing: &dyn PricingResolver,
    ) -> Result<UsageRollupOutcome, RuntimeError> {
        let today_local = sqlite_local_date(&self.connection, now_ms)?;
        let cutoff_date = shift_civil_date(&today_local, -(policy.raw_retention_days as i64))
            .unwrap_or_else(|| today_local.clone());

        let tx = self.connection.transaction()?;
        let candidates =
            select_rows_for_rollup(&tx, &today_local, &cutoff_date, policy.raw_max_rows)?;
        if candidates.is_empty() {
            return Ok(UsageRollupOutcome::default());
        }

        let (buckets, ids_to_delete) = aggregate_rollup_buckets(candidates, pricing);
        upsert_rollup_buckets_tx(&tx, &buckets)?;

        let mut pruned_records = 0u64;
        {
            let mut del_stmt = tx.prepare("DELETE FROM usage_records WHERE id = ?")?;
            for id in &ids_to_delete {
                pruned_records = pruned_records.saturating_add(del_stmt.execute([id])? as u64);
            }
        }

        let rolled_up_records = ids_to_delete.len() as u64;
        let upserted_rollup_buckets = buckets.len() as u64;
        tx.commit()?;
        self.record_write_tx();
        Ok(UsageRollupOutcome {
            rolled_up_records,
            pruned_records,
            upserted_rollup_buckets,
        })
    }
}
