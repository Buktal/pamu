//! End-to-end runtime and managed-worktree integration tests for native thread forking:
//! - distinct child `native_session` isolation & non-interference on follow-up turns
//! - byte-identical workspace files before and after fork (never touches disk working tree)
//! - turn-level fork truncation, `ForkNotice` divider persistence, capability honesty, and active-turn blocking
//! - cross-provider historical segment forking against `thread_session_bindings` and deleted-instance rejection
//! - `NewWorktree` managed worktree isolation + atomic zero-residue rollback on timeout and protocol error.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, ForkPolicy, RuntimeOptions, RuntimeServices,
    RuntimeServicesOptions, StaticManagedWorktreeRoots,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnItem, TurnStatus,
    },
    session_ops::{ForkThreadRequest, ForkThreadTarget, SessionBindingOrigin},
};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ProviderAdapter,
    ProviderCommand, ProviderEvent, ProviderFuture, ProviderInstanceResolver, ProviderSession,
    ResolvedProviderInstance, SessionContext, TurnInput,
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
        provider: ProviderSettings::new(provider),
        instance_id: instance_id.map(str::to_string),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
    }
}

/// Runs a local `git` command in `cwd` and asserts exit status 0.
fn run_git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Pamu Test")
        .env("GIT_AUTHOR_EMAIL", "test@pamu.local")
        .env("GIT_COMMITTER_NAME", "Pamu Test")
        .env("GIT_COMMITTER_EMAIL", "test@pamu.local")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed in {}: stdout={} stderr={}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Initializes a real local Git repository with one initial commit on `main`.
