//! End-to-end integration tests for unified non-destructive thread rewind:
//! - turn N > 1 `ConversationAndFiles` rewind targeting `NewWorktree` and `CurrentRoot`
//! - turn 1 clean child thread creation (`native_session_id = None`, 0 turns, lineage preserved)
//! - historical claimed attachment cloning into fresh `pending-*` staged attachments
//! - failure atomicity: unconfirmed TOCTOU conflict and native fork failure create NO orphan child thread and leave `current_root` untouched
//! - `fork_at_turn == false` provider rejection.

use crate::common::{self, ProviderCapabilitiesTestExt, run_git, wait_turn_terminal};

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use pamu_agent_runtime::{
    AgentRuntime, RuntimeBuilder, RuntimeServices, StaticManagedWorktreeRoots,
    attachments::{StageAttachmentInput, StagedAttachment},
    checkpoints::CheckpointRestoreScope,
    model::CreateThread,
    session_ops::{
        ForkThreadTarget, RewindCheckpointOptions, RewindThreadMode, RewindThreadRequest,
    },
};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ProviderAdapter,
    ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderError,
    ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
    SessionContext, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource, TurnInput,
    TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

#[derive(Clone)]
enum MockForkMode {
    Succeed,
    FailProtocol(String),
}

#[derive(Clone, Debug)]
struct RecordedRewindFork {
    up_to_turn_ordinal: Option<u32>,
}

/// Controllable mock adapter that mutates a workspace file on each turn and records native fork calls.
struct MockRewindAdapter {
    id: &'static str,
    capabilities: ProviderCapabilities,
    fork_mode: Arc<StdMutex<MockForkMode>>,
    fork_counter: Arc<AtomicUsize>,
    recorded_forks: Arc<StdMutex<Vec<RecordedRewindFork>>>,
    next_write: Arc<StdMutex<Option<(String, String)>>>,
    hold_turn_gate: Arc<StdMutex<Option<tokio::sync::oneshot::Receiver<()>>>>,
}

impl MockRewindAdapter {
    fn new(id: &'static str, fork_session: bool, fork_at_turn: bool) -> Self {
        Self {
            id,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.fork_session = fork_session;
                caps.fork_at_turn = fork_at_turn;
            }),
            fork_mode: Arc::new(StdMutex::new(MockForkMode::Succeed)),
            fork_counter: Arc::new(AtomicUsize::new(0)),
            recorded_forks: Arc::new(StdMutex::new(Vec::new())),
            next_write: Arc::new(StdMutex::new(None)),
            hold_turn_gate: Arc::new(StdMutex::new(None)),
        }
    }

    fn hold_next_turn(&self) -> tokio::sync::oneshot::Sender<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.hold_turn_gate.lock().unwrap() = Some(rx);
        tx
    }

    fn set_fork_mode(&self, mode: MockForkMode) {
        *self.fork_mode.lock().unwrap() = mode;
    }

    fn set_next_write(&self, rel_path: &str, contents: &str) {
        *self.next_write.lock().unwrap() = Some((rel_path.to_string(), contents.to_string()));
    }

    fn forks(&self) -> Vec<RecordedRewindFork> {
        self.recorded_forks.lock().unwrap().clone()
    }
}

