//! End-to-end runtime and managed-worktree integration tests for native thread forking:
//! - distinct child `native_session` isolation & non-interference on follow-up turns
//! - byte-identical workspace files before and after fork (never touches disk working tree)
//! - turn-level fork truncation, `ForkNotice` divider persistence, capability honesty, and active-turn blocking
//! - cross-provider historical segment gating when the active thread switched instances
//! - `NewWorktree` managed worktree isolation + atomic zero-residue rollback on timeout and protocol error.

use crate::common::{self, ProviderCapabilitiesTestExt, run_git};

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, ForkPolicy, RuntimeOptions, RuntimeServicesOptions,
    StaticManagedWorktreeRoots,
    model::{CreateThread, TurnItem},
    session_ops::{ForkThreadRequest, ForkThreadTarget},
};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, PermissionMode,
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderInstanceResolver,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance, SessionContext,
    TurnInput, TurnStatus,
};
use rusqlite::params;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use common::wait_turn_terminal;

/// Builds a `CreateThread` input for `workspace` and `provider` with an optional `instance_id`.
fn make_create_thread(
    workspace: PathBuf,
    provider: &str,
    instance_id: Option<&str>,
) -> CreateThread {
    CreateThread {
        workspace,
        provider: ProviderLaunchSpec::new(provider),
        instance_id: instance_id.map(str::to_string),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
        side_chat_parent_thread_id: None,
    }
}

/// Initializes a real local Git repository with one initial commit on `main`.
fn init_git_repo(repo: &Path) {
    common::clone_template_git_repo(repo);
}

/// Behavior mode injected into `MockForkAdapter::fork_native_session`.
#[derive(Clone)]
enum ForkBehavior {
    Succeed,
    FailProtocol(String),
    Sleep(Duration),
}

/// Recorded native fork request captured by `MockForkAdapter`.
#[derive(Clone, Debug)]
struct RecordedForkCall {
    source_native_session_id: String,
    target_workspace: Option<PathBuf>,
    up_to_turn_ordinal: Option<u32>,
}

/// Controllable test `ProviderAdapter` tracking session bindings, turn dispatches, and native fork calls.
struct MockForkAdapter {
    id: &'static str,
    capabilities: ProviderCapabilities,
    behavior: Arc<StdMutex<ForkBehavior>>,
    fork_counter: Arc<AtomicUsize>,
    recorded_forks: Arc<StdMutex<Vec<RecordedForkCall>>>,
    seen_turn_sessions: Arc<StdMutex<Vec<(String, String)>>>,
    hold_next_turn: Arc<StdMutex<Option<oneshot::Receiver<()>>>>,
    turn_started_tx: Option<mpsc::UnboundedSender<Uuid>>,
}

impl MockForkAdapter {
    /// Builds a mock adapter with explicit fork capability flags and default succeeding behavior.
    fn new(id: &'static str, fork_session: bool, fork_at_turn: bool) -> Self {
        Self {
            id,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.fork_session = fork_session;
                caps.fork_at_turn = fork_at_turn;
            }),
            behavior: Arc::new(StdMutex::new(ForkBehavior::Succeed)),
            fork_counter: Arc::new(AtomicUsize::new(0)),
            recorded_forks: Arc::new(StdMutex::new(Vec::new())),
            seen_turn_sessions: Arc::new(StdMutex::new(Vec::new())),
            hold_next_turn: Arc::new(StdMutex::new(None)),
            turn_started_tx: None,
        }
    }

    /// Replaces the native fork behavior (succeed, protocol failure, or simulated hang).
    fn set_behavior(&self, next: ForkBehavior) {
        *self.behavior.lock().unwrap() = next;
    }

    /// Returns all captured `fork_native_session` requests in invocation order.
    fn forks(&self) -> Vec<RecordedForkCall> {
        self.recorded_forks.lock().unwrap().clone()
    }

    /// Returns `(native_session, prompt)` pairs observed across all completed turns.
    fn turn_sessions(&self) -> Vec<(String, String)> {
        self.seen_turn_sessions.lock().unwrap().clone()
    }
}

impl ProviderAdapter for MockForkAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.id,
            supports_server_url: false,
            capabilities: self.capabilities,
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

    fn continuation_identity(
        &self,
        settings: &pamu_provider_api::ResolvedProviderLaunch,
    ) -> Option<String> {
        Some(format!("{}:{}", self.id, settings.effective_instance_id()))
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let id = self.id;
        let seen_turn_sessions = Arc::clone(&self.seen_turn_sessions);
        let hold_next_turn = Arc::clone(&self.hold_next_turn);
        let turn_started_tx = self.turn_started_tx.clone();
        Box::pin(async move {
            let (commands, mut command_rx) = mpsc::channel(16);
            let (tx, events) = mpsc::channel(32);
            tokio::spawn(async move {
                let active_session = context
                    .native_session_id
                    .unwrap_or_else(|| format!("{id}-root-session"));
                while let Some(command) = command_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: active_session.clone(),
                                })
                                .await;
                            if let Some(notify) = &turn_started_tx {
                                let _ = notify.send(turn_id);
                            }
                            let maybe_gate = hold_next_turn.lock().unwrap().take();
                            if let Some(gate) = maybe_gate {
                                let _ = gate.await;
                            }
                            seen_turn_sessions
                                .lock()
                                .unwrap()
                                .push((active_session.clone(), input.prompt.clone()));
                            let reply = format!("reply({active_session}): {}", input.prompt);
                            let _ = tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: reply,
                                })
                                .await;
                            let _ = tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            let _ = tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Compact { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let id = self.id;
        let behavior = self.behavior.lock().unwrap().clone();
        let counter = Arc::clone(&self.fork_counter);
        let recorded = Arc::clone(&self.recorded_forks);
        let cont_id = self.continuation_identity(&settings);
        Box::pin(async move {
            recorded.lock().unwrap().push(RecordedForkCall {
                source_native_session_id: request.source_native_session_id.clone(),
                target_workspace: request.target_workspace.clone(),
                up_to_turn_ordinal: request.up_to_turn_ordinal,
            });
            match behavior {
                ForkBehavior::Succeed => {
                    let seq = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(ForkNativeSessionResult {
                        native_session_id: format!("{id}-fork-{seq}"),
                        continuation_identity: cont_id,
                        title: request.title,
                    })
                }
                ForkBehavior::FailProtocol(msg) => Err(NativeSessionOpError::Protocol(msg)),
                ForkBehavior::Sleep(dur) => {
                    tokio::time::sleep(dur).await;
                    let seq = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(ForkNativeSessionResult {
                        native_session_id: format!("{id}-late-{seq}"),
                        continuation_identity: cont_id,
                        title: request.title,
                    })
                }
            }
        })
    }
}

