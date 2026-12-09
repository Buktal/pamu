//! Foundation integration tests for usage storage (SQLite v9), idempotent deduplication,
//! cross-view reconciliation, midnight-aligned rollup/prune, deleted-thread survival, explicit reset,
//! and runtime status reporting.

use std::sync::Arc;

use pamu_agent_runtime::{
    AgentRuntime, NewUsageRecordInput, RuntimeOptions,
    model::{CreateThread, ProviderSettings},
    usage::{
        PricingResolver, ResolvedRecordCost, UsageDashboardQuery, UsageDateRange,
        UsageOriginFilter, UsagePolicy, UsageTokenBuckets,
    },
};
use pamu_provider_api::{
    CostConfidence, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
    ProviderFuture, ProviderSession, ProviderStatus, SessionContext, UsageOrigin,
};
use tempfile::tempdir;
use uuid::Uuid;

/// Minimal stub provider adapter for storage & runtime usage foundation integration tests.
struct StubProvider {
    id: &'static str,
    name: &'static str,
}

impl StubProvider {
    fn new(id: &'static str, name: &'static str) -> Self {
        Self { id, name }
    }
}

impl ProviderAdapter for StubProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.name,
            supports_server_url: false,
            capabilities: ProviderCapabilities::default(),
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async { Err("unused in usage_foundation".into()) })
    }
}

/// Fixed pricing resolver used to verify dynamic query-time and pre-rollup cost estimation.
struct StaticPricingResolver;

impl PricingResolver for StaticPricingResolver {
    fn resolve_record_cost(
        &self,
        _provider: &str,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        provider_reported_cost_usd: Option<f64>,
    ) -> ResolvedRecordCost {
        if let Some(cost) = provider_reported_cost_usd
            && cost.is_finite()
            && cost > 0.0
        {
            return ResolvedRecordCost {
                confidence: CostConfidence::Known,
                cost_usd: Some(cost),
                cache_savings_usd: 0.0,
            };
        }
        match model_id {
            Some("claude-sonnet-4") => {
                // $3/M input, $15/M output, $0.30/M cache_read (savings $2.70/M), $3.75/M cache_write
                let cost = (tokens.input_tokens as f64) * 3e-6
                    + (tokens.output_tokens as f64) * 15e-6
                    + (tokens.cache_read_tokens as f64) * 0.3e-6
                    + (tokens.cache_write_tokens as f64) * 3.75e-6
                    + (tokens.reasoning_tokens as f64) * 15e-6;
                let savings = (tokens.cache_read_tokens as f64) * (3e-6 - 0.3e-6);
                ResolvedRecordCost {
                    confidence: CostConfidence::Estimated,
                    cost_usd: Some(cost),
                    cache_savings_usd: savings,
                }
            }
            _ => ResolvedRecordCost::unknown(),
        }
    }
}

/// Opens a fresh `AgentRuntime` backed by a temporary SQLite database and two stub providers.
fn open_runtime(usage: UsagePolicy) -> (tempfile::TempDir, AgentRuntime, std::path::PathBuf) {
    let dir = tempdir().expect("tempdir");
    let ws = dir.path().join("workspace");
    std::fs::create_dir_all(&ws).expect("create workspace");
    let db_path = dir.path().join("agent.sqlite3");
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [
            Arc::new(StubProvider::new("claude", "Claude Code"))
                as Arc<dyn pamu_provider_api::ProviderAdapter>,
            Arc::new(StubProvider::new("codex", "Codex"))
                as Arc<dyn pamu_provider_api::ProviderAdapter>,
        ],
        RuntimeOptions {
            usage,
            ..RuntimeOptions::default()
        },
    )
    .expect("open runtime");
    (dir, runtime, ws)
}

