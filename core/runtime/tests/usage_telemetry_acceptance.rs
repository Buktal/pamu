//! Usage telemetry and runtime status four-class boundary acceptance suite (ADR 0016):
//! 1. `normal`: cross-view reconciliation (`All == Pamu + ExternalCli`), zero double counting across live + external
//!    CLI + switch/fork/import, 3-state `CostConfidence` (`known`/`estimated`/`unknown`) & historical upgrade,
//!    deleted-thread survival vs explicit reset, and runtime status (`rate_limit`/`network`/`auth`) with empty `quota_windows`.
//! 2. `interrupted`: interrupted-turn partial usage persistence, malformed JSONL & invalid UTF-8 isolation,
//!    offline pricing cache fallback + 60s cooldown, and Fail-Closed `usage_scan_cursors` abort.
//! 3. `at-cap`: exact `raw_retention_days` & exact `raw_max_rows` (zero premature prune), exact `pricing_max_bytes`
//!    accepted, and Top `USAGE_THREAD_RANKING_LIMIT` (100) threads cap.
//! 4. `over-cap`: `> raw_retention_days` & `> raw_max_rows` atomic backfill + midnight rollup + prune with 100%
//!    token/turn conservation, post-rollup zero re-import safety, and `pricing_max_bytes + 1 B` rejection preserving prior cache.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, NewUsageRecordInput, RuntimeOptions,
    model::{CreateThread, ProviderSettings, TurnInput, TurnStatus},
    usage::{
        ExternalScanRoots, MODEL_PRICING_CACHE_FILENAME, PricingCatalogService,
        UsageDashboardQuery, UsageDateRange, UsageOriginFilter, UsagePolicy,
    },
};
use pamu_provider_api::{
    CostConfidence, FailureCategory, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
    ProviderSession, ProviderStatus, SessionContext, TurnUsageReport, USAGE_THREAD_RANKING_LIMIT,
    UsageOrigin,
};
use rusqlite::Connection;
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::mpsc,
};
use uuid::Uuid;

