//! Usage telemetry and runtime status four-class boundary acceptance suite (ADR 0016):
//! 1. `normal`: cross-view reconciliation, workspace isolation, 3-state `CostConfidence` (`known`/`estimated`/`unknown`)
//!    & historical upgrade, deleted-thread survival vs explicit reset, and runtime status (`rate_limit`/`auth`).
//! 2. `interrupted`: interrupted-turn partial usage persistence & offline pricing cache fallback.
//! 3. `at-cap`: exact `raw_retention_days` & `raw_max_rows` (zero premature prune), exact `pricing_max_bytes`,
//!    and Top `USAGE_THREAD_RANKING_LIMIT` (100) threads cap.
//! 4. `over-cap`: `> raw_retention_days` & `> raw_max_rows` atomic backfill + midnight rollup + prune with 100%
//!    token/turn/nanodollar conservation, plus `pricing_max_bytes + 1 B` rejection preserving prior cache.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    NewUsageRecordInput, RuntimeOptions,
    model::CreateThread,
    usage::{
        MODEL_PRICING_CACHE_FILENAME, PricingCatalogService, UsageDashboardQuery, UsageDateRange,
        UsagePolicy,
    },
};
use pamu_provider_api::{
    CostConfidence, FailureCategory, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, TurnInput, TurnStatus,
    TurnUsageReport, USAGE_THREAD_RANKING_LIMIT,
};
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::mpsc,
};
use uuid::Uuid;

use crate::common;

/// Scripted provider adapter emitting partial usage on interruption and structured failures.
struct AcceptanceProvider {
    id: &'static str,
    mode: AcceptanceMode,
}

#[derive(Clone)]
enum AcceptanceMode {
    InterruptWithPartialUsage,
    FailWith(FailureCategory, Option<i64>, Option<u64>),
}

impl ProviderAdapter for AcceptanceProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.id,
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
        let mode = self.mode.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(8);
            let (evt_tx, evt_rx) = mpsc::channel(16);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    if matches!(cmd, ProviderCommand::Shutdown) {
                        break;
                    }
                    if let ProviderCommand::Start { turn_id, .. } = cmd {
                        let _ = evt_tx
                            .send(ProviderEvent::SessionBound {
                                turn_id,
                                native_session_id: "live-int-sess".into(),
                            })
                            .await;
                        let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                        match &mode {
                            AcceptanceMode::InterruptWithPartialUsage => {
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnUsageRecorded {
                                        turn_id,
                                        usage: TurnUsageReport {
                                            model_id: Some("claude-sonnet-4".into()),
                                            input_tokens: 1_200,
                                            output_tokens: 300,
                                            cache_read_tokens: 400,
                                            cache_write_tokens: 100,
                                            reasoning_tokens: 50,
                                            provider_reported_cost_usd: None,
                                            duration_ms: Some(900),
                                        },
                                    })
                                    .await;
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            AcceptanceMode::FailWith(category, reset_at_ms, retry_after_ms) => {
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some(format!("simulated {category:?}")),
                                        failure: Some(ProviderFailure {
                                            category: *category,
                                            code: Some("test_err".into()),
                                            summary: format!("simulated {category:?}"),
                                            detail: None,
                                            retryable: true,
                                            reset_at_ms: *reset_at_ms,
                                            retry_after_ms: *retry_after_ms,
                                        }),
                                    })
                                    .await;
                            }
                        }
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Spawns a local loopback HTTP mock returning `(status, body)` per request index.
async fn spawn_pricing_server(
    handler: impl Fn(usize) -> (u16, Vec<u8>) + Send + Sync + 'static,
) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let n = hits_clone.fetch_add(1, Ordering::SeqCst);
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut req = [0u8; 1024];
                let _ = socket.read(&mut req).await;
                let (status, body) = h(n);
                let header = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    (format!("http://{addr}/prices.json"), hits)
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
fn make_usage_record(
    thread_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
    title: Option<&str>,
    provider: &str,
    model_id: Option<&str>,
    completed_at: i64,
    input_tokens: u64,
    output_tokens: u64,
    reported_cost_nanodollars: Option<i64>,
) -> NewUsageRecordInput {
    let turn_id = Uuid::new_v4();
    NewUsageRecordInput {
        turn_id,
        thread_id,
        workspace_id,
        thread_title_snapshot: title.map(str::to_string),
        instance_id: Some(provider.to_string()),
        provider: provider.to_string(),
        native_session_id: Some(format!("ns-{turn_id}")),
        model_id: model_id.map(str::to_string),
        started_at: completed_at - 1_000,
        completed_at,
        duration_ms: Some(1_000),
        input_tokens,
        output_tokens,
        cache_read_tokens: 500,
        cache_write_tokens: 100,
        reasoning_tokens: 50,
        reported_cost_nanodollars,
    }
}

