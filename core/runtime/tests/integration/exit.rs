//! Tests runtime exit summaries, bounded 9-second shutdown settlement, and restart reconciliation.
//! Covers cooperative exit, hung-provider timeout settlement, and hard-kill recovery with stale approval invalidation.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON, RUNTIME_SHUTDOWN_DEADLINE, RuntimeError,
    model::{CreateThread, PendingInteractionKind, ReconciledTurn, ThreadChange},
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAdapter,
    ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext,
    TurnStatus,
};
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use common::{new_thread, next_change};

/// Test adapter that can hold turns open, emit approvals, or ignore shutdown commands to test deadlines.
struct ExitFixtureAdapter {
    id: &'static str,
    ignore_shutdown: bool,
    shutdown_signals: Arc<AtomicUsize>,
    resumed_sessions: Arc<Mutex<Vec<Option<String>>>>,
}

impl ExitFixtureAdapter {
    // Creates a configurable exit fixture adapter for cooperative or hung-shutdown tests.
    fn new(id: &'static str, ignore_shutdown: bool) -> Self {
        Self {
            id,
            ignore_shutdown,
            shutdown_signals: Arc::new(AtomicUsize::new(0)),
            resumed_sessions: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl ProviderAdapter for ExitFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Exit Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.approval = true;
                caps.question = true;
                caps.resume = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let ignore_shutdown = self.ignore_shutdown;
        let shutdown_signals = Arc::clone(&self.shutdown_signals);
        let resumed_sessions = Arc::clone(&self.resumed_sessions);
        Box::pin(async move {
            resumed_sessions
                .lock()
                .await
                .push(context.native_session_id.clone());
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(32);
            tokio::spawn(async move {
                let mut current_turn: Option<Uuid> = None;
                let mut emit_on_shutdown = false;
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            current_turn = Some(turn_id);
                            if prompt == "stay-starting" {
                                // Never emit TurnStarted or SessionBound to simulate crash before provider acceptance.
                                continue;
                            }
                            let _ = output
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: "native-exit-session".into(),
                                })
                                .await;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "graceful-emit-on-shutdown" {
                                emit_on_shutdown = true;
                                continue;
                            }
                            if prompt == "stream-and-approve" {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "partial output".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::InteractionOpened {
                                        request: InteractionRequest {
                                            id: Uuid::new_v4(),
                                            turn_id,
                                            subagent_origin: None,
                                            generation_id: None,
                                            action_id: None,
                                            interaction: Interaction::Approval {
                                                title: "Run cargo test".into(),
                                                detail: "cargo test".into(),
                                                command: None,
                                                url: None,
                                                redacted_field_count: 0,
                                                options: vec![InteractionOption {
                                                    id: "allow".into(),
                                                    label: "Allow".into(),
                                                    description: None,
                                                    kind: None,
                                                }],
                                            },
                                        },
                                    })
                                    .await;
                                continue;
                            }
                            if prompt == "hang" {
                                let _ = output
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "working".into(),
                                    })
                                    .await;
                                continue;
                            }
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("resumed:{prompt}"),
                                })
                                .await;
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                        ProviderCommand::Shutdown => {
                            shutdown_signals.fetch_add(1, Ordering::AcqRel);
                            if emit_on_shutdown && let Some(turn_id) = current_turn {
                                // Mimic adapters (like Claude/OpenCode) that emit late events before closing.
                                let _ = output
                                    .send(ProviderEvent::InteractionOpened {
                                        request: InteractionRequest {
                                            id: Uuid::new_v4(),
                                            turn_id,
                                            subagent_origin: None,
                                            generation_id: None,
                                            action_id: None,
                                            interaction: Interaction::Approval {
                                                title: "Late approval during shutdown".into(),
                                                detail: "should be ignored".into(),
                                                command: None,
                                                url: None,
                                                redacted_field_count: 0,
                                                options: vec![InteractionOption {
                                                    id: "allow".into(),
                                                    label: "Allow".into(),
                                                    description: None,
                                                    kind: None,
                                                }],
                                            },
                                        },
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                                break;
                            }
                            if !ignore_shutdown {
                                break;
                            }
                            // Deliberately keep both channels alive to exercise the 9-second shutdown timeout.
                            std::future::pending::<()>().await;
                        }
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

// Verifies exit_summary reports active turns and pending approvals and shutdown blocks new work cleanly.
#[tokio::test]
async fn exit_summary_and_cooperative_shutdown_block_new_work() {
    let folder = tempfile::tempdir().unwrap();
    let adapter = Arc::new(ExitFixtureAdapter::new("exit-coop", false));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("agent.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let idle = runtime.exit_summary().await;
    assert!(!idle.has_pending_work());
    assert!(!idle.shutting_down);

    let thread = new_thread(&runtime, folder.path(), "exit-coop").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread, turn_id, "stream-and-approve".into())
        .await
        .unwrap();

    let ThreadChange::InteractionOpened { request } =
        next_change(&mut sub, Duration::from_secs(5), |change| {
            matches!(change, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };

    let busy = runtime.exit_summary().await;
    assert!(busy.has_pending_work());
    assert_eq!(busy.active_turns.len(), 1);
    assert_eq!(busy.active_turns[0].thread_id, thread);
    assert_eq!(busy.active_turns[0].turn_id, turn_id);
    assert_eq!(busy.active_turns[0].status, TurnStatus::Running);
    assert_eq!(busy.active_turns[0].pending_requests, 1);
    assert_eq!(busy.pending_interactions.len(), 1);
    assert_eq!(busy.pending_interactions[0].request_id, request.id);
    assert_eq!(
        busy.pending_interactions[0].kind,
        PendingInteractionKind::Approval
    );

    let outcome = runtime.shutdown().await;
    assert!(outcome.graceful);
    assert_eq!(outcome.forced_turns, 0);
    assert_eq!(adapter.shutdown_signals.load(Ordering::Acquire), 1);

    // After shutdown starts, new sends, thread creations, and stale interaction responses are rejected.
    assert!(matches!(
        runtime.send(thread, Uuid::new_v4(), "late".into()).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ShuttingDown
        ))
    ));
    assert!(matches!(
        runtime
            .respond(thread, request.id, InteractionReply::Dismiss)
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ShuttingDown
        ))
    ));
    assert!(matches!(
        runtime
            .create_thread(CreateThread {
                workspace: folder.path().into(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("exit-coop"),
                instance_id: None,
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ShuttingDown
        ))
    ));

    let snapshot = runtime.snapshot(thread).await.unwrap();
    assert!(snapshot.requests.is_empty());
    assert_eq!(snapshot.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snapshot.turns[0].error.as_deref(),
        Some(INTERRUPTED_BY_EXIT_REASON)
    );
}

// Verifies a hung provider settles forcefully right after the 9-second RUNTIME_SHUTDOWN_DEADLINE expires.
#[tokio::test(start_paused = true)]
async fn shutdown_force_settles_hung_provider_after_nine_second_deadline() {
    let folder = tempfile::tempdir().unwrap();
    let adapter = Arc::new(ExitFixtureAdapter::new("exit-hung", true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("agent.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "exit-hung").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime.send(thread, turn_id, "hang".into()).await.unwrap();

    next_change(&mut sub, Duration::from_secs(5), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                status: TurnStatus::Running,
                ..
            }
        )
    })
    .await;

    let shutdown_runtime = runtime.clone();
    let mut shutdown_task = tokio::spawn(async move { shutdown_runtime.shutdown().await });
    tokio::task::yield_now().await;

    // Just before the 9s deadline, shutdown must still be waiting on the hung provider.
    tokio::time::advance(RUNTIME_SHUTDOWN_DEADLINE - Duration::from_millis(100)).await;
    tokio::task::yield_now().await;
    assert!(
        !shutdown_task.is_finished(),
        "shutdown should not force-settle before 9s deadline"
    );

    // Crossing the 9s deadline forces settlement to Interrupted and clears live connections.
    tokio::time::advance(Duration::from_millis(200)).await;
    let outcome = (&mut shutdown_task).await.unwrap();
    assert!(!outcome.graceful);
    assert_eq!(outcome.forced_turns, 1);
    assert_eq!(adapter.shutdown_signals.load(Ordering::Acquire), 1);

    let snapshot = runtime.snapshot(thread).await.unwrap();
    assert_eq!(snapshot.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snapshot.turns[0].error.as_deref(),
        Some(INTERRUPTED_BY_EXIT_REASON)
    );
    assert!(!runtime.exit_summary().await.has_pending_work());
}

// Verifies hard-kill recovery reconciles starting/running turns, invalidates old approvals, and resumes only on explicit send.
#[tokio::test]
async fn hard_kill_reconciles_turns_invalidates_approvals_and_resumes_only_after_explicit_send() {
    let folder = tempfile::tempdir().unwrap();
    let db_path = folder.path().join("agent.sqlite3");

    let (thread_starting, turn_starting, thread_running, turn_running, stale_request_id) = {
        let adapter = Arc::new(ExitFixtureAdapter::new("exit-crash", true));
        let runtime = pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [adapter as Arc<dyn ProviderAdapter>],
        )
        .build()
        .unwrap();

        let ws_a = folder.path().join("ws-a");
        let ws_b = folder.path().join("ws-b");
        std::fs::create_dir_all(&ws_a).unwrap();
        std::fs::create_dir_all(&ws_b).unwrap();

        let thread_a = new_thread(&runtime, &ws_a, "exit-crash").await;
        let turn_a = Uuid::new_v4();
        runtime
            .send(thread_a, turn_a, "stay-starting".into())
            .await
            .unwrap();

        let thread_b = new_thread(&runtime, &ws_b, "exit-crash").await;
        let mut sub_b = runtime.subscribe(thread_b).await.unwrap();
        let turn_b = Uuid::new_v4();
        runtime
            .send(thread_b, turn_b, "stream-and-approve".into())
            .await
            .unwrap();
        let ThreadChange::InteractionOpened { request } =
            next_change(&mut sub_b, Duration::from_secs(5), |change| {
                matches!(change, ThreadChange::InteractionOpened { .. })
            })
            .await
        else {
            unreachable!()
        };

        // Simulate hard kill: drop runtime without invoking shutdown().
        (thread_a, turn_a, thread_b, turn_b, request.id)
    };

    let adapter = Arc::new(ExitFixtureAdapter::new("exit-crash", false));
    let reopened = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    // Startup reconciliation reports both interrupted turns with their prior lifecycle states.
    let reconciled = reopened.reconciled_turns();
    assert_eq!(reconciled.len(), 2);
    assert!(reconciled.contains(&ReconciledTurn {
        thread_id: thread_starting,
        turn_id: turn_starting,
        previous_status: TurnStatus::Starting,
        has_native_session: false,
    }));
    assert!(reconciled.contains(&ReconciledTurn {
        thread_id: thread_running,
        turn_id: turn_running,
        previous_status: TurnStatus::Running,
        has_native_session: true,
    }));

    // Unstarted turn records the unstarted restart reason; running turn keeps partial output and bound session.
    let snap_a = reopened.snapshot(thread_starting).await.unwrap();
    assert_eq!(snap_a.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snap_a.turns[0].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_RESTART_REASON)
    );

    // Old approval is gone and cannot be answered; no turn auto-starts on reopen.
    let snap_b = reopened.snapshot(thread_running).await.unwrap();
    assert!(snap_b.requests.is_empty());
    assert_eq!(snap_b.turns.len(), 1);
    assert_eq!(snap_b.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snap_b.turns[0].error.as_deref(),
        Some(INTERRUPTED_BY_RESTART_REASON)
    );
    assert_eq!(snap_b.turns[0].response, "partial output");
    assert_eq!(
        snap_b.thread.native_session_id.as_deref(),
        Some("native-exit-session")
    );
    assert!(matches!(
        reopened
            .respond(
                thread_running,
                stale_request_id,
                InteractionReply::Choose {
                    option_id: "allow".into(),
                }
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));
    assert!(adapter.resumed_sessions.lock().await.is_empty());

    // Explicit follow-up send reconnects using the persisted native session.
    let mut sub_b = reopened.subscribe(thread_running).await.unwrap();
    let followup_turn = Uuid::new_v4();
    reopened
        .send(thread_running, followup_turn, "continue".into())
        .await
        .unwrap();
    next_change(&mut sub_b, Duration::from_secs(5), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Completed,
                ..
            } if *turn_id == followup_turn
        )
    })
    .await;
    assert_eq!(
        *adapter.resumed_sessions.lock().await,
        vec![Some("native-exit-session".to_string())]
    );
    reopened.shutdown().await;
}

// Verifies late InteractionOpened during shutdown is ignored and graceful Interrupted preserves INTERRUPTED_BY_EXIT_REASON.
#[tokio::test]
async fn shutdown_blocks_late_approvals_and_preserves_exit_reason_on_graceful_finish() {
    let folder = tempfile::tempdir().unwrap();
    let adapter = Arc::new(ExitFixtureAdapter::new("exit-late", false));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = new_thread(&runtime, folder.path(), "exit-late").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread, turn_id, "graceful-emit-on-shutdown".into())
        .await
        .unwrap();
    next_change(&mut sub, Duration::from_secs(5), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                status: TurnStatus::Running,
                ..
            }
        )
    })
    .await;

    let outcome = runtime.shutdown().await;
    assert!(outcome.graceful);
    let snap = runtime.snapshot(thread).await.unwrap();
    assert!(snap.requests.is_empty());
    assert_eq!(snap.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        snap.turns[0].error.as_deref(),
        Some(INTERRUPTED_BY_EXIT_REASON)
    );
}