#[tokio::test]
async fn idempotent_dedup_pamu_precedence_and_cross_view_reconciliation() {
    let (_dir, runtime, ws) = open_runtime(UsagePolicy::default());
    runtime.set_pricing_resolver(Arc::new(StaticPricingResolver));

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: Some("claude-sonnet-4".into()),
            reasoning_effort: None,
        })
        .await
        .expect("create thread");

    let now_ms = 1_760_000_000_000_i64; // 2025-10-09 UTC
    // Record 1: Pamu live turn with provider-reported cost (`known`).
    let rec1 = NewUsageRecordInput {
        dedup_key: "claude:sess-1:turn-1".into(),
        origin: UsageOrigin::Pamu,
        thread_id: Some(thread.id),
        thread_title_snapshot: Some("Refactor usage store".into()),
        turn_id: Some(Uuid::new_v4().to_string()),
        instance_id: Some("claude".into()),
        provider: "claude".into(),
        native_session: Some("sess-1".into()),
        model_id: Some("claude-sonnet-4".into()),
        started_at: now_ms - 5_000,
        completed_at: now_ms - 1_000,
        duration_ms: Some(4_000),
        input_tokens: 1_000,
        output_tokens: 500,
        cache_read_tokens: 2_000,
        cache_write_tokens: 400,
        reasoning_tokens: 100,
        provider_reported_cost_usd: Some(0.05),
    };
    assert!(runtime.record_usage(rec1.clone()).await.expect("insert 1"));
    // Duplicate replay with identical dedup_key must not double count.
    assert!(!runtime.record_usage(rec1.clone()).await.expect("replay 1"));
    // External CLI scan colliding with same dedup_key must NOT overwrite Pamu attribution.
    let mut external_collision = rec1.clone();
    external_collision.origin = UsageOrigin::ExternalCli;
    external_collision.input_tokens = 99_999;
    assert!(
        !runtime
            .record_usage(external_collision)
            .await
            .expect("external collision")
    );

    // Record 2: External CLI turn on Codex with unknown local model (`unknown`, never $0).
    let rec2 = NewUsageRecordInput {
        dedup_key: "codex:ext-sess-2:msg-1".into(),
        origin: UsageOrigin::ExternalCli,
        thread_id: None,
        thread_title_snapshot: Some("Terminal codex session".into()),
        turn_id: None,
        instance_id: None,
        provider: "codex".into(),
        native_session: Some("ext-sess-2".into()),
        model_id: Some("local-ollama-qwen".into()),
        started_at: now_ms - 86_400_000,
        completed_at: now_ms - 86_400_000 + 2_000,
        duration_ms: Some(2_000),
        input_tokens: 800,
        output_tokens: 200,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 50,
        provider_reported_cost_usd: None,
    };
    assert!(runtime.record_usage(rec2).await.expect("insert 2"));

    // Record 3: Pamu turn with catalog-estimated cost (`estimated` + cache savings).
    let rec3 = NewUsageRecordInput {
        dedup_key: "claude:sess-1:turn-2".into(),
        origin: UsageOrigin::Pamu,
        thread_id: Some(thread.id),
        thread_title_snapshot: Some("Refactor usage store".into()),
        turn_id: Some(Uuid::new_v4().to_string()),
        instance_id: Some("claude".into()),
        provider: "claude".into(),
        native_session: Some("sess-1".into()),
        model_id: Some("claude-sonnet-4".into()),
        started_at: now_ms - 900,
        completed_at: now_ms,
        duration_ms: Some(900),
        input_tokens: 2_000,
        output_tokens: 1_000,
        cache_read_tokens: 10_000,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        provider_reported_cost_usd: None,
    };
    assert!(runtime.record_usage(rec3).await.expect("insert 3"));

    // Verify exact cross-view reconciliation for All, Pamu, and ExternalCli.
    for filter in [
        UsageOriginFilter::All,
        UsageOriginFilter::Pamu,
        UsageOriginFilter::ExternalCli,
    ] {
        let dash = runtime
            .get_usage_dashboard_at(
                UsageDashboardQuery {
                    origin_filter: filter,
                    date_range: UsageDateRange::All,
                    thread_limit: None,
                },
                now_ms,
            )
            .await
            .expect("query dashboard");

        let daily_tokens: u64 = dash
            .daily_series
            .iter()
            .map(|d| d.tokens.total_tokens)
            .sum();
        let provider_tokens: u64 = dash.providers.iter().map(|p| p.tokens.total_tokens).sum();
        let model_tokens: u64 = dash.models.iter().map(|m| m.tokens.total_tokens).sum();
        assert_eq!(dash.summary.tokens.total_tokens, daily_tokens);
        assert_eq!(dash.summary.tokens.total_tokens, provider_tokens);
        assert_eq!(dash.summary.tokens.total_tokens, model_tokens);

        let daily_turns: u64 = dash.daily_series.iter().map(|d| d.turns).sum();
        let provider_turns: u64 = dash.providers.iter().map(|p| p.turns).sum();
        let model_turns: u64 = dash.models.iter().map(|m| m.turns).sum();
        assert_eq!(dash.summary.total_turns, daily_turns);
        assert_eq!(dash.summary.total_turns, provider_turns);
        assert_eq!(dash.summary.total_turns, model_turns);

        if filter == UsageOriginFilter::ExternalCli {
            // Unpriced local model must report Unknown confidence and None USD cost, NEVER $0.
            assert_eq!(dash.summary.cost.confidence, CostConfidence::Unknown);
            assert_eq!(dash.summary.cost.total_priced_cost_usd, None);
            assert_eq!(dash.summary.cost.unknown_cost_turns, 1);
            assert_eq!(dash.summary.total_turns, 1);
            assert_eq!(dash.summary.tokens.total_tokens, 1_050);
        }
        if filter == UsageOriginFilter::Pamu {
            assert_eq!(dash.summary.total_turns, 2);
            assert_eq!(dash.summary.tokens.total_tokens, 4_000 + 13_000);
            assert_eq!(dash.summary.cost.confidence, CostConfidence::Estimated);
            assert_eq!(dash.summary.cost.known_cost_turns, 1);
            assert_eq!(dash.summary.cost.estimated_cost_turns, 1);
            assert!(dash.summary.cost.cache_savings_usd > 0.0);
        }
    }

    // Verify single-thread composer popover summary matches Pamu turns on `thread.id`.
    let thread_summary = runtime
        .get_thread_usage_summary(thread.id)
        .await
        .expect("thread summary");
    assert_eq!(thread_summary.turns, 2);
    assert_eq!(thread_summary.tokens.total_tokens, 17_000);
    assert_eq!(
        thread_summary.latest_model_id.as_deref(),
        Some("claude-sonnet-4")
    );
}

