//! Integration tests for per-physical-directory (`workspaces.identity_key`) FIFO Write Lease scheduling:
//! concurrent `read_only` execution, mutating serialization across path aliases, FIFO auto-wakeup,
//! immediate interruption of `Queued` turns, single-thread concurrency cap, archive/delete guards, and shutdown settlement.

mod common;

use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, INTERRUPTED_UNSTARTED_BY_EXIT_REASON, RuntimeError, RuntimeServices,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, ThreadChange, TurnStatus,
    },
    workspace_files::{
        WorkspaceFilePreview, WorkspaceFileWriteResult, WorkspaceLineEnding,
        WriteWorkspaceFileRequest,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use common::{next_change, wait_turn_terminal};

/// Controlled test provider that holds each started turn open until explicitly released by the test.
struct ControlledLeaseAdapter {
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    started_order: Arc<Mutex<Vec<Uuid>>>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<&'static str>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl ControlledLeaseAdapter {
    // Creates a controlled adapter alongside an unbounded receiver notified whenever a turn enters the provider.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                started_order: Arc::new(Mutex::new(Vec::new())),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    // Releases a held turn with an outcome: `"complete"`, `"fail"`, or `"disconnect"`.
    async fn release(&self, turn_id: Uuid, outcome: &'static str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(gate) = self.gates.lock().await.remove(&turn_id) {
                let _ = gate.send(outcome);
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for gate for turn {turn_id}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for ControlledLeaseAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "lease-fixture",
            name: "Lease Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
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

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let active_count = Arc::clone(&self.active_count);
        let max_concurrent = Arc::clone(&self.max_concurrent);
        let started_order = Arc::clone(&self.started_order);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            started_order.lock().await.push(turn_id);
                            let (release_tx, mut release_rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, release_tx);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            let outcome = loop {
                                tokio::select! {
                                    res = &mut release_rx => break res.unwrap_or("complete"),
                                    cmd = cmd_rx.recv() => match cmd {
                                        Some(ProviderCommand::Interrupt { .. }) => break "interrupt",
                                        Some(ProviderCommand::Shutdown) | None => break "shutdown",
                                        _ => {}
                                    }
                                }
                            };
                            gates.lock().await.remove(&turn_id);
                            active_count.fetch_sub(1, Ordering::SeqCst);

                            match outcome {
                                "complete" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "done".into(),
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
                                "fail" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: Some("simulated failure".into()),
                                            failure: None,
                                        })
                                        .await;
                                }
                                "interrupt" | "shutdown" => {
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Interrupted,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    if outcome == "shutdown" {
                                        return;
                                    }
                                }
                                "disconnect" => {
                                    return;
                                }
                                _ => {}
                            }
                        }
                        ProviderCommand::Shutdown => return,
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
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

/// Helper creating a thread bound to `workspace` and `permission_mode`.
async fn create_thread_with_mode(
    runtime: &AgentRuntime,
    workspace: &Path,
    permission_mode: PermissionMode,
) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("lease-fixture"),
            instance_id: None,
            permission_mode: Some(permission_mode),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id
}

/// Verifies concurrent `read_only` turns bypass the write lease and run simultaneously on the same directory.
#[tokio::test]
async fn read_only_turns_run_concurrently_on_same_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let (adapter, mut started_rx) = ControlledLeaseAdapter::new();
    let runtime = AgentRuntime::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let thread_a = create_thread_with_mode(&runtime, &repo, PermissionMode::ReadOnly).await;
    let thread_b = create_thread_with_mode(&runtime, &repo, PermissionMode::ReadOnly).await;
    let turn_a = Uuid::new_v4();
    let turn_b = Uuid::new_v4();

    runtime
        .send(thread_a, turn_a, "read A".into())
        .await
        .unwrap();
    runtime
        .send(thread_b, turn_b, "read B".into())
        .await
        .unwrap();

    let first = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let second = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(first, second);
    assert_eq!(adapter.max_concurrent.load(Ordering::SeqCst), 2);

    adapter.release(turn_a, "complete").await;
    adapter.release(turn_b, "complete").await;
    assert_eq!(
        wait_turn_terminal(&runtime, thread_a, turn_a).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&runtime, thread_b, turn_b).await,
        TurnStatus::Completed
    );
    runtime.shutdown().await;
}

