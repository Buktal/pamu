//! Integration tests covering `AgentRuntime` thread lifecycle, streaming events,
//! interaction replies, interruption, restart recovery, and subscription backpressure.

use crate::common;
use crate::common::ProviderCapabilitiesTestExt;

use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    AgentRuntime, RuntimeError, SUBSCRIPTION_BUFFER_CAPACITY,
    model::{CreateThread, ThreadChange, Turn, TurnItem},
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAdapter,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, ToolCallStatus, ToolKind,
    TurnStatus,
};
use tokio::{
    sync::{broadcast, mpsc},
    time::timeout,
};
use uuid::Uuid;

use common::{new_thread, next_change};

struct ReplayAdapter(&'static str);

impl ProviderAdapter for ReplayAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.0,
            name: self.0,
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
        Box::pin(async { ProviderStatus::unavailable("replay") })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let provider = self.0;
        Box::pin(async move {
            let native_session_id = format!("{provider}-native");
            let resumed = context.native_session_id.is_some();
            if resumed && context.native_session_id.as_deref() != Some(&native_session_id) {
                return Err(pamu_provider_api::ProviderError::Protocol(
                    "Unexpected session binding".into(),
                ));
            }

            let (commands, mut input) = mpsc::channel(8);
            let (output, events) = mpsc::channel(8);
            tokio::spawn(async move {
                let mut pending = None;
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            output
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: native_session_id.clone(),
                                })
                                .await
                                .unwrap();
                            output
                                .send(ProviderEvent::TurnStarted { turn_id })
                                .await
                                .unwrap();
                            if prompt == "fail" {
                                output
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some("Fixture provider error".into()),
                                        failure: None,
                                    })
                                    .await
                                    .unwrap();
                                continue;
                            }
                            if prompt == "approve" {
                                let request = InteractionRequest {
                                    id: Uuid::new_v4(),
                                    turn_id,
                                    subagent_origin: None,
                                    generation_id: None,
                                    action_id: None,
                                    interaction: Interaction::Approval {
                                        title: "Write file".into(),
                                        detail: "fixture.txt".into(),
                                        command: None,
                                        url: None,
                                        redacted_field_count: 0,
                                        options: vec![InteractionOption {
                                            id: "native-allow-once".into(),
                                            label: "Allow once".into(),
                                            description: None,
                                            kind: None,
                                        }],
                                    },
                                };
                                pending = Some((turn_id, request.id));
                                output
                                    .send(ProviderEvent::InteractionOpened { request })
                                    .await
                                    .unwrap();
                                continue;
                            }
                            let state = if resumed { "resumed" } else { "new" };
                            complete_turn(&output, turn_id, format!("{provider}:{state}")).await;
                        }
                        ProviderCommand::Respond { request_id, reply } => {
                            let Some((turn_id, pending_id)) = pending.take() else {
                                break;
                            };
                            assert_eq!(request_id, pending_id);
                            let InteractionReply::Choose { option_id } = reply else {
                                panic!("Expected a choice reply");
                            };
                            complete_turn(&output, turn_id, option_id).await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            pending = None;
                            output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await
                                .unwrap();
                        }
                        ProviderCommand::Shutdown => break,
                        ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

async fn complete_turn(output: &mpsc::Sender<ProviderEvent>, turn_id: Uuid, text: String) {
    output
        .send(ProviderEvent::TextDelta { turn_id, text })
        .await
        .unwrap();
    output
        .send(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
            failure: None,
        })
        .await
        .unwrap();
}

fn runtime_at(path: &Path) -> AgentRuntime {
    let first: Arc<dyn ProviderAdapter> = Arc::new(ReplayAdapter("first"));
    let second: Arc<dyn ProviderAdapter> = Arc::new(ReplayAdapter("second"));
    pamu_agent_runtime::RuntimeBuilder::new(path, [first, second])
        .build()
        .unwrap()
}