#[tokio::test]
async fn deleted_thread_preserves_usage_and_explicit_reset_clears_all_tables() {
    let (_dir, runtime, ws) = open_runtime(UsagePolicy::default());
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .expect("create thread");
    runtime
        .rename_thread(thread.id, "Historical billing thread".into())
        .await
        .expect("rename");

    let now_ms = 1_760_000_000_000_i64;
    runtime
        .record_usage(NewUsageRecordInput {
            dedup_key: "claude:del:turn-1".into(),
            origin: UsageOrigin::Pamu,
            thread_id: Some(thread.id),
            thread_title_snapshot: None, // auto-captured from `threads.title`
            turn_id: Some(Uuid::new_v4().to_string()),
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 1_000,
            completed_at: now_ms,
            duration_ms: Some(1_000),
            input_tokens: 500,
            output_tokens: 300,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            provider_reported_cost_usd: Some(0.01),
        })
        .await
        .expect("record usage");

    runtime
        .delete_thread(thread.id)
        .await
        .expect("delete thread");

    let after_delete = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("dashboard after thread delete");
    assert_eq!(after_delete.summary.total_turns, 1);
    assert_eq!(after_delete.summary.tokens.total_tokens, 800);
    assert_eq!(after_delete.threads.len(), 1);
    assert_eq!(after_delete.threads[0].thread_id, None);
    assert!(after_delete.threads[0].thread_deleted);
    assert_eq!(
        after_delete.threads[0].thread_title.as_deref(),
        Some("Historical billing thread")
    );

    // Explicit reset wipes all usage stats cleanly.
    let reset = runtime.reset_usage_stats().await.expect("reset usage");
    assert_eq!(reset.deleted_raw_records, 1);
    let after_reset = runtime
        .get_usage_dashboard_at(UsageDashboardQuery::default(), now_ms)
        .await
        .expect("dashboard after reset");
    assert_eq!(after_reset.summary.total_turns, 0);
    assert_eq!(after_reset.raw_record_count, 0);
    assert_eq!(after_reset.rollup_row_count, 0);
}