impl ProviderAdapter for MockRewindAdapter {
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
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let id = self.id;
        let next_write = Arc::clone(&self.next_write);
        let hold_turn_gate = Arc::clone(&self.hold_turn_gate);
        Box::pin(async move {
            let (commands, mut command_rx) = mpsc::channel(16);
            let (tx, events) = mpsc::channel(32);
            let workspace = context.workspace.clone();
            let active_session = context
                .native_session_id
                .unwrap_or_else(|| format!("{id}-root-session"));

            tokio::spawn(async move {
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
                            if let Some((rel_path, contents)) = next_write.lock().unwrap().take() {
                                fs::write(workspace.join(rel_path), contents).unwrap();
                            }
                            let _ = tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("reply: {}", input.prompt),
                                })
                                .await;
                            let gate_rx = hold_turn_gate.lock().unwrap().take();
                            if let Some(gate_rx) = gate_rx {
                                let _ = gate_rx.await;
                            }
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
        let mode = self.fork_mode.lock().unwrap().clone();
        let counter = Arc::clone(&self.fork_counter);
        let cont_id = self.continuation_identity(&settings);
        self.recorded_forks
            .lock()
            .unwrap()
            .push(RecordedRewindFork {
                up_to_turn_ordinal: request.up_to_turn_ordinal,
            });
        Box::pin(async move {
            match mode {
                MockForkMode::Succeed => {
                    let seq = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(ForkNativeSessionResult {
                        native_session_id: format!("{id}-fork-{seq}"),
                        continuation_identity: cont_id,
                        title: request.title,
                    })
                }
                MockForkMode::FailProtocol(msg) => Err(NativeSessionOpError::Protocol(msg)),
            }
        })
    }
}

fn setup_git_workspace(root: &Path) -> PathBuf {
    let repo = root.join("repo");
    common::clone_template_git_repo(&repo);
    fs::write(repo.join("src.txt"), "v0\n").unwrap();
    run_git(&repo, &["add", "src.txt"]);
    run_git(&repo, &["commit", "-m", "add src.txt"]);
    repo
}

fn open_services(temp_root: &Path, adapter: Arc<MockRewindAdapter>) -> RuntimeServices {
    let worktrees_root = temp_root.join("worktrees");
    fs::create_dir_all(&worktrees_root).unwrap();
    RuntimeBuilder::new(
        temp_root.join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([worktrees_root])))
    .build_services()
    .unwrap()
}

fn make_thread_input(workspace: PathBuf, provider: &str) -> CreateThread {
    CreateThread {
        workspace,
        provider: ProviderLaunchSpec::new(provider),
        instance_id: None,
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        permission_mode: None,
        model_id: None,
        reasoning_effort: None,
        side_chat_parent_thread_id: None,
    }
}

fn staged_to_meta(staged: &StagedAttachment) -> TurnAttachmentMeta {
    TurnAttachmentMeta {
        id: staged.id.clone(),
        file_name: staged.file_name.clone(),
        mime_type: staged.mime_type.clone(),
        size_bytes: staged.size_bytes,
        source: staged.source,
        delivery: TurnAttachmentDelivery::PathReference,
        claimed_path: None,
        thumbnail_data_url: staged.thumbnail_data_url.clone(),
    }
}

async fn run_turn_with_edit(
    runtime: &AgentRuntime,
    adapter: &MockRewindAdapter,
    thread_id: Uuid,
    prompt: &str,
    new_contents: &str,
    attachments: Vec<TurnAttachmentMeta>,
) -> Uuid {
    adapter.set_next_write("src.txt", new_contents);
    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt: prompt.to_string(),
                attachments,
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let status = wait_turn_terminal(runtime, thread_id, turn_id).await;
    assert_eq!(status, TurnStatus::Completed);
    wait_checkpoint_ready(runtime, thread_id, turn_id).await;
    turn_id
}

