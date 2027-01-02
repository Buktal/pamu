//! Reconciled SQLite indexed usage queries combining `usage_records` and `usage_daily_rollups` (ADR 0016).

use jiff::Span;
use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::TurnTraceUsage,
    storage::Store,
    support::time::{local_civil_date, local_date_string, local_day_start_epoch_ms},
    usage::{
        PricingResolver, PricingSyncStatus, ThreadUsageSummary, UsageCostSummary,
        UsageDashboardQuery, UsageDashboardSnapshot, UsagePolicy, UsageTokenBuckets,
    },
};

use super::dashboard_accumulator::{
    DashboardAccumulator, RawUsageRow, UniformFact, read_raw_usage_row,
};

/// Shared local-date window bounds threaded across raw, heatmap-tail, and rollup usage queries.
#[derive(Clone, Copy)]
struct UsageDateWindow<'a> {
    heatmap_start: &'a str,
    heatmap_end: &'a str,
    range_start: Option<&'a str>,
    range_end: Option<&'a str>,
}

impl Store {
    /// Queries reconciled dashboard usage combining `usage_records` and `usage_daily_rollups`,
    /// using `jiff`-computed `[start_ms, end_ms)` integer bounds on `idx_usage_records_completed`.
    pub fn query_usage_dashboard(
        &self,
        query: &UsageDashboardQuery,
        now_ms: i64,
        policy: UsagePolicy,
        pricing: &dyn PricingResolver,
        pricing_status: PricingSyncStatus,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let today = local_civil_date(now_ms);
        let today_str = today.to_string();
        let heatmap_start_date = today.checked_sub(Span::new().days(364)).unwrap_or(today);
        let heatmap_start_str = heatmap_start_date.to_string();
        let heatmap_start_ms = local_day_start_epoch_ms(heatmap_start_date);

        let range_start_date = query.date_range.window_days().map(|days| {
            today
                .checked_sub(Span::new().days(days - 1))
                .unwrap_or(today)
        });
        let range_start_str = range_start_date.map(|d| d.to_string());
        let range_start_ms = range_start_date.map(local_day_start_epoch_ms);
        let range_end_ms = local_day_start_epoch_ms(today.tomorrow().unwrap_or(today));
        let range_end_str = range_start_str.as_ref().map(|_| today_str.as_str());

        let effective_thread_limit = query
            .thread_limit
            .map(|limit| (limit as usize).min(policy.thread_ranking_limit))
            .unwrap_or(policy.thread_ranking_limit);

        let window = UsageDateWindow {
            heatmap_start: &heatmap_start_str,
            heatmap_end: &today_str,
            range_start: range_start_str.as_deref(),
            range_end: range_end_str,
        };
        let mut acc = DashboardAccumulator::default();
        let _tx = self.read_tx()?;
        self.ingest_raw_usage_range(
            &mut acc,
            query.workspace_id,
            range_start_ms,
            range_start_ms.map(|_| range_end_ms),
            window,
            pricing,
        )?;
        // Populate annual heatmap days between `heatmap_start_ms` and `range_start_ms` without double-counting.
        if let Some(start_ms) = range_start_ms
            && start_ms > heatmap_start_ms
        {
            self.ingest_raw_heatmap_tail(
                &mut acc,
                query.workspace_id,
                heatmap_start_ms,
                start_ms,
                window,
                pricing,
            )?;
        }
        let rollup_min_date = range_start_str
            .as_deref()
            .map(|_| heatmap_start_str.as_str());
        self.ingest_rollup_rows(&mut acc, query.workspace_id, rollup_min_date, window)?;
        let (raw_record_count, rollup_row_count) = self.usage_table_counts()?;
        Ok(acc.into_snapshot(
            query,
            effective_thread_limit,
            pricing_status,
            raw_record_count,
            rollup_row_count,
        ))
    }

