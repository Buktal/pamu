//! Atomic midnight-aligned daily rollup and pruning engine for `usage_records` (ADR 0016).
//! Uses `jiff`-computed local midnight epoch boundaries `[start_ms, end_ms)` so all queries
//! hit B-Tree indexes, and stores daily sums in integer nanodollars keyed with `workspace_id`.

use std::collections::BTreeMap;

use jiff::Span;
use rusqlite::{Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::Store,
    support::time::{local_civil_date, local_date_string, local_day_start_epoch_ms},
    usage::{PricingResolver, UsageCostSummary, UsagePolicy, UsageTokenBuckets},
};

use super::UsageRollupOutcome;

/// Raw row candidate selected for midnight-aligned aggregation into `usage_daily_rollups`.
struct RollupCandidateRow {
    turn_id: Uuid,
    local_date: String,
    workspace_id: Uuid,
    provider_id: String,
    instance_id: Option<String>,
    model_id: Option<String>,
    duration_ms: u64,
    tokens: UsageTokenBuckets,
    reported_cost_nanodollars: Option<i64>,
}

/// Composite aggregation key matching `usage_daily_rollups` PRIMARY KEY.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct RollupBucketKey {
    local_date: String,
    workspace_id: Uuid,
    provider_id: String,
    instance_id: String,
    model_id: String,
}

/// Aggregated numeric deltas to add to one `usage_daily_rollups` row.
#[derive(Default)]
struct RollupBucketDelta {
    turn_count: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    total_duration_ms: u64,
}

/// Maps one SQLite candidate row into `RollupCandidateRow`, deriving `local_date` via `jiff`.
fn read_candidate_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RollupCandidateRow> {
    let completed_at: i64 = row.get(2)?;
    let workspace_id: Option<Uuid> = row.get(1)?;
    let tokens = UsageTokenBuckets::new(
        row.get::<_, i64>(7)?.max(0) as u64,
        row.get::<_, i64>(8)?.max(0) as u64,
        row.get::<_, i64>(9)?.max(0) as u64,
        row.get::<_, i64>(10)?.max(0) as u64,
        row.get::<_, i64>(11)?.max(0) as u64,
    );
    Ok(RollupCandidateRow {
        turn_id: row.get(0)?,
        local_date: local_date_string(completed_at),
        workspace_id: workspace_id.unwrap_or(Uuid::nil()),
        provider_id: row.get(3)?,
        instance_id: row.get(4)?,
        model_id: row.get(5)?,
        duration_ms: row.get::<_, Option<i64>>(6)?.unwrap_or(0).max(0) as u64,
        tokens,
        reported_cost_nanodollars: row.get(12)?,
    })
}