async fn wait_checkpoint_ready(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .iter()
            .find(|t| t.id == turn_id)
            .and_then(|t| t.checkpoint.as_ref())
            .is_some_and(|cp| cp.status == pamu_agent_runtime::checkpoints::CheckpointStatus::Ready)
        {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for checkpoint to become ready"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn rewind_turn_n_conversation_and_files_current_root_and_new_worktree() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-rewind", true, true));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-rewind"))
        .await
        .unwrap();

    // Stage an attachment for Turn 2 so rewind must clone it back into staged storage.
    let spec_file = temp.path().join("spec.txt");
    fs::write(&spec_file, "hello-world").unwrap();
    let staged_src = services
        .attachments
        .stage(
            source.id.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: spec_file.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();

    let _turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;
    let turn2 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 2",
        "v2\n",
        vec![staged_to_meta(&staged_src)],
    )
    .await;

    assert_eq!(fs::read_to_string(repo.join("src.txt")).unwrap(), "v2\n");

    // 1. Rewind to Turn 2 in NewWorktree: current_root stays v2, new worktree restores to v1!
    let wt_result = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationAndFiles,
            target: ForkThreadTarget::NewWorktree,
            checkpoint: Some(RewindCheckpointOptions {
                checkpoint_turn_id: turn2,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["src.txt".to_string()],
                allow_overwrite_conflicts: false,
            }),
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert!(wt_result.created_worktree);
    assert_eq!(wt_result.source_turn_ordinal, Some(1));
    assert_eq!(wt_result.thread.forked_from_thread_id, Some(source.id));
    let wt_path = wt_result
        .thread
        .worktree_path
        .as_ref()
        .expect("worktree path");
    assert_eq!(fs::read_to_string(wt_path.join("src.txt")).unwrap(), "v1\n");
    assert_eq!(fs::read_to_string(repo.join("src.txt")).unwrap(), "v2\n");

    // Cloned staged attachment should be returned with a fresh pending ID.
    assert_eq!(wt_result.staged_attachments.len(), 1);
    assert_eq!(wt_result.skipped_attachment_count, 0);
    assert_eq!(wt_result.staged_attachments[0].file_name, "spec.txt");
    assert!(wt_result.staged_attachments[0].id.starts_with("pending-"));

    let child_snap = services
        .runtime
        .snapshot(wt_result.thread.id)
        .await
        .unwrap();
    assert_eq!(child_snap.turns.len(), 1);
    assert_eq!(child_snap.turns[0].prompt, "turn 1");

    // Verify native fork was invoked with up_to_turn_ordinal = Some(1) (turn N - 1).
    let forks = adapter.forks();
    assert_eq!(forks.len(), 1);
    assert_eq!(forks[0].up_to_turn_ordinal, Some(1));

    // 2. Rewind to Turn 2 in CurrentRoot: current_root restores to v1, source thread stays intact.
    let root_result = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationAndFiles,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: Some(RewindCheckpointOptions {
                checkpoint_turn_id: turn2,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["src.txt".to_string()],
                allow_overwrite_conflicts: false,
            }),
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert!(!root_result.created_worktree);
    assert_eq!(fs::read_to_string(repo.join("src.txt")).unwrap(), "v1\n");

    // Source thread history remains untouched (2 turns).
    let source_snap = services.runtime.snapshot(source.id).await.unwrap();
    assert_eq!(source_snap.turns.len(), 2);
}

#[tokio::test]
async fn rewind_turn_1_creates_clean_empty_child_thread_with_lineage() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-rewind", true, true));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-rewind"))
        .await
        .unwrap();

    let turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;
    let _turn2 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 2",
        "v2\n",
        vec![],
    )
    .await;

    let result = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn1,
            mode: RewindThreadMode::ConversationAndFiles,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: Some(RewindCheckpointOptions {
                checkpoint_turn_id: turn1,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["src.txt".to_string()],
                allow_overwrite_conflicts: false,
            }),
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert!(
        adapter.forks().is_empty(),
        "turn-1 rewind must not call native fork"
    );
    assert_eq!(result.thread.native_session_id, None);
    assert_eq!(result.thread.forked_from_thread_id, Some(source.id));
    assert_eq!(result.source_turn_id, None);
    assert_eq!(result.source_turn_ordinal, None);
    assert_eq!(fs::read_to_string(repo.join("src.txt")).unwrap(), "v0\n");

    let child_snap = services.runtime.snapshot(result.thread.id).await.unwrap();
    assert!(child_snap.turns.is_empty());

    let source_snap = services.runtime.snapshot(source.id).await.unwrap();
    assert_eq!(source_snap.turns.len(), 2);
}