    /// Reads raw `usage_records` inside `[start_ms, end_ms)` (or all rows when unbounded) using
    /// branched SQL predicates so SQLite always selects the B-Tree indexes without full scans.
    fn ingest_raw_usage_range(
        &self,
        acc: &mut DashboardAccumulator,
        workspace_id: Option<Uuid>,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        window: UsageDateWindow<'_>,
        pricing: &dyn PricingResolver,
    ) -> Result<(), RuntimeError> {
        const SELECT_COLS: &str =
            "SELECT u.thread_id, COALESCE(t.title, u.thread_title_snapshot) AS display_title,
                    u.instance_id, u.provider_id, u.native_session_id, u.model_id,
                    u.completed_at, u.duration_ms,
                    u.input_tokens, u.output_tokens, u.cache_read_tokens,
                    u.cache_write_tokens, u.reasoning_tokens, u.reported_cost_nanodollars
             FROM usage_records u
             LEFT JOIN threads t ON t.id = u.thread_id";

        let raw_rows: Vec<RawUsageRow> = match (workspace_id, start_ms, end_ms) {
            (Some(ws_id), Some(start), Some(end)) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_COLS} WHERE u.workspace_id IS NOT NULL AND u.workspace_id = ?1 AND u.completed_at >= ?2 AND u.completed_at < ?3"
                ))?
                .query_map(params![ws_id, start, end], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (Some(ws_id), Some(start), None) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_COLS} WHERE u.workspace_id IS NOT NULL AND u.workspace_id = ?1 AND u.completed_at >= ?2"
                ))?
                .query_map(params![ws_id, start], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (Some(ws_id), None, _) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_COLS} WHERE u.workspace_id IS NOT NULL AND u.workspace_id = ?1"
                ))?
                .query_map(params![ws_id], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, Some(start), Some(end)) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_COLS} WHERE u.completed_at >= ?1 AND u.completed_at < ?2"
                ))?
                .query_map(params![start, end], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, Some(start), None) => self
                .connection
                .prepare_cached(&format!("{SELECT_COLS} WHERE u.completed_at >= ?1"))?
                .query_map(params![start], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, None, _) => self
                .connection
                .prepare_cached(SELECT_COLS)?
                .query_map([], read_raw_usage_row)?
                .collect::<Result<Vec<_>, _>>()?,
        };

        for row in raw_rows {
            let resolved = pricing.resolve_record_cost(
                &row.provider,
                row.instance_id.as_deref(),
                row.model_id.as_deref(),
                &row.tokens,
                row.reported_cost_nanodollars,
            );
            let mut cost = UsageCostSummary::default();
            cost.add_resolved(resolved);
            let fact = UniformFact {
                date_local: &row.date_local,
                provider: &row.provider,
                instance_id: row.instance_id.as_deref(),
                model_id: row.model_id.as_deref(),
                turns: 1,
                tokens: row.tokens,
                cost,
                duration_ms_sum: row.duration_ms,
            };
            acc.ingest(
                &fact,
                window.heatmap_start,
                window.heatmap_end,
                window.range_start,
                window.range_end,
            );
            acc.ingest_thread_row(row, resolved);
        }
        Ok(())
    }

    /// Reads raw `usage_records` in `[heatmap_start_ms, range_start_ms)` solely for annual heatmap tiles.
    fn ingest_raw_heatmap_tail(
        &self,
        acc: &mut DashboardAccumulator,
        workspace_id: Option<Uuid>,
        heatmap_start_ms: i64,
        range_start_ms: i64,
        window: UsageDateWindow<'_>,
        pricing: &dyn PricingResolver,
    ) -> Result<(), RuntimeError> {
        type HeatmapTailRow = (
            String,
            Option<String>,
            Option<String>,
            i64,
            UsageTokenBuckets,
            Option<i64>,
        );
        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<HeatmapTailRow> {
            let tokens = UsageTokenBuckets::new(
                row.get::<_, i64>(4)?.max(0) as u64,
                row.get::<_, i64>(5)?.max(0) as u64,
                row.get::<_, i64>(6)?.max(0) as u64,
                row.get::<_, i64>(7)?.max(0) as u64,
                row.get::<_, i64>(8)?.max(0) as u64,
            );
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
                tokens,
                row.get::<_, Option<i64>>(9)?,
            ))
        };

        let rows: Vec<HeatmapTailRow> = if let Some(ws_id) = workspace_id {
            let mut stmt = self.connection.prepare_cached(
                "SELECT provider_id, instance_id, model_id, completed_at, input_tokens, output_tokens,
                        cache_read_tokens, cache_write_tokens, reasoning_tokens, reported_cost_nanodollars
                 FROM usage_records
                 WHERE workspace_id IS NOT NULL
                   AND workspace_id = ?1
                   AND completed_at >= ?2
                   AND completed_at < ?3",
            )?;
            stmt.query_map(params![ws_id, heatmap_start_ms, range_start_ms], map_row)?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            let mut stmt = self.connection.prepare_cached(
                "SELECT provider_id, instance_id, model_id, completed_at, input_tokens, output_tokens,
                        cache_read_tokens, cache_write_tokens, reasoning_tokens, reported_cost_nanodollars
                 FROM usage_records
                 WHERE completed_at >= ?1
                   AND completed_at < ?2",
            )?;
            stmt.query_map(params![heatmap_start_ms, range_start_ms], map_row)?
                .collect::<Result<Vec<_>, _>>()?
        };

        for (provider, instance_id, model_id, completed_at, tokens, reported_cost) in rows {
            let date_local = local_date_string(completed_at);
            let resolved = pricing.resolve_record_cost(
                &provider,
                instance_id.as_deref(),
                model_id.as_deref(),
                &tokens,
                reported_cost,
            );
            let mut cost = UsageCostSummary::default();
            cost.add_resolved(resolved);
            let fact = UniformFact {
                date_local: &date_local,
                provider: &provider,
                instance_id: instance_id.as_deref(),
                model_id: model_id.as_deref(),
                turns: 1,
                tokens,
                cost,
                duration_ms_sum: 0,
            };
            acc.ingest_heatmap_only(&fact, window.heatmap_start, window.heatmap_end);
        }
        Ok(())
    }
}