fn init_git_repo(repo: &Path) {
    fs::create_dir_all(repo).unwrap();
    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.name", "Pamu Test"]);
    run_git(repo, &["config", "user.email", "test@pamu.local"]);
    fs::write(repo.join("README.md"), "main repo content\n").unwrap();
    run_git(repo, &["add", "README.md"]);
    run_git(repo, &["commit", "-m", "initial commit"]);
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
    source_native_session: String,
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
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                fork_session,
                fork_at_turn,
                ..ProviderCapabilities::default()
            },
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

    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(format!("{}:{}", self.id, settings.effective_instance_id()))
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let id = self.id;
        let seen_turn_sessions = Arc::clone(&self.seen_turn_sessions);
        let hold_next_turn = Arc::clone(&self.hold_next_turn);
        let turn_started_tx = self.turn_started_tx.clone();
        Box::pin(async move {
            let (commands, mut command_rx) = mpsc::channel(16);
            let (tx, events) = mpsc::channel(32);
            tokio::spawn(async move {
                let active_session = context
                    .native_session
                    .unwrap_or_else(|| format!("{id}-root-session"));
                while let Some(command) = command_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let _ = tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: active_session.clone(),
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
                        | ProviderCommand::InjectHistory { .. } => {}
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
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let id = self.id;
        let behavior = self.behavior.lock().unwrap().clone();
        let counter = Arc::clone(&self.fork_counter);
        let recorded = Arc::clone(&self.recorded_forks);
        let cont_id = self.continuation_identity(&settings);
        Box::pin(async move {
            recorded.lock().unwrap().push(RecordedForkCall {
                source_native_session: request.source_native_session.clone(),
                target_workspace: request.target_workspace.clone(),
                up_to_turn_ordinal: request.up_to_turn_ordinal,
            });
            match behavior {
                ForkBehavior::Succeed => {
                    let seq = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(ForkNativeSessionResult {
                        native_session: format!("{id}-fork-{seq}"),
                        continuation_identity: cont_id,
                        title: request.title,
                    })
                }
                ForkBehavior::FailProtocol(msg) => Err(NativeSessionOpError::Protocol(msg)),
                ForkBehavior::Sleep(dur) => {
                    tokio::time::sleep(dur).await;
                    let seq = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(ForkNativeSessionResult {
                        native_session: format!("{id}-late-{seq}"),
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
        let mut settings = ProviderSettings::new(provider);
        settings.instance_id = Some(instance_id.to_string());
        let resolved = ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: format!("{provider} ({instance_id})"),
            accent_color: None,
            enabled,
            sanitized_settings: settings.clone(),
            runtime_settings: settings,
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
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        self.instances
            .read()
            .unwrap()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("instance {instance_id} missing"))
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
    let runtime = AgentRuntime::open(
        &temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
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
        whole_fork.thread.native_session.as_deref(),
        Some("mock-fork-fork-1")
    );
    assert_ne!(
        whole_fork.thread.native_session,
        runtime
            .snapshot(source.id)
            .await
            .unwrap()
            .thread
            .native_session
    );

    let child_bindings = runtime
        .list_thread_session_bindings(whole_fork.thread.id)
        .await
        .unwrap();
    assert_eq!(child_bindings.len(), 1);
    assert!(child_bindings[0].is_active);
    assert_eq!(child_bindings[0].origin, SessionBindingOrigin::Forked);
    assert_eq!(child_bindings[0].native_session, "mock-fork-fork-1");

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
    assert!(turn_fork.thread.title_locked);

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
    let no_fork_adapter = Arc::new(MockForkAdapter::new("no-fork", false, false));

    let runtime = AgentRuntime::open(
        &temp.path().join("agent.sqlite3"),
        [
            Arc::clone(&gated_adapter) as Arc<dyn ProviderAdapter>,
            Arc::clone(&no_fork_adapter) as Arc<dyn ProviderAdapter>,
        ],
    )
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
        let runtime = AgentRuntime::open_with_resolver(
            &db_path,
            [
                Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
                Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
            ],
            Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>,
        )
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

    // Simulate a subsequent switch to `inst-beta` (preserving `inst-alpha` as historical binding).
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let beta_binding_id = Uuid::new_v4();
        let beta_turn_id = Uuid::new_v4();
        conn.execute(
            "UPDATE thread_session_bindings SET is_active = 0 WHERE thread_id = ?",
            params![thread_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_session_bindings (
                 id, thread_id, instance_id, provider, continuation_identity,
                 native_session, origin, is_active, last_seen_turn_ordinal, created_at, updated_at
             )
             VALUES (?, ?, 'inst-beta', 'beta', 'beta:inst-beta', 'beta-active-session', 'switched', 1, 2, 2000, 2000)",
            params![beta_binding_id, thread_id],
        )
        .unwrap();
        conn.execute(
            "UPDATE threads
             SET instance_id = 'inst-beta', provider = 'beta',
                 native_session = 'beta-active-session', active_binding_id = ?
             WHERE id = ?",
            params![beta_binding_id, thread_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO turns (
                 thread_id, id, kind, ordinal, instance_id, provider, binding_id,
                 prompt, response, status, permission_mode, started_at, completed_at
             )
             VALUES (?, ?, 'standard', 2, 'inst-beta', 'beta', ?, 'beta turn 2', 'beta reply', 'completed', ?, 2000, 2001)",
            params![
                thread_id,
                beta_turn_id,
                beta_binding_id,
                PermissionMode::default().as_str()
            ],
        )
        .unwrap();
    }

    let runtime = AgentRuntime::open_with_resolver(
        &db_path,
        [
            Arc::clone(&alpha) as Arc<dyn ProviderAdapter>,
            Arc::clone(&beta) as Arc<dyn ProviderAdapter>,
        ],
        Arc::clone(&resolver) as Arc<dyn ProviderInstanceResolver>,
    )
    .unwrap();

    // Fork at the historical `inst-alpha` turn -> must fork `alpha` binding and create an `inst-alpha` child.
    let result = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread_id,
            up_to_turn_id: Some(alpha_turn_id),
            target: ForkThreadTarget::CurrentRoot,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert_eq!(result.thread.instance_id, "inst-alpha");
    assert_eq!(result.thread.provider.provider, "alpha");
    assert_eq!(
        result.thread.native_session.as_deref(),
        Some("alpha-fork-1")
    );
    assert_eq!(alpha.forks().len(), 1);
    assert_eq!(alpha.forks()[0].source_native_session, "alpha-root-session");
    assert_eq!(alpha.forks()[0].up_to_turn_ordinal, None);
    assert!(beta.forks().is_empty());

    // Once `inst-alpha` is deleted, forking that historical turn must fail with `ForkSourceInstanceUnavailable`.
    resolver.remove("inst-alpha");
    let deleted_err = runtime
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
    let services = RuntimeServices::open_with_options(
        &temp.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
        services_opts,
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(Some(
            worktrees_root.clone(),
        ))));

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