async fn send_complete(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: &str,
    limit: Duration,
) -> Turn {
    let mut subscription = runtime.subscribe(thread_id).await.unwrap();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .unwrap();
    next_change(
        &mut subscription,
        limit,
        |event| matches!(event, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;
    runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|turn| turn.id == turn_id)
        .unwrap()
}

#[tokio::test]
async fn routes_two_adapters_and_restores_the_binding_on_restart() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let runtime = runtime_at(&database);
    assert_eq!(runtime.providers().len(), 2);
    let first = new_thread(&runtime, folder.path(), "first").await;
    let second = new_thread(&runtime, folder.path(), "second").await;
    let limit = Duration::from_secs(3);
    let turn_id = Uuid::new_v4();
    let initial = send_complete(&runtime, first, turn_id, "hello", limit).await;
    assert_eq!(initial.status, TurnStatus::Completed);
    assert_eq!(initial.response, "first:new");
    let other = send_complete(&runtime, second, Uuid::new_v4(), "other", limit).await;
    assert_eq!(other.response, "second:new");
    runtime.send(first, turn_id, "hello".into()).await.unwrap();
    assert_eq!(runtime.snapshot(first).await.unwrap().turns.len(), 1);
    runtime.shutdown().await;
    drop(runtime);

    let reopened = runtime_at(&database);
    let restored = send_complete(&reopened, first, Uuid::new_v4(), "continue", limit).await;
    assert_eq!(restored.response, "first:resumed");
    assert_eq!(reopened.snapshot(first).await.unwrap().turns.len(), 2);
    reopened.shutdown().await;
}

// Verifies that the provider's reason and its incident identifier survive persistence.
#[tokio::test]
async fn provider_failure_carries_an_error_identifier() {
    let folder = tempfile::tempdir().unwrap();
    let runtime = runtime_at(&folder.path().join("runtime.sqlite3"));
    let thread = new_thread(&runtime, folder.path(), "first").await;
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    runtime
        .send(thread, Uuid::new_v4(), "fail".into())
        .await
        .unwrap();
    next_change(&mut subscription, Duration::from_secs(3), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                status: TurnStatus::Failed,
                ..
            }
        )
    })
    .await;
    let snapshot = runtime.snapshot(thread).await.unwrap();
    let error = snapshot.turns[0].error.as_deref().unwrap();
    let id = error
        .strip_prefix("Fixture provider error\n错误编号：")
        .unwrap();
    assert!(Uuid::parse_str(id).is_ok());
    runtime.shutdown().await;
}

#[tokio::test]
async fn approval_replies_validate_options_and_cancel_releases_the_request() {
    let folder = tempfile::tempdir().unwrap();
    let runtime = runtime_at(&folder.path().join("runtime.sqlite3"));
    let thread = new_thread(&runtime, folder.path(), "first").await;
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(3);
    let turn = Uuid::new_v4();
    runtime.send(thread, turn, "approve".into()).await.unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    assert_eq!(request.turn_id, turn);
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Answer {
                    answers: BTreeMap::new()
                }
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::InvalidReply
        ))
    ));
    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Choose {
                option_id: "native-allow-once".into(),
            },
        )
        .await
        .unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0].response,
        "native-allow-once"
    );

    let second = Uuid::new_v4();
    runtime
        .send(thread, second, "approve".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    runtime.interrupt(thread, second).await.unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;
    assert!(runtime.snapshot(thread).await.unwrap().requests.is_empty());
    assert!(matches!(
        runtime
            .respond(thread, request.id, InteractionReply::Dismiss)
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));
    runtime.shutdown().await;
}

