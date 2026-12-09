//! Reconciled usage aggregation queries combining `usage_records` (with dynamic query-time
//! nanodollar pricing and `jiff`-bounded `[start_ms, end_ms)` B-Tree index scans) and
//! `usage_daily_rollups` across summary, daily trend, annual heatmap, provider/model breakdowns,
//! Top-N threads, and single-thread composer popover summaries (ADR 0016).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use jiff::Span;
use rusqlite::params;
use uuid::Uuid;

use crate::{
    RuntimeError,
    storage::Store,
    support::time::{local_civil_date, local_date_string, local_day_start_epoch_ms},
    usage::{
        PricingResolver, PricingSyncStatus, ThreadUsageSummary, UsageCostSummary, UsageDailyPoint,
        UsageDashboardQuery, UsageDashboardSnapshot, UsageHeatmapDay, UsageModelBreakdown,
        UsagePolicy, UsageProviderBreakdown, UsageSummary, UsageThreadBreakdown, UsageTokenBuckets,
    },
};

/// Sentinel label rendered when a usage record lacks an observed `model_id`.
const UNKNOWN_MODEL_LABEL: &str = "unknown";

/// Intermediate accumulator for a daily or heatmap bucket.
#[derive(Default)]
struct DayAccum {
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
}

/// Intermediate accumulator for one provider (and optional instance) breakdown row.
#[derive(Default)]
struct ProviderAccum {
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
}

/// Intermediate accumulator for one `(provider, model_id)` breakdown row.
#[derive(Default)]
struct ModelAccum {
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
}

/// Grouping key for per-thread usage ranking (preserving deleted Pamu threads via snapshots).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ThreadGroupKey {
    LiveThread(Uuid),
    DeletedThread {
        provider: String,
        instance_id: Option<String>,
        native_session: Option<String>,
        title_snapshot: Option<String>,
    },
}

/// Intermediate accumulator for one thread ranking entry.
struct ThreadAccum {
    thread_id: Option<Uuid>,
    thread_title: Option<String>,
    thread_deleted: bool,
    provider: String,
    instance_id: Option<String>,
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    last_completed_at: i64,
}

/// Shared aggregation state ingesting both raw records and rollups in a single pass so every view reconciles.
#[derive(Default)]
struct DashboardAccumulator {
    total_turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    duration_ms_sum: u64,
    active_days: BTreeSet<String>,
    active_providers: BTreeSet<String>,
    active_models: BTreeSet<(String, String)>,
    daily: BTreeMap<String, DayAccum>,
    heatmap: BTreeMap<String, DayAccum>,
    providers: BTreeMap<(String, Option<String>), ProviderAccum>,
    models: BTreeMap<(String, String), ModelAccum>,
    threads: HashMap<ThreadGroupKey, ThreadAccum>,
}

/// Normalized contribution fed uniformly from either a raw row or a rollup row.
struct UniformFact<'a> {
    date_local: &'a str,
    provider: &'a str,
    instance_id: Option<&'a str>,
    model_id: Option<&'a str>,
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    duration_ms_sum: u64,
}

/// Raw `usage_records` row projected out of SQLite prior to cost resolution and accumulation.
struct RawUsageRow {
    date_local: String,
    thread_id: Option<Uuid>,
    display_title: Option<String>,
    instance_id: Option<String>,
    provider: String,
    native_session: Option<String>,
    model_id: Option<String>,
    completed_at: i64,
    duration_ms: u64,
    tokens: UsageTokenBuckets,
    reported_cost_nanodollars: Option<i64>,
}

/// Decodes one `usage_records` query row into `RawUsageRow`, converting `completed_at` via `jiff`.
fn read_raw_usage_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawUsageRow> {
    let completed_at: i64 = row.get(6)?;
    let tokens = UsageTokenBuckets::new(
        row.get::<_, i64>(8)?.max(0) as u64,
        row.get::<_, i64>(9)?.max(0) as u64,
        row.get::<_, i64>(10)?.max(0) as u64,
        row.get::<_, i64>(11)?.max(0) as u64,
        row.get::<_, i64>(12)?.max(0) as u64,
    );
    Ok(RawUsageRow {
        date_local: local_date_string(completed_at),
        thread_id: row.get(0)?,
        display_title: row.get(1)?,
        instance_id: row.get(2)?,
        provider: row.get(3)?,
        native_session: row.get(4)?,
        model_id: row.get(5)?,
        completed_at,
        duration_ms: row.get::<_, Option<i64>>(7)?.unwrap_or(0).max(0) as u64,
        tokens,
        reported_cost_nanodollars: row.get(13)?,
    })
}

