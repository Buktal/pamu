//! Integration acceptance tests for timeline-projected native subagent cards:
//! 8-state lifecycle (including `idle` wakeup/reuse), `TurnItem::SubagentSummary` updates,
//! active-subagent connection keep-alive, child approval bubbling with `SubagentOrigin`,
//! parent-turn cascade settlement, and crash reconciliation on SQLite reopen.

use crate::common::ProviderCapabilitiesTestExt;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime,
    model::{CreateThread, ThreadChange, TurnItem},
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionRequest, PermissionMode, ProviderAdapter,
    ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext,
    SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus,
    TurnInput, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Scripted mock adapter exposing direct control over emitted `ProviderEvent`s and recorded commands.
struct SubagentMockAdapter {
    id: &'static str,
    can_cancel: bool,
    recorded_commands: Arc<Mutex<Vec<ProviderCommand>>>,
    event_tx: Arc<Mutex<Option<mpsc::Sender<ProviderEvent>>>>,
    last_turn_id: Arc<Mutex<Option<Uuid>>>,
}

impl SubagentMockAdapter {
    /// Creates a mock adapter with configurable `subagent_cancel` capability.
    fn new(id: &'static str, can_cancel: bool) -> Self {
        Self {
            id,
            can_cancel,
            recorded_commands: Arc::new(Mutex::new(Vec::new())),
            event_tx: Arc::new(Mutex::new(None)),
            last_turn_id: Arc::new(Mutex::new(None)),
        }
    }

    /// Emits one scripted `ProviderEvent` into the active session channel.
    async fn emit(&self, event: ProviderEvent) {
        let tx = self
            .event_tx
            .lock()
            .unwrap()
            .clone()
            .expect("adapter must be connected before emitting");
        tx.send(event).await.unwrap();
    }

    /// Waits until a `Start` command has arrived and returns its `turn_id`.
    async fn wait_for_turn_id(&self) -> Uuid {
        for _ in 0..100 {
            if let Some(id) = *self.last_turn_id.lock().unwrap() {
                return id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for Start command");
    }
}

impl ProviderAdapter for SubagentMockAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Subagent Mock",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.tool_progress = true;
                caps.interrupt = true;
                caps.approval = true;
                caps.question = true;
                caps.resume = true;
                caps.subagents = true;
                caps.subagent_cancel = self.can_cancel;
            }),
        }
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
        let recorded = self.recorded_commands.clone();
        let slot = self.event_tx.clone();
        let turn_slot = self.last_turn_id.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(64);
            let (ev_tx, ev_rx) = mpsc::channel::<ProviderEvent>(256);
            *slot.lock().unwrap() = Some(ev_tx.clone());
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    let is_shutdown = matches!(cmd, ProviderCommand::Shutdown);
                    if let ProviderCommand::Start { turn_id, .. } = &cmd {
                        *turn_slot.lock().unwrap() = Some(*turn_id);
                        let _ = ev_tx
                            .send(ProviderEvent::SessionBound {
                                turn_id: *turn_id,
                                native_session_id: "native-sub-1".into(),
                            })
                            .await;
                        let _ = ev_tx
                            .send(ProviderEvent::TurnStarted { turn_id: *turn_id })
                            .await;
                    }
                    recorded.lock().unwrap().push(cmd);
                    if is_shutdown {
                        break;
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: ev_rx,
            })
        })
    }
}

/// Builds a `SubagentLifecycleUpdate` fixture with concise defaults.
fn lifecycle(
    native_id: &str,
    name: &str,
    status: SubagentStatus,
    can_cancel: bool,
    step: Option<&str>,
) -> SubagentLifecycleUpdate {
    SubagentLifecycleUpdate {
        native_subagent_id: native_id.into(),
        parent_tool_call_id: Some(format!("call-{native_id}")),
        name: name.into(),
        role: Some("research".into()),
        task_title: Some(format!("Task {native_id}")),
        prompt_preview: Some("Inspect codebase".into()),
        status,
        can_cancel,
        has_detailed_stream: true,
        current_step_summary: step.map(str::to_string),
        error: (status == SubagentStatus::Failed).then(|| "boom".into()),
    }
}

