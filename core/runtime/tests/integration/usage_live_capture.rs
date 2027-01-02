//! Live provider-to-runtime usage ingestion, `turns.model_id` persistence, idempotency,
//! partial usage on interrupted turns, fork non-duplication, and rate-limit runtime status tests.

use crate::common::ProviderCapabilitiesTestExt;
use std::sync::Arc;

use pamu_agent_runtime::{
    AgentRuntime,
    model::{CreateThread, Turn},
    session_ops::{ForkThreadRequest, ForkThreadTarget},
    usage::{UsageDashboardQuery, UsageDateRange},
};
use pamu_provider_api::{
    CostConfidence, FailureCategory, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, TurnInput, TurnStatus,
    TurnUsageReport,
};
use tempfile::tempdir;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::common;

/// Fake provider driving scripted live `TurnUsageRecorded` and `TurnFinished` scenarios.
struct LiveUsageStubProvider;

impl ProviderAdapter for LiveUsageStubProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.fork_session = true;
            }),
        }
    }

    fn fork_native_session(
        &self,
        _request: pamu_provider_api::ForkNativeSessionRequest,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<
        Result<pamu_provider_api::ForkNativeSessionResult, pamu_provider_api::NativeSessionOpError>,
    > {
        Box::pin(async {
            Ok(pamu_provider_api::ForkNativeSessionResult {
                native_session_id: "sess-live-forked-1".into(),
                continuation_identity: None,
                title: None,
            })
        })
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
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(32);
            tokio::spawn(async move {
                let mut bound = false;
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            if !bound {
                                bound = true;
                                let _ = evt_tx
                                    .send(ProviderEvent::SessionBound {
                                        turn_id,
                                        native_session_id: "sess-live-1".into(),
                                    })
                                    .await;
                            }
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            match input.prompt.as_str() {
                                "normal" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "ok".into(),
                                        })
                                        .await;
                                    let report = TurnUsageReport {
                                        input_tokens: 1_000,
                                        output_tokens: 400,
                                        cache_read_tokens: 500,
                                        cache_write_tokens: 100,
                                        reasoning_tokens: 50,
                                        model_id: Some("claude-sonnet-4-live".into()),
                                        provider_reported_cost_usd: Some(0.025),
                                        duration_ms: Some(1_200),
                                    };
                                    // Emit twice to verify runtime idempotency (zero double counting).
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnUsageRecorded {
                                            turn_id,
                                            usage: report.clone(),
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnUsageRecorded {
                                            turn_id,
                                            usage: report,
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                                "interrupted" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnUsageRecorded {
                                            turn_id,
                                            usage: TurnUsageReport {
                                                input_tokens: 300,
                                                output_tokens: 80,
                                                cache_read_tokens: 0,
                                                cache_write_tokens: 0,
                                                reasoning_tokens: 0,
                                                model_id: Some("claude-sonnet-4-live".into()),
                                                provider_reported_cost_usd: None,
                                                duration_ms: Some(300),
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
                                "rate-limit" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("HTTP 429 quota reached".into()),
                                            failure: Some(ProviderFailure {
                                                category: FailureCategory::RateLimit,
                                                code: Some("rate_limit_exceeded".into()),
                                                summary: "Rate limit exceeded".into(),
                                                detail: None,
                                                retryable: true,
                                                reset_at_ms: Some(1_900_000_000_000),
                                                retry_after_ms: Some(60_000),
                                            }),
                                        })
                                        .await;
                                }
                                _ => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                            }
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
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

/// Loads one persisted turn from a thread snapshot.
async fn load_turn(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) -> Turn {
    let snap = runtime.snapshot(thread_id).await.expect("snapshot");
    snap.turns
        .into_iter()
        .find(|t| t.id == turn_id)
        .expect("turn in snapshot")
}

#[tokio::test]
async fn live_turns_ingest_usage_idempotently_preserve_partial_on_interrupt_and_surface_rate_limit()
{
    let dir = tempdir().expect("tempdir");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).expect("mkdir");
    let db_path = dir.path().join("agent.sqlite3");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(LiveUsageStubProvider) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .expect("open runtime");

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

    // 1. Normal turn with duplicate TurnUsageRecorded event -> counted exactly once + turns.model_id set.
    let turn1 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn1,
            TurnInput {
                prompt: "normal".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send normal");
    let status1 = common::wait_turn_terminal(&runtime, thread.id, turn1).await;
    assert_eq!(status1, TurnStatus::Completed);
    let settled1 = load_turn(&runtime, thread.id, turn1).await;
    assert_eq!(settled1.model_id.as_deref(), Some("claude-sonnet-4-live"));

    // 2. Interrupted turn with partial usage -> recorded cleanly.
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn2,
            TurnInput {
                prompt: "interrupted".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send interrupted");
    let status2 = common::wait_turn_terminal(&runtime, thread.id, turn2).await;
    assert_eq!(status2, TurnStatus::Interrupted);

    // Verify totals before fork: 2 turns, 2050 + 380 = 2430 tokens, 1 known cost ($0.025) + 1 unknown.
    let summary_before_fork = runtime
        .get_thread_usage_summary(thread.id)
        .await
        .expect("thread summary");
    assert_eq!(summary_before_fork.turns, 2);
    assert_eq!(summary_before_fork.tokens.total_tokens, 2_430);
    assert_eq!(
        summary_before_fork.cost.confidence,
        CostConfidence::Estimated
    );
    assert_eq!(summary_before_fork.cost.known_cost_turns, 1);
    assert_eq!(summary_before_fork.cost.unknown_cost_turns, 1);

    // 3. Forking the thread must NOT duplicate prior turns' usage records.
    let forked = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: Some("Forked child".into()),
        })
        .await
        .expect("fork thread");
    assert_ne!(forked.thread.id, thread.id);

    let dash = runtime
        .get_usage_dashboard(UsageDashboardQuery {
            date_range: UsageDateRange::All,
            workspace_id: thread.workspace_id,
            thread_limit: None,
        })
        .await
        .expect("dashboard");
    assert_eq!(dash.summary.total_turns, 2);
    assert_eq!(dash.summary.tokens.total_tokens, 2_430);
    assert_eq!(dash.summary.cost.known_cost_nanodollars, 25_000_000);

    // 4. Rate-limit failure propagates reset_at_ms / retry_after_ms into FailureDetail and Runtime Status.
    let turn3 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn3,
            TurnInput {
                prompt: "rate-limit".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send rate-limit");
    let status3 = common::wait_turn_terminal(&runtime, thread.id, turn3).await;
    assert_eq!(status3, TurnStatus::Failed);
    let settled3 = load_turn(&runtime, thread.id, turn3).await;
    let failure = settled3.failure.expect("failure detail");
    assert_eq!(failure.category, FailureCategory::RateLimit);
    assert_eq!(failure.reset_at_ms, Some(1_900_000_000_000));
    assert_eq!(failure.retry_after_ms, Some(60_000));

    let status = runtime.get_runtime_status().await.expect("runtime status");
    let claude_status = status
        .instances
        .iter()
        .find(|i| i.instance_id == "claude")
        .expect("claude instance");
    assert_eq!(
        claude_status.latest_model_id.as_deref(),
        Some("claude-sonnet-4-live")
    );
    let last_fail = claude_status
        .last_failure
        .as_ref()
        .expect("last failure recorded");
    assert_eq!(last_fail.category, FailureCategory::RateLimit);
    assert_eq!(last_fail.error_id, failure.error_id);
    assert_eq!(last_fail.reset_at_ms, Some(1_900_000_000_000));
    assert_eq!(last_fail.retry_after_ms, Some(60_000));

    // Subsequent successful turn clears the instance's active failure indicator.
    let turn4 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn4,
            TurnInput {
                prompt: "recover".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send recover");
    let _ = common::wait_turn_terminal(&runtime, thread.id, turn4).await;
    let recovered_status = runtime
        .get_runtime_status()
        .await
        .expect("recovered status");
    let claude_recovered = recovered_status
        .instances
        .iter()
        .find(|i| i.instance_id == "claude")
        .expect("claude recovered");
    assert!(claude_recovered.last_failure.is_none());
}