impl DashboardAccumulator {
    /// Records one fact strictly into the 365-day annual heatmap.
    fn ingest_heatmap_only(&mut self, fact: &UniformFact<'_>, heatmap_start: &str) {
        if fact.date_local >= heatmap_start {
            let hm = self.heatmap.entry(fact.date_local.to_string()).or_default();
            hm.turns = hm.turns.saturating_add(fact.turns);
            hm.tokens.add_assign(&fact.tokens);
            hm.cost.merge_summary(&fact.cost);
        }
    }

    /// Applies one uniform fact to the annual heatmap and (when in date range) all dashboard views.
    fn ingest(&mut self, fact: &UniformFact<'_>, heatmap_start: &str, range_start: Option<&str>) {
        self.ingest_heatmap_only(fact, heatmap_start);
        if let Some(start) = range_start
            && fact.date_local < start
        {
            return;
        }
        self.total_turns = self.total_turns.saturating_add(fact.turns);
        self.tokens.add_assign(&fact.tokens);
        self.cost.merge_summary(&fact.cost);
        self.duration_ms_sum = self.duration_ms_sum.saturating_add(fact.duration_ms_sum);
        self.active_days.insert(fact.date_local.to_string());
        self.active_providers.insert(fact.provider.to_string());
        let model_label = fact
            .model_id
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or(UNKNOWN_MODEL_LABEL);
        if model_label != UNKNOWN_MODEL_LABEL {
            self.active_models
                .insert((fact.provider.to_string(), model_label.to_string()));
        }

        let daily = self.daily.entry(fact.date_local.to_string()).or_default();
        daily.turns = daily.turns.saturating_add(fact.turns);
        daily.tokens.add_assign(&fact.tokens);
        daily.cost.merge_summary(&fact.cost);

        let prov = self
            .providers
            .entry((
                fact.provider.to_string(),
                fact.instance_id.map(str::to_string),
            ))
            .or_default();
        prov.turns = prov.turns.saturating_add(fact.turns);
        prov.tokens.add_assign(&fact.tokens);
        prov.cost.merge_summary(&fact.cost);

        let model = self
            .models
            .entry((fact.provider.to_string(), model_label.to_string()))
            .or_default();
        model.turns = model.turns.saturating_add(fact.turns);
        model.tokens.add_assign(&fact.tokens);
        model.cost.merge_summary(&fact.cost);
    }

    /// Accumulates one raw usage row into the per-thread breakdown map when in range.
    fn ingest_thread_row(&mut self, row: RawUsageRow, resolved: crate::usage::ResolvedRecordCost) {
        let key = match row.thread_id {
            Some(id) => ThreadGroupKey::LiveThread(id),
            None => ThreadGroupKey::DeletedThread {
                provider: row.provider.clone(),
                instance_id: row.instance_id.clone(),
                native_session: row.native_session,
                title_snapshot: row.display_title.clone(),
            },
        };
        let entry = self.threads.entry(key).or_insert_with(|| ThreadAccum {
            thread_id: row.thread_id,
            thread_title: row.display_title.clone(),
            thread_deleted: row.thread_id.is_none(),
            provider: row.provider,
            instance_id: row.instance_id,
            turns: 0,
            tokens: UsageTokenBuckets::default(),
            cost: UsageCostSummary::default(),
            last_completed_at: row.completed_at,
        });
        entry.turns = entry.turns.saturating_add(1);
        entry.tokens.add_assign(&row.tokens);
        entry.cost.add_resolved(resolved);
        entry.last_completed_at = entry.last_completed_at.max(row.completed_at);
        if entry.thread_title.is_none() && row.display_title.is_some() {
            entry.thread_title = row.display_title;
        }
    }