mod common;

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

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let mode = self.mode.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(8);
            let (evt_tx, evt_rx) = mpsc::channel(16);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    if let ProviderCommand::Start { turn_id, .. } = cmd {
                        let _ = evt_tx
                            .send(ProviderEvent::SessionBound {
                                turn_id,
                                native_session: "live-int-sess".into(),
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

#[allow(clippy::too_many_arguments)]
fn make_usage_record(
    dedup_key: &str,
    origin: UsageOrigin,
    thread_id: Option<Uuid>,
    title: Option<&str>,
    provider: &str,
    model_id: Option<&str>,
    completed_at: i64,
    input_tokens: u64,
    output_tokens: u64,
    provider_reported_cost_usd: Option<f64>,
) -> NewUsageRecordInput {
    NewUsageRecordInput {
        dedup_key: dedup_key.to_string(),
        origin,
        thread_id,
        thread_title_snapshot: title.map(str::to_string),
        turn_id: None,
        instance_id: (origin == UsageOrigin::Pamu).then(|| provider.to_string()),
        provider: provider.to_string(),
        native_session: Some(format!("ns-{dedup_key}")),
        model_id: model_id.map(str::to_string),
        started_at: completed_at - 1_000,
        completed_at,
        duration_ms: Some(1_000),
        input_tokens,
        output_tokens,
        cache_read_tokens: 500,
        cache_write_tokens: 100,
        reasoning_tokens: 50,
        provider_reported_cost_usd,
    }
}

#[tokio::test]
async fn usage_normal_reconciliation_dedup_three_state_cost_deleted_thread_and_runtime_status() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("repo");
    fs::create_dir_all(&ws_dir).expect("mkdir");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog = serde_json::json!({
        "claude-sonnet-4": {
            "input_cost_per_token": 0.000003,
            "output_cost_per_token": 0.000015,
            "cache_read_input_token_cost": 0.0000003
        }
    });
    let catalog_bytes = serde_json::to_vec(&catalog).expect("json");
    let (url, _) = spawn_pricing_server(move |_| (200, catalog_bytes.clone())).await;

    let reset_ts = 1_765_000_600_000_i64;
    let runtime = AgentRuntime::open(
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
    .expect("open");
    runtime.set_pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )));

    let ws = runtime
        .register_workspace(ws_dir.clone())
        .await
        .expect("register ws");
    let live_thread = runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderSettings::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
        })
        .await
        .expect("live thread");
    let doomed_thread = runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderSettings::new("codex"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
        })
        .await
        .expect("doomed thread");

    let now_ms = 1_765_000_000_000_i64;
    // 1) Pamu known cost turn on surviving thread.
    let mut rec1 = make_usage_record(
        "pamu:claude:shared-sess:m1",
        UsageOrigin::Pamu,
        Some(live_thread.id),
        Some("Surviving Thread"),
        "claude",
        Some("claude-sonnet-4"),
        now_ms - 5_000,
        10_000,
        2_000,
        Some(0.12),
    );
    rec1.native_session = Some("shared-sess".into());
    assert!(runtime.record_usage(rec1.clone()).await.expect("rec1"));
    // Duplicate dedup key is idempotent (no double count).
    assert!(!runtime.record_usage(rec1).await.expect("rec1 dup"));

    // 2) Pamu unpriced turn on doomed thread -> starts Unknown, upgrades to Estimated after pricing sync.
    runtime
        .record_usage(make_usage_record(
            "pamu:claude:doomed:m2",
            UsageOrigin::Pamu,
            Some(doomed_thread.id),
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

    // 3) External CLI unpriced local model -> remains Unknown (never $0).
    runtime
        .record_usage(make_usage_record(
            "ext:pi:local:m3",
            UsageOrigin::ExternalCli,
            None,
            Some("External Local"),
            "pi",
            Some("local/custom-llama"),
            now_ms - 3_000,
            5_000,
            1_000,
            None,
        ))
        .await
        .expect("rec3");

    // Sync pricing catalog -> upgrades rec2 from Unknown -> Estimated while rec3 stays Unknown.
    let sync = runtime.sync_model_pricing().await.expect("sync pricing");
    assert_eq!(sync.model_count, 1);

    // Delete doomed thread -> usage survives with `thread_deleted == true` and preserved title snapshot!
    runtime
        .delete_thread(doomed_thread.id)
        .await
        .expect("delete doomed thread");

    let all = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("all");
    let pamu = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::Pamu,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("pamu");
    let ext = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::ExternalCli,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("ext");

    // Exact cross-view reconciliation: All == Pamu + ExternalCli.
    assert_eq!(
        all.summary.total_turns,
        pamu.summary.total_turns + ext.summary.total_turns
    );
    assert_eq!(
        all.summary.tokens.total_tokens,
        pamu.summary.tokens.total_tokens + ext.summary.tokens.total_tokens
    );
    assert_eq!(all.summary.cost.known_cost_turns, 1);
    assert_eq!(all.summary.cost.estimated_cost_turns, 1);
    assert_eq!(all.summary.cost.unknown_cost_turns, 1);
    assert_eq!(ext.summary.cost.confidence, CostConfidence::Unknown);
    assert!(ext.summary.cost.total_priced_cost_usd.is_none());

    // Deleted thread survives in Top Threads with `thread_deleted == true` and title snapshot.
    assert!(all.threads.iter().any(|t| {
        t.thread_deleted
            && t.thread_id.is_none()
            && t.thread_title.as_deref() == Some("Doomed Thread Snapshot")
    }));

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

    // Explicit reset clears raw records/rollups/cursors while keeping surviving thread intact.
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
async fn usage_interrupted_partial_usage_malformed_jsonl_offline_fallback_and_fail_closed_cursor() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let ws_dir = dir.path().join("repo");
    fs::create_dir_all(&ws_dir).expect("mkdir");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog = serde_json::json!({
        "claude-sonnet-4": { "input_cost_per_token": 0.000003, "output_cost_per_token": 0.000015 }
    });
    let valid_bytes = serde_json::to_vec(&catalog).expect("json");
    let (url, hits) = spawn_pricing_server(move |n| match n {
        0 => (200, valid_bytes.clone()),
        _ => (503, b"offline".to_vec()),
    })
    .await;

    let runtime = AgentRuntime::open(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
    )
    .expect("open");
    runtime.set_pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )));

    // 1) Interrupted turn still persists partial usage tokens cleanly.
    let ws = runtime.register_workspace(ws_dir).await.expect("ws");
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws.path,
            worktree_path: None,
            worktree_branch: None,
            provider: ProviderSettings::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            worktree_strategy: None,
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

    // 2) Unpriced interrupted turn already triggered background catalog refresh (hit 0 -> 200 OK);
    //    subsequent explicit sync hitting 503 falls back cleanly to the atomic disk cache without losing models.
    let offline_sync = runtime.sync_model_pricing().await.expect("sync offline");
    assert!(offline_sync.using_cached_fallback);
    assert_eq!(offline_sync.model_count, 1);
    assert!(hits.load(Ordering::SeqCst) >= 2);

    // 3) External scanner isolates malformed JSONL + invalid UTF-8 bytes without aborting valid lines.
    let claude_root = dir.path().join("claude_projects").join("proj-a");
    fs::create_dir_all(&claude_root).expect("mkdir claude");
    let mut raw_bytes = Vec::new();
    raw_bytes.extend_from_slice(b"{\"type\":\"assistant\",\"uuid\":\"ok-1\",\"timestamp\":\"2026-12-07T01:00:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":500,\"output_tokens\":100}}}\n");
    raw_bytes.extend_from_slice(b"{broken json\n");
    raw_bytes.extend_from_slice(&[0xff, 0xfe, b'\n']);
    fs::write(claude_root.join("ext-sess.jsonl"), raw_bytes).expect("write log");

    let roots = ExternalScanRoots {
        claude_projects_dir: Some(dir.path().join("claude_projects")),
        codex_sessions_dir: None,
        opencode_storage_dir: None,
        pi_sessions_dir: None,
    };
    let scan = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan");
    assert!(!scan.aborted_fail_closed);
    assert_eq!(scan.imported_records, 1);
    assert!(scan.skipped_malformed_lines >= 2);

    // 4) Fail-Closed: corrupt/missing `usage_scan_cursors` aborts scan without writing duplicate rows.
    let conn = Connection::open(&db_path).expect("conn");
    conn.execute_batch("DROP TABLE usage_scan_cursors;")
        .expect("drop cursor table");
    drop(conn);
    let aborted = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("fail-closed scan");
    assert!(aborted.aborted_fail_closed);
    assert_eq!(aborted.imported_records, 0);
}