/// One typed daily rollup row fetched from `usage_daily_rollups`.
type RollupRow = (
    String,
    String,
    Option<String>,
    Option<String>,
    u64,
    UsageTokenBuckets,
    i64,
    i64,
    i64,
    u64,
    u64,
    u64,
    u64,
);

/// Column projection shared across `usage_daily_rollups` range queries.
const SELECT_ROLLUP_COLS: &str = "SELECT local_date, provider_id, instance_id, model_id,
            turn_count, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, reasoning_tokens, known_cost_nanodollars,
            estimated_cost_nanodollars, cache_savings_nanodollars, known_cost_turn_count,
            estimated_cost_turn_count, unknown_cost_turn_count, total_duration_ms
     FROM usage_daily_rollups";

/// Maps one SQLite `usage_daily_rollups` row into a typed `RollupRow` tuple.
fn map_rollup_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RollupRow> {
    let instance_raw: String = row.get(2)?;
    let model_raw: String = row.get(3)?;
    let tokens = UsageTokenBuckets::new(
        row.get::<_, i64>(5)?.max(0) as u64,
        row.get::<_, i64>(6)?.max(0) as u64,
        row.get::<_, i64>(7)?.max(0) as u64,
        row.get::<_, i64>(8)?.max(0) as u64,
        row.get::<_, i64>(9)?.max(0) as u64,
    );
    Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        (!instance_raw.is_empty()).then_some(instance_raw),
        (!model_raw.is_empty()).then_some(model_raw),
        row.get::<_, i64>(4)?.max(0) as u64,
        tokens,
        row.get::<_, i64>(10)?,
        row.get::<_, i64>(11)?,
        row.get::<_, i64>(12)?,
        row.get::<_, i64>(13)?.max(0) as u64,
        row.get::<_, i64>(14)?.max(0) as u64,
        row.get::<_, i64>(15)?.max(0) as u64,
        row.get::<_, i64>(16)?.max(0) as u64,
    ))
}

