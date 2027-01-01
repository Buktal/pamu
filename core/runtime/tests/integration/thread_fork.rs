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
