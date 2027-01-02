//! Foundation integration tests for Pamu-only usage storage, idempotent `turn_id` dedup,
//! cross-view reconciliation, `workspace_id` filtering, midnight-aligned nanodollar rollup/prune,
//! deleted-thread survival, explicit reset, and runtime status reporting (ADR 0016).

use std::sync::Arc;

use pamu_agent_runtime::{
    AgentRuntime, NewUsageRecordInput, RuntimeOptions,
    model::CreateThread,
    usage::{
        PricingResolver, ResolvedRecordCost, UsageDashboardQuery, UsageDateRange, UsagePolicy,
        UsageTokenBuckets,
    },
};
use pamu_provider_api::{
    CostConfidence, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
    ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext,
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

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async {
            Err(pamu_provider_api::ProviderError::ConnectionFailed(
                "unused in usage_foundation".into(),
            ))
        })
    }
}

/// Fixed nanodollar/1M pricing resolver used to verify dynamic query-time and pre-rollup estimation.
struct StaticPricingResolver;

impl PricingResolver for StaticPricingResolver {
    fn resolve_record_cost(
        &self,
        _provider: &str,
        _instance_id: Option<&str>,
        model_id: Option<&str>,
        tokens: &UsageTokenBuckets,
        reported_cost_nanodollars: Option<i64>,
    ) -> ResolvedRecordCost {
        if let Some(cost) = reported_cost_nanodollars
            && cost > 0
        {
            return ResolvedRecordCost {
                confidence: CostConfidence::Known,
                cost_nanodollars: Some(cost),
                cache_savings_nanodollars: 0,
            };
        }
        match model_id {
            Some("claude-sonnet-4") => {
                // $3/M input, $15/M output, $0.30/M cache_read (savings $2.70/M), $3.75/M cache_write
                let numerator = i128::from(tokens.input_tokens) * 3_000_000_000
                    + i128::from(tokens.output_tokens.saturating_add(tokens.reasoning_tokens))
                        * 15_000_000_000
                    + i128::from(tokens.cache_read_tokens) * 300_000_000
                    + i128::from(tokens.cache_write_tokens) * 3_750_000_000;
                let cost = (numerator / 1_000_000) as i64;
                let savings =
                    ((i128::from(tokens.cache_read_tokens) * 2_700_000_000) / 1_000_000) as i64;
                ResolvedRecordCost {
                    confidence: CostConfidence::Estimated,
                    cost_nanodollars: Some(cost),
                    cache_savings_nanodollars: savings,
                }
            }
            _ => ResolvedRecordCost::unknown(),
        }
    }
}

/// Opens a fresh `AgentRuntime` backed by a temporary SQLite database and two stub providers.
fn open_runtime(
    usage: UsagePolicy,
) -> (
    tempfile::TempDir,
    AgentRuntime,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    open_runtime_with_pricing(usage, None)
}

fn open_runtime_with_pricing(
    usage: UsagePolicy,
    pricing: Option<Arc<dyn PricingResolver>>,
) -> (
    tempfile::TempDir,
    AgentRuntime,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let dir = tempdir().expect("tempdir");
    let ws1 = dir.path().join("workspace-1");
    let ws2 = dir.path().join("workspace-2");
    std::fs::create_dir_all(&ws1).expect("create workspace 1");
    std::fs::create_dir_all(&ws2).expect("create workspace 2");
    let db_path = dir.path().join("agent.sqlite3");
    let mut builder = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            Arc::new(StubProvider::new("claude", "Claude Code"))
                as Arc<dyn pamu_provider_api::ProviderAdapter>,
            Arc::new(StubProvider::new("codex", "Codex"))
                as Arc<dyn pamu_provider_api::ProviderAdapter>,
        ],
    )
    .runtime_options(RuntimeOptions {
        usage,
        ..RuntimeOptions::default()
    });
    if let Some(resolver) = pricing {
        builder = builder.pricing_resolver(resolver);
    }
    let runtime = builder.build().expect("open runtime");
    (dir, runtime, ws1, ws2)
}