/// Selects rows older than `cutoff_start_ms` plus oldest complete local days (or today excess rows)
/// needed to keep remaining `usage_records` within `policy.raw_max_rows`, using indexed `completed_at` bounds.
fn select_rows_for_rollup(
    tx: &Transaction<'_>,
    today_start_ms: i64,
    cutoff_start_ms: i64,
    raw_max_rows: usize,
) -> Result<Vec<RollupCandidateRow>, rusqlite::Error> {
    let mut selected = Vec::new();
    let mut age_stmt = tx.prepare(
        "SELECT turn_id, workspace_id, completed_at, provider_id, instance_id, model_id, duration_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, reported_cost_nanodollars
         FROM usage_records
         WHERE completed_at < ?1
         ORDER BY completed_at ASC, turn_id ASC",
    )?;
    for row in age_stmt.query_map([cutoff_start_ms], read_candidate_row)? {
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

    // Scan timestamps in `[cutoff_start_ms, today_start_ms)` via the B-Tree index and group by local day in Rust.
    let mut window_stmt = tx.prepare(
        "SELECT completed_at FROM usage_records
         WHERE completed_at >= ?1 AND completed_at < ?2
         ORDER BY completed_at ASC, turn_id ASC",
    )?;
    let mut day_counts: BTreeMap<jiff::civil::Date, usize> = BTreeMap::new();
    for ts in window_stmt.query_map(params![cutoff_start_ms, today_start_ms], |row| {
        row.get::<_, i64>(0)
    })? {
        let day = local_civil_date(ts?);
        *day_counts.entry(day).or_default() += 1;
    }
    drop(window_stmt);

    let mut extra_end_ms: Option<i64> = None;
    for (day, count) in day_counts {
        if remaining <= raw_max_rows {
            break;
        }
        let next_day = day.tomorrow().unwrap_or(day);
        extra_end_ms = Some(local_day_start_epoch_ms(next_day).min(today_start_ms));
        remaining = remaining.saturating_sub(count);
    }
    if let Some(end_ms) = extra_end_ms
        && end_ms > cutoff_start_ms
    {
        let mut range_stmt = tx.prepare(
            "SELECT turn_id, workspace_id, completed_at, provider_id, instance_id, model_id, duration_ms,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                    reasoning_tokens, reported_cost_nanodollars
             FROM usage_records
             WHERE completed_at >= ?1 AND completed_at < ?2
             ORDER BY completed_at ASC, turn_id ASC",
        )?;
        for row in range_stmt.query_map(params![cutoff_start_ms, end_ms], read_candidate_row)? {
            selected.push(row?);
        }
    }
    if remaining > raw_max_rows {
        append_today_excess_for_rollup(
            tx,
            today_start_ms,
            remaining - raw_max_rows,
            &mut selected,
        )?;
    }
    Ok(selected)
}

/// Appends the oldest `excess` raw rows from today when today alone exceeds `raw_max_rows`.
fn append_today_excess_for_rollup(
    tx: &Transaction<'_>,
    today_start_ms: i64,
    excess: usize,
    out: &mut Vec<RollupCandidateRow>,
) -> Result<(), rusqlite::Error> {
    let mut today_stmt = tx.prepare(
        "SELECT turn_id, workspace_id, completed_at, provider_id, instance_id, model_id, duration_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, reported_cost_nanodollars
         FROM usage_records
         WHERE completed_at >= ?1
         ORDER BY completed_at ASC, turn_id ASC
         LIMIT ?2",
    )?;
    for row in today_stmt.query_map(params![today_start_ms, excess as i64], read_candidate_row)? {
        out.push(row?);
    }
    Ok(())
}

/// Resolves per-row pricing and aggregates candidates into daily rollup buckets and `turn_id`s to prune.
fn aggregate_rollup_buckets(
    candidates: Vec<RollupCandidateRow>,
    pricing: &dyn PricingResolver,
) -> (BTreeMap<RollupBucketKey, RollupBucketDelta>, Vec<Uuid>) {
    let mut buckets: BTreeMap<RollupBucketKey, RollupBucketDelta> = BTreeMap::new();
    let mut ids_to_delete = Vec::with_capacity(candidates.len());
    for row in candidates {
        let resolved = pricing.resolve_record_cost(
            &row.provider_id,
            row.instance_id.as_deref(),
            row.model_id.as_deref(),
            &row.tokens,
            row.reported_cost_nanodollars,
        );
        let key = RollupBucketKey {
            local_date: row.local_date,
            workspace_id: row.workspace_id,
            provider_id: row.provider_id,
            instance_id: row.instance_id.unwrap_or_default(),
            model_id: row.model_id.unwrap_or_default(),
        };
        let entry = buckets.entry(key).or_default();
        entry.turn_count = entry.turn_count.saturating_add(1);
        entry.tokens.add_assign(&row.tokens);
        entry.total_duration_ms = entry.total_duration_ms.saturating_add(row.duration_ms);
        entry.cost.add_resolved(resolved);
        ids_to_delete.push(row.turn_id);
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
             local_date, workspace_id, provider_id, instance_id, model_id,
             turn_count, input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, reasoning_tokens, known_cost_nanodollars,
             estimated_cost_nanodollars, cache_savings_nanodollars, known_cost_turn_count,
             estimated_cost_turn_count, unknown_cost_turn_count, total_duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(local_date, workspace_id, provider_id, instance_id, model_id) DO UPDATE SET
             turn_count = turn_count + excluded.turn_count,
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
             cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
             reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
             known_cost_nanodollars = known_cost_nanodollars + excluded.known_cost_nanodollars,
             estimated_cost_nanodollars = estimated_cost_nanodollars + excluded.estimated_cost_nanodollars,
             cache_savings_nanodollars = cache_savings_nanodollars + excluded.cache_savings_nanodollars,
             known_cost_turn_count = known_cost_turn_count + excluded.known_cost_turn_count,
             estimated_cost_turn_count = estimated_cost_turn_count + excluded.estimated_cost_turn_count,
             unknown_cost_turn_count = unknown_cost_turn_count + excluded.unknown_cost_turn_count,
             total_duration_ms = total_duration_ms + excluded.total_duration_ms",
    )?;
    for (key, delta) in buckets {
        upsert_stmt.execute(params![
            &key.local_date,
            key.workspace_id,
            &key.provider_id,
            &key.instance_id,
            &key.model_id,
            delta.turn_count.min(i64::MAX as u64) as i64,
            delta.tokens.input_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.output_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.cache_read_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.cache_write_tokens.min(i64::MAX as u64) as i64,
            delta.tokens.reasoning_tokens.min(i64::MAX as u64) as i64,
            delta.cost.known_cost_nanodollars,
            delta.cost.estimated_cost_nanodollars,
            delta.cost.cache_savings_nanodollars,
            delta.cost.known_cost_turns.min(i64::MAX as u64) as i64,
            delta.cost.estimated_cost_turns.min(i64::MAX as u64) as i64,
            delta.cost.unknown_cost_turns.min(i64::MAX as u64) as i64,
            delta.total_duration_ms.min(i64::MAX as u64) as i64,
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
        let today = local_civil_date(now_ms);
        let retention_days = i64::from(policy.raw_retention_days);
        let cutoff_date = today
            .checked_sub(Span::new().days(retention_days))
            .unwrap_or(today);
        let today_start_ms = local_day_start_epoch_ms(today);
        let cutoff_start_ms = local_day_start_epoch_ms(cutoff_date);

        let tx = self.write_tx()?;
        let candidates =
            select_rows_for_rollup(&tx, today_start_ms, cutoff_start_ms, policy.raw_max_rows)?;
        if candidates.is_empty() {
            return Ok(UsageRollupOutcome::default());
        }

        let (buckets, ids_to_delete) = aggregate_rollup_buckets(candidates, pricing);
        upsert_rollup_buckets_tx(&tx, &buckets)?;

        let mut pruned_records = 0u64;
        {
            let mut del_stmt = tx.prepare("DELETE FROM usage_records WHERE turn_id = ?")?;
            for turn_id in &ids_to_delete {
                pruned_records = pruned_records.saturating_add(del_stmt.execute([turn_id])? as u64);
            }
        }

        let rolled_up_records = ids_to_delete.len() as u64;
        let upserted_rollup_buckets = buckets.len() as u64;
        tx.commit()?;
        Ok(UsageRollupOutcome {
            rolled_up_records,
            pruned_records,
            upserted_rollup_buckets,
        })
    }
}