/// Dynamic in-memory `ProviderInstanceResolver` allowing tests to add, disable, or remove instances live.
struct DynamicInstanceResolver {
    instances: StdRwLock<HashMap<String, ResolvedProviderInstance>>,
}

impl DynamicInstanceResolver {
    /// Creates an empty dynamic resolver.
    fn new() -> Self {
        Self {
            instances: StdRwLock::new(HashMap::new()),
        }
    }

    /// Registers or updates a provider instance entry.
    fn insert(&self, instance_id: &str, provider: &str, enabled: bool) {
        let mut settings = ProviderLaunchSpec::new(provider);
        settings.instance_id = Some(instance_id.to_string());
        let resolved = ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: format!("{provider} ({instance_id})"),
            accent_color: None,
            enabled,
            sanitized_spec: settings.clone(),
            runtime_launch: pamu_provider_api::ResolvedProviderLaunch::from_spec(settings),
        };
        self.instances
            .write()
            .unwrap()
            .insert(instance_id.to_string(), resolved);
    }

    /// Deletes an instance entry to simulate a removed historical provider instance.
    fn remove(&self, instance_id: &str) {
        self.instances.write().unwrap().remove(instance_id);
    }
}

impl ProviderInstanceResolver for DynamicInstanceResolver {
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        self.instances
            .read()
            .unwrap()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| {
                pamu_provider_api::InstanceResolveError::NotFound(format!(
                    "instance {instance_id} missing"
                ))
            })
    }

    fn exists(&self, instance_id: &str) -> bool {
        self.instances.read().unwrap().contains_key(instance_id)
    }
}

/// Helper running one prompt to `TurnStatus::Completed` and returning its turn ID.
async fn run_completed_turn(runtime: &AgentRuntime, thread_id: Uuid, prompt: &str) -> Uuid {
    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt: prompt.to_string(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let status = wait_turn_terminal(runtime, thread_id, turn_id).await;
    assert_eq!(status, TurnStatus::Completed);
    turn_id
}

#[tokio::test]
async fn fork_creates_isolated_native_session_preserves_disk_bytes_and_handles_turn_cutoff() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let untouched_file = workspace.join("dirty.bin");
    let original_bytes = b"uncommitted-bytes-\x00-\xff-must-stay-identical".to_vec();
    fs::write(&untouched_file, &original_bytes).unwrap();

    let adapter = Arc::new(MockForkAdapter::new("mock-fork", true, true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let source = runtime
        .create_thread(make_create_thread(workspace.clone(), "mock-fork", None))
        .await
        .unwrap();
    let turn1 = run_completed_turn(&runtime, source.id, "first prompt").await;
    let _turn2 = run_completed_turn(&runtime, source.id, "second prompt").await;

    // 1. Whole-session fork on CurrentRoot.
    let whole_fork = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert!(!whole_fork.created_worktree);
    assert_eq!(whole_fork.source_thread_id, source.id);
    assert_eq!(whole_fork.source_turn_id, None);
    assert_eq!(whole_fork.source_turn_ordinal, None);
    assert_eq!(whole_fork.thread.forked_from_thread_id, Some(source.id));
    assert_eq!(
        whole_fork.thread.native_session_id.as_deref(),
        Some("mock-fork-fork-1")
    );
    assert_ne!(
        whole_fork.thread.native_session_id,
        runtime
            .snapshot(source.id)
            .await
            .unwrap()
            .thread
            .native_session_id
    );

    assert_eq!(whole_fork.thread.instance_id, source.instance_id);
    assert_eq!(whole_fork.thread.forked_from_thread_id, Some(source.id));
    assert_eq!(
        whole_fork.thread.native_session_id.as_deref(),
        Some("mock-fork-fork-1")
    );

    let child_snapshot = runtime.snapshot(whole_fork.thread.id).await.unwrap();
    assert_eq!(child_snapshot.turns.len(), 2);
    assert_eq!(child_snapshot.turns[0].prompt, "first prompt");
    assert_eq!(child_snapshot.turns[1].prompt, "second prompt");
    assert!(matches!(
        child_snapshot.turns[1].items.last(),
        Some(TurnItem::ForkNotice {
            source_thread_id,
            source_turn_id: None,
            source_turn_ordinal: None,
            ..
        }) if *source_thread_id == source.id
    ));

    // Verify parent and child execute follow-up turns on completely separate native sessions.
    run_completed_turn(&runtime, source.id, "parent followup").await;
    run_completed_turn(&runtime, whole_fork.thread.id, "child followup").await;
    let sessions = adapter.turn_sessions();
    assert!(
        sessions
            .iter()
            .any(|(s, p)| s == "mock-fork-root-session" && p == "parent followup")
    );
    assert!(
        sessions
            .iter()
            .any(|(s, p)| s == "mock-fork-fork-1" && p == "child followup")
    );

    // 2. Turn-level fork at turn 1 (earlier than latest turn 3).
    let turn_fork = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: Some(turn1),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: Some("Branch From Turn 1".into()),
        })
        .await
        .unwrap();
    assert_eq!(turn_fork.source_turn_id, Some(turn1));
    assert_eq!(turn_fork.source_turn_ordinal, Some(1));
    assert_eq!(
        turn_fork.thread.title.as_deref(),
        Some("Branch From Turn 1")
    );
    assert!(turn_fork.thread.is_title_locked);

    let recorded_forks = adapter.forks();
    assert_eq!(recorded_forks.len(), 2);
    assert_eq!(recorded_forks[0].up_to_turn_ordinal, None);
    assert_eq!(recorded_forks[1].up_to_turn_ordinal, Some(1));

    let turn_fork_snapshot = runtime.snapshot(turn_fork.thread.id).await.unwrap();
    assert_eq!(turn_fork_snapshot.turns.len(), 1);
    assert_eq!(turn_fork_snapshot.turns[0].prompt, "first prompt");
    assert!(matches!(
        turn_fork_snapshot.turns[0].items.last(),
        Some(TurnItem::ForkNotice {
            source_thread_id,
            source_turn_id,
            source_turn_ordinal: Some(1),
            ..
        }) if *source_thread_id == source.id && *source_turn_id == Some(turn1)
    ));

    // Disk files must remain byte-for-byte unchanged across all forks.
    assert_eq!(fs::read(&untouched_file).unwrap(), original_bytes);
}

