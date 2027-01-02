//! Runtime integration tests for context compaction:
//! capability/empty-thread gating, queued compaction (max 1) and post-compaction normal-turn
//! queueing, 180s wall-clock timeout + 15s interrupt watchdog cancellation, exit-barrier
//! `active_compactions` reporting, and `is_context_usage_pending` lifecycle.

use crate::common::ProviderCapabilitiesTestExt;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CompactionPolicy, RuntimeOptions,
    host_contracts::CommandFailureCode,
    model::{CreateThread, TurnItem},
    session_ops::{CompactThreadRequest, CompactionStatus, TurnKind},
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, PermissionMode, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, TurnStatus,
};
use tokio::{
    sync::{Notify, mpsc},
    time::timeout,
};
use uuid::Uuid;

/// Scriptable mock adapter covering instant, gated, usage-less, and hung compaction behaviors.
struct CompactionTestAdapter {
    capabilities: ProviderCapabilities,
    hold_turns: Arc<AtomicBool>,
    release_turn: Arc<Notify>,
    hold_compaction: Arc<AtomicBool>,
    release_compaction: Arc<Notify>,
    ignore_interrupt: Arc<AtomicBool>,
    emit_usage_on_compact: Arc<AtomicBool>,
}

impl CompactionTestAdapter {
    /// Builds a mock adapter with full compaction support and toggleable gates.
    fn new(capabilities: ProviderCapabilities) -> Self {
        Self {
            capabilities,
            hold_turns: Arc::new(AtomicBool::new(false)),
            release_turn: Arc::new(Notify::new()),
            hold_compaction: Arc::new(AtomicBool::new(false)),
            release_compaction: Arc::new(Notify::new()),
            ignore_interrupt: Arc::new(AtomicBool::new(false)),
            emit_usage_on_compact: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl ProviderAdapter for CompactionTestAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "mock-compact",
            name: "Mock Compact",
            supports_server_url: false,
            capabilities: self.capabilities,
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let hold_turns = self.hold_turns.clone();
        let release_turn = self.release_turn.clone();
        let hold_compaction = self.hold_compaction.clone();
        let release_compaction = self.release_compaction.clone();
        let ignore_interrupt = self.ignore_interrupt.clone();
        let emit_usage_on_compact = self.emit_usage_on_compact.clone();

        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(32);
            let (evt_tx, evt_rx) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = evt_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: "ses-mock-1".into(),
                                })
                                .await;
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if hold_turns.load(Ordering::Acquire) {
                                tokio::select! {
                                    _ = release_turn.notified() => {}
                                    cmd = cmd_rx.recv() => {
                                        if matches!(cmd, Some(ProviderCommand::Interrupt { .. }) | Some(ProviderCommand::Shutdown) | None) {
                                            let _ = evt_tx.send(ProviderEvent::TurnFinished {
                                                turn_id,
                                                status: TurnStatus::Interrupted,
                                                error: None,
                                                failure: None,
                                            }).await;
                                            continue;
                                        }
                                    }
                                }
                            }
                            let _ = evt_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("ack:{}", input.prompt),
                                })
                                .await;
                            let _ = evt_tx
                                .send(ProviderEvent::ContextUsageUpdated {
                                    turn_id: Some(turn_id),
                                    usage: ContextUsage {
                                        used_tokens: 42_000,
                                        max_tokens: Some(200_000),
                                    },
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
                        ProviderCommand::Compact {
                            turn_id,
                            custom_instructions,
                        } => {
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = evt_tx
                                .send(ProviderEvent::CompactionStarted {
                                    turn_id,
                                    trigger: CompactionTrigger::Manual,
                                })
                                .await;
                            if hold_compaction.load(Ordering::Acquire) {
                                let interrupted = loop {
                                    tokio::select! {
                                        _ = release_compaction.notified() => break false,
                                        cmd = cmd_rx.recv() => match cmd {
                                            Some(ProviderCommand::Interrupt { .. }) => {
                                                if ignore_interrupt.load(Ordering::Acquire) {
                                                    continue;
                                                }
                                                break true;
                                            }
                                            Some(ProviderCommand::Shutdown) | None => break true,
                                            _ => {}
                                        }
                                    }
                                };
                                if interrupted {
                                    let _ = evt_tx
                                        .send(ProviderEvent::CompactionFailed {
                                            turn_id,
                                            message: "cancelled".into(),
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
                                    continue;
                                }
                            }
                            let usage = emit_usage_on_compact.load(Ordering::Acquire).then_some(
                                ContextUsage {
                                    used_tokens: 9_500,
                                    max_tokens: Some(200_000),
                                },
                            );
                            let summary = Some(match custom_instructions {
                                Some(inst) => format!("summary:{inst}"),
                                None => "summary:default".into(),
                            });
                            let _ = evt_tx
                                .send(ProviderEvent::CompactionCompleted {
                                    turn_id,
                                    summary,
                                    usage,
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

/// Polls until a specific turn reaches a terminal status.
async fn wait_turn_terminal(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) -> TurnStatus {
    timeout(Duration::from_secs(10), async {
        loop {
            let snap = runtime.snapshot(thread_id).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == turn_id)
                && turn.status.is_terminal()
            {
                return turn.status;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("turn should settle in time")
}

/// Helper creating a thread on the mock-compact adapter.
async fn create_mock_thread(runtime: &AgentRuntime, workspace: &std::path::Path) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("mock-compact"),
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id
}

#[tokio::test]
async fn compaction_gating_empty_thread_and_is_context_usage_pending_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = Arc::new(CompactionTestAdapter::new(
        ProviderCapabilities::default().with_overrides(|caps| {
            caps.text_streaming = true;
            caps.compact = true;
            caps.compact_custom_instructions = true;
            caps.context_usage = true;
        }),
    ));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_mock_thread(&runtime, dir.path()).await;

    // 1. Empty thread rejects compaction with stable CompactionEmptyThread code.
    let empty_err = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap_err();
    assert_eq!(empty_err.code(), CommandFailureCode::CompactionEmptyThread);
    assert!(
        runtime.snapshot(thread_id).await.unwrap().turns.is_empty(),
        "empty-thread rejection must not persist an unstarted compaction turn"
    );

    // 2. Run one standard turn so the thread has history and initial context usage (42_000).
    let turn1 = Uuid::new_v4();
    runtime
        .send(thread_id, turn1, "hello".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, turn1).await,
        TurnStatus::Completed
    );
    let snap1 = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(
        snap1.thread.context_usage.map(|u| u.used_tokens),
        Some(42_000)
    );
    assert!(!snap1.thread.is_context_usage_pending);

    // 3. Compact WITHOUT adapter reporting post-compaction usage -> sets is_context_usage_pending = true.
    let res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: Some("keep API decisions".into()),
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    assert!(!res.queued);
    let compact_turn_id = res.turn_id.unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, compact_turn_id).await,
        TurnStatus::Completed
    );

    let snap2 = runtime.snapshot(thread_id).await.unwrap();
    assert!(
        snap2.thread.is_context_usage_pending,
        "compaction without fresh post-usage must set is_context_usage_pending=true"
    );
    let compact_turn = snap2
        .turns
        .iter()
        .find(|t| t.id == compact_turn_id)
        .unwrap();
    assert_eq!(compact_turn.kind, TurnKind::Compaction);
    assert!(compact_turn.items.iter().any(|item| matches!(
        item,
        TurnItem::Compaction {
            status: CompactionStatus::Completed,
            summary: Some(summary),
            custom_instructions: Some(inst),
            ..
        } if summary == "summary:keep API decisions" && inst == "keep API decisions"
    )));

    // 4. Subsequent normal turn emits ContextUsageUpdated -> clears is_context_usage_pending = false.
    let turn3 = Uuid::new_v4();
    runtime
        .send(thread_id, turn3, "follow up".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, turn3).await,
        TurnStatus::Completed
    );
    let snap3 = runtime.snapshot(thread_id).await.unwrap();
    assert!(
        !snap3.thread.is_context_usage_pending,
        "next ContextUsageUpdated must clear is_context_usage_pending"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn compaction_queues_max_one_during_active_turn_and_queues_normal_turns_during_compaction() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = Arc::new(CompactionTestAdapter::new(
        ProviderCapabilities::default().with_overrides(|caps| {
            caps.text_streaming = true;
            caps.compact = true;
            caps.compact_custom_instructions = true;
            caps.context_usage = true;
        }),
    ));
    adapter.emit_usage_on_compact.store(true, Ordering::Release);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_mock_thread(&runtime, dir.path()).await;

    // Seed 1 completed turn.
    let seed_turn = Uuid::new_v4();
    runtime
        .send(thread_id, seed_turn, "seed".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, seed_turn).await,
        TurnStatus::Completed
    );

    // Hold turn 2 so it stays active while we queue compaction.
    adapter.hold_turns.store(true, Ordering::Release);
    let turn2 = Uuid::new_v4();
    runtime
        .send(thread_id, turn2, "long running".into())
        .await
        .unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            if runtime
                .snapshot(thread_id)
                .await
                .unwrap()
                .turns
                .iter()
                .any(|t| t.id == turn2 && t.status == TurnStatus::Running)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    // First compact while turn2 is active -> Queued, appears in exit_summary.active_compactions.
    let queued_res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    assert!(queued_res.queued);
    assert_eq!(queued_res.status, CompactionStatus::Queued);
    let queued_compact_id = queued_res.turn_id.unwrap();

    let summary_while_queued = runtime.exit_summary().await;
    assert_eq!(summary_while_queued.active_compactions.len(), 1);
    assert_eq!(
        summary_while_queued.active_compactions[0].status,
        CompactionStatus::Queued
    );

    // Second compact while 1 is already queued -> rejected with CompactionAlreadyQueued.
    let dup_err = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap_err();
    assert_eq!(dup_err.code(), CommandFailureCode::CompactionAlreadyQueued);

    // Hold compaction too so we can test sending a normal message while compaction is actively running.
    adapter.hold_compaction.store(true, Ordering::Release);
    adapter.hold_turns.store(false, Ordering::Release);
    adapter.release_turn.notify_one();

    // Wait for turn2 to finish and queued compaction to promote to Running.
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, turn2).await,
        TurnStatus::Completed
    );
    timeout(Duration::from_secs(5), async {
        loop {
            let summary = runtime.exit_summary().await;
            if summary.active_compactions.iter().any(|c| {
                c.turn_id == Some(queued_compact_id) && c.status == CompactionStatus::Running
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Exit summary must list running compaction in active_compactions and NOT double-count in active_turns.
    let summary_running_compact = runtime.exit_summary().await;
    assert_eq!(summary_running_compact.active_compactions.len(), 1);
    assert_eq!(summary_running_compact.active_turns.len(), 0);

    // Send a normal turn while compaction is active -> enters persisted follow-up queue cleanly.
    let turn_after = Uuid::new_v4();
    runtime
        .send(thread_id, turn_after, "after compact".into())
        .await
        .unwrap();
    let snap_queued_normal = runtime.snapshot(thread_id).await.unwrap();
    assert!(
        snap_queued_normal
            .queued_followups
            .iter()
            .any(|item| item.id == turn_after && item.prompt == "after compact"),
        "turn submitted during compaction must be persisted in queued_followups"
    );

    // Release compaction -> compaction completes (with fresh usage 9_500, pending=false), then turn_after runs & completes!
    adapter.hold_compaction.store(false, Ordering::Release);
    adapter.release_compaction.notify_one();

    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, queued_compact_id).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, turn_after).await,
        TurnStatus::Completed
    );

    let final_snap = runtime.snapshot(thread_id).await.unwrap();
    assert!(!final_snap.thread.is_context_usage_pending);
    assert_eq!(
        final_snap
            .turns
            .iter()
            .find(|t| t.id == turn_after)
            .map(|t| t.response.as_str()),
        Some("ack:after compact")
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn compaction_timeout_and_interrupt_watchdog_settle_hung_provider() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = Arc::new(CompactionTestAdapter::new(
        ProviderCapabilities::default().with_overrides(|caps| {
            caps.text_streaming = true;
            caps.compact = true;
        }),
    ));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        compaction: CompactionPolicy {
            timeout: Duration::from_millis(120),
            interrupt_watchdog: Duration::from_millis(80),
        },
        ..RuntimeOptions::default()
    })
    .build()
    .unwrap();
    let thread_id = create_mock_thread(&runtime, dir.path()).await;

    // Seed 1 completed turn.
    let seed_turn = Uuid::new_v4();
    runtime
        .send(thread_id, seed_turn, "seed".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, seed_turn).await,
        TurnStatus::Completed
    );

    // Scenario A: Hung compaction ignores Interrupt -> wall-clock timeout fires, then interrupt watchdog reclaims & settles as Failed.
    adapter.hold_compaction.store(true, Ordering::Release);
    adapter.ignore_interrupt.store(true, Ordering::Release);
    let timed_out_res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let timed_out_turn_id = timed_out_res.turn_id.unwrap();

    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, timed_out_turn_id).await,
        TurnStatus::Failed
    );
    let snap_timeout = runtime.snapshot(thread_id).await.unwrap();
    let timed_out_turn = snap_timeout
        .turns
        .iter()
        .find(|t| t.id == timed_out_turn_id)
        .unwrap();
    assert!(timed_out_turn.items.iter().any(|item| matches!(
        item,
        TurnItem::Compaction {
            status: CompactionStatus::Failed,
            error: Some(err),
            ..
        } if err.contains("超时")
    )));
    assert!(runtime.exit_summary().await.active_compactions.is_empty());

    // Scenario B: User cancels an active hung compaction -> interrupt watchdog settles as Interrupted / Cancelled.
    let runtime_cancel = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime-cancel.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .runtime_options(RuntimeOptions {
        compaction: CompactionPolicy {
            timeout: Duration::from_secs(30),
            interrupt_watchdog: Duration::from_millis(80),
        },
        ..RuntimeOptions::default()
    })
    .build()
    .unwrap();
    let cancel_thread_id = create_mock_thread(&runtime_cancel, dir.path()).await;
    let seed2 = Uuid::new_v4();
    adapter.hold_compaction.store(false, Ordering::Release);
    runtime_cancel
        .send(cancel_thread_id, seed2, "seed2".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime_cancel, cancel_thread_id, seed2).await,
        TurnStatus::Completed
    );

    adapter.hold_compaction.store(true, Ordering::Release);
    adapter.ignore_interrupt.store(true, Ordering::Release);
    let cancel_res = runtime_cancel
        .compact_thread(CompactThreadRequest {
            thread_id: cancel_thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let cancel_turn_id = cancel_res.turn_id.unwrap();
    runtime_cancel
        .cancel_thread_compaction(cancel_thread_id)
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime_cancel, cancel_thread_id, cancel_turn_id).await,
        TurnStatus::Interrupted
    );
    let snap_cancel = runtime_cancel.snapshot(cancel_thread_id).await.unwrap();
    let cancelled_turn = snap_cancel
        .turns
        .iter()
        .find(|t| t.id == cancel_turn_id)
        .unwrap();
    assert!(cancelled_turn.items.iter().any(|item| matches!(
        item,
        TurnItem::Compaction {
            status: CompactionStatus::Cancelled,
            ..
        }
    )));

    runtime.shutdown().await;
    runtime_cancel.shutdown().await;
}