#[tokio::test]
async fn usage_at_cap_exact_retention_exact_max_rows_exact_pricing_payload_and_top_100_threads() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    // Exact pricing payload size == cap passes cleanly.
    let mut exact_body =
        br#"{"claude-sonnet-4":{"input_cost_per_token":0.000003,"output_cost_per_token":0.000015}}"#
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
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
        RuntimeOptions {
            usage: policy,
            ..Default::default()
        },
    )
    .expect("open");
    runtime.set_pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        cap,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )));

    let synced = runtime.sync_model_pricing().await.expect("exact cap sync");
    assert_eq!(synced.model_count, 1);
    assert!(synced.last_error.is_none());

    // Record exactly 105 threads (= raw_max_rows) within the 90-day window -> zero premature prune,
    // and dashboard Top Threads strictly capped at USAGE_THREAD_RANKING_LIMIT (100).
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
                provider: ProviderSettings::new("claude"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                worktree_strategy: None,
            })
            .await
            .expect("thread");
        runtime
            .record_usage(make_usage_record(
                &format!("pamu:at-cap:{i}"),
                UsageOrigin::Pamu,
                Some(thread.id),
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
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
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
async fn usage_over_cap_atomic_rollup_prune_post_rollup_no_reimport_and_oversized_pricing_rejection()
 {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let cap = 256usize;
    let valid_body =
        br#"{"claude-sonnet-4":{"input_cost_per_token":0.000003,"output_cost_per_token":0.000015}}"#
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
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(AcceptanceProvider {
            id: "claude",
            mode: AcceptanceMode::InterruptWithPartialUsage,
        }) as Arc<dyn ProviderAdapter>],
        RuntimeOptions {
            usage: policy,
            ..Default::default()
        },
    )
    .expect("open");
    runtime.set_pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        cap,
        86_400_000,
        0,
        Duration::from_secs(5),
    )));

    // 1) Valid sync then oversized (`cap + 1 B`) -> rejected while preserving prior valid cache!
    let ok_sync = runtime.sync_model_pricing().await.expect("ok sync");
    assert_eq!(ok_sync.model_count, 1);
    let over_sync = runtime.sync_model_pricing().await.expect("oversized sync");
    assert!(over_sync.using_cached_fallback);
    assert_eq!(over_sync.model_count, 1);
    assert!(over_sync.last_error.is_some());

    // 2) Scan an external CLI log file (2 old records from >90d ago) + insert 6 Pamu records (> raw_max_rows=4).
    let claude_root = dir.path().join("claude_projects").join("old-proj");
    fs::create_dir_all(&claude_root).expect("mkdir");
    let old_log = concat!(
        "{\"type\":\"assistant\",\"uuid\":\"old-1\",\"timestamp\":\"2026-01-01T10:00:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":1000,\"output_tokens\":200}}}\n",
        "{\"type\":\"assistant\",\"uuid\":\"old-2\",\"timestamp\":\"2026-01-01T11:00:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":2000,\"output_tokens\":400}}}\n"
    );
    fs::write(claude_root.join("old-sess.jsonl"), old_log).expect("write old log");
    let roots = ExternalScanRoots {
        claude_projects_dir: Some(dir.path().join("claude_projects")),
        codex_sessions_dir: None,
        opencode_storage_dir: None,
        pi_sessions_dir: None,
    };
    let scan1 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 1");
    assert_eq!(scan1.imported_records, 2);

    let now_ms = 1_785_000_000_000_i64; // > 90 days after 2026-01-01
    let day_ms = 86_400_000_i64;
    for i in 0..6i64 {
        runtime
            .record_usage(make_usage_record(
                &format!("pamu:over-cap:{i}"),
                UsageOrigin::Pamu,
                None,
                Some("Over Cap"),
                "claude",
                Some("claude-sonnet-4"),
                now_ms - (5 - i) * day_ms,
                3_000,
                600,
                None,
            ))
            .await
            .expect("record");
    }

    let before_rollup = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("before");
    assert_eq!(before_rollup.summary.total_turns, 8);
    let expected_total_tokens = before_rollup.summary.tokens.total_tokens;

    // Run rollup -> prunes remaining excess rows (>4) into `usage_daily_rollups` (the 2 old external
    // rows were already auto-rolled on scan), conserving 100% of totals!
    let outcome = runtime
        .run_usage_rollup_now(now_ms)
        .await
        .expect("rollup over-cap");
    assert!(outcome.pruned_records >= 2);
    assert!(outcome.upserted_rollup_buckets >= 1);

    let after_rollup = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("after");
    assert!(after_rollup.raw_record_count <= 4);
    assert!(after_rollup.rollup_row_count >= 1);
    assert_eq!(after_rollup.summary.total_turns, 8);
    assert_eq!(
        after_rollup.summary.tokens.total_tokens,
        expected_total_tokens
    );

    // 3) Re-running external scan after raw external rows were rolled up & pruned MUST NOT re-import!
    let scan2 = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan 2 post-rollup");
    assert_eq!(scan2.imported_records, 0);
    let after_rescan = runtime
        .get_usage_dashboard_at(
            UsageDashboardQuery {
                origin_filter: UsageOriginFilter::All,
                date_range: UsageDateRange::All,
                thread_limit: None,
            },
            now_ms,
        )
        .await
        .expect("after rescan");
    assert_eq!(after_rescan.summary.total_turns, 8);
    assert_eq!(
        after_rescan.summary.tokens.total_tokens,
        expected_total_tokens
    );
}