#[tokio::test]
async fn usage_normal_reconciliation_dedup_three_state_cost_deleted_thread_and_runtime_status() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws1_dir = dir.path().join("repo-1");
    let ws2_dir = dir.path().join("repo-2");
    fs::create_dir_all(&ws1_dir).expect("mkdir ws1");
    fs::create_dir_all(&ws2_dir).expect("mkdir ws2");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog = serde_json::json!({
        "anthropic": {
            "models": {
                "claude-sonnet-4": {
                    "cost": {
                        "input": 3.0,
                        "output": 15.0,
                        "cache_read": 0.3
                    }
                }
            }
        }
    });
    let catalog_bytes = serde_json::to_vec(&catalog).expect("json");
    let (url, _) = spawn_pricing_server(move |_| (200, catalog_bytes.clone())).await;

    let reset_ts = 1_765_000_600_000_i64;
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            Arc::new(AcceptanceProvider {
                id: "claude",
                mode: AcceptanceMode::FailWith(FailureCategory::RateLimit, Some(reset_ts), None),
            }) as Arc<dyn ProviderAdapter>,
            Arc::new(AcceptanceProvider {
                id: "codex",
                mode: AcceptanceMode::FailWith(FailureCategory::Auth, None, None),
            }) as Arc<dyn ProviderAdapter>,
        ],
    )
    .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )))
    .build()
    .expect("open");

    let ws1 = runtime.register_workspace(ws1_dir).await.expect("ws1");
    let ws2 = runtime.register_workspace(ws2_dir).await.expect("ws2");
    let live_thread = runtime
        .create_thread(CreateThread {
            workspace: ws1.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("live thread");
    let doomed_thread = runtime
        .create_thread(CreateThread {
            workspace: ws1.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderLaunchSpec::new("codex"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("doomed thread");

    let now_ms = 1_765_000_000_000_i64;
    let mut rec1 = make_usage_record(
        Some(live_thread.id),
        Some(ws1.id),
        Some("Surviving Thread"),
        "claude",
        Some("claude-sonnet-4"),
        now_ms - 5_000,
        10_000,
        2_000,
        Some(120_000_000),
    );
    rec1.native_session_id = Some("shared-sess".into());
    assert!(runtime.record_usage(rec1.clone()).await.expect("rec1"));
    // Duplicate `turn_id` is idempotent.
    assert!(!runtime.record_usage(rec1).await.expect("rec1 dup"));

    runtime
        .record_usage(make_usage_record(
            Some(doomed_thread.id),
            Some(ws1.id),
            Some("Doomed Thread Snapshot"),
            "claude",
            Some("claude-sonnet-4-20250514"),
            now_ms - 4_000,
            20_000,
            4_000,
            None,
        ))
        .await
        .expect("rec2");

    // Unpriced local model in workspace 2 -> remains Unknown (never $0).
    runtime
        .record_usage(make_usage_record(
            None,
            Some(ws2.id),
            Some("Local Custom Session"),
            "pi",
            Some("local/custom-llama"),
            now_ms - 3_000,
            5_000,
            1_000,
            None,
        ))
        .await
        .expect("rec3");

    let sync = runtime.sync_model_pricing().await.expect("sync pricing");
    assert_eq!(sync.model_count, 2);

    runtime
        .delete_thread(doomed_thread.id)
        .await
        .expect("delete doomed thread");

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
        .expect("all");
    let ws1_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws1.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws1");
    let ws2_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws2.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws2");

    assert_eq!(
        all.summary.total_turns,
        ws1_dash.summary.total_turns + ws2_dash.summary.total_turns
    );
    assert_eq!(
        all.summary.tokens.total_tokens,
        ws1_dash.summary.tokens.total_tokens + ws2_dash.summary.tokens.total_tokens
    );
    assert_eq!(all.summary.cost.known_cost_turns, 1);
    assert_eq!(all.summary.cost.estimated_cost_turns, 1);
    assert_eq!(all.summary.cost.unknown_cost_turns, 1);
    assert_eq!(ws2_dash.summary.cost.confidence, CostConfidence::Unknown);
    assert!(
        ws2_dash
            .summary
            .cost
            .total_priced_cost_nanodollars
            .is_none()
    );

    assert!(all.threads.iter().any(|t| {
        t.thread_deleted
            && t.thread_id.is_none()
            && t.thread_title.as_deref() == Some("Doomed Thread Snapshot")
    }));

    // DateRange::Today query hits indexed [start_ms, end_ms) window containing all 3 recent turns.
    let today_dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::Today,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("today dash");
    assert_eq!(today_dash.summary.total_turns, 3);

    // Trigger structured rate_limit failure -> surfaced in Runtime Status with empty `quota_windows`.
    let fail_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            live_thread.id,
            fail_turn_id,
            TurnInput {
                prompt: "trigger rate limit".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send turn");
    let fail_status = common::wait_turn_terminal(&runtime, live_thread.id, fail_turn_id).await;
    assert_eq!(fail_status, TurnStatus::Failed);
    let status = runtime.get_runtime_status().await.expect("runtime status");
    let claude_card = status
        .instances
        .iter()
        .find(|i| i.instance_id == "claude")
        .expect("claude card");
    assert!(claude_card.quota_windows.is_empty());
    let fail = claude_card.last_failure.as_ref().expect("recorded failure");
    assert_eq!(fail.category, FailureCategory::RateLimit);
    assert_eq!(fail.reset_at_ms, Some(reset_ts));

    let reset = runtime.reset_usage_stats().await.expect("reset");
    assert_eq!(reset.deleted_raw_records, 3);
    let after_reset = runtime
        .get_usage_dashboard_at(UsageDashboardQuery::default(), now_ms)
        .await
        .expect("after reset");
    assert_eq!(after_reset.summary.total_turns, 0);
    assert!(
        runtime
            .get_thread_usage_summary(live_thread.id)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn usage_interrupted_partial_usage_and_offline_pricing_fallback() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("repo");
    fs::create_dir_all(&ws_dir).expect("mkdir");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog = serde_json::json!({
        "anthropic": {
            "models": {
                "claude-sonnet-4": { "cost": { "input": 3.0, "output": 15.0 } }
            }
        }
    });
    let valid_bytes = serde_json::to_vec(&catalog).expect("json");
    let (url, hits) = spawn_pricing_server(move |n| match n {
        0 => (200, valid_bytes.clone()),
        _ => (503, b"offline".to_vec()),
    })
    .await;

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
    )
    .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )))
    .build()
    .expect("open");

    let ws = runtime.register_workspace(ws_dir).await.expect("ws");
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws.path,
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("thread");
    let int_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            int_turn_id,
            TurnInput {
                prompt: "start then interrupt".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send");
    let int_status = common::wait_turn_terminal(&runtime, thread.id, int_turn_id).await;
    assert_eq!(int_status, TurnStatus::Interrupted);
    let thread_summary = runtime
        .get_thread_usage_summary(thread.id)
        .await
        .expect("summary");
    assert_eq!(thread_summary.turns, 1);
    assert_eq!(thread_summary.tokens.input_tokens, 1_200);
    assert_eq!(thread_summary.tokens.output_tokens, 300);

    // Offline 503 preserves previously synced atomic disk cache without losing models.
    let offline_sync = runtime.sync_model_pricing().await.expect("sync offline");
    assert!(offline_sync.using_cached_fallback);
    assert_eq!(offline_sync.model_count, 2);
    assert!(hits.load(Ordering::SeqCst) >= 2);
}

#[tokio::test]
async fn usage_at_cap_exact_retention_exact_max_rows_exact_pricing_payload_and_top_100_threads() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let mut exact_body =
        br#"{"anthropic":{"models":{"claude-sonnet-4":{"cost":{"input":3.0,"output":15.0}}}}}"#
            .to_vec();
    let cap = 256usize;
    exact_body.resize(cap, b' ');
    let body_for_server = exact_body.clone();
    let (url, _) = spawn_pricing_server(move |_| (200, body_for_server.clone())).await;

    let policy = UsagePolicy {
        raw_retention_days: 90,
        raw_max_rows: 105,
        thread_ranking_limit: USAGE_THREAD_RANKING_LIMIT,
    };
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        usage: policy,
        ..Default::default()
    })
    .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        cap,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )))
    .build()
    .expect("open");

    let synced = runtime.sync_model_pricing().await.expect("exact cap sync");
    assert_eq!(synced.model_count, 2);
    assert!(synced.last_error.is_none());

    let ws_dir = dir.path().join("at-cap-ws");
    fs::create_dir_all(&ws_dir).expect("mkdir");
    let ws = runtime.register_workspace(ws_dir).await.expect("ws");
    let now_ms = 1_765_000_000_000_i64;
    for i in 0..105u64 {
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws.path.clone(),
                worktree_path: None,
                worktree_branch: None,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                worktree_strategy: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .expect("thread");
        runtime
            .record_usage(make_usage_record(
                Some(thread.id),
                Some(ws.id),
                Some(&format!("Thread #{i}")),
                "claude",
                Some("claude-sonnet-4"),
                now_ms - (i as i64) * 60_000,
                1_000 + i * 10,
                500,
                None,
            ))
            .await
            .expect("record");
    }

    let maint = runtime
        .run_usage_rollup_now(now_ms)
        .await
        .expect("rollup at-cap");
    assert_eq!(maint.pruned_records, 0);

    let dash = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("dash");
    assert_eq!(dash.raw_record_count, 105);
    assert_eq!(dash.rollup_row_count, 0);
    assert_eq!(dash.summary.total_turns, 105);
    assert_eq!(dash.threads.len(), USAGE_THREAD_RANKING_LIMIT);
}