#[tokio::test]
async fn fork_blocks_active_turns_and_enforces_honest_capabilities() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    fs::create_dir_all(&workspace).unwrap();

    let (started_tx, mut started_rx) = mpsc::unbounded_channel();
    let mut gated_adapter = MockForkAdapter::new("whole-only", true, false);
    gated_adapter.turn_started_tx = Some(started_tx);
    let gated_adapter = Arc::new(gated_adapter);
    let (turn_started_tx, mut turn_started_rx) = mpsc::unbounded_channel();
    let mut turn_gated_adapter = MockForkAdapter::new("turn-fork-active", true, true);
    turn_gated_adapter.turn_started_tx = Some(turn_started_tx);
    let turn_gated_adapter = Arc::new(turn_gated_adapter);
    let no_fork_adapter = Arc::new(MockForkAdapter::new("no-fork", false, false));

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [
            Arc::clone(&gated_adapter) as Arc<dyn ProviderAdapter>,
            Arc::clone(&turn_gated_adapter) as Arc<dyn ProviderAdapter>,
            Arc::clone(&no_fork_adapter) as Arc<dyn ProviderAdapter>,
        ],
    )
    .build()
    .unwrap();

    // Provider without `fork_session` is rejected honestly.
    let unsupported_thread = runtime
        .create_thread(make_create_thread(workspace.clone(), "no-fork", None))
        .await
        .unwrap();
    run_completed_turn(&runtime, unsupported_thread.id, "hello").await;
    let err = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: unsupported_thread.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkUnsupported);

    // Provider with `fork_session: true, fork_at_turn: false` rejects earlier-turn fork.
    let thread = runtime
        .create_thread(make_create_thread(workspace.clone(), "whole-only", None))
        .await
        .unwrap();
    let turn1 = run_completed_turn(&runtime, thread.id, "turn 1").await;
    let _turn2 = run_completed_turn(&runtime, thread.id, "turn 2").await;
    let err = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread.id,
            up_to_turn_id: Some(turn1),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkAtTurnUnsupported);

    // Active running turn blocks fork with `ForkActiveTurnBlocked`.
    while started_rx.try_recv().is_ok() {}
    let (gate_tx, gate_rx) = oneshot::channel();
    *gated_adapter.hold_next_turn.lock().unwrap() = Some(gate_rx);
    let active_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            active_turn_id,
            TurnInput {
                prompt: "still running".into(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let started_id = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_id, active_turn_id);

    let blocked = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(blocked.code(), CommandFailureCode::ForkActiveTurnBlocked);

    let _ = gate_tx.send(());
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, active_turn_id).await,
        TurnStatus::Completed
    );

    // Earlier terminal turn fork succeeds while a later standard turn is still active,
    // forcing `up_to_turn_ordinal` to slice strictly at the completed historical boundary.
    let active_thread = runtime
        .create_thread(make_create_thread(
            workspace.clone(),
            "turn-fork-active",
            None,
        ))
        .await
        .unwrap();
    let completed_t1 = run_completed_turn(&runtime, active_thread.id, "done 1").await;
    while turn_started_rx.try_recv().is_ok() {}
    let (active_gate_tx, active_gate_rx) = oneshot::channel();
    *turn_gated_adapter.hold_next_turn.lock().unwrap() = Some(active_gate_rx);
    let running_t2 = Uuid::new_v4();
    runtime
        .send_turn(
            active_thread.id,
            running_t2,
            TurnInput {
                prompt: "still running 2".into(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let started_t2 = tokio::time::timeout(Duration::from_secs(3), turn_started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_t2, running_t2);

    let forked_during_active = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: active_thread.id,
            up_to_turn_id: Some(completed_t1),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: Some("Historical Fork While Streaming".into()),
        })
        .await
        .expect("historical terminal turn fork should succeed while a later turn runs");
    assert_eq!(
        forked_during_active.thread.forked_from_turn_id,
        Some(completed_t1)
    );
    assert_eq!(
        turn_gated_adapter
            .forks()
            .last()
            .and_then(|req| req.up_to_turn_ordinal),
        Some(1)
    );
    let _ = active_gate_tx.send(());
    assert_eq!(
        wait_turn_terminal(&runtime, active_thread.id, running_t2).await,
        TurnStatus::Completed
    );
}

