//! Pure in-memory usage dashboard accumulator aggregating scanned `usage_records` and
//! `usage_daily_rollups` rows into summary totals, daily trends, annual heatmap buckets,
//! provider/model breakdowns, and bounded Top-N thread lists.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use uuid::Uuid;

use crate::{
    support::time::local_date_string,
    usage::{
        PricingSyncStatus, UsageCostSummary, UsageDailyModelTokens, UsageDailyPoint,
        UsageDashboardQuery, UsageDashboardSnapshot, UsageHeatmapDay, UsageModelBreakdown,
        UsageProviderBreakdown, UsageSummary, UsageThreadBreakdown, UsageTokenBuckets,
    },
};

/// Sentinel label rendered when a usage record lacks an observed `model_id`.
const UNKNOWN_MODEL_LABEL: &str = "unknown";

/// Shared intermediate accumulator for daily, heatmap, provider, and model usage buckets.
#[derive(Default)]
struct UsageBucketAccum {
    turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
}

impl UsageBucketAccum {
    /// Accumulates turns, token buckets, and cost totals from one normalized usage fact.
    fn add_fact(&mut self, fact: &UniformFact<'_>) {
        self.turns = self.turns.saturating_add(fact.turns);
        self.tokens.add_assign(&fact.tokens);
        self.cost.merge_summary(&fact.cost);
    }
}

/// Grouping key for per-thread usage ranking (preserving deleted Pamu threads via snapshots).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ThreadGroupKey {
    LiveThread(Uuid),
    DeletedThread {
        provider: String,
        instance_id: Option<String>,
        native_session_id: Option<String>,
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
pub(super) struct DashboardAccumulator {
    total_turns: u64,
    tokens: UsageTokenBuckets,
    cost: UsageCostSummary,
    duration_ms_sum: u64,
    active_days: BTreeSet<String>,
    active_providers: BTreeSet<String>,
    active_models: BTreeSet<(String, String)>,
    daily: BTreeMap<String, UsageBucketAccum>,
    daily_models: BTreeMap<String, BTreeMap<String, u64>>,
    heatmap: BTreeMap<String, UsageBucketAccum>,
    providers: BTreeMap<(String, Option<String>), UsageBucketAccum>,
    models: BTreeMap<(String, String), UsageBucketAccum>,
    threads: HashMap<ThreadGroupKey, ThreadAccum>,
}

/// Normalized contribution fed uniformly from either a raw row or a rollup row.
pub(super) struct UniformFact<'a> {
    pub(super) date_local: &'a str,
    pub(super) provider: &'a str,
    pub(super) instance_id: Option<&'a str>,
    pub(super) model_id: Option<&'a str>,
    pub(super) turns: u64,
    pub(super) tokens: UsageTokenBuckets,
    pub(super) cost: UsageCostSummary,
    pub(super) duration_ms_sum: u64,
}

/// Raw `usage_records` row projected out of SQLite prior to cost resolution and accumulation.
pub(super) struct RawUsageRow {
    pub(super) date_local: String,
    pub(super) thread_id: Option<Uuid>,
    pub(super) display_title: Option<String>,
    pub(super) instance_id: Option<String>,
    pub(super) provider: String,
    pub(super) native_session_id: Option<String>,
    pub(super) model_id: Option<String>,
    pub(super) completed_at: i64,
    pub(super) duration_ms: u64,
    pub(super) tokens: UsageTokenBuckets,
    pub(super) reported_cost_nanodollars: Option<i64>,
}

/// Decodes one `usage_records` query row into `RawUsageRow`, converting `completed_at` via `jiff`.
pub(super) fn read_raw_usage_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawUsageRow> {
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
        native_session_id: row.get(4)?,
        model_id: row.get(5)?,
        completed_at,
        duration_ms: row.get::<_, Option<i64>>(7)?.unwrap_or(0).max(0) as u64,
        tokens,
        reported_cost_nanodollars: row.get(13)?,
    })
}

impl DashboardAccumulator {
    /// Records one fact strictly into the 365-day annual heatmap (`heatmap_start <= date <= heatmap_end`).
    pub(super) fn ingest_heatmap_only(
        &mut self,
        fact: &UniformFact<'_>,
        heatmap_start: &str,
        heatmap_end: &str,
    ) {
        if fact.date_local >= heatmap_start && fact.date_local <= heatmap_end {
            self.heatmap
                .entry(fact.date_local.to_string())
                .or_default()
                .add_fact(fact);
        }
    }

    /// Applies one uniform fact to the annual heatmap and (when in date range) all dashboard views.
    pub(super) fn ingest(
        &mut self,
        fact: &UniformFact<'_>,
        heatmap_start: &str,
        heatmap_end: &str,
        range_start: Option<&str>,
        range_end: Option<&str>,
    ) {
        self.ingest_heatmap_only(fact, heatmap_start, heatmap_end);
        if let Some(start) = range_start
            && fact.date_local < start
        {
            return;
        }
        if let Some(end) = range_end
            && fact.date_local > end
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

        self.daily
            .entry(fact.date_local.to_string())
            .or_default()
            .add_fact(fact);
        let daily_model_total = self
            .daily_models
            .entry(fact.date_local.to_string())
            .or_default()
            .entry(model_label.to_string())
            .or_default();
        *daily_model_total = daily_model_total.saturating_add(fact.tokens.total_tokens);
        self.providers
            .entry((
                fact.provider.to_string(),
                fact.instance_id.map(str::to_string),
            ))
            .or_default()
            .add_fact(fact);
        self.models
            .entry((fact.provider.to_string(), model_label.to_string()))
            .or_default()
            .add_fact(fact);
    }

    /// Accumulates one raw usage row into the per-thread breakdown map when in range.
    pub(super) fn ingest_thread_row(
        &mut self,
        row: RawUsageRow,
        resolved: crate::usage::ResolvedRecordCost,
    ) {
        let key = match row.thread_id {
            Some(id) => ThreadGroupKey::LiveThread(id),
            None => ThreadGroupKey::DeletedThread {
                provider: row.provider.clone(),
                instance_id: row.instance_id.clone(),
                native_session_id: row.native_session_id,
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
        providers: BTreeMap<(String, Option<String>), UsageBucketAccum>,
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
        models: BTreeMap<(String, String), UsageBucketAccum>,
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
    pub(super) fn into_snapshot(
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
        let mut daily_models = self.daily_models;
        let daily_series = self
            .daily
            .into_iter()
            .map(|(date, mut d)| {
                d.cost.finalize();
                let mut models: Vec<UsageDailyModelTokens> = daily_models
                    .remove(&date)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(model_id, total_tokens)| UsageDailyModelTokens {
                        model_id,
                        total_tokens,
                    })
                    .collect();
                models.sort_by(|a, b| {
                    b.total_tokens
                        .cmp(&a.total_tokens)
                        .then_with(|| a.model_id.cmp(&b.model_id))
                });
                UsageDailyPoint {
                    date,
                    turns: d.turns,
                    tokens: d.tokens,
                    cost: d.cost,
                    models,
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