#[tokio::test]
async fn unified_compaction_followup_queue_enforces_cap_and_drains_after_compaction() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = Arc::new(CompactionTestAdapter::new(
        ProviderCapabilities::default().with_overrides(|caps| {
            caps.text_streaming = true;
            caps.compact = true;
            caps.compact_custom_instructions = true;
            caps.context_usage = true;
        }),
    ));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_mock_thread(&runtime, dir.path()).await;

    // Seed one completed turn so compaction can start cleanly.
    let seed_turn = Uuid::new_v4();
    runtime
        .send(thread_id, seed_turn, "seed".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, seed_turn).await,
        TurnStatus::Completed
    );

    // Hold compaction active so subsequent normal turns enter the unified persisted follow-up queue.
    adapter.hold_compaction.store(true, Ordering::Release);
    let compact_res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let compact_turn_id = compact_res.turn_id.unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            let summary = runtime.exit_summary().await;
            if summary.active_compactions.iter().any(|c| {
                c.turn_id == Some(compact_turn_id) && c.status == CompactionStatus::Running
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    // Enqueue up to `MAX_QUEUED_FOLLOWUPS_PER_THREAD` (64) queued turns cleanly.
    let max_queued = pamu_agent_runtime::model::MAX_QUEUED_FOLLOWUPS_PER_THREAD;
    let mut queued_turn_ids = Vec::with_capacity(max_queued);
    for idx in 0..max_queued {
        let turn_id = Uuid::new_v4();
        runtime
            .send(thread_id, turn_id, format!("queued-{idx}"))
            .await
            .unwrap();
        queued_turn_ids.push(turn_id);
    }

    // The 65th turn exceeds the unified persisted queue cap and rejects with `FollowupQueueFull`.
    let overflow_err = runtime
        .send(thread_id, Uuid::new_v4(), "overflow".into())
        .await
        .unwrap_err();
    assert_eq!(overflow_err.code(), CommandFailureCode::FollowupQueueFull);

    // All 64 queued items are persisted in SQLite (`queued_followups`), preserving FIFO order.
    let queued_snap = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(queued_snap.queued_followups.len(), max_queued);
    assert_eq!(queued_snap.queued_followups[0].id, queued_turn_ids[0]);
    assert_eq!(
        queued_snap.queued_followups[max_queued - 1].id,
        queued_turn_ids[max_queued - 1]
    );

    // Archiving while compaction is active must fail cleanly.
    let archive_err = runtime.archive_thread(thread_id).await.unwrap_err();
    assert_eq!(
        archive_err.code(),
        CommandFailureCode::ActiveTurnCannotArchive
    );

    // Releasing compaction drains all queued follow-ups sequentially to completion.
    adapter.hold_compaction.store(false, Ordering::Release);
    adapter.release_compaction.notify_one();
    assert_eq!(
        wait_turn_terminal(&runtime, thread_id, compact_turn_id).await,
        TurnStatus::Completed
    );
    for turn_id in queued_turn_ids {
        assert_eq!(
            wait_turn_terminal(&runtime, thread_id, turn_id).await,
            TurnStatus::Completed
        );
    }

    runtime.shutdown().await;
}