#[tokio::test]
async fn fork_resolves_cross_provider_historical_binding_and_rejects_deleted_instance() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("agent.sqlite3");
    let workspace = temp.path().join("ws");
    fs::create_dir_all(&workspace).unwrap();

    let alpha = Arc::new(MockForkAdapter::new("alpha", true, true));
    let beta = Arc::new(MockForkAdapter::new("beta", true, true));
    let resolver = Arc::new(DynamicInstanceResolver::new());
    resolver.insert("inst-alpha", "alpha", true);
    resolver.insert("inst-beta", "beta", true);

    let thread_id;
    let alpha_turn_id;
    {
        let runtime = pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [
                Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
                Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
            ],
        )
        .instance_resolver(Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>)
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(make_create_thread(
                workspace.clone(),
                "alpha",
                Some("inst-alpha"),
            ))
            .await
            .unwrap();
        thread_id = thread.id;
        alpha_turn_id = run_completed_turn(&runtime, thread_id, "alpha turn 1").await;
        runtime.shutdown().await;
    }

    // Simulate a subsequent switch to `inst-beta` (single active binding now belongs to `inst-beta`).
    let beta_turn_id = Uuid::new_v4();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE threads
             SET instance_id = 'inst-beta', provider_id = 'beta',
                 native_session_id = 'beta-active-session'
             WHERE id = ?",
            params![thread_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (
                 id, thread_id, ordinal, kind, instance_id, provider_id,
                 prompt, status, permission_mode, started_at, completed_at
             )
             VALUES (?, ?, 2, 'standard', 'inst-beta', 'beta', 'beta turn 2', 'completed', ?, 2000, 2001)",
            params![
                beta_turn_id,
                thread_id,
                PermissionMode::default().as_str()
            ],
        )
        .unwrap();
    }

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
            Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>)
    .build()
    .unwrap();

    // Historical `inst-alpha` turn no longer has an active binding after switching to `inst-beta`.
    let missing_binding_err = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread_id,
            up_to_turn_id: Some(alpha_turn_id),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        missing_binding_err.code(),
        CommandFailureCode::ForkSourceBindingMissing
    );

    // Forking the active `inst-beta` segment succeeds, and once `inst-beta` is deleted it fails cleanly.
    let beta_fork = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread_id,
            up_to_turn_id: Some(beta_turn_id),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();
    assert_eq!(beta_fork.thread.instance_id, "inst-beta");
    assert_eq!(beta_fork.thread.provider.provider, "beta");
    assert_eq!(
        beta_fork.thread.native_session_id.as_deref(),
        Some("beta-fork-1")
    );
    assert_eq!(beta.forks().len(), 1);
    assert_eq!(
        beta.forks()[0].source_native_session_id,
        "beta-active-session"
    );
    assert!(alpha.forks().is_empty());

    resolver.remove("inst-beta");
    let deleted_err = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread_id,
            up_to_turn_id: Some(beta_turn_id),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        deleted_err.code(),
        CommandFailureCode::ForkSourceInstanceUnavailable
    );
}

#[tokio::test]
async fn fork_in_new_worktree_succeeds_and_atomically_rolls_back_on_timeout_and_failure() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("demo-repo");
    init_git_repo(&repo);
    let dirty_file = repo.join("README.md");
    let dirty_bytes = b"dirty-main-repo-content-unchanged\n".to_vec();
    fs::write(&dirty_file, &dirty_bytes).unwrap();

    let worktrees_root = temp.path().join("managed-worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();

    let adapter = Arc::new(MockForkAdapter::new("wt-fork", true, true));
    let services_opts = RuntimeServicesOptions {
        runtime: RuntimeOptions {
            fork: ForkPolicy {
                native_timeout: Duration::from_millis(200),
            },
            ..RuntimeOptions::default()
        },
        ..RuntimeServicesOptions::default()
    };
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .services_options(services_opts)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
        worktrees_root.clone(),
    ))))
    .build_services()
    .unwrap();

    let source = services
        .runtime
        .create_thread(make_create_thread(repo.clone(), "wt-fork", None))
        .await
        .unwrap();
    run_completed_turn(&services.runtime, source.id, "prepare worktree fork").await;

    // 1. Successful fork into a new managed worktree.
    let ok_fork = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/experiment-ok".into()),
            title: None,
        })
        .await
        .unwrap();

    assert!(ok_fork.created_worktree);
    assert!(ok_fork.worktree_bootstrap.is_some());
    let ok_wt_path = ok_fork
        .thread
        .worktree_path
        .clone()
        .expect("child worktree path");
    assert!(ok_wt_path.is_dir());
    assert_eq!(
        ok_fork.thread.worktree_branch.as_deref(),
        Some("fork/experiment-ok")
    );
    assert_eq!(adapter.forks().len(), 1);
    assert_eq!(
        adapter.forks()[0].target_workspace.as_deref(),
        Some(ok_fork.thread.execution_root())
    );
    assert_eq!(fs::read(&dirty_file).unwrap(), dirty_bytes);

    let thread_count_before_failures = services.runtime.threads().await.unwrap().len();
    let bucket_count_before_failures = fs::read_dir(&worktrees_root).unwrap().count();

    // 2. Native fork timeout (>200ms) must atomically roll back worktree, branch, and DB.
    adapter.set_behavior(ForkBehavior::Sleep(Duration::from_secs(3)));
    let timeout_err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/will-timeout".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(timeout_err.code(), CommandFailureCode::ForkTimeout);

    // 3. Native fork protocol error must also atomically roll back worktree, branch, and DB.
    adapter.set_behavior(ForkBehavior::FailProtocol(
        "simulated provider crash".into(),
    ));
    let fail_err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/will-fail".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(fail_err.code(), CommandFailureCode::ForkFailed);

    // Verify ZERO residue across SQLite threads, managed buckets, Git worktree list, and branches.
    assert_eq!(
        services.runtime.threads().await.unwrap().len(),
        thread_count_before_failures
    );
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        bucket_count_before_failures
    );
    let branches = run_git(&repo, &["branch", "--list"]);
    assert!(
        !branches.contains("fork/will-timeout"),
        "timeout rollback leaked branch: {branches}"
    );
    assert!(
        !branches.contains("fork/will-fail"),
        "failure rollback leaked branch: {branches}"
    );
    let porcelain = run_git(&repo, &["worktree", "list", "--porcelain"]);
    assert!(
        !porcelain.contains("fork/will-timeout") && !porcelain.contains("fork/will-fail"),
        "rollback leaked worktree registration: {porcelain}"
    );
    assert_eq!(fs::read(&dirty_file).unwrap(), dirty_bytes);
}