/// Verifies Git and plain workspaces deduplicate, bind threads/sessions, detect missing directories, and relocate cleanly.
#[tokio::test]
async fn workspace_registration_deduplication_and_relocation() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("agent.sqlite3");
    let git_repo = dir.path().join("GitProject");
    let plain_dir = dir.path().join("PlainNotes");
    let moved_plain_dir = dir.path().join("PlainNotesMoved");
    std::fs::create_dir_all(git_repo.join(".git")).unwrap();
    std::fs::create_dir_all(git_repo.join("nested")).unwrap();
    std::fs::write(git_repo.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::create_dir_all(&plain_dir).unwrap();

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [Arc::new(ReplayAdapter("codex")) as _])
            .build()
            .unwrap();

    let ws_git = runtime.register_workspace(git_repo.clone()).await.unwrap();
    assert!(ws_git.available);
    assert!(ws_git.is_git_repo);
    assert_eq!(ws_git.git_branch.as_deref(), Some("main"));

    // Registering the same physical directory via a relative `..` path must not duplicate it.
    let ws_git_dup = runtime
        .register_workspace(git_repo.join("nested").join(".."))
        .await
        .unwrap();
    assert_eq!(ws_git.id, ws_git_dup.id);
    assert_eq!(runtime.workspaces().await.unwrap().len(), 1);

    let git_thread = runtime
        .create_thread(CreateThread {
            workspace: git_repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "codex".into(),
                executable_path: Some(dir.path().join("custom-codex")),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    assert_eq!(git_thread.workspace_id, Some(ws_git.id));
    assert_eq!(
        git_thread.provider.executable_path.as_deref(),
        Some(dir.path().join("custom-codex").as_path())
    );

    let plain_thread = runtime
        .create_thread(CreateThread {
            workspace: plain_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("codex"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let plain_ws_id = plain_thread.workspace_id.unwrap();
    assert_ne!(plain_ws_id, ws_git.id);

    // Move the plain directory away and verify live inspection flags it as unavailable.
    std::fs::rename(&plain_dir, &moved_plain_dir).unwrap();
    let listed = runtime.workspaces().await.unwrap();
    let missing = listed.iter().find(|ws| ws.id == plain_ws_id).unwrap();
    assert!(!missing.available);
    assert!(!missing.is_git_repo);
    assert_eq!(missing.git_branch, None);

    // Relocate the moved workspace and verify both workspace and bound thread point to the new canonical path.
    let relocated = runtime
        .relocate_workspace(plain_ws_id, moved_plain_dir.clone())
        .await
        .unwrap();
    assert!(relocated.available);
    assert_eq!(relocated.id, plain_ws_id);
    assert_eq!(relocated.name, "PlainNotesMoved");
    let reloaded_thread = runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .find(|thread| thread.id == plain_thread.id)
        .unwrap();
    assert_eq!(reloaded_thread.workspace, relocated.path);
    assert_eq!(reloaded_thread.workspace_id, Some(plain_ws_id));
    runtime.shutdown().await;
}

/// Adapter that emits a configurable number of text deltas per turn for buffer-boundary testing.
struct BurstDeltaAdapter;

impl ProviderAdapter for BurstDeltaAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "burst",
            name: "Burst",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = false;
                caps.approval = false;
                caps.question = false;
                caps.resume = false;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async { ProviderStatus::unavailable("burst") })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        Box::pin(async {
            let (commands, mut input) = mpsc::channel(8);
            let (output, events) = mpsc::channel(1024);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let count: usize = prompt.parse().unwrap_or(1);
                            output
                                .send(ProviderEvent::TurnStarted { turn_id })
                                .await
                                .unwrap();
                            // Emit boundary tool-call updates so each step produces one discrete ThreadEvent
                            // to verify the exact broadcast channel capacity (512 vs 513 lag).
                            output
                                .send(ProviderEvent::ToolCallStarted {
                                    turn_id,
                                    call_id: "burst-call".into(),
                                    kind: ToolKind::Other,
                                    tool_name: "Burst".into(),
                                    title: "step-0".into(),
                                    command: None,
                                    input: None,
                                })
                                .await
                                .unwrap();
                            for index in 1..count.saturating_sub(1) {
                                output
                                    .send(ProviderEvent::ToolCallUpdated {
                                        turn_id,
                                        call_id: "burst-call".into(),
                                        kind: None,
                                        title: Some(format!("step-{index}")),
                                        command: None,
                                        input: None,
                                        status: None,
                                    })
                                    .await
                                    .unwrap();
                            }
                            output
                                .send(ProviderEvent::ToolCallCompleted {
                                    turn_id,
                                    call_id: "burst-call".into(),
                                    status: ToolCallStatus::Completed,
                                    output: None,
                                    result: Some(format!("steps:{count}")),
                                    exit_code: None,
                                    error: None,
                                })
                                .await
                                .unwrap();
                            output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await
                                .unwrap();
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Polls a thread snapshot until its first turn reaches `TurnStatus::Completed`.
async fn wait_for_first_turn_completed(runtime: &AgentRuntime, thread_id: Uuid) {
    timeout(Duration::from_secs(15), async {
        loop {
            let snap = runtime.snapshot(thread_id).await.unwrap();
            if snap
                .turns
                .first()
                .is_some_and(|turn| turn.status == TurnStatus::Completed)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

/// Verifies exact 512-event delivery succeeds without lag while 513 queued events trigger lag and snapshot recovery.
#[tokio::test]
async fn subscription_buffer_exact_512_and_513_lag_snapshot_recovery() {
    let folder = tempfile::tempdir().unwrap();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        folder.path().join("burst.sqlite3"),
        [Arc::new(BurstDeltaAdapter) as _],
    )
    .build()
    .unwrap();

    // Exact boundary: 1 TurnAdded + 1 TurnStarted + (512 - 3) TextDelta + 1 TurnFinished = 512 events.
    let exact_thread = new_thread(&runtime, folder.path(), "burst").await;
    let mut exact_sub = runtime.subscribe(exact_thread).await.unwrap();
    let exact_deltas = SUBSCRIPTION_BUFFER_CAPACITY - 3;
    let exact_turn = Uuid::new_v4();
    runtime
        .send(exact_thread, exact_turn, exact_deltas.to_string())
        .await
        .unwrap();

    // Wait until the turn reaches terminal status in SQLite before draining the broadcast buffer.
    wait_for_first_turn_completed(&runtime, exact_thread).await;

    let mut expected_seq = exact_sub.snapshot.seq;
    for _ in 0..SUBSCRIPTION_BUFFER_CAPACITY {
        let event = exact_sub.events.recv().await.unwrap();
        expected_seq += 1;
        assert_eq!(event.seq, expected_seq);
    }
    assert_eq!(expected_seq, SUBSCRIPTION_BUFFER_CAPACITY as i64);

    // Overflow boundary: 513 events queued without reading must report Lagged(1) and recover cleanly via re-subscribe snapshot.
    let overflow_thread = new_thread(&runtime, folder.path(), "burst").await;
    let mut overflow_sub = runtime.subscribe(overflow_thread).await.unwrap();
    let overflow_deltas = SUBSCRIPTION_BUFFER_CAPACITY - 2;
    let overflow_turn = Uuid::new_v4();
    runtime
        .send(overflow_thread, overflow_turn, overflow_deltas.to_string())
        .await
        .unwrap();

    wait_for_first_turn_completed(&runtime, overflow_thread).await;

    let lag = overflow_sub.events.recv().await.unwrap_err();
    assert_eq!(lag, broadcast::error::RecvError::Lagged(1));

    let recovered = runtime.subscribe(overflow_thread).await.unwrap();
    assert_eq!(
        recovered.snapshot.seq,
        (SUBSCRIPTION_BUFFER_CAPACITY + 1) as i64
    );
    assert_eq!(recovered.snapshot.turns.len(), 1);
    assert_eq!(recovered.snapshot.turns[0].status, TurnStatus::Completed);
    assert!(matches!(
        recovered.snapshot.turns[0].items.first(),
        Some(TurnItem::ToolCall { result: Some(res), .. }) if res == &format!("steps:{overflow_deltas}")
    ));
    runtime.shutdown().await;
}

/// Verifies repeated turn_id is idempotent, mismatched prompt conflicts, and concurrent sends reject cleanly.
#[tokio::test]
async fn idempotent_send_and_conflict_guards() {
    let folder = tempfile::tempdir().unwrap();
    let runtime = runtime_at(&folder.path().join("idem.sqlite3"));
    let thread = new_thread(&runtime, folder.path(), "first").await;
    let turn_id = Uuid::new_v4();

    // Submit an approval turn so it stays in flight while we probe idempotency and concurrency.
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    runtime
        .send(thread, turn_id, "approve".into())
        .await
        .unwrap();
    next_change(&mut subscription, Duration::from_secs(3), |change| {
        matches!(change, ThreadChange::InteractionOpened { .. })
    })
    .await;

    // Duplicate send with identical turn_id and prompt must succeed without starting a second turn.
    runtime
        .send(thread, turn_id, "approve".into())
        .await
        .unwrap();
    // Reusing turn_id with a different prompt must fail with CommandConflict.
    assert!(matches!(
        runtime.send(thread, turn_id, "different".into()).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::CommandConflict
        ))
    ));
    // Submitting a brand-new turn_id while one is active must fail with TurnInProgress.
    assert!(matches!(
        runtime.send(thread, Uuid::new_v4(), "second".into()).await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::TurnInProgress
        ))
    ));
    assert_eq!(runtime.snapshot(thread).await.unwrap().turns.len(), 1);
    runtime.shutdown().await;
}