#[tokio::test]
async fn idempotent_turn_dedup_workspace_filter_and_cross_view_reconciliation() {
    let (_dir, runtime, ws1, ws2) = open_runtime_with_pricing(
        UsagePolicy::default(),
        Some(Arc::new(StaticPricingResolver)),
    );

    let thread1 = runtime
        .create_thread(CreateThread {
            workspace: ws1,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: Some("claude-sonnet-4".into()),
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread 1");
    let thread2 = runtime
        .create_thread(CreateThread {
            workspace: ws2,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("codex"),
            instance_id: None,
            permission_mode: None,
            model_id: Some("local-ollama-qwen".into()),
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread 2");

    let now_ms = 1_760_000_000_000_i64;
    // Record 1: Pamu turn in workspace 1 with provider-reported cost (`known`: $0.05 = 50_000_000 nanodollars).
    let turn1 = Uuid::new_v4();
    let rec1 = NewUsageRecordInput {
        turn_id: turn1,
        thread_id: Some(thread1.id),
        workspace_id: thread1.workspace_id,
        thread_title_snapshot: Some("Refactor usage store".into()),
        instance_id: Some("claude".into()),
        provider: "claude".into(),
        native_session_id: Some("sess-1".into()),
        model_id: Some("claude-sonnet-4".into()),
        started_at: now_ms - 5_000,
        completed_at: now_ms - 1_000,
        duration_ms: Some(4_000),
        input_tokens: 1_000,
        output_tokens: 500,
        cache_read_tokens: 2_000,
        cache_write_tokens: 400,
        reasoning_tokens: 100,
        reported_cost_nanodollars: Some(50_000_000),
    };
    assert!(runtime.record_usage(rec1.clone()).await.expect("insert 1"));
    // Duplicate replay with identical `turn_id` must report updated/non-new without double counting.
    assert!(!runtime.record_usage(rec1).await.expect("replay 1"));

    // Record 2: Turn in workspace 2 with unpriced local model (`unknown`, never $0).
    let rec2 = NewUsageRecordInput {
        turn_id: Uuid::new_v4(),
        thread_id: Some(thread2.id),
        workspace_id: thread2.workspace_id,
        thread_title_snapshot: Some("Local codex thread".into()),
        instance_id: Some("codex".into()),
        provider: "codex".into(),
        native_session_id: Some("sess-2".into()),
        model_id: Some("local-ollama-qwen".into()),
        started_at: now_ms - 86_400_000,
        completed_at: now_ms - 86_400_000 + 2_000,
        duration_ms: Some(2_000),
        input_tokens: 800,
        output_tokens: 200,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 50,
        reported_cost_nanodollars: None,
    };
    assert!(runtime.record_usage(rec2).await.expect("insert 2"));

    // Record 3: Turn in workspace 1 with catalog-estimated cost (`estimated` + cache savings).
    let rec3 = NewUsageRecordInput {
        turn_id: Uuid::new_v4(),
        thread_id: Some(thread1.id),
        workspace_id: thread1.workspace_id,
        thread_title_snapshot: Some("Refactor usage store".into()),
        instance_id: Some("claude".into()),
        provider: "claude".into(),
        native_session_id: Some("sess-1".into()),
        model_id: Some("claude-sonnet-4".into()),
        started_at: now_ms - 900,
        completed_at: now_ms,
        duration_ms: Some(900),
        input_tokens: 2_000,
        output_tokens: 1_000,
        cache_read_tokens: 10_000,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        reported_cost_nanodollars: None,
    };
    assert!(runtime.record_usage(rec3).await.expect("insert 3"));

    // Global dashboard reconciles across all views.
    let all = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("query all");
    let daily_tokens: u64 = all.daily_series.iter().map(|d| d.tokens.total_tokens).sum();
    let provider_tokens: u64 = all.providers.iter().map(|p| p.tokens.total_tokens).sum();
    let model_tokens: u64 = all.models.iter().map(|m| m.tokens.total_tokens).sum();
    assert_eq!(all.summary.tokens.total_tokens, daily_tokens);
    assert_eq!(all.summary.tokens.total_tokens, provider_tokens);
    assert_eq!(all.summary.tokens.total_tokens, model_tokens);
    let daily_model_sum: u64 = all
        .daily_series
        .iter()
        .flat_map(|d| d.models.iter().map(|m| m.total_tokens))
        .sum();
    assert_eq!(daily_model_sum, daily_tokens);
    for day in &all.daily_series {
        for pair in day.models.windows(2) {
            assert!(
                pair[0].total_tokens > pair[1].total_tokens
                    || (pair[0].total_tokens == pair[1].total_tokens
                        && pair[0].model_id <= pair[1].model_id)
            );
        }
    }
    assert_eq!(all.summary.total_turns, 3);
    assert_eq!(all.summary.tokens.total_tokens, 4_000 + 1_050 + 13_000);

    // Workspace 1 filter isolates thread1 turns cleanly.
    let ws1_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: thread1.workspace_id,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws1 dash");
    assert_eq!(ws1_dash.summary.total_turns, 2);
    assert_eq!(ws1_dash.summary.tokens.total_tokens, 4_000 + 13_000);
    assert_eq!(ws1_dash.summary.cost.confidence, CostConfidence::Estimated);
    assert_eq!(ws1_dash.summary.cost.known_cost_turns, 1);
    assert_eq!(ws1_dash.summary.cost.estimated_cost_turns, 1);
    assert_eq!(ws1_dash.summary.cost.known_cost_nanodollars, 50_000_000);
    assert!(ws1_dash.summary.cost.cache_savings_nanodollars > 0);

    // Workspace 2 filter reports honest Unknown (`None` nanodollars, never `$0`).
    let ws2_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: thread2.workspace_id,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws2 dash");
    assert_eq!(ws2_dash.summary.cost.confidence, CostConfidence::Unknown);
    assert_eq!(ws2_dash.summary.cost.total_priced_cost_nanodollars, None);
    assert_eq!(ws2_dash.summary.cost.unknown_cost_turns, 1);
    assert_eq!(ws2_dash.summary.total_turns, 1);
    assert_eq!(ws2_dash.summary.tokens.total_tokens, 1_050);

    // Single-thread composer popover summary matches `thread1`.
    let thread_summary = runtime
        .get_thread_usage_summary(thread1.id)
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
    let (_dir, runtime, ws, _) = open_runtime(UsagePolicy::default());
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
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
            turn_id: Uuid::new_v4(),
            thread_id: Some(thread.id),
            workspace_id: None, // backfilled from `threads.workspace_id`
            thread_title_snapshot: None,
            instance_id: Some("claude".into()),
            provider: "claude".into(),
            native_session_id: None,
            model_id: Some("claude-sonnet-4".into()),
            started_at: now_ms - 1_000,
            completed_at: now_ms,
            duration_ms: Some(1_000),
            input_tokens: 500,
            output_tokens: 300,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            reported_cost_nanodollars: Some(10_000_000),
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
                date_range: UsageDateRange::All,
                workspace_id: thread.workspace_id,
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
async fn midnight_aligned_rollup_conserves_exact_nanodollars_and_workspace_scope() {
    let policy = UsagePolicy {
        raw_retention_days: 90,
        raw_max_rows: 3,
        thread_ranking_limit: 100,
    };
    let (_dir, runtime, ws1, _) =
        open_runtime_with_pricing(policy, Some(Arc::new(StaticPricingResolver)));
    let workspace = runtime.register_workspace(ws1).await.expect("register ws");

    let day_ms = 86_400_000_i64;
    let now_ms = 1_760_000_000_000_i64;
    let offsets = [95_i64, 10, 5, 2, 0];
    for (idx, days_ago) in offsets.iter().enumerate() {
        let ts = now_ms - days_ago * day_ms;
        runtime
            .record_usage(NewUsageRecordInput {
                turn_id: Uuid::new_v4(),
                thread_id: None,
                workspace_id: Some(workspace.id),
                thread_title_snapshot: Some(format!("Session {idx}")),
                instance_id: Some("claude".into()),
                provider: "claude".into(),
                native_session_id: None,
                model_id: Some("claude-sonnet-4".into()),
                started_at: ts - 1_000,
                completed_at: ts,
                duration_ms: Some(1_000),
                input_tokens: 1_000,
                output_tokens: 500,
                cache_read_tokens: 1_000,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                reported_cost_nanodollars: None,
            })
            .await
            .expect("insert");
    }

    let before = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(workspace.id),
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
    assert_eq!(outcome.rolled_up_records, 2);
    assert_eq!(outcome.pruned_records, 2);
    assert_eq!(outcome.upserted_rollup_buckets, 2);

    let after = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(workspace.id),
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
    assert_eq!(
        after.summary.cost.estimated_cost_nanodollars,
        before.summary.cost.estimated_cost_nanodollars
    );
    assert_eq!(
        after.summary.cost.cache_savings_nanodollars,
        before.summary.cost.cache_savings_nanodollars
    );
}

#[tokio::test]
async fn runtime_status_lists_instances_with_empty_quota_windows_slot() {
    let (_dir, runtime, _ws, _) = open_runtime(UsagePolicy::default());
    let status = runtime.get_runtime_status().await.expect("runtime status");
    assert_eq!(status.instances.len(), 2);
    for inst in &status.instances {
        assert!(inst.enabled);
        assert!(inst.quota_windows.is_empty());
    }
}

/// Stub adapter emitting in-band `QuotaWindowsUpdated` events and supporting manual quota refresh.
struct QuotaStubProvider {
    refresh_calls: std::sync::atomic::AtomicUsize,
}

impl QuotaStubProvider {
    fn new() -> Self {
        Self {
            refresh_calls: std::sync::atomic::AtomicUsize::new(0),
        }
    }
}

impl ProviderAdapter for QuotaStubProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default(),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("2.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn refresh_quota_windows(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        self.refresh_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async {
            Some(vec![pamu_provider_api::QuotaWindowSlot {
                window_id: "five_hour".into(),
                label: "5h".into(),
                used_percent: Some(35.0),
                reset_at_ms: Some(1_765_003_600_000),
            }])
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async {
            let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
            let (ev_tx, ev_rx) = tokio::sync::mpsc::channel(8);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    if let pamu_provider_api::ProviderCommand::Start { turn_id, .. } = cmd {
                        let _ = ev_tx
                            .send(pamu_provider_api::ProviderEvent::TurnStarted { turn_id })
                            .await;
                        let _ = ev_tx
                            .send(pamu_provider_api::ProviderEvent::QuotaWindowsUpdated {
                                windows: vec![
                                    pamu_provider_api::QuotaWindowSlot {
                                        window_id: "five_hour".into(),
                                        label: "5h".into(),
                                        used_percent: Some(64.0),
                                        reset_at_ms: Some(1_765_003_600_000),
                                    },
                                    pamu_provider_api::QuotaWindowSlot {
                                        window_id: "seven_day".into(),
                                        label: "7d".into(),
                                        used_percent: Some(22.0),
                                        reset_at_ms: Some(1_765_500_000_000),
                                    },
                                ],
                            })
                            .await;
                        let _ = ev_tx
                            .send(pamu_provider_api::ProviderEvent::TurnFinished {
                                turn_id,
                                status: pamu_provider_api::TurnStatus::Completed,
                                error: None,
                                failure: None,
                            })
                            .await;
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: ev_rx,
            })
        })
    }
}

#[tokio::test]
async fn quota_windows_populate_on_manual_probe_and_inband_events_without_polling() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("quota-runtime.sqlite3");
    let ws_dir = dir.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();

    let adapter = Arc::new(QuotaStubProvider::new());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db,
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions::default())
    .build()
    .unwrap();

    // Subscribe before probe so we verify live broadcast delivery too.
    let mut quota_rx = runtime.subscribe_quota_updates();

    // Before probe or events: zero background polling -> empty quota windows.
    let initial = runtime.get_runtime_status().await.unwrap();
    assert!(initial.instances[0].quota_windows.is_empty());

    // Automatic cold-start probes (`refresh_quota = false` and `probe()`) must NOT invoke `refresh_quota_windows`.
    runtime.probe_instance("claude", false).await.unwrap();
    runtime
        .probe(ProviderLaunchSpec::new("claude"))
        .await
        .unwrap();
    assert_eq!(
        adapter
            .refresh_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        0,
        "automatic probes must skip zero-token quota subcommands"
    );
    assert!(quota_rx.try_recv().is_err());
    let after_auto_probe = runtime.get_runtime_status().await.unwrap();
    assert!(after_auto_probe.instances[0].quota_windows.is_empty());

    // Explicit manual probe (`refresh_quota = true`) triggers on-demand `refresh_quota_windows`.
    runtime.probe_instance("claude", true).await.unwrap();
    assert_eq!(
        adapter
            .refresh_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    let pushed = quota_rx
        .try_recv()
        .expect("quota update event pushed on probe");
    assert_eq!(pushed.instance_id, "claude");
    assert_eq!(pushed.quota_windows.len(), 1);
    assert_eq!(pushed.quota_windows[0].used_percent, Some(35.0));
    let after_probe = runtime.get_runtime_status().await.unwrap();
    assert_eq!(after_probe.instances[0].quota_windows.len(), 1);
    assert_eq!(
        after_probe.instances[0].quota_windows[0].used_percent,
        Some(35.0)
    );

    // Passive in-band `ProviderEvent::QuotaWindowsUpdated` updates & merges by `window_id`.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, turn_id, "hello".into())
        .await
        .unwrap();
    loop {
        if let Ok(event) = sub.events.recv().await
            && matches!(
                event.change,
                pamu_agent_runtime::model::ThreadChange::TurnState {
                    status: pamu_provider_api::TurnStatus::Completed,
                    ..
                }
            )
        {
            break;
        }
    }
    let after_event = runtime.get_runtime_status().await.unwrap();
    assert_eq!(after_event.instances[0].quota_windows.len(), 2);
    assert_eq!(
        after_event.instances[0].quota_windows[0].used_percent,
        Some(64.0)
    );
    assert_eq!(after_event.instances[0].quota_windows[1].label, "7d");

    // Verify atomic off-thread coalesced cache persistence finishes and survives runtime restart without background polling.
    let cache_file = dir.path().join("cache").join("quota-windows.json");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
    loop {
        if let Ok(raw) = std::fs::read_to_string(&cache_file)
            && raw.contains("\"7d\"")
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "quota-windows.json was not updated off-thread within 2s"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    drop(sub);
    drop(runtime);

    let reopened = pamu_agent_runtime::RuntimeBuilder::new(
        &db,
        [Arc::new(QuotaStubProvider::new()) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions::default())
    .build()
    .unwrap();
    let restored = reopened.get_runtime_status().await.unwrap();
    assert_eq!(restored.instances[0].quota_windows.len(), 2);
    assert_eq!(
        restored.instances[0].quota_windows[0].used_percent,
        Some(64.0)
    );
    assert_eq!(restored.instances[0].quota_windows[1].label, "7d");
}

/// Verifies `EXPLAIN QUERY PLAN` uses B-Tree index `SEARCH` (zero full table `SCAN`) for all
/// indexed usage dashboard and runtime-status queries (ADR 0016).
#[test]
fn usage_queries_hit_btree_indexes_without_full_table_scan() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("agent.sqlite3");
    let _rt = pamu_agent_runtime::RuntimeBuilder::new(&db, std::iter::empty())
        .build()
        .expect("open runtime");
    let conn = rusqlite::Connection::open(&db).expect("open sqlite");

    let queries = [
        (
            "usage_records workspace + range",
            "EXPLAIN QUERY PLAN SELECT turn_id FROM usage_records WHERE workspace_id IS NOT NULL AND workspace_id = X'00000000000000000000000000000001' AND completed_at >= 100 AND completed_at < 200",
            "idx_usage_records_workspace_completed",
        ),
        (
            "usage_records global range",
            "EXPLAIN QUERY PLAN SELECT turn_id FROM usage_records WHERE completed_at >= 100 AND completed_at < 200",
            "idx_usage_records_completed",
        ),
        (
            "usage_records latest model per instance",
            "EXPLAIN QUERY PLAN SELECT model_id FROM usage_records WHERE instance_id IS NOT NULL AND instance_id = 'claude' AND model_id IS NOT NULL ORDER BY completed_at DESC LIMIT 1",
            "idx_usage_records_instance_completed",
        ),
        (
            "usage_daily_rollups workspace + date",
            "EXPLAIN QUERY PLAN SELECT local_date FROM usage_daily_rollups WHERE workspace_id = X'00000000000000000000000000000001' AND local_date >= '2026-01-01'",
            "idx_usage_daily_rollups_workspace_date",
        ),
        (
            "usage_daily_rollups global date",
            "EXPLAIN QUERY PLAN SELECT local_date FROM usage_daily_rollups WHERE local_date >= '2026-01-01'",
            "PRIMARY KEY",
        ),
    ];

    for (label, sql, expected_index) in queries {
        let mut stmt = conn.prepare(sql).expect("prepare explain");
        let details: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(3))
            .expect("query explain")
            .collect::<Result<_, _>>()
            .expect("collect explain");
        let joined = details.join(" | ");
        assert!(
            joined.contains("SEARCH") && joined.contains(expected_index),
            "{label}: expected SEARCH using {expected_index}, got: {joined}"
        );
        assert!(
            !joined.contains("SCAN "),
            "{label}: unexpected full table SCAN in plan: {joined}"
        );
    }
}

/// Verifies relocating a workspace onto an existing workspace merges both `usage_records` and
/// `usage_daily_rollups` into the surviving workspace ID without leaving orphaned rollup rows.
#[tokio::test]
async fn relocate_workspace_merges_usage_daily_rollups_into_surviving_workspace() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("agent.sqlite3");
    let ws_a_dir = dir.path().join("ws-a");
    let ws_b_dir = dir.path().join("ws-b");
    std::fs::create_dir_all(&ws_a_dir).unwrap();
    std::fs::create_dir_all(&ws_b_dir).unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, std::iter::empty())
        .runtime_options(RuntimeOptions {
            usage: UsagePolicy {
                raw_retention_days: 1,
                raw_max_rows: 100,
                ..UsagePolicy::default()
            },
            ..RuntimeOptions::default()
        })
        .build()
        .expect("open runtime");
    let ws_a = runtime.register_workspace(ws_a_dir).await.unwrap();
    let ws_b = runtime.register_workspace(ws_b_dir.clone()).await.unwrap();

    let old_ts = 1_700_000_000_000_i64;
    let now_ms = old_ts + 10 * 86_400_000;
    for ws_id in [ws_a.id, ws_b.id] {
        runtime
            .record_usage(NewUsageRecordInput {
                turn_id: Uuid::new_v4(),
                thread_id: None,
                workspace_id: Some(ws_id),
                thread_title_snapshot: None,
                instance_id: Some("claude".into()),
                provider: "claude".into(),
                native_session_id: None,
                model_id: Some("claude-sonnet-4".into()),
                started_at: old_ts - 500,
                completed_at: old_ts,
                duration_ms: Some(500),
                input_tokens: 1_000,
                output_tokens: 200,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
                reported_cost_nanodollars: None,
            })
            .await
            .unwrap();
    }
    let rollup = runtime.run_usage_rollup_now(now_ms).await.unwrap();
    assert_eq!(rollup.rolled_up_records, 2);

    // Relocate ws_a onto ws_b's path -> merges ws_a into ws_b.
    let merged = runtime.relocate_workspace(ws_a.id, ws_b_dir).await.unwrap();
    assert_eq!(merged.id, ws_b.id);

    let dash_b = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws_b.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .unwrap();
    assert_eq!(dash_b.summary.total_turns, 2);
    assert_eq!(dash_b.summary.tokens.input_tokens, 2_000);
    assert_eq!(dash_b.rollup_row_count, 1);
}

/// Verifies the streaming `models.dev` parser skips malformed individual providers/models/costs
/// without failing the entire remote catalog sync.
#[test]
fn models_dev_parser_skips_malformed_entries_and_keeps_valid_models() {
    let payload = br#"{
        "meta_version": "2026-12-13",
        "broken_provider": { "models": null },
        "anthropic": {
            "models": {
                "bad-free-model": { "cost": { "input": "free", "output": 0 } },
                "bad-null-model": null,
                "claude-sonnet-4": { "cost": { "input": 3.0, "output": 15.0, "cache_read": 0.3 } }
            }
        }
    }"#;
    let parsed = pamu_agent_runtime::usage::parse_models_dev_pricing_json(payload)
        .expect("malformed sibling entries must not fail valid catalog sync");
    let entry = parsed
        .get("anthropic/claude-sonnet-4")
        .expect("valid model must still be parsed");
    assert_eq!(entry.input_nanodollars_per_million, 3_000_000_000);
    assert_eq!(entry.output_nanodollars_per_million, 15_000_000_000);
    assert!(!parsed.contains_key("anthropic/bad-free-model"));
}