#[tokio::test]
async fn fork_clones_claimed_attachments_surviving_source_thread_deletion() {
    use pamu_agent_runtime::attachments::StageAttachmentInput;
    use pamu_provider_api::{TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource};

    const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("agent.sqlite3");
    let workspace = temp.path().join("ws");
    fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(MockForkAdapter::new("att-fork", true, true));
    let services =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build_services()
            .unwrap();

    let source = services
        .runtime
        .create_thread(make_create_thread(workspace, "att-fork", None))
        .await
        .unwrap();

    let staged = services
        .attachments
        .stage(
            source.id.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "diagram.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            source.id,
            turn_id,
            TurnInput {
                prompt: "inspect diagram".into(),
                attachments: vec![TurnAttachmentMeta {
                    id: staged.id.clone(),
                    file_name: staged.file_name.clone(),
                    mime_type: staged.mime_type.clone(),
                    size_bytes: staged.size_bytes,
                    source: staged.source,
                    delivery: TurnAttachmentDelivery::PathReference,
                    claimed_path: None,
                    thumbnail_data_url: staged.thumbnail_data_url.clone(),
                }],
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, source.id, turn_id).await,
        TurnStatus::Completed
    );

    let forked = services
        .runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    // Child snapshot points to cloned file under attachments/<child_id>/ instead of source dir.
    let child_snap = services.runtime.snapshot(forked.thread.id).await.unwrap();
    let cloned_meta = &child_snap.turns[0].attachments[0];
    let cloned_path = cloned_meta
        .claimed_path
        .as_deref()
        .expect("cloned attachment path");
    assert!(
        cloned_path.contains(&forked.thread.id.to_string()),
        "cloned attachment path must belong to child thread: {cloned_path}"
    );
    assert!(Path::new(cloned_path).is_file());

    // Delete source thread completely and verify child attachment preview and bytes survive intact.
    services.runtime.delete_thread(source.id).await.unwrap();
    assert!(
        !temp
            .path()
            .join("attachments")
            .join(source.id.to_string())
            .exists()
    );
    let preview = services
        .attachments
        .read_preview(Some(forked.thread.id), &cloned_meta.id)
        .await
        .unwrap();
    assert!(
        preview
            .as_deref()
            .is_some_and(|url| url.starts_with("data:image/png;base64,")),
        "child attachment preview must remain readable after deleting source thread: {preview:?}"
    );
    services.runtime.shutdown().await;
}

#[tokio::test]
async fn fork_rejects_pre_switch_segment_and_passes_trailing_segment_ordinal_on_a_b_a() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("agent.sqlite3");
    let workspace = temp.path().join("ws");
    fs::create_dir_all(&workspace).unwrap();

    let alpha = Arc::new(MockForkAdapter::new("alpha", true, true));
    let beta = Arc::new(MockForkAdapter::new("beta", true, true));
    let resolver = Arc::new(DynamicInstanceResolver::new());
    resolver.insert("inst-alpha", "alpha", true);
    resolver.insert("inst-beta", "beta", true);

    let thread_id;
    let alpha_turn_1;
    {
        let runtime = pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [
                Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
                Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
            ],
        )
        .instance_resolver(Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>)
        .build()
        .unwrap();
        let thread = runtime
            .create_thread(make_create_thread(
                workspace.clone(),
                "alpha",
                Some("inst-alpha"),
            ))
            .await
            .unwrap();
        thread_id = thread.id;
        alpha_turn_1 = run_completed_turn(&runtime, thread_id, "alpha segment 1").await;
        runtime.shutdown().await;
    }

    // Seed A(1) -> B(2) -> A(3), A(4), A(5) so `inst-alpha` is active again but segment A(1) was split by B(2).
    let beta_turn_2 = Uuid::new_v4();
    let alpha_turn_3 = Uuid::new_v4();
    let alpha_turn_4 = Uuid::new_v4();
    let alpha_turn_5 = Uuid::new_v4();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE threads
             SET instance_id = 'inst-alpha', provider_id = 'alpha',
                 native_session_id = 'alpha-returned-session'
             WHERE id = ?",
            params![thread_id],
        )
        .unwrap();
        for (turn_id, ordinal, instance_id, provider, prompt, ts) in [
            (
                beta_turn_2,
                2_i64,
                "inst-beta",
                "beta",
                "beta middle 2",
                2000_i64,
            ),
            (
                alpha_turn_3,
                3_i64,
                "inst-alpha",
                "alpha",
                "alpha trailing 1",
                3000_i64,
            ),
            (
                alpha_turn_4,
                4_i64,
                "inst-alpha",
                "alpha",
                "alpha trailing 2",
                4000_i64,
            ),
            (
                alpha_turn_5,
                5_i64,
                "inst-alpha",
                "alpha",
                "alpha trailing 3",
                5000_i64,
            ),
        ] {
            conn.execute(
                "INSERT INTO turns (
                     id, thread_id, ordinal, kind, instance_id, provider_id,
                     prompt, status, permission_mode, started_at, completed_at
                 )
                 VALUES (?, ?, ?, 'standard', ?, ?, ?, 'completed', ?, ?, ?)",
                params![
                    turn_id,
                    thread_id,
                    ordinal,
                    instance_id,
                    provider,
                    prompt,
                    PermissionMode::default().as_str(),
                    ts,
                    ts + 1
                ],
            )
            .unwrap();
        }
    }

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
            Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>)
    .build()
    .unwrap();

    // Turn 1 belongs to the broken pre-switch `inst-alpha` segment before `beta_turn_2`.
    let broken_err = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread_id,
            up_to_turn_id: Some(alpha_turn_1),
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        broken_err.code(),
        CommandFailureCode::ForkSourceBindingMissing
    );

    // Forking trailing segment turns passes contiguous trailing ordinals 1, 2 (NOT total alpha count 2/3)
    // and `None` when forking at the segment tip.
    for target_turn in [alpha_turn_3, alpha_turn_4, alpha_turn_5] {
        runtime
            .fork_thread(ForkThreadRequest {
                source_thread_id: thread_id,
                up_to_turn_id: Some(target_turn),
                target: ForkThreadTarget::CurrentRoot,
                carry_uncommitted_changes: false,
                worktree_start_head: None,
                worktree_branch_name: None,
                title: None,
            })
            .await
            .unwrap();
    }

    let recorded = alpha.forks();
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[0].up_to_turn_ordinal, Some(1));
    assert_eq!(recorded[1].up_to_turn_ordinal, Some(2));
    assert_eq!(recorded[2].up_to_turn_ordinal, None);
    runtime.shutdown().await;
}