/// Verifies mutating turns serialize FIFO by physical `identity_key` (including path aliases),
/// allow concurrent `read_only` turns, and auto-wake on holder completion, failure, or disconnect.
#[tokio::test]
async fn mutating_turns_serialize_fifo_across_path_aliases_and_allow_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("RepoCase");
    let alias_sub = repo.join("nested");
    std::fs::create_dir_all(&alias_sub).unwrap();
    let alias_path = alias_sub.join("..");

    let (adapter, mut started_rx) = ControlledLeaseAdapter::new();
    let runtime = AgentRuntime::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let thread_1 = create_thread_with_mode(&runtime, &repo, PermissionMode::Ask).await;
    runtime
        .rename_thread(thread_1, "Holder Alpha".into())
        .await
        .unwrap();
    let thread_2 = create_thread_with_mode(&runtime, &alias_path, PermissionMode::AutoEdit).await;
    let thread_3 = create_thread_with_mode(&runtime, &repo, PermissionMode::FullAccess).await;
    let thread_ro = create_thread_with_mode(&runtime, &repo, PermissionMode::ReadOnly).await;

    let mut sub_2 = runtime.subscribe(thread_2).await.unwrap();
    let mut sub_3 = runtime.subscribe(thread_3).await.unwrap();

    let turn_1 = Uuid::new_v4();
    let turn_2 = Uuid::new_v4();
    let turn_3 = Uuid::new_v4();
    let turn_ro = Uuid::new_v4();

    // Turn 1 acquires the lease immediately.
    runtime
        .send(thread_1, turn_1, "edit 1".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_1
    );

    // Turn 2 (via path alias) and Turn 3 must enqueue in FIFO order with accurate queue summaries.
    runtime
        .send(thread_2, turn_2, "edit 2".into())
        .await
        .unwrap();
    let added_2 = next_change(
        &mut sub_2,
        Duration::from_secs(3),
        |c| matches!(c, ThreadChange::TurnAdded { turn } if turn.id == turn_2),
    )
    .await;
    let ThreadChange::TurnAdded { turn: t2_added } = added_2 else {
        unreachable!();
    };
    assert_eq!(t2_added.status, TurnStatus::Queued);
    let q2 = t2_added.queue.expect("expected queue summary on turn 2");
    assert_eq!(q2.position, 1);
    assert_eq!(q2.holder_thread_id, thread_1);
    assert_eq!(q2.holder_thread_title.as_deref(), Some("Holder Alpha"));

    runtime
        .send(thread_3, turn_3, "edit 3".into())
        .await
        .unwrap();
    let added_3 = next_change(
        &mut sub_3,
        Duration::from_secs(3),
        |c| matches!(c, ThreadChange::TurnAdded { turn } if turn.id == turn_3),
    )
    .await;
    let ThreadChange::TurnAdded { turn: t3_added } = added_3 else {
        unreachable!();
    };
    assert_eq!(t3_added.status, TurnStatus::Queued);
    assert_eq!(t3_added.queue.as_ref().unwrap().position, 2);

    // Single-thread concurrency cap still applies while a turn is Queued.
    let dup_err = runtime
        .send(thread_2, Uuid::new_v4(), "second turn while queued".into())
        .await
        .unwrap_err();
    assert!(matches!(
        dup_err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::TurnInProgress)
    ));

    // Read-only turn on the same directory bypasses the held write lease immediately.
    runtime
        .send(thread_ro, turn_ro, "read now".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_ro
    );
    adapter.release(turn_ro, "complete").await;
    assert_eq!(
        wait_turn_terminal(&runtime, thread_ro, turn_ro).await,
        TurnStatus::Completed
    );

    // Completing holder 1 wakes turn 2 next (FIFO) and updates turn 3 position to 1.
    adapter.release(turn_1, "complete").await;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_2
    );
    assert_eq!(
        wait_turn_terminal(&runtime, thread_1, turn_1).await,
        TurnStatus::Completed
    );
    let snap_3 = runtime.snapshot(thread_3).await.unwrap();
    let q3_after = snap_3.turns[0].queue.as_ref().unwrap();
    assert_eq!(q3_after.position, 1);
    assert_eq!(q3_after.holder_thread_id, thread_2);

    // Provider disconnect on holder 2 must still release the lease and wake turn 3.
    adapter.release(turn_2, "disconnect").await;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_3
    );
    assert_eq!(
        wait_turn_terminal(&runtime, thread_2, turn_2).await,
        TurnStatus::Failed
    );

    adapter.release(turn_3, "complete").await;
    assert_eq!(
        wait_turn_terminal(&runtime, thread_3, turn_3).await,
        TurnStatus::Completed
    );

    let started = adapter.started_order.lock().await.clone();
    assert_eq!(started, vec![turn_1, turn_ro, turn_2, turn_3]);
    runtime.shutdown().await;
}