    /// Sorts accumulated provider rows by descending total tokens.
    fn build_providers(
        providers: BTreeMap<(String, Option<String>), ProviderAccum>,
    ) -> Vec<UsageProviderBreakdown> {
        let mut out: Vec<UsageProviderBreakdown> = providers
            .into_iter()
            .map(|((provider, instance_id), mut p)| {
                p.cost.finalize();
                UsageProviderBreakdown {
                    provider,
                    instance_id,
                    turns: p.turns,
                    cache_hit_rate: p.tokens.cache_hit_rate(),
                    tokens: p.tokens,
                    cost: p.cost,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            b.tokens
                .total_tokens
                .cmp(&a.tokens.total_tokens)
                .then_with(|| a.provider.cmp(&b.provider))
        });
        out
    }

    /// Sorts accumulated model rows by descending total tokens and computes share ratios.
    fn build_models(
        models: BTreeMap<(String, String), ModelAccum>,
        total_tokens: u64,
    ) -> Vec<UsageModelBreakdown> {
        let total_f64 = total_tokens as f64;
        let mut out: Vec<UsageModelBreakdown> = models
            .into_iter()
            .map(|((provider, model_id), mut m)| {
                m.cost.finalize();
                let token_share = if total_f64 > 0.0 {
                    (m.tokens.total_tokens as f64) / total_f64
                } else {
                    0.0
                };
                UsageModelBreakdown {
                    model_id,
                    provider,
                    turns: m.turns,
                    token_share,
                    cache_hit_rate: m.tokens.cache_hit_rate(),
                    tokens: m.tokens,
                    cost: m.cost,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            b.tokens
                .total_tokens
                .cmp(&a.tokens.total_tokens)
                .then_with(|| a.model_id.cmp(&b.model_id))
        });
        out
    }

    /// Sorts accumulated thread rows by descending tokens and enforces `thread_limit`.
    fn build_threads(
        threads: HashMap<ThreadGroupKey, ThreadAccum>,
        thread_limit: usize,
    ) -> Vec<UsageThreadBreakdown> {
        let mut out: Vec<UsageThreadBreakdown> = threads
            .into_values()
            .map(|mut t| {
                t.cost.finalize();
                UsageThreadBreakdown {
                    thread_id: t.thread_id,
                    thread_title: t.thread_title,
                    thread_deleted: t.thread_deleted,
                    provider: t.provider,
                    instance_id: t.instance_id,
                    turns: t.turns,
                    tokens: t.tokens,
                    cost: t.cost,
                    last_completed_at: t.last_completed_at,
                }
            })
            .collect();
        out.sort_by(|a, b| {
            b.tokens
                .total_tokens
                .cmp(&a.tokens.total_tokens)
                .then_with(|| b.last_completed_at.cmp(&a.last_completed_at))
        });
        out.truncate(thread_limit);
        out
    }

    /// Finalizes accumulated buckets into the sorted `UsageDashboardSnapshot`.
    fn into_snapshot(
        mut self,
        query: &UsageDashboardQuery,
        thread_limit: usize,
        pricing_status: PricingSyncStatus,
        raw_record_count: u64,
        rollup_row_count: u64,
    ) -> UsageDashboardSnapshot {
        self.cost.finalize();
        let summary = UsageSummary {
            total_turns: self.total_turns,
            active_days: self.active_days.len() as u32,
            active_providers: self.active_providers.len() as u32,
            active_models: self.active_models.len() as u32,
            cache_hit_rate: self.tokens.cache_hit_rate(),
            tokens: self.tokens,
            cost: self.cost,
            duration_ms_sum: self.duration_ms_sum,
        };
        let daily_series = self
            .daily
            .into_iter()
            .map(|(date, mut d)| {
                d.cost.finalize();
                UsageDailyPoint {
                    date,
                    turns: d.turns,
                    tokens: d.tokens,
                    cost: d.cost,
                }
            })
            .collect();
        let heatmap_days = self
            .heatmap
            .into_iter()
            .map(|(date, mut d)| {
                d.cost.finalize();
                UsageHeatmapDay {
                    date,
                    turns: d.turns,
                    total_tokens: d.tokens.total_tokens,
                    cost_confidence: d.cost.confidence,
                    total_priced_cost_nanodollars: d.cost.total_priced_cost_nanodollars,
                }
            })
            .collect();

        let providers = Self::build_providers(self.providers);
        let models = Self::build_models(self.models, summary.tokens.total_tokens);
        let threads = Self::build_threads(self.threads, thread_limit);

        UsageDashboardSnapshot {
            date_range: query.date_range,
            workspace_id: query.workspace_id,
            summary,
            daily_series,
            heatmap_days,
            providers,
            models,
            threads,
            pricing_status,
            raw_record_count,
            rollup_row_count,
        }
    }
}

/// Formats `date` as `YYYY-MM-DD`.
fn format_civil_date(date: jiff::civil::Date) -> String {
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

impl Store {
    /// Queries reconciled dashboard usage combining `usage_records` and `usage_daily_rollups`,
    /// using `jiff`-computed `[start_ms, end_ms)` integer bounds on `idx_usage_records_completed_at`.
    pub fn query_usage_dashboard(
        &self,
        query: &UsageDashboardQuery,
        now_ms: i64,
        policy: UsagePolicy,
        pricing: &dyn PricingResolver,
        pricing_status: PricingSyncStatus,
    ) -> Result<UsageDashboardSnapshot, RuntimeError> {
        let today = local_civil_date(now_ms);
        let heatmap_start_date = today.checked_sub(Span::new().days(364)).unwrap_or(today);
        let heatmap_start_str = format_civil_date(heatmap_start_date);
        let heatmap_start_ms = local_day_start_epoch_ms(heatmap_start_date);

        let range_start_date = query.date_range.window_days().map(|days| {
            today
                .checked_sub(Span::new().days(days - 1))
                .unwrap_or(today)
        });
        let range_start_str = range_start_date.map(format_civil_date);
        let range_start_ms = range_start_date.map(local_day_start_epoch_ms);
        let range_end_ms = local_day_start_epoch_ms(today.tomorrow().unwrap_or(today));

        let effective_thread_limit = query
            .thread_limit
            .map(|limit| (limit as usize).min(policy.thread_ranking_limit))
            .unwrap_or(policy.thread_ranking_limit);

        let mut acc = DashboardAccumulator::default();
        self.ingest_raw_usage_range(
            &mut acc,
            query.workspace_id,
            range_start_ms,
            range_start_ms.map(|_| range_end_ms),
            &heatmap_start_str,
            range_start_str.as_deref(),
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
                &heatmap_start_str,
                pricing,
            )?;
        }
        let rollup_min_date = range_start_str
            .as_deref()
            .map(|_| heatmap_start_str.as_str());
        let workspace_rollup_filter = query.workspace_id.map(|id| id.to_string());
        self.ingest_rollup_rows(
            &mut acc,
            workspace_rollup_filter.as_deref(),
            rollup_min_date,
            &heatmap_start_str,
            range_start_str.as_deref(),
        )?;
        let (raw_record_count, rollup_row_count) = self.usage_table_counts()?;
        Ok(acc.into_snapshot(
            query,
            effective_thread_limit,
            pricing_status,
            raw_record_count,
            rollup_row_count,
        ))
    }

    /// Reads raw `usage_records` inside `[start_ms, end_ms)` (or all rows when unbounded).
    #[allow(clippy::too_many_arguments)]
    fn ingest_raw_usage_range(
        &self,
        acc: &mut DashboardAccumulator,
        workspace_id: Option<Uuid>,
        start_ms: Option<i64>,
        end_ms: Option<i64>,
        heatmap_start: &str,
        range_start: Option<&str>,
        pricing: &dyn PricingResolver,
    ) -> Result<(), RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT u.thread_id, COALESCE(t.title, u.thread_title_snapshot) AS display_title,
                    u.instance_id, u.provider, u.native_session, u.model_id,
                    u.completed_at, u.duration_ms,
                    u.input_tokens, u.output_tokens, u.cache_read_tokens,
                    u.cache_write_tokens, u.reasoning_tokens, u.reported_cost_nanodollars
             FROM usage_records u
             LEFT JOIN threads t ON t.id = u.thread_id
             WHERE (?1 IS NULL OR u.workspace_id = ?1)
               AND (?2 IS NULL OR u.completed_at >= ?2)
               AND (?3 IS NULL OR u.completed_at < ?3)",
        )?;
        let rows = stmt.query_map(params![workspace_id, start_ms, end_ms], read_raw_usage_row)?;

        for row in rows {
            let row = row?;
            let resolved = pricing.resolve_record_cost(
                &row.provider,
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
            acc.ingest(&fact, heatmap_start, range_start);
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
        heatmap_start: &str,
        pricing: &dyn PricingResolver,
    ) -> Result<(), RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT provider, model_id, completed_at, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, reasoning_tokens, reported_cost_nanodollars
             FROM usage_records
             WHERE (?1 IS NULL OR workspace_id = ?1)
               AND completed_at >= ?2
               AND completed_at < ?3",
        )?;
        let rows = stmt.query_map(
            params![workspace_id, heatmap_start_ms, range_start_ms],
            |row| {
                let tokens = UsageTokenBuckets::new(
                    row.get::<_, i64>(3)?.max(0) as u64,
                    row.get::<_, i64>(4)?.max(0) as u64,
                    row.get::<_, i64>(5)?.max(0) as u64,
                    row.get::<_, i64>(6)?.max(0) as u64,
                    row.get::<_, i64>(7)?.max(0) as u64,
                );
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                    tokens,
                    row.get::<_, Option<i64>>(8)?,
                ))
            },
        )?;

        for row in rows {
            let (provider, model_id, completed_at, tokens, reported_cost) = row?;
            let date_local = local_date_string(completed_at);
            let resolved =
                pricing.resolve_record_cost(&provider, model_id.as_deref(), &tokens, reported_cost);
            let mut cost = UsageCostSummary::default();
            cost.add_resolved(resolved);
            let fact = UniformFact {
                date_local: &date_local,
                provider: &provider,
                instance_id: None,
                model_id: model_id.as_deref(),
                turns: 1,
                tokens,
                cost,
                duration_ms_sum: 0,
            };
            acc.ingest_heatmap_only(&fact, heatmap_start);
        }
        Ok(())
    }

    /// Reads rolled-up `usage_daily_rollups` rows into the same accumulator.
    fn ingest_rollup_rows(
        &self,
        acc: &mut DashboardAccumulator,
        workspace_filter: Option<&str>,
        min_date: Option<&str>,
        heatmap_start: &str,
        range_start: Option<&str>,
    ) -> Result<(), RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT date_local, provider, instance_id, model_id,
                    turn_count, input_tokens, output_tokens, cache_read_tokens,
                    cache_write_tokens, reasoning_tokens, known_cost_nanodollars,
                    estimated_cost_nanodollars, cache_savings_nanodollars, known_cost_turns,
                    estimated_cost_turns, unknown_cost_turns, duration_ms_sum
             FROM usage_daily_rollups
             WHERE (?1 IS NULL OR workspace_id = ?1)
               AND (?2 IS NULL OR date_local >= ?2)",
        )?;
        let rows = stmt.query_map(params![workspace_filter, min_date], |row| {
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
        })?;

        for row in rows {
            let (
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
            ) = row?;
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
            acc.ingest(&fact, heatmap_start, range_start);
        }
        Ok(())
    }

    /// Queries cumulative usage metrics for a single active thread (for the composer popover).
    pub fn query_thread_usage_summary(
        &self,
        thread_id: Uuid,
        pricing: &dyn PricingResolver,
    ) -> Result<ThreadUsageSummary, RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT provider, model_id, completed_at,
                    input_tokens, output_tokens, cache_read_tokens,
                    cache_write_tokens, reasoning_tokens, reported_cost_nanodollars
             FROM usage_records
             WHERE thread_id = ?
             ORDER BY completed_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([thread_id], |row| {
            let tokens = UsageTokenBuckets::new(
                row.get::<_, i64>(3)?.max(0) as u64,
                row.get::<_, i64>(4)?.max(0) as u64,
                row.get::<_, i64>(5)?.max(0) as u64,
                row.get::<_, i64>(6)?.max(0) as u64,
                row.get::<_, i64>(7)?.max(0) as u64,
            );
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
                tokens,
                row.get::<_, Option<i64>>(8)?,
            ))
        })?;

        let mut turns = 0u64;
        let mut total_tokens = UsageTokenBuckets::default();
        let mut cost = UsageCostSummary::default();
        let mut latest_model_id = None;
        let mut last_completed_at = None;

        for row in rows {
            let (provider, model_id, completed_at, tokens, reported_cost) = row?;
            let resolved =
                pricing.resolve_record_cost(&provider, model_id.as_deref(), &tokens, reported_cost);
            turns = turns.saturating_add(1);
            total_tokens.add_assign(&tokens);
            cost.add_resolved(resolved);
            if let Some(m) = model_id.filter(|m| !m.trim().is_empty()) {
                latest_model_id = Some(m);
            }
            last_completed_at = Some(
                last_completed_at
                    .map(|prev: i64| prev.max(completed_at))
                    .unwrap_or(completed_at),
            );
        }
        cost.finalize();
        Ok(ThreadUsageSummary {
            thread_id,
            turns,
            cache_hit_rate: total_tokens.cache_hit_rate(),
            tokens: total_tokens,
            cost,
            latest_model_id,
            last_completed_at,
        })
    }
}