/// Runs `git` with `-c protocol.file.allow=always` when needed (e.g., local submodule tests).
fn run_git_allow_file(cwd: &Path, args: &[&str]) -> String {
    let mut full_args = vec!["-c", "protocol.file.allow=always"];
    full_args.extend_from_slice(args);
    run_git(cwd, &full_args)
}

#[tokio::test]
async fn fork_carry_uncommitted_changes_preserves_staged_unstaged_untracked_binaries_and_suppresses_hooks()
 {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("carry-repo");
    init_git_repo(&repo);

    // Seed baseline tracked files, `.gitignore`, and an LFS pointer file with `.gitattributes`.
    let lfs_pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n";
    fs::write(repo.join(".gitignore"), "ignored.local\n").unwrap();
    fs::write(
        repo.join(".gitattributes"),
        "*.lfs filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    fs::write(repo.join("staged-edit.txt"), "base-staged\n").unwrap();
    fs::write(repo.join("staged-delete.txt"), "will-be-staged-deleted\n").unwrap();
    fs::write(repo.join("both-mm.txt"), "base-v1\n").unwrap();
    fs::write(repo.join("unstaged-edit.txt"), "base-unstaged\n").unwrap();
    fs::write(
        repo.join("unstaged-delete.txt"),
        "will-be-unstaged-deleted\n",
    )
    .unwrap();
    fs::write(repo.join("asset.lfs"), lfs_pointer).unwrap();
    fs::write(repo.join("cached.lfs"), "cached-lfs-binary-v1\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "seed carry baseline"]);

    // Seed an existing stash entry to assert `git stash list` is never touched.
    fs::write(repo.join("README.md"), "stashed-draft\n").unwrap();
    run_git(&repo, &["stash", "push", "-m", "existing-user-stash"]);

    // Install both default `.git/hooks/post-checkout` and a custom `core.hooksPath` hook
    // that writes a sentinel and exits 1 if ever invoked during checkout.
    let sentinel = temp.path().join("hook-ran-sentinel.txt");
    let sentinel_posix = sentinel.to_string_lossy().replace('\\', "/");
    let hook_body = format!("#!/bin/sh\necho ran > \"{sentinel_posix}\"\nexit 1\n");
    let default_hooks = repo.join(".git").join("hooks");
    fs::create_dir_all(&default_hooks).unwrap();
    let custom_hooks = temp.path().join("custom-hooks");
    fs::create_dir_all(&custom_hooks).unwrap();
    for hook_dir in [&default_hooks, &custom_hooks] {
        let hook_path = hook_dir.join("post-checkout");
        fs::write(&hook_path, &hook_body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    run_git(
        &repo,
        &["config", "core.hooksPath", &custom_hooks.to_string_lossy()],
    );

    // Prepare every dirty category in the source working tree & index.
    fs::write(repo.join("staged-edit.txt"), "modified-staged\n").unwrap();
    run_git(&repo, &["add", "staged-edit.txt"]);
    fs::write(repo.join("staged-new.txt"), "brand-new-staged\n").unwrap();
    run_git(&repo, &["add", "staged-new.txt"]);
    fs::write(repo.join("staged-script.sh"), "#!/bin/sh\necho hi\n").unwrap();
    run_git(&repo, &["add", "--chmod=+x", "staged-script.sh"]);
    run_git(&repo, &["rm", "staged-delete.txt"]);
    fs::write(repo.join("both-mm.txt"), "staged-v2\n").unwrap();
    run_git(&repo, &["add", "both-mm.txt"]);
    fs::write(repo.join("both-mm.txt"), "unstaged-v3\n").unwrap();
    fs::write(repo.join("unstaged-edit.txt"), "modified-unstaged\n").unwrap();
    fs::remove_file(repo.join("unstaged-delete.txt")).unwrap();
    fs::write(repo.join("untracked-note.txt"), "untracked-text\n").unwrap();
    let binary_payload: Vec<u8> = (0u8..=255u8).cycle().take(4096).collect();
    fs::write(repo.join("untracked-binary.bin"), &binary_payload).unwrap();
    fs::write(repo.join("ignored.local"), "secret-ignored-value\n").unwrap();

    let source_status_before = run_git(&repo, &["status", "--porcelain=v1", "-uall"]);
    let source_staged_diff_before = run_git(&repo, &["diff", "--cached"]);
    let source_unstaged_diff_before = run_git(&repo, &["diff"]);
    let source_stash_before = run_git(&repo, &["stash", "list"]);

    let worktrees_root = temp.path().join("managed-worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let adapter = Arc::new(MockForkAdapter::new("carry-fork", true, true));
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
        worktrees_root.clone(),
    ))))
    .build_services()
    .unwrap();

    let source = services
        .runtime
        .create_thread(make_create_thread(repo.clone(), "carry-fork", None))
        .await
        .unwrap();
    run_completed_turn(&services.runtime, source.id, "seed carry fork").await;

    let forked = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/carried-changes".into()),
            title: None,
        })
        .await
        .unwrap();

    assert!(forked.created_worktree);
    assert!(
        !sentinel.exists(),
        "repository post-checkout hook must not run"
    );
    let wt_dir = forked.thread.worktree_path.expect("child worktree path");

    // Source working tree, source index, and git stash must remain 100% untouched.
    assert_eq!(
        run_git(&repo, &["status", "--porcelain=v1", "-uall"]),
        source_status_before
    );
    assert_eq!(
        run_git(&repo, &["diff", "--cached"]),
        source_staged_diff_before
    );
    assert_eq!(run_git(&repo, &["diff"]), source_unstaged_diff_before);
    assert_eq!(run_git(&repo, &["stash", "list"]), source_stash_before);
    assert_eq!(
        fs::read(repo.join("untracked-binary.bin")).unwrap(),
        binary_payload
    );

    // New worktree must mirror staged vs unstaged separation, deletions, untracked binaries, mode, and LFS pointer.
    assert_eq!(
        run_git(&wt_dir, &["status", "--porcelain=v1", "-uall"]),
        source_status_before
    );
    assert_eq!(
        run_git(&wt_dir, &["diff", "--cached"]),
        source_staged_diff_before
    );
    assert_eq!(run_git(&wt_dir, &["diff"]), source_unstaged_diff_before);
    assert_eq!(
        fs::read_to_string(wt_dir.join("both-mm.txt")).unwrap(),
        "unstaged-v3\n"
    );
    assert_eq!(run_git(&wt_dir, &["show", ":both-mm.txt"]), "staged-v2");
    assert!(!wt_dir.join("staged-delete.txt").exists());
    assert!(!wt_dir.join("unstaged-delete.txt").exists());
    assert_eq!(
        fs::read(wt_dir.join("untracked-binary.bin")).unwrap(),
        binary_payload
    );
    assert_eq!(
        fs::read_to_string(wt_dir.join("untracked-note.txt")).unwrap(),
        "untracked-text\n"
    );
    assert!(
        run_git(&wt_dir, &["ls-files", "--stage", "staged-script.sh"]).starts_with("100755 "),
        "executable bit must be preserved in new worktree index"
    );
    assert_eq!(
        fs::read_to_string(wt_dir.join("asset.lfs")).unwrap(),
        lfs_pointer
    );
    assert_eq!(
        fs::read_to_string(wt_dir.join("cached.lfs")).unwrap(),
        "cached-lfs-binary-v1\n"
    );
    assert!(
        !wt_dir.join("ignored.local").exists(),
        ".gitignore file must not be copied into working_tree"
    );

    services.runtime.shutdown().await;
}