/// Verifies immediate `interrupt` of a `Queued` turn, archive/delete guards, delete-induced lease handoff,
/// and exit summary / shutdown settlement of queued turns.
#[tokio::test]
async fn queued_turn_interrupt_archive_delete_and_shutdown_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let (adapter, mut started_rx) = ControlledLeaseAdapter::new();
    let runtime = AgentRuntime::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let holder_thread = create_thread_with_mode(&runtime, &repo, PermissionMode::Ask).await;
    let cancel_thread = create_thread_with_mode(&runtime, &repo, PermissionMode::Ask).await;
    let waiter_thread = create_thread_with_mode(&runtime, &repo, PermissionMode::AutoEdit).await;
    let shutdown_thread =
        create_thread_with_mode(&runtime, &repo, PermissionMode::FullAccess).await;

    let holder_turn = Uuid::new_v4();
    let cancel_turn = Uuid::new_v4();
    let waiter_turn = Uuid::new_v4();
    let shutdown_turn = Uuid::new_v4();

    runtime
        .send(holder_thread, holder_turn, "hold lease".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        holder_turn
    );

    runtime
        .send(cancel_thread, cancel_turn, "cancel me".into())
        .await
        .unwrap();
    runtime
        .send(waiter_thread, waiter_turn, "wait then run".into())
        .await
        .unwrap();

    // Queued thread cannot be archived and preview_thread_delete reports active turn.
    assert!(matches!(
        runtime.archive_thread(cancel_thread).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::ActiveTurnCannotArchive
        ))
    ));
    let delete_preview = runtime.preview_thread_delete(cancel_thread).await.unwrap();
    assert!(delete_preview.has_active_turn);

    // Exit summary includes both the active holder and queued turns.
    let summary = runtime.exit_summary().await;
    assert!(summary.has_pending_work());
    assert!(
        summary
            .active_turns
            .iter()
            .any(|t| t.turn_id == cancel_turn && t.status == TurnStatus::Queued)
    );

    // Interrupting a queued turn settles it immediately without affecting the holder.
    runtime.interrupt(cancel_thread, cancel_turn).await.unwrap();
    let cancel_snap = runtime.snapshot(cancel_thread).await.unwrap();
    assert_eq!(cancel_snap.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(cancel_snap.turns[0].queue, None);

    // Deleting the holder thread stops it, releases the lease, and wakes waiter_thread immediately.
    runtime.delete_thread(holder_thread).await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        waiter_turn
    );

    // Enqueue one more turn behind waiter_thread, then invoke shutdown(): queued turn settles cleanly
    // with INTERRUPTED_UNSTARTED_BY_EXIT_REASON and never wakes up.
    runtime
        .send(shutdown_thread, shutdown_turn, "never wake on exit".into())
        .await
        .unwrap();
    let outcome = runtime.shutdown().await;
    assert!(outcome.graceful);

    let shutdown_snap = runtime.snapshot(shutdown_thread).await.unwrap();
    assert_eq!(shutdown_snap.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(
        shutdown_snap.turns[0].error.as_deref(),
        Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON)
    );
    assert_eq!(shutdown_snap.turns[0].queue, None);

    let started = adapter.started_order.lock().await.clone();
    assert!(!started.contains(&cancel_turn));
    assert!(!started.contains(&shutdown_turn));
}