#[tokio::test]
async fn usage_over_cap_atomic_rollup_prune_workspace_rollup_and_oversized_pricing_rejection() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let cap = 256usize;
    let valid_body =
        br#"{"anthropic":{"models":{"claude-sonnet-4":{"cost":{"input":3.0,"output":15.0}}}}}"#
            .to_vec();
    let oversized_body = vec![b' '; cap + 1];
    let (url, _) = spawn_pricing_server(move |n| match n {
        0 => (200, valid_body.clone()),
        _ => (200, oversized_body.clone()),
    })
    .await;

    let policy = UsagePolicy {
        raw_retention_days: 90,
        raw_max_rows: 4,
        thread_ranking_limit: USAGE_THREAD_RANKING_LIMIT,
    };
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        usage: policy,
        ..Default::default()
    })
    .pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        cap,
        86_400_000,
        0,
        Duration::from_secs(5),
    )))
    .build()
    .expect("open");

    let ok_sync = runtime.sync_model_pricing().await.expect("ok sync");
    assert_eq!(ok_sync.model_count, 2);
    let over_sync = runtime.sync_model_pricing().await.expect("oversized sync");
    assert!(over_sync.using_cached_fallback);
    assert_eq!(over_sync.model_count, 2);
    assert!(over_sync.last_error.is_some());

    let ws_a_dir = dir.path().join("ws-a");
    let ws_b_dir = dir.path().join("ws-b");
    fs::create_dir_all(&ws_a_dir).expect("mkdir a");
    fs::create_dir_all(&ws_b_dir).expect("mkdir b");
    let ws_a = runtime.register_workspace(ws_a_dir).await.expect("ws a");
    let ws_b = runtime.register_workspace(ws_b_dir).await.expect("ws b");

    let now_ms = 1_785_000_000_000_i64;
    let day_ms = 86_400_000_i64;
    // 2 turns older than 90 days in ws_a + 6 recent turns split across ws_a and ws_b (> raw_max_rows = 4).
    for old_offset in [100_i64, 99] {
        runtime
            .record_usage(make_usage_record(
                None,
                Some(ws_a.id),
                Some("Old WS A"),
                "claude",
                Some("claude-sonnet-4"),
                now_ms - old_offset * day_ms,
                1_000,
                200,
                None,
            ))
            .await
            .expect("record old");
    }
    for i in 0..6i64 {
        let ws = if i % 2 == 0 { ws_a.id } else { ws_b.id };
        runtime
            .record_usage(make_usage_record(
                None,
                Some(ws),
                Some("Over Cap"),
                "claude",
                Some("claude-sonnet-4"),
                now_ms - (5 - i) * day_ms,
                3_000,
                600,
                None,
            ))
            .await
            .expect("record recent");
    }

    let before_all = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("before");
    assert_eq!(before_all.summary.total_turns, 8);
    let expected_tokens = before_all.summary.tokens.total_tokens;
    let expected_est_nanos = before_all.summary.cost.estimated_cost_nanodollars;

    let outcome = runtime
        .run_usage_rollup_now(now_ms)
        .await
        .expect("rollup over-cap");
    assert!(outcome.pruned_records >= 4);
    assert!(outcome.upserted_rollup_buckets >= 2);

    let after_all = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: None,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("after all");
    assert!(after_all.raw_record_count <= 4);
    assert!(after_all.rollup_row_count >= 2);
    assert_eq!(after_all.summary.total_turns, 8);
    assert_eq!(after_all.summary.tokens.total_tokens, expected_tokens);
    assert_eq!(
        after_all.summary.cost.estimated_cost_nanodollars,
        expected_est_nanos
    );

    // Workspace filter stays exact even across rolled-up `usage_daily_rollups` + raw rows.
    let ws_a_after = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws_a.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws a after");
    let ws_b_after = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                date_range: UsageDateRange::All,
                workspace_id: Some(ws_b.id),
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ws b after");
    assert_eq!(ws_a_after.summary.total_turns, 5);
    assert_eq!(ws_b_after.summary.total_turns, 3);
    assert_eq!(
        ws_a_after.summary.cost.estimated_cost_nanodollars
            + ws_b_after.summary.cost.estimated_cost_nanodollars,
        expected_est_nanos
    );
}