#[tokio::test]
async fn midnight_aligned_rollup_enforces_age_and_row_cap_without_losing_totals() {
    let policy = UsagePolicy {
        raw_retention_days: 90,
        raw_max_rows: 3,
        thread_ranking_limit: 100,
    };
    let (_dir, runtime, _ws) = open_runtime(policy);
    runtime.set_pricing_resolver(Arc::new(StaticPricingResolver));

    let day_ms = 86_400_000_i64;
    let now_ms = 1_760_000_000_000_i64;
    // Insert 1 row older than 90 days (95 days ago) + 4 recent rows across distinct days (exceeding raw_max_rows = 3).
    let offsets = [95_i64, 10, 5, 2, 0];
    for (idx, days_ago) in offsets.iter().enumerate() {
        let ts = now_ms - days_ago * day_ms;
        runtime
            .record_usage(NewUsageRecordInput {
                dedup_key: format!("claude:rollup:{idx}"),
                origin: UsageOrigin::Pamu,
                thread_id: None,
                thread_title_snapshot: Some(format!("Session {idx}")),
                turn_id: None,
                instance_id: Some("claude".into()),
                provider: "claude".into(),
                native_session: None,
                model_id: Some("claude-sonnet-4".into()),
                started_at: ts - 1_000,
                completed_at: ts,
                duration_ms: Some(1_000),
                input_tokens: 1_000,
                output_tokens: 500,
                cache_read_tokens: 1_000,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                provider_reported_cost_usd: None,
            })
            .await
            .expect("insert");
    }

    let before = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("before rollup");
    assert_eq!(before.raw_record_count, 5);
    assert_eq!(before.rollup_row_count, 0);

    let outcome = runtime
        .run_usage_rollup_now(now_ms)
        .await
        .expect("run rollup");
    // 95-days-ago row + 10-days-ago row rolled up so remaining raw rows == 3 (== raw_max_rows).
    assert_eq!(outcome.rolled_up_records, 2);
    assert_eq!(outcome.pruned_records, 2);
    assert_eq!(outcome.upserted_rollup_buckets, 2);

    let after = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("after rollup");
    assert_eq!(after.raw_record_count, 3);
    assert_eq!(after.rollup_row_count, 2);
    assert_eq!(after.summary.total_turns, before.summary.total_turns);
    assert_eq!(after.summary.tokens, before.summary.tokens);
    assert!(
        (after.summary.cost.estimated_cost_usd - before.summary.cost.estimated_cost_usd).abs()
            < 1e-9
    );
    assert!(
        (after.summary.cost.cache_savings_usd - before.summary.cost.cache_savings_usd).abs() < 1e-9
    );
}

#[tokio::test]
async fn runtime_status_lists_instances_with_empty_quota_windows_slot() {
    let (_dir, runtime, _ws) = open_runtime(UsagePolicy::default());
    let status = runtime.get_runtime_status().await.expect("runtime status");
    assert_eq!(status.instances.len(), 2);
    for inst in &status.instances {
        assert!(inst.enabled);
        assert!(inst.quota_windows.is_empty());
    }
}