/// Test provider whose shutdown teardown blocks on a deterministic barrier so tests can assert
/// that `delete_thread` never promotes the next FIFO writer before the dying provider finishes exiting.
struct SlowTeardownLeaseAdapter {
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    started_tx: mpsc::UnboundedSender<Uuid>,
    teardown_entered_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    teardown_release_rx: Arc<Mutex<Option<oneshot::Receiver<()>>>>,
}

impl SlowTeardownLeaseAdapter {
    /// Creates an adapter paired with turn-start notifications and teardown barrier channels.
    fn new() -> (
        Arc<Self>,
        mpsc::UnboundedReceiver<Uuid>,
        oneshot::Receiver<()>,
        oneshot::Sender<()>,
    ) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        (
            Arc::new(Self {
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                started_tx,
                teardown_entered_tx: Arc::new(Mutex::new(Some(entered_tx))),
                teardown_release_rx: Arc::new(Mutex::new(Some(release_rx))),
            }),
            started_rx,
            entered_rx,
            release_tx,
        )
    }
}

impl ProviderAdapter for SlowTeardownLeaseAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "lease-fixture",
            name: "Slow Teardown Lease Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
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

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let active_count = Arc::clone(&self.active_count);
        let max_concurrent = Arc::clone(&self.max_concurrent);
        let started_tx = self.started_tx.clone();
        let teardown_entered_tx = Arc::clone(&self.teardown_entered_tx);
        let teardown_release_rx = Arc::clone(&self.teardown_release_rx);
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            // Wait for teardown interrupt/shutdown, then hold the connection open until released.
                            while let Some(next_cmd) = cmd_rx.recv().await {
                                if matches!(
                                    next_cmd,
                                    ProviderCommand::Interrupt { .. } | ProviderCommand::Shutdown
                                ) {
                                    if let Some(tx) = teardown_entered_tx.lock().await.take() {
                                        let _ = tx.send(());
                                    }
                                    if let Some(rx) = teardown_release_rx.lock().await.take() {
                                        let _ = rx.await;
                                    }
                                    active_count.fetch_sub(1, Ordering::SeqCst);
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Interrupted,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    return;
                                }
                            }
                            active_count.fetch_sub(1, Ordering::SeqCst);
                            return;
                        }
                        ProviderCommand::Shutdown => return,
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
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

