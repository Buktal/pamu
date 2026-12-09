//! Integration acceptance tests for native subagent projection:
//! 8-state lifecycle (including `idle` wakeup/reuse), active-subagent connection keep-alive,
//! 128/129 FIFO detail pruning, 500/501 trace item eviction, child approval bubbling with
//! `SubagentOrigin`, individual cancellation, parent-turn cascade settlement, and crash reconciliation.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, MAX_ITEMS_PER_SUBAGENT, MAX_SUBAGENTS_PER_THREAD,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, ThreadChange, TurnStatus,
    },
    session_ops::CancelSubagentRequest,
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionRequest, ProviderAdapter, ProviderCommand,
    ProviderEvent, ProviderFuture, ProviderSession, SessionContext, SubagentItemDelta,
    SubagentItemKind, SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus, ToolCallStatus,
    ToolKind, TurnInput,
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
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                subagents: true,
                subagent_cancel: self.can_cancel,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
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
                                native_session: "native-sub-1".into(),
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
            provider: ProviderSettings::new(provider_id),
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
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
    }
}

#[tokio::test]
async fn subagent_eight_state_lifecycle_idle_reuse_bubbled_approval_and_cancel() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(SubagentMockAdapter::new("mock-sub", true));
    let runtime = AgentRuntime::open(
        &temp.path().join("db.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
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
                interaction: Interaction::Approval {
                    title: "Bash".into(),
                    detail: "git status".into(),
                    options: vec![
                        InteractionOption {
                            id: "allow".into(),
                            label: "Allow".into(),
                            description: None,
                        },
                        InteractionOption {
                            id: "deny".into(),
                            label: "Deny".into(),
                            description: None,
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

    // Wait until item delta persisted, then verify cancel_thread_subagent forwards ProviderCommand::CancelSubagent.
    let subagent_id = loop {
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if listed.subagents.len() == 1 && listed.subagents[0].item_count == 1 {
            assert_eq!(listed.subagents[0].status, SubagentStatus::Running);
            assert!(listed.subagents[0].ended_at.is_none());
            break listed.subagents[0].id;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };

    let detail = runtime
        .get_thread_subagent_detail(thread_id, subagent_id)
        .await
        .unwrap();
    assert_eq!(detail.items.len(), 1);
    assert_eq!(detail.items[0].text.as_deref(), Some("Part A Part B"));

    runtime
        .cancel_thread_subagent(CancelSubagentRequest {
            thread_id,
            subagent_id,
        })
        .await
        .unwrap();

    // Verify CancelSubagent command reached adapter.
    let mut saw_cancel = false;
    for _ in 0..50 {
        if adapter.recorded_commands.lock().unwrap().iter().any(|cmd| {
            matches!(cmd, ProviderCommand::CancelSubagent { native_subagent_id } if native_subagent_id == "sa-1")
        }) {
            saw_cancel = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        saw_cancel,
        "cancel_thread_subagent must dispatch ProviderCommand::CancelSubagent"
    );

    // Settle sa-1 completed; cancelling a completed subagent must fail with SubagentNotRunning.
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

    // Drain stream until turn completes and verify SubagentUpdated + SubagentItemUpdated arrived.
    let mut saw_item_event = false;
    let mut saw_completed_subagent = false;
    for _ in 0..200 {
        if let Ok(ev) = tokio::time::timeout(Duration::from_millis(50), sub.recv()).await {
            match ev.unwrap().change {
                ThreadChange::SubagentItemUpdated { .. } => saw_item_event = true,
                ThreadChange::SubagentUpdated { subagent, .. }
                    if subagent.status == SubagentStatus::Completed =>
                {
                    saw_completed_subagent = true;
                }
                ThreadChange::TurnState {
                    status: TurnStatus::Completed,
                    ..
                } => break,
                _ => {}
            }
        }
    }
    assert!(saw_item_event);
    assert!(saw_completed_subagent);

    let err = runtime
        .cancel_thread_subagent(CancelSubagentRequest {
            thread_id,
            subagent_id,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code(), CommandFailureCode::SubagentNotRunning);
}

#[tokio::test]
async fn active_subagent_protects_connection_from_idle_reclamation_and_cascades_on_turn_interrupt()
{
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    let adapter = Arc::new(SubagentMockAdapter::new("mock-keepalive", true));
    let runtime = AgentRuntime::open(
        &temp.path().join("db.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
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
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if listed
            .subagents
            .first()
            .is_some_and(|s| s.status == SubagentStatus::Running)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        runtime.reclaim_idle_connections(Duration::ZERO).await,
        0,
        "active subagent must block idle connection reclamation"
    );
    assert!(runtime.has_live_connection(thread_id).await);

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
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if listed
            .subagents
            .first()
            .is_some_and(|s| s.status == SubagentStatus::Completed)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(runtime.reclaim_idle_connections(Duration::ZERO).await, 1);
    assert!(!runtime.has_live_connection(thread_id).await);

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
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if listed
            .subagents
            .iter()
            .any(|s| s.native_subagent_id == "bg-2")
        {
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
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if let Some(bg2) = listed
            .subagents
            .iter()
            .find(|s| s.native_subagent_id == "bg-2")
            && bg2.status == SubagentStatus::Interrupted
        {
            assert!(!bg2.can_cancel);
            assert!(bg2.ended_at.is_some());
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("running subagent was not cascade-settled to interrupted on parent turn interrupt");
}

#[tokio::test]
async fn subagent_enforces_128_129_pruning_500_501_item_eviction_and_restart_reconciliation() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = temp.path().join("bounds.sqlite3");

    let adapter = Arc::new(SubagentMockAdapter::new("mock-bounds", false));
    let runtime =
        AgentRuntime::open(&db_path, [adapter.clone() as Arc<dyn ProviderAdapter>]).unwrap();
    let thread_id = create_test_thread(&runtime, workspace, "mock-bounds").await;

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(thread_id, turn_id, text_turn_input("stress bounds"))
        .await
        .unwrap();
    assert_eq!(adapter.wait_for_turn_id().await, turn_id);

    // 1. Create 129 completed subagents -> 128 unpruned, oldest 1 pruned, exact total_count = 129.
    for idx in 0..=MAX_SUBAGENTS_PER_THREAD {
        let id = format!("sa-{idx:03}");
        adapter
            .emit(ProviderEvent::SubagentLifecycle {
                turn_id,
                update: lifecycle(
                    &id,
                    "Worker",
                    SubagentStatus::Completed,
                    false,
                    Some("Done"),
                ),
            })
            .await;
    }
    // Emit one extra item on sa-128 (the newest) and test 500 vs 501 items!
    for item_idx in 0..=MAX_ITEMS_PER_SUBAGENT {
        adapter
            .emit(ProviderEvent::SubagentItemDelta {
                turn_id,
                delta: SubagentItemDelta {
                    native_subagent_id: format!("sa-{MAX_SUBAGENTS_PER_THREAD:03}"),
                    item_id: format!("step-{item_idx:04}"),
                    kind: SubagentItemKind::ToolCall,
                    title: Some(format!("Step {item_idx}")),
                    tool_name: Some("Read".into()),
                    tool_kind: Some(ToolKind::FileRead),
                    status: Some(ToolCallStatus::Completed),
                    text_delta: None,
                    input_preview: None,
                    output_delta: Some("ok".into()),
                    error: None,
                    completed: true,
                },
            })
            .await;
    }

    // Also spawn one active subagent left open across an unclean restart!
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

    // Wait until all events have been processed by the runtime.
    let newest_id = loop {
        let listed = runtime.list_thread_subagents(thread_id).await.unwrap();
        if listed.total_count == (MAX_SUBAGENTS_PER_THREAD as u32) + 2
            && listed
                .subagents
                .iter()
                .any(|s| s.native_subagent_id == "sa-crash")
        {
            let pruned_count = listed.subagents.iter().filter(|s| s.details_pruned).count();
            assert!(
                pruned_count >= 2,
                "excess terminated subagents above 128 must be pruned FIFO"
            );
            let newest = listed
                .subagents
                .iter()
                .find(|s| s.native_subagent_id == format!("sa-{MAX_SUBAGENTS_PER_THREAD:03}"))
                .unwrap();
            if newest.items_truncated && newest.item_count == MAX_ITEMS_PER_SUBAGENT as u32 {
                break newest.id;
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    };

    let detail = runtime
        .get_thread_subagent_detail(thread_id, newest_id)
        .await
        .unwrap();
    assert_eq!(detail.items.len(), MAX_ITEMS_PER_SUBAGENT);
    assert!(detail.subagent.items_truncated);
    assert_eq!(detail.items[0].item_id, "step-0001");

    // Drop runtime without clean turn finish and reopen SQLite -> crash reconciliation settles sa-crash -> Interrupted.
    drop(runtime);
    let reopened = AgentRuntime::open(
        &db_path,
        [Arc::new(SubagentMockAdapter::new("mock-bounds", false)) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let after_restart = reopened.list_thread_subagents(thread_id).await.unwrap();
    let crash_row = after_restart
        .subagents
        .iter()
        .find(|s| s.native_subagent_id == "sa-crash")
        .unwrap();
    assert_eq!(crash_row.status, SubagentStatus::Interrupted);
    assert!(!crash_row.can_cancel);
    assert!(crash_row.ended_at.is_some());
}