#[tokio::test]
async fn rewind_failure_atomicity_leaves_no_orphan_child_thread_and_protects_disk() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-rewind", true, true));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-rewind"))
        .await
        .unwrap();

    let _turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;
    let turn2 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 2",
        "v2\n",
        vec![],
    )
    .await;

    // Case A: Externally modify src.txt so checkpoint restore requires overwrite confirmation (TOCTOU).
    fs::write(repo.join("src.txt"), "external-edit\n").unwrap();
    let conflict_err = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationAndFiles,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: Some(RewindCheckpointOptions {
                checkpoint_turn_id: turn2,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["src.txt".to_string()],
                allow_overwrite_conflicts: false,
            }),
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    let _ = conflict_err;
    assert_eq!(
        fs::read_to_string(repo.join("src.txt")).unwrap(),
        "external-edit\n"
    );
    assert_eq!(services.runtime.threads().await.unwrap().len(), 1);

    // Case B: Native fork fails — disk must stay untouched and no orphan child thread may remain.
    fs::write(repo.join("src.txt"), "v2\n").unwrap();
    adapter.set_fork_mode(MockForkMode::FailProtocol("simulated fork failure".into()));
    let fork_err = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationAndFiles,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: Some(RewindCheckpointOptions {
                checkpoint_turn_id: turn2,
                scope: CheckpointRestoreScope::Cumulative,
                selected_paths: vec!["src.txt".to_string()],
                allow_overwrite_conflicts: false,
            }),
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    let _ = fork_err;
    assert_eq!(fs::read_to_string(repo.join("src.txt")).unwrap(), "v2\n");
    assert_eq!(services.runtime.threads().await.unwrap().len(), 1);
}

#[tokio::test]
async fn rewind_rejects_provider_without_fork_at_turn() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-no-turn-fork", true, false));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-no-turn-fork"))
        .await
        .unwrap();

    let _turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;
    let turn2 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 2",
        "v2\n",
        vec![],
    )
    .await;

    let err = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationOnly,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: None,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap_err();
    let _ = err;
    assert_eq!(services.runtime.threads().await.unwrap().len(), 1);
}

#[tokio::test]
async fn rewind_turn_1_skips_fork_at_turn_capability_check() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-no-fork", false, false));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-no-fork"))
        .await
        .unwrap();

    let turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;

    let result = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn1,
            mode: RewindThreadMode::ConversationOnly,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: None,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();

    assert!(adapter.forks().is_empty());
    assert_eq!(result.thread.native_session_id, None);
    assert_eq!(result.thread.forked_from_thread_id, Some(source.id));
    assert_eq!(services.runtime.threads().await.unwrap().len(), 2);
}

#[tokio::test]
async fn rewind_historical_turns_succeed_while_later_turn_is_running() {
    let temp = tempfile::tempdir().unwrap();
    let repo = setup_git_workspace(temp.path());
    let adapter = Arc::new(MockRewindAdapter::new("mock-rewind-live", true, true));
    let services = open_services(temp.path(), Arc::clone(&adapter));

    let source = services
        .runtime
        .create_thread(make_thread_input(repo.clone(), "mock-rewind-live"))
        .await
        .unwrap();

    let turn1 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 1",
        "v1\n",
        vec![],
    )
    .await;
    let turn2 = run_turn_with_edit(
        &services.runtime,
        &adapter,
        source.id,
        "turn 2",
        "v2\n",
        vec![],
    )
    .await;

    // Start turn 3 and hold it in Running state.
    let release_turn3 = adapter.hold_next_turn();
    let turn3 = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            source.id,
            turn3,
            TurnInput {
                prompt: "turn 3 running".into(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let snap = services.runtime.snapshot(source.id).await.unwrap();
        if snap
            .turns
            .iter()
            .any(|t| t.id == turn3 && t.status == TurnStatus::Running)
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // Rewinding to completed turn 1 and turn 2 must succeed while turn 3 is still running.
    let rewound_t1 = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn1,
            mode: RewindThreadMode::ConversationOnly,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: None,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();
    assert_eq!(rewound_t1.thread.forked_from_thread_id, Some(source.id));

    let rewound_t2 = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn2,
            mode: RewindThreadMode::ConversationOnly,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: None,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await
        .unwrap();
    assert_eq!(rewound_t2.source_turn_id, Some(turn1));

    // Rewinding the actively running turn 3 itself must still be rejected.
    let active_err = services
        .rewind_thread(RewindThreadRequest {
            source_thread_id: source.id,
            target_turn_id: turn3,
            mode: RewindThreadMode::ConversationOnly,
            target: ForkThreadTarget::CurrentRoot,
            checkpoint: None,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: None,
        })
        .await;
    assert!(active_err.is_err());

    let _ = release_turn3.send(());
    assert_eq!(
        wait_turn_terminal(&services.runtime, source.id, turn3).await,
        TurnStatus::Completed
    );
}