impl Store {
    /// Reads rolled-up `usage_daily_rollups` rows into the same accumulator using indexed predicates.
    fn ingest_rollup_rows(
        &self,
        acc: &mut DashboardAccumulator,
        workspace_filter: Option<Uuid>,
        min_date: Option<&str>,
        window: UsageDateWindow<'_>,
    ) -> Result<(), RuntimeError> {
        let rows: Vec<RollupRow> = match (workspace_filter, min_date, window.range_end) {
            (Some(ws), Some(date), Some(max_date)) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_ROLLUP_COLS} WHERE workspace_id = ?1 AND local_date >= ?2 AND local_date <= ?3"
                ))?
                .query_map(params![ws, date, max_date], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (Some(ws), Some(date), None) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_ROLLUP_COLS} WHERE workspace_id = ?1 AND local_date >= ?2"
                ))?
                .query_map(params![ws, date], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (Some(ws), None, _) => self
                .connection
                .prepare_cached(&format!("{SELECT_ROLLUP_COLS} WHERE workspace_id = ?1"))?
                .query_map(params![ws], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, Some(date), Some(max_date)) => self
                .connection
                .prepare_cached(&format!(
                    "{SELECT_ROLLUP_COLS} WHERE local_date >= ?1 AND local_date <= ?2"
                ))?
                .query_map(params![date, max_date], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, Some(date), None) => self
                .connection
                .prepare_cached(&format!("{SELECT_ROLLUP_COLS} WHERE local_date >= ?1"))?
                .query_map(params![date], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
            (None, None, _) => self
                .connection
                .prepare_cached(SELECT_ROLLUP_COLS)?
                .query_map([], map_rollup_row)?
                .collect::<Result<Vec<_>, _>>()?,
        };

        for (
            date_local,
            provider,
            instance_id,
            model_id,
            turns,
            tokens,
            known_cost_nanodollars,
            estimated_cost_nanodollars,
            cache_savings_nanodollars,
            known_cost_turns,
            estimated_cost_turns,
            unknown_cost_turns,
            duration_ms_sum,
        ) in rows
        {
            let mut cost = UsageCostSummary::default();
            cost.add_rollup_costs(
                known_cost_nanodollars,
                estimated_cost_nanodollars,
                cache_savings_nanodollars,
                known_cost_turns,
                estimated_cost_turns,
                unknown_cost_turns,
            );
            let fact = UniformFact {
                date_local: &date_local,
                provider: &provider,
                instance_id: instance_id.as_deref(),
                model_id: model_id.as_deref(),
                turns,
                tokens,
                cost,
                duration_ms_sum,
            };
            acc.ingest(
                &fact,
                window.heatmap_start,
                window.heatmap_end,
                window.range_start,
                window.range_end,
            );
        }
        Ok(())
    }

    /// Queries cumulative usage metrics for a single active thread (for the composer popover).
    pub fn query_thread_usage_summary(
        &self,
        thread_id: Uuid,
        pricing: &dyn PricingResolver,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        Ok(self.query_thread_trace_usage(thread_id, None, pricing)?.0)
    }

    /// Queries cumulative thread usage plus optional per-turn usage rows filtered to `retained_turn_ids`.
    pub fn query_thread_trace_usage(
        &self,
        thread_id: Uuid,
        retained_turn_ids: Option<&std::collections::HashSet<Uuid>>,
        pricing: &dyn PricingResolver,
    ) -> Result<(ThreadUsageSummary, Vec<TurnTraceUsage>), RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT turn_id, instance_id, provider_id, model_id, duration_ms, completed_at,
                    input_tokens, output_tokens, cache_read_tokens,
                    cache_write_tokens, reasoning_tokens, reported_cost_nanodollars
             FROM usage_records
             WHERE thread_id IS NOT NULL AND thread_id = ?
             ORDER BY completed_at ASC, turn_id ASC",
        )?;
        let rows = stmt.query_map([thread_id], |row| {
            let tokens = UsageTokenBuckets::new(
                row.get::<_, i64>(6)?.max(0) as u64,
                row.get::<_, i64>(7)?.max(0) as u64,
                row.get::<_, i64>(8)?.max(0) as u64,
                row.get::<_, i64>(9)?.max(0) as u64,
                row.get::<_, i64>(10)?.max(0) as u64,
            );
            Ok((
                row.get::<_, Uuid>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, i64>(5)?,
                tokens,
                row.get::<_, Option<i64>>(11)?,
            ))
        })?;

        let mut turns = 0u64;
        let mut total_tokens = UsageTokenBuckets::default();
        let mut cost = UsageCostSummary::default();
        let mut latest_model_id = None;
        let mut last_completed_at = None;
        let mut turn_usage = Vec::new();

        for row in rows {
            let (
                turn_id,
                instance_id,
                provider,
                model_id,
                duration_ms,
                completed_at,
                tokens,
                reported_cost,
            ) = row?;
            let resolved = pricing.resolve_record_cost(
                &provider,
                instance_id.as_deref(),
                model_id.as_deref(),
                &tokens,
                reported_cost,
            );
            turns = turns.saturating_add(1);
            total_tokens.add_assign(&tokens);
            cost.add_resolved(resolved);
            if let Some(m) = model_id.as_ref().filter(|m| !m.trim().is_empty()) {
                latest_model_id = Some(m.clone());
            }
            last_completed_at = Some(
                last_completed_at
                    .map(|prev: i64| prev.max(completed_at))
                    .unwrap_or(completed_at),
            );
            if retained_turn_ids.is_some_and(|ids| ids.contains(&turn_id)) {
                turn_usage.push(TurnTraceUsage {
                    turn_id,
                    provider,
                    model_id,
                    duration_ms,
                    cache_hit_rate: tokens.cache_hit_rate(),
                    tokens,
                    cost_confidence: resolved.confidence,
                    cost_nanodollars: resolved.cost_nanodollars,
                    cache_savings_nanodollars: resolved.cache_savings_nanodollars.max(0),
                });
            }
        }
        cost.finalize();
        Ok((
            ThreadUsageSummary {
                thread_id,
                turns,
                cache_hit_rate: total_tokens.cache_hit_rate(),
                tokens: total_tokens,
                cost,
                latest_model_id,
                last_completed_at,
            },
            turn_usage,
        ))
    }
}