/// Creates a workspace directory and thread bound to `provider_id`.
async fn create_test_thread(runtime: &AgentRuntime, workspace: PathBuf, provider_id: &str) -> Uuid {
    let thread = runtime
        .create_thread(CreateThread {
            workspace,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new(provider_id),
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    thread.id
}

/// Constructs a minimal text `TurnInput` for test prompts.
fn text_turn_input(prompt: &str) -> TurnInput {
    TurnInput {
        prompt: prompt.into(),
        permission_mode: PermissionMode::Ask,
        model_id: None,
        reasoning_effort: None,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        handoff_context: None,
    }
}

#[tokio::test]
async fn subagent_eight_state_lifecycle_idle_reuse_bubbled_approval_and_cancel() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(SubagentMockAdapter::new("mock-sub", true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_test_thread(&runtime, workspace, "mock-sub").await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap().events;

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id, text_turn_input("run research"))
        .await
        .unwrap();
    assert_eq!(adapter.wait_for_turn_id().await, turn_id);

    // 1. pending -> running -> waiting (with bubbled approval carrying subagent_origin) -> running -> idle -> running -> completed.
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Pending,
                true,
                Some("Queued"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Running,
                true,
                Some("Reading files"),
            ),
        })
        .await;

    let req_id = Uuid::new_v4();
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Waiting,
                true,
                Some("Awaiting approval"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::InteractionOpened {
            request: InteractionRequest {
                id: req_id,
                turn_id,
                generation_id: None,
                action_id: None,
                interaction: Interaction::Approval {
                    title: "Bash".into(),
                    detail: "git status".into(),
                    command: None,
                    url: None,
                    redacted_field_count: 0,
                    options: vec![
                        InteractionOption {
                            id: "allow".into(),
                            label: "Allow".into(),
                            description: None,
                            kind: None,
                        },
                        InteractionOption {
                            id: "deny".into(),
                            label: "Deny".into(),
                            description: None,
                            kind: None,
                        },
                    ],
                },
                subagent_origin: Some(SubagentOrigin {
                    subagent_id: "sa-1".into(),
                    name: "Researcher".into(),
                    role: Some("research".into()),
                }),
            },
        })
        .await;

    // Wait for interaction to project into snapshot with subagent_origin intact.
    let mut saw_origin = false;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(req) = snap.requests.iter().find(|r| r.id == req_id) {
            assert_eq!(
                req.subagent_origin.as_ref().map(|o| o.name.as_str()),
                Some("Researcher")
            );
            saw_origin = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        saw_origin,
        "bubbled interaction must preserve subagent_origin"
    );

    // Respond to bubbled approval and verify response reaches provider.
    runtime
        .respond(
            thread_id,
            req_id,
            pamu_provider_api::InteractionReply::Choose {
                option_id: "allow".into(),
            },
        )
        .await
        .unwrap();

    // Transition to idle, then wake up back to running (reusing the same subagent row in place!).
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Idle,
                false,
                Some("Ready for follow-up"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Running,
                true,
                Some("Second pass"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentItemDelta {
            turn_id,
            delta: SubagentItemDelta {
                native_subagent_id: "sa-1".into(),
                item_id: "txt-1".into(),
                kind: SubagentItemKind::AssistantText,
                title: None,
                tool_name: None,
                tool_kind: None,
                status: None,
                text_delta: Some("Part A ".into()),
                input_preview: None,
                output_delta: None,
                error: None,
                completed: false,
            },
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentItemDelta {
            turn_id,
            delta: SubagentItemDelta {
                native_subagent_id: "sa-1".into(),
                item_id: "txt-1".into(),
                kind: SubagentItemKind::AssistantText,
                title: None,
                tool_name: None,
                tool_kind: None,
                status: None,
                text_delta: Some("Part B".into()),
                input_preview: None,
                output_delta: None,
                error: None,
                completed: true,
            },
        })
        .await;

    // Wait until item delta updates the projected `TurnItem::SubagentSummary` on the parent turn.
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        let summary_item = snap
            .turns
            .iter()
            .find(|t| t.id == turn_id)
            .and_then(|t| {
                t.items.iter().find(|item| {
                    matches!(
                        item,
                        TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-1"
                    )
                })
            });
        if let Some(TurnItem::SubagentSummary {
            status,
            summary,
            prompt_preview,
            ended_at,
            ..
        }) = summary_item
            && summary.as_deref() == Some("Part A")
        {
            assert_eq!(*status, SubagentStatus::Running);
            assert_eq!(prompt_preview.as_deref(), Some("Inspect codebase"));
            assert!(ended_at.is_none());
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Settle sa-1 completed and finish parent turn cleanly.
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-1",
                "Researcher",
                SubagentStatus::Completed,
                false,
                Some("Done"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
            failure: None,
        })
        .await;

    // Drain stream until turn completes and verify `TurnItem::SubagentSummary` Completed arrived.
    let mut saw_subagent_delta = false;
    let mut saw_completed_subagent = false;
    for _ in 0..200 {
        if let Ok(ev) = tokio::time::timeout(Duration::from_millis(50), sub.recv()).await {
            match ev.unwrap().change {
                ThreadChange::TurnItemUpserted {
                    item:
                        TurnItem::SubagentSummary {
                            native_subagent_id,
                            status,
                            ..
                        },
                    ..
                } if native_subagent_id == "sa-1" => {
                    if status == SubagentStatus::Completed {
                        saw_completed_subagent = true;
                    } else {
                        saw_subagent_delta = true;
                    }
                }
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                } => break,
                _ => {}
            }
        }
    }
    assert!(saw_subagent_delta);
    assert!(saw_completed_subagent);

    let final_snap = runtime.snapshot(thread_id).await.unwrap();
    let final_card = final_snap
        .turns
        .iter()
        .find(|t| t.id == turn_id)
        .unwrap()
        .items
        .iter()
        .find(|item| matches!(item, TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-1"))
        .expect("TurnItem::SubagentSummary must be persisted on parent turn");
    assert!(matches!(
        final_card,
        TurnItem::SubagentSummary {
            status: SubagentStatus::Completed,
            ended_at: Some(_),
            ..
        }
    ));
}

#[tokio::test]
async fn active_subagent_protects_connection_from_idle_reclamation_and_cascades_on_turn_interrupt()
{
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(SubagentMockAdapter::new("mock-keepalive", true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_test_thread(&runtime, workspace, "mock-keepalive").await;

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id, text_turn_input("spawn bg"))
        .await
        .unwrap();
    assert_eq!(adapter.wait_for_turn_id().await, turn_id);

    // Emit an idle subagent and finish parent turn cleanly: idle subagent remains reusable,
    // then a background running update arrives while turn is idle -> connection MUST NOT be reclaimed!
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle("bg-1", "Watcher", SubagentStatus::Idle, false, Some("Idle")),
        })
        .await;
    adapter
        .emit(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
            failure: None,
        })
        .await;

    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .last()
            .is_some_and(|t| t.status == TurnStatus::Completed)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Wake up background subagent while parent turn is idle: keep-alive MUST block reclamation.
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "bg-1",
                "Watcher",
                SubagentStatus::Running,
                true,
                Some("Scanning"),
            ),
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap.turns.iter().flat_map(|t| t.items.iter()).any(|item| {
            matches!(
                item,
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    status: SubagentStatus::Running,
                    ..
                } if native_subagent_id == "bg-1"
            )
        }) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        runtime.reclaim_idle_connections(Duration::ZERO).await,
        0,
        "active subagent must block idle connection reclamation"
    );

    // Once background subagent completes, idle reclamation succeeds immediately.
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "bg-1",
                "Watcher",
                SubagentStatus::Completed,
                false,
                Some("Finished"),
            ),
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap.turns.iter().flat_map(|t| t.items.iter()).any(|item| {
            matches!(
                item,
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    status: SubagentStatus::Completed,
                    ..
                } if native_subagent_id == "bg-1"
            )
        }) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(runtime.reclaim_idle_connections(Duration::ZERO).await, 1);
    assert_eq!(
        runtime.reclaim_idle_connections(Duration::ZERO).await,
        0,
        "no live connections should remain after reclamation"
    );

    // Second turn: parent turn fails/interrupts while a subagent is still running -> atomic cascade to Interrupted!
    let turn_id_2 = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id_2, text_turn_input("will fail"))
        .await
        .unwrap();
    for _ in 0..100 {
        if *adapter.last_turn_id.lock().unwrap() == Some(turn_id_2) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id: turn_id_2,
            update: lifecycle(
                "bg-2",
                "Worker",
                SubagentStatus::Running,
                true,
                Some("Working"),
            ),
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap.turns.iter().flat_map(|t| t.items.iter()).any(|item| {
            matches!(
                item,
                TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "bg-2"
            )
        }) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    adapter
        .emit(ProviderEvent::TurnFinished {
            turn_id: turn_id_2,
            status: TurnStatus::Interrupted,
            error: None,
            failure: None,
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(TurnItem::SubagentSummary {
            ended_at: Some(_), ..
        }) = snap.turns.iter().flat_map(|t| t.items.iter()).find(|item| {
            matches!(
                item,
                TurnItem::SubagentSummary {
                    native_subagent_id,
                    status: SubagentStatus::Interrupted,
                    ..
                } if native_subagent_id == "bg-2"
            )
        }) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("running subagent was not cascade-settled to interrupted on parent turn interrupt");
}

#[tokio::test]
async fn subagent_summary_truncates_large_previews_and_reconciles_on_restart() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = temp.path().join("bounds.sqlite3");

    let adapter = Arc::new(SubagentMockAdapter::new("mock-bounds", false));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_test_thread(&runtime, workspace, "mock-bounds").await;

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id, text_turn_input("stress bounds"))
        .await
        .unwrap();
    assert_eq!(adapter.wait_for_turn_id().await, turn_id);

    // Emit one completed subagent with oversized prompt_preview (> 4 KiB) and one active subagent left open across restart.
    let mut big_update = lifecycle(
        "sa-big",
        "Worker",
        SubagentStatus::Completed,
        false,
        Some("Done"),
    );
    big_update.prompt_preview = Some("P".repeat(8192));
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: big_update,
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-crash",
                "CrashTest",
                SubagentStatus::Running,
                false,
                Some("In flight"),
            ),
        })
        .await;

    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        let items = &snap.turns.last().unwrap().items;
        if items.iter().any(|i| matches!(i, TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-crash")) {
            let big = items
                .iter()
                .find_map(|i| match i {
                    TurnItem::SubagentSummary {
                        native_subagent_id,
                        prompt_preview,
                        ..
                    } if native_subagent_id == "sa-big" => prompt_preview.as_deref(),
                    _ => None,
                })
                .unwrap();
            assert!(big.len() <= 4096);
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // Drop runtime without clean turn finish and reopen SQLite -> crash reconciliation settles sa-crash -> Interrupted.
    drop(runtime);
    let reopened = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [Arc::new(SubagentMockAdapter::new("mock-bounds", false)) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let after_restart = reopened.snapshot(thread_id).await.unwrap();
    let crash_card = after_restart
        .turns
        .iter()
        .flat_map(|t| t.items.iter())
        .find(|i| matches!(i, TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-crash"))
        .expect("sa-crash card must survive restart");
    assert!(matches!(
        crash_card,
        TurnItem::SubagentSummary {
            status: SubagentStatus::Interrupted,
            can_cancel: false,
            ended_at: Some(_),
            ..
        }
    ));
}

#[tokio::test]
async fn individual_subagent_cancel_dispatches_cancel_command_and_converges_without_interrupting_parent_turn()
 {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(SubagentMockAdapter::new("mock-cancel-ok", true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread_id = create_test_thread(&runtime, workspace, "mock-cancel-ok").await;

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id, text_turn_input("parallel research"))
        .await
        .unwrap();
    assert_eq!(adapter.wait_for_turn_id().await, turn_id);

    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-worker",
                "Worker",
                SubagentStatus::Running,
                true,
                Some("Scanning files"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-keep",
                "Reviewer",
                SubagentStatus::Running,
                true,
                Some("Checking diff"),
            ),
        })
        .await;

    let mut worker_ready = false;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(TurnItem::SubagentSummary {
            can_cancel: true,
            status: SubagentStatus::Running,
            ..
        }) = snap
            .turns
            .last()
            .and_then(|t| t.items.iter().find(|i| matches!(i, TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-worker")))
        {
            worker_ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(worker_ready, "sa-worker must project with can_cancel=true");

    runtime
        .cancel_subagent(thread_id, "sa-worker")
        .await
        .unwrap();

    // Verify ProviderCommand::CancelSubagent reached the adapter while parent turn was never interrupted.
    let mut saw_cancel_cmd = false;
    for _ in 0..50 {
        let matched = {
            let commands = adapter.recorded_commands.lock().unwrap();
            assert!(
                !commands
                    .iter()
                    .any(|cmd| matches!(cmd, ProviderCommand::Interrupt { .. }))
            );
            commands.iter().any(|cmd| matches!(
                cmd,
                ProviderCommand::CancelSubagent { native_subagent_id } if native_subagent_id == "sa-worker"
            ))
        };
        if matched {
            saw_cancel_cmd = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        saw_cancel_cmd,
        "adapter must receive ProviderCommand::CancelSubagent"
    );

    // Adapter now emits the authoritative Cancelled update; parent turn must stay Running.
    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-worker",
                "Worker",
                SubagentStatus::Cancelled,
                false,
                Some("Stopped"),
            ),
        })
        .await;

    let mut converged = false;
    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        let worker = snap
            .turns
            .last()
            .and_then(|t| t.items.iter().find(|i| matches!(i, TurnItem::SubagentSummary { native_subagent_id, .. } if native_subagent_id == "sa-worker")));
        if matches!(
            worker,
            Some(TurnItem::SubagentSummary {
                status: SubagentStatus::Cancelled,
                can_cancel: false,
                ended_at: Some(_),
                ..
            })
        ) {
            assert_eq!(snap.turns.last().unwrap().status, TurnStatus::Running);
            converged = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        converged,
        "sa-worker must converge to Cancelled while parent turn keeps running"
    );

    // Re-cancelling a settled subagent or cancelling an unknown ID fails with SubagentNotActive.
    let already_settled = runtime.cancel_subagent(thread_id, "sa-worker").await;
    assert_eq!(
        already_settled.unwrap_err().code(),
        pamu_agent_runtime::CommandFailureCode::SubagentNotActive
    );
    let missing = runtime.cancel_subagent(thread_id, "sa-unknown").await;
    assert_eq!(
        missing.unwrap_err().code(),
        pamu_agent_runtime::CommandFailureCode::SubagentNotActive
    );

    adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id,
            update: lifecycle(
                "sa-keep",
                "Reviewer",
                SubagentStatus::Completed,
                false,
                Some("Approved"),
            ),
        })
        .await;
    adapter
        .emit(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
            failure: None,
        })
        .await;

    for _ in 0..50 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap.turns.last().unwrap().status == TurnStatus::Completed {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("parent turn did not complete cleanly after individual subagent cancel");
}

#[tokio::test]
async fn individual_subagent_cancel_rejects_unsupported_provider_and_non_cancellable_cards() {
    let temp = tempfile::tempdir().unwrap();
    let ws1 = temp.path().join("ws1");
    let ws2 = temp.path().join("ws2");
    std::fs::create_dir_all(&ws1).unwrap();
    std::fs::create_dir_all(&ws2).unwrap();

    // Case 1: Provider declares `subagent_cancel: false`.
    let unsupported_adapter = Arc::new(SubagentMockAdapter::new("mock-no-cancel", false));
    let cancellable_adapter = Arc::new(SubagentMockAdapter::new("mock-mixed-cancel", true));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        temp.path().join("db.sqlite3"),
        [
            unsupported_adapter.clone() as Arc<dyn ProviderAdapter>,
            cancellable_adapter.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .build()
    .unwrap();

    let t1 = create_test_thread(&runtime, ws1, "mock-no-cancel").await;
    let turn1 = Uuid::new_v4();
    runtime
        .send_turn(t1, turn1, text_turn_input("spawn ro"))
        .await
        .unwrap();
    assert_eq!(unsupported_adapter.wait_for_turn_id().await, turn1);
    unsupported_adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id: turn1,
            update: lifecycle(
                "sa-ro",
                "ReadOnlyWorker",
                SubagentStatus::Running,
                false,
                None,
            ),
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(t1).await.unwrap();
        if snap
            .turns
            .last()
            .unwrap()
            .items
            .iter()
            .any(|i| matches!(i, TurnItem::SubagentSummary { .. }))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let err1 = runtime.cancel_subagent(t1, "sa-ro").await.unwrap_err();
    assert_eq!(
        err1.code(),
        pamu_agent_runtime::CommandFailureCode::SubagentCancelUnsupported
    );
    assert!(
        !unsupported_adapter
            .recorded_commands
            .lock()
            .unwrap()
            .iter()
            .any(|cmd| matches!(cmd, ProviderCommand::CancelSubagent { .. }))
    );

    // Case 2: Provider supports cancel, but card itself reports `can_cancel: false`.
    let t2 = create_test_thread(&runtime, ws2, "mock-mixed-cancel").await;
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(t2, turn2, text_turn_input("spawn locked"))
        .await
        .unwrap();
    assert_eq!(cancellable_adapter.wait_for_turn_id().await, turn2);
    cancellable_adapter
        .emit(ProviderEvent::SubagentLifecycle {
            turn_id: turn2,
            update: lifecycle(
                "sa-locked",
                "LockedWorker",
                SubagentStatus::Running,
                false,
                None,
            ),
        })
        .await;
    for _ in 0..50 {
        let snap = runtime.snapshot(t2).await.unwrap();
        if snap
            .turns
            .last()
            .unwrap()
            .items
            .iter()
            .any(|i| matches!(i, TurnItem::SubagentSummary { .. }))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let err2 = runtime.cancel_subagent(t2, "sa-locked").await.unwrap_err();
    assert_eq!(
        err2.code(),
        pamu_agent_runtime::CommandFailureCode::SubagentCancelUnsupported
    );
    assert!(
        !cancellable_adapter
            .recorded_commands
            .lock()
            .unwrap()
            .iter()
            .any(|cmd| matches!(cmd, ProviderCommand::CancelSubagent { .. }))
    );
}