#[tokio::test]
async fn fork_carry_uncommitted_changes_from_linked_worktree_uses_source_head_and_rejects_mismatched_start_head()
 {
    use pamu_agent_runtime::worktrees::{CreateManagedWorktreeRequest, WorktreeStartHead};

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("linked-carry-repo");
    init_git_repo(&repo);
    let main_oid = run_git(&repo, &["rev-parse", "HEAD"]).trim().to_string();

    let worktrees_root = temp.path().join("managed-worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let adapter = Arc::new(MockForkAdapter::new("linked-carry", true, true));
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
        worktrees_root.clone(),
    ))))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let source_wt = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            operation_id: None,
            workspace_id: ws.id,
            start_ref: None,
            branch_name: Some("feat/source-wt".into()),
        })
        .await
        .unwrap();
    let source_wt_path = PathBuf::from(&source_wt.worktree.path);
    fs::write(source_wt_path.join("wt-base.txt"), "commit-on-wt\n").unwrap();
    run_git(&source_wt_path, &["add", "wt-base.txt"]);
    run_git(
        &source_wt_path,
        &["commit", "-m", "advance source worktree"],
    );
    let wt_head_oid = run_git(&source_wt_path, &["rev-parse", "HEAD"])
        .trim()
        .to_string();
    assert_ne!(wt_head_oid, main_oid);

    // Dirty only the source worktree (main checkout remains clean).
    fs::write(source_wt_path.join("wt-staged.txt"), "staged-in-wt\n").unwrap();
    run_git(&source_wt_path, &["add", "wt-staged.txt"]);
    fs::write(source_wt_path.join("wt-base.txt"), "unstaged-in-wt\n").unwrap();

    let mut create_input = make_create_thread(repo.clone(), "linked-carry", None);
    create_input.worktree_path = Some(source_wt_path.clone());
    create_input.worktree_branch = Some("feat/source-wt".into());
    let source_thread = services.runtime.create_thread(create_input).await.unwrap();
    run_completed_turn(&services.runtime, source_thread.id, "turn in wt").await;

    let buckets_before = fs::read_dir(&worktrees_root).unwrap().count();

    // Specifying a non-HEAD start ref (`main`) must be rejected with zero residue.
    let mismatch_err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source_thread.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: Some(WorktreeStartHead {
                oid: main_oid.clone(),
                short_oid: main_oid[..7].to_string(),
                branch: Some("main".into()),
            }),
            worktree_branch_name: Some("fork/mismatched".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        mismatch_err.code(),
        CommandFailureCode::WorktreeInvalidStartRef
    );
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_before
    );

    // Omitting `worktree_start_head` uses the source linked worktree's HEAD and carries only its edits.
    let forked = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source_thread.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/from-linked-wt".into()),
            title: None,
        })
        .await
        .unwrap();
    let child_wt = forked.thread.worktree_path.expect("child worktree path");
    assert_eq!(
        run_git(&child_wt, &["rev-parse", "HEAD"]).trim(),
        wt_head_oid
    );
    assert_eq!(
        run_git(&child_wt, &["status", "--porcelain=v1", "-uall"]),
        run_git(&source_wt_path, &["status", "--porcelain=v1", "-uall"])
    );
    assert_eq!(
        fs::read_to_string(child_wt.join("wt-base.txt")).unwrap(),
        "unstaged-in-wt\n"
    );

    services.runtime.shutdown().await;
}