/// Regression test verifying `delete_thread` waits for the deleted holder's provider connection
/// teardown to finish BEFORE releasing the write lease and promoting the next FIFO writer.
#[tokio::test]
async fn delete_thread_waits_for_provider_teardown_before_promoting_next_writer() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();

    let (adapter, mut started_rx, teardown_entered_rx, teardown_release_tx) =
        SlowTeardownLeaseAdapter::new();
    let runtime = AgentRuntime::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let holder_thread = create_thread_with_mode(&runtime, &repo, PermissionMode::Ask).await;
    let waiter_thread = create_thread_with_mode(&runtime, &repo, PermissionMode::AutoEdit).await;
    let holder_turn = Uuid::new_v4();
    let waiter_turn = Uuid::new_v4();

    runtime
        .send(holder_thread, holder_turn, "hold write lease".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        holder_turn
    );

    runtime
        .send(waiter_thread, waiter_turn, "queued writer".into())
        .await
        .unwrap();

    // Begin deleting the holder while its provider teardown is blocked on the barrier.
    let runtime_for_delete = runtime.clone();
    let delete_task =
        tokio::spawn(async move { runtime_for_delete.delete_thread(holder_thread).await });

    tokio::time::timeout(Duration::from_secs(3), teardown_entered_rx)
        .await
        .expect("expected holder teardown to start")
        .unwrap();

    // While holder teardown is still in progress, the queued waiter must NOT start.
    assert!(
        tokio::time::timeout(Duration::from_millis(200), started_rx.recv())
            .await
            .is_err(),
        "promoted writer started concurrently before deleted holder finished tearing down"
    );
    let waiter_snap = runtime.snapshot(waiter_thread).await.unwrap();
    assert_eq!(waiter_snap.turns[0].status, TurnStatus::Queued);
    assert_eq!(adapter.max_concurrent.load(Ordering::SeqCst), 1);

    // Release the holder's teardown barrier; now delete completes and the waiter starts with zero overlap.
    let _ = teardown_release_tx.send(());
    delete_task.await.unwrap().unwrap();

    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        waiter_turn
    );
    assert_eq!(adapter.max_concurrent.load(Ordering::SeqCst), 1);

    runtime.shutdown().await;
}

/// Verifies `write_workspace_file` uses file-level optimistic locking (CAS) rather than acquiring
/// the workspace-wide Write Lease, so users can save files while an Agent write turn is active.
#[tokio::test]
async fn write_workspace_file_is_not_blocked_by_active_agent_write_lease() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("lease-free-write");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("notes.txt"), "initial\n").unwrap();

    let (adapter, mut started_rx) = ControlledLeaseAdapter::new();
    let services = RuntimeServices::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let runtime = &services.runtime;
    let ws = runtime.register_workspace(repo.clone()).await.unwrap();

    // Start an AutoEdit Agent turn that holds the workspace Write Lease open.
    let holder_thread = create_thread_with_mode(runtime, &repo, PermissionMode::AutoEdit).await;
    let holder_turn = Uuid::new_v4();
    runtime
        .send(holder_thread, holder_turn, "hold write lease".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        holder_turn
    );

    // While the Agent turn still holds the workspace Write Lease, file save completes immediately via CAS.
    let initial_rev = match services
        .workspace_files
        .read_file_preview(
            pamu_agent_runtime::ExecutionRoot::main(ws.id),
            "notes.txt".into(),
        )
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { revision, .. } => revision.unwrap(),
        other => panic!("expected Text preview, got {other:?}"),
    };
    let write_outcome = tokio::time::timeout(
        Duration::from_secs(2),
        services
            .workspace_files
            .write_file(WriteWorkspaceFileRequest {
                workspace_id: ws.id,
                worktree_path: None,
                relative_path: "notes.txt".into(),
                content: "saved during active agent turn\n".into(),
                expected_revision: Some(initial_rev),
                has_utf8_bom: false,
                line_ending: WorkspaceLineEnding::Lf,
                force: false,
                allow_create_if_missing: false,
            }),
    )
    .await
    .expect("write_workspace_file must not block on the workspace Write Lease")
    .unwrap();
    assert!(matches!(
        write_outcome,
        WorkspaceFileWriteResult::Saved { .. }
    ));
    assert_eq!(
        std::fs::read_to_string(repo.join("notes.txt")).unwrap(),
        "saved during active agent turn\n"
    );

    adapter.release(holder_turn, "complete").await;
    assert_eq!(
        wait_turn_terminal(runtime, holder_thread, holder_turn).await,
        TurnStatus::Completed
    );
    runtime.shutdown().await;
}