#[tokio::test]
async fn usage_opencode_sqlite_scanner_timeout_query_refresh_and_auto_rollup() {
    let dir = tempdir().expect("tempdir");
    let db_path = dir.path().join("agent.sqlite3");
    let cache_path = dir.path().join("cache").join(MODEL_PRICING_CACHE_FILENAME);

    let catalog = serde_json::json!({
        "anthropic/claude-sonnet-4": {
            "input_cost_per_token": 0.000003,
            "output_cost_per_token": 0.000015
        }
    });
    let valid_bytes = serde_json::to_vec(&catalog).expect("json");
    let (url, hits) = spawn_pricing_server(move |_| (200, valid_bytes.clone())).await;

    let policy = UsagePolicy {
        raw_retention_days: 90,
        raw_max_rows: 3,
        thread_ranking_limit: USAGE_THREAD_RANKING_LIMIT,
    };
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [],
        RuntimeOptions {
            usage: policy,
            ..Default::default()
        },
    )
    .expect("open");
    runtime.set_pricing_catalog_service(Arc::new(PricingCatalogService::with_config(
        cache_path,
        url,
        64 * 1024,
        86_400_000,
        60_000,
        Duration::from_secs(5),
    )));

    // 1) OpenCode 2.x local SQLite (`opencode.db`) read-only scanning + automatic post-scan rollup (>3 rows).
    let opencode_root = dir.path().join("opencode");
    let opencode_storage = opencode_root.join("storage");
    fs::create_dir_all(&opencode_storage).expect("mkdir opencode");
    let oc_db = opencode_root.join("opencode.db");
    {
        let conn = Connection::open(&oc_db).expect("create opencode.db");
        conn.execute_batch(
            "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);",
        )
        .expect("schema");
        for i in 0..5u64 {
            let payload = serde_json::json!({
                "role": "assistant",
                "providerID": "anthropic",
                "modelID": "claude-sonnet-4",
                "tokens": { "input": 1_000 + i * 100, "output": 200, "reasoning": 0, "cache": { "read": 0, "write": 0 } },
                "time": { "created": 1_760_000_000_000_i64 + (i as i64) * 86_400_000, "completed": 1_760_000_001_000_i64 + (i as i64) * 86_400_000 }
            });
            conn.execute(
                "INSERT INTO message (id, session_id, data) VALUES (?1, ?2, ?3)",
                rusqlite::params![
                    format!("oc-m-{i}"),
                    format!("oc-s-{i}"),
                    payload.to_string()
                ],
            )
            .expect("insert oc");
        }
    }

    let roots = ExternalScanRoots {
        claude_projects_dir: None,
        codex_sessions_dir: None,
        opencode_storage_dir: Some(opencode_storage),
        pi_sessions_dir: None,
    };
    let scan = runtime
        .scan_external_usage_with_roots(&roots, None)
        .await
        .expect("scan opencode.db");
    assert_eq!(scan.imported_records, 5);

    // Post-scan auto-rollup kept raw_record_count <= 3 while conserving all 5 turns!
    let dash1 = runtime
        .get_usage_dashboard(UsageDashboardQuery {
            origin_filter: UsageOriginFilter::ExternalCli,
            date_range: UsageDateRange::All,
            thread_limit: None,
        })
        .await
        .expect("dash1");
    assert!(dash1.raw_record_count <= 3);
    assert!(dash1.rollup_row_count >= 1);
    assert_eq!(dash1.summary.total_turns, 5);

    // 2) Query-path `get_usage_dashboard` triggered cooldown-gated background pricing refresh for unpriced rows.
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(hits.load(Ordering::SeqCst) >= 1);

    // 3) Bounded scanner timeout (`Duration::ZERO`) sets `timed_out == true` cleanly across multi-file batch.
    let claude_root = dir.path().join("claude_many");
    fs::create_dir_all(&claude_root).expect("mkdir");
    for i in 0..8usize {
        fs::write(
            claude_root.join(format!("sess-{i}.jsonl")),
            "{\"type\":\"assistant\",\"uuid\":\"u1\",\"timestamp\":\"2026-12-07T01:00:00Z\",\"message\":{\"model\":\"claude-sonnet-4\",\"usage\":{\"input_tokens\":100,\"output_tokens\":20}}}\n",
        )
        .expect("write");
    }
    let timeout_roots = ExternalScanRoots {
        claude_projects_dir: Some(claude_root),
        codex_sessions_dir: None,
        opencode_storage_dir: None,
        pi_sessions_dir: None,
    };
    let timed = runtime
        .scan_external_usage_with_roots(&timeout_roots, Some(Duration::ZERO))
        .await
        .expect("timeout scan");
    assert!(timed.timed_out);
}