#[tokio::test]
async fn fork_carry_uncommitted_changes_rejects_merge_rebase_and_dirty_submodules_with_zero_residue()
 {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("guard-repo");
    init_git_repo(&repo);

    // Create a clean local submodule repository and attach it at `deps/sub`.
    let sub_origin = temp.path().join("sub-origin");
    init_git_repo(&sub_origin);
    fs::write(sub_origin.join("lib.txt"), "sub-v1\n").unwrap();
    run_git(&sub_origin, &["add", "lib.txt"]);
    run_git(&sub_origin, &["commit", "-m", "sub v1"]);
    run_git_allow_file(
        &repo,
        &[
            "submodule",
            "add",
            &sub_origin.to_string_lossy(),
            "deps/sub",
        ],
    );
    run_git(&repo, &["commit", "-m", "add clean submodule"]);

    let worktrees_root = temp.path().join("managed-worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let adapter = Arc::new(MockForkAdapter::new("guard-fork", true, true));
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
        worktrees_root.clone(),
    ))))
    .build_services()
    .unwrap();

    let source = services
        .runtime
        .create_thread(make_create_thread(repo.clone(), "guard-fork", None))
        .await
        .unwrap();
    run_completed_turn(&services.runtime, source.id, "seed guard thread").await;

    // 1. Clean initialized submodule + dirty parent file MUST succeed.
    fs::write(repo.join("README.md"), "parent-dirty-with-clean-sub\n").unwrap();
    let clean_sub_ok = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/clean-sub-ok".into()),
            title: None,
        })
        .await
        .expect("clean submodule must not block carry fork");
    assert!(clean_sub_ok.created_worktree);

    let buckets_after_ok = fs::read_dir(&worktrees_root).unwrap().count();
    let sub_dir = repo.join("deps").join("sub");

    // 2. Dirty submodule (modified tracked file) -> ForkDirtySubmodulesBlocked, zero residue.
    fs::write(sub_dir.join("lib.txt"), "sub-dirty-tracked\n").unwrap();
    let err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/dirty-sub-tracked".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkDirtySubmodulesBlocked);
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_after_ok
    );
    assert!(!run_git(&repo, &["branch", "--list"]).contains("fork/dirty-sub-tracked"));
    run_git(&sub_dir, &["checkout", "--", "lib.txt"]);

    // 3. Dirty submodule (untracked file inside submodule) -> ForkDirtySubmodulesBlocked.
    fs::write(sub_dir.join("untracked.txt"), "sub-untracked\n").unwrap();
    let err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/dirty-sub-untracked".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkDirtySubmodulesBlocked);
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_after_ok
    );
    fs::remove_file(sub_dir.join("untracked.txt")).unwrap();

    // 4. Dirty submodule (moved HEAD commit inside submodule) -> ForkDirtySubmodulesBlocked.
    let orig_sub_head = run_git(&sub_dir, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(sub_dir.join("lib.txt"), "sub-v2\n").unwrap();
    run_git(&sub_dir, &["add", "lib.txt"]);
    run_git(&sub_dir, &["commit", "-m", "sub v2"]);
    let err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/dirty-sub-head".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkDirtySubmodulesBlocked);
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_after_ok
    );
    run_git(&sub_dir, &["checkout", &orig_sub_head]);

    // 5. Active merge state (`MERGE_HEAD`) -> ForkGitOperationInProgress, zero residue.
    let head_oid = run_git(&repo, &["rev-parse", "HEAD"]).trim().to_string();
    let merge_head_path = repo.join(".git").join("MERGE_HEAD");
    fs::write(&merge_head_path, format!("{head_oid}\n")).unwrap();
    let err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/during-merge".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkGitOperationInProgress);
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_after_ok
    );
    assert!(!run_git(&repo, &["branch", "--list"]).contains("fork/during-merge"));
    fs::remove_file(&merge_head_path).unwrap();

    // 6. Active rebase state (`rebase-merge`) -> ForkGitOperationInProgress, zero residue.
    let rebase_dir = repo.join(".git").join("rebase-merge");
    fs::create_dir_all(&rebase_dir).unwrap();
    let err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/during-rebase".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::ForkGitOperationInProgress);
    assert_eq!(
        fs::read_dir(&worktrees_root).unwrap().count(),
        buckets_after_ok
    );
    assert!(!run_git(&repo, &["branch", "--list"]).contains("fork/during-rebase"));
    fs::remove_dir_all(&rebase_dir).unwrap();

    services.runtime.shutdown().await;
}

#[tokio::test]
async fn fork_carry_uncommitted_changes_atomically_rolls_back_on_native_fork_failure_and_timeout() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("rollback-carry-repo");
    init_git_repo(&repo);
    fs::write(repo.join("README.md"), "stashed\n").unwrap();
    run_git(&repo, &["stash", "push", "-m", "keep-stash"]);
    fs::write(repo.join("staged.txt"), "staged\n").unwrap();
    run_git(&repo, &["add", "staged.txt"]);
    fs::write(repo.join("unstaged.txt"), "unstaged\n").unwrap();

    let status_before = run_git(&repo, &["status", "--porcelain=v1", "-uall"]);
    let stash_before = run_git(&repo, &["stash", "list"]);

    let worktrees_root = temp.path().join("managed-worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    let adapter = Arc::new(MockForkAdapter::new("rb-carry", true, true));
    let services_opts = RuntimeServicesOptions {
        runtime: RuntimeOptions {
            fork: ForkPolicy {
                native_timeout: Duration::from_millis(200),
            },
            ..RuntimeOptions::default()
        },
        ..RuntimeServicesOptions::default()
    };
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .services_options(services_opts)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
        worktrees_root.clone(),
    ))))
    .build_services()
    .unwrap();

    let source = services
        .runtime
        .create_thread(make_create_thread(repo.clone(), "rb-carry", None))
        .await
        .unwrap();
    run_completed_turn(&services.runtime, source.id, "seed rollback").await;
    let threads_before = services.runtime.threads().await.unwrap().len();

    adapter.set_behavior(ForkBehavior::Sleep(Duration::from_secs(3)));
    let timeout_err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/carry-timeout".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(timeout_err.code(), CommandFailureCode::ForkTimeout);

    adapter.set_behavior(ForkBehavior::FailProtocol("provider failed".into()));
    let fail_err = services
        .worktrees
        .fork_thread(ForkThreadRequest {
            source_thread_id: source.id,
            up_to_turn_id: None,
            target: ForkThreadTarget::NewWorktree,
            carry_uncommitted_changes: true,
            worktree_start_head: None,
            worktree_branch_name: Some("fork/carry-fail".into()),
            title: None,
        })
        .await
        .unwrap_err();
    assert_eq!(fail_err.code(), CommandFailureCode::ForkFailed);

    assert_eq!(
        services.runtime.threads().await.unwrap().len(),
        threads_before
    );
    assert_eq!(fs::read_dir(&worktrees_root).unwrap().count(), 0);
    let branches = run_git(&repo, &["branch", "--list"]);
    assert!(!branches.contains("fork/carry-timeout"));
    assert!(!branches.contains("fork/carry-fail"));
    let porcelain = run_git(&repo, &["worktree", "list", "--porcelain"]);
    assert!(!porcelain.contains("fork/carry-timeout") && !porcelain.contains("fork/carry-fail"));
    assert_eq!(
        run_git(&repo, &["status", "--porcelain=v1", "-uall"]),
        status_before
    );
    assert_eq!(run_git(&repo, &["stash", "list"]), stash_before);

    services.runtime.shutdown().await;
}
