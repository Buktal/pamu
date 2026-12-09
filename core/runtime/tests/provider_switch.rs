//! Integration acceptance tests for same-thread provider switching and deterministic
//! context handoff:
//! - Same `continuation_identity` zero-handoff resume;
//! - Cross-provider `FullSummary` inline handoff + ping-pong `DeltaSinceLastSeen` in-place reuse;
//! - Codex two-phase `NativeInject` (`pending -> injected`), explicit downgrade (`inline`), and
//!   uncertain disconnect (`failed` with zero duplicate re-injection);
//! - `FreshStart`, `deferInline` compaction interlock, deleted-instance zombie rescue, and
//!   active turn / active subagent confirmation guards;
//! - Deterministic 16k-token / 64 KiB budget clipping, 6 KiB message cap, 512 B tool cap, and
//!   first-goal + final-reply anchoring.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnItem, TurnStatus,
    },
    session_ops::{
        CommitProviderSwitchRequest, CompactThreadRequest, ContextHandoffDeliveryMode,
        ContextHandoffDeliveryStatus, ContextHandoffStrategy, ProviderSwitchPreviewRequest,
    },
};
use pamu_provider_api::{
    CompactionTrigger, HistoryInjectionOutcome, ProviderAdapter, ProviderCommand, ProviderEvent,
    ProviderFuture, ProviderInstanceResolver, ProviderSession, ResolvedProviderInstance,
    SessionContext, SubagentLifecycleUpdate, SubagentStatus, ToolCallStatus, ToolKind, TurnInput,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Scripted behavior for `ProviderCommand::InjectHistory` inside `SwitchMockAdapter`.
#[derive(Clone, Copy)]
enum InjectBehavior {
    Succeed,
    DowngradeInline,
    DisconnectUncertain,
}

/// Captured provider command observation for assertions.
#[derive(Clone, Debug)]
enum ObservedCommand {
    InjectHistory { item_count: usize },
    Start { prompt: String },
}

/// Configurable mock provider adapter supporting custom continuation identity, native history
/// injection behavior, subagent emission, and turn holding.
struct SwitchMockAdapter {
    id: &'static str,
    inject_history: bool,
    compact: bool,
    continuation_key: Option<String>,
    inject_behavior: Arc<Mutex<InjectBehavior>>,
    hold_turn: Arc<Mutex<bool>>,
    emit_subagent_on_turn: Arc<Mutex<bool>>,
    next_session_seq: Arc<Mutex<u32>>,
    observed: Arc<Mutex<Vec<ObservedCommand>>>,
    seen_native_sessions: Arc<Mutex<Vec<Option<String>>>>,
    last_event_tx: Arc<Mutex<Option<mpsc::Sender<ProviderEvent>>>>,
    last_turn_id: Arc<Mutex<Option<Uuid>>>,
    next_tool_error: Arc<Mutex<Option<String>>>,
    next_response: Arc<Mutex<String>>,
}

impl SwitchMockAdapter {
    /// Builds a mock adapter with configurable provider ID, history injection flag, and identity key.
    fn new(id: &'static str, inject_history: bool, continuation_key: Option<&str>) -> Self {
        Self {
            id,
            inject_history,
            compact: true,
            continuation_key: continuation_key.map(str::to_string),
            inject_behavior: Arc::new(Mutex::new(InjectBehavior::Succeed)),
            hold_turn: Arc::new(Mutex::new(false)),
            emit_subagent_on_turn: Arc::new(Mutex::new(false)),
            next_session_seq: Arc::new(Mutex::new(0)),
            observed: Arc::new(Mutex::new(Vec::new())),
            seen_native_sessions: Arc::new(Mutex::new(Vec::new())),
            last_event_tx: Arc::new(Mutex::new(None)),
            last_turn_id: Arc::new(Mutex::new(None)),
            next_tool_error: Arc::new(Mutex::new(None)),
            next_response: Arc::new(Mutex::new("ok".into())),
        }
    }

    /// Returns all recorded commands observed by this adapter.
    fn commands(&self) -> Vec<ObservedCommand> {
        self.observed.lock().unwrap().clone()
    }

    /// Clears recorded commands between test phases.
    fn clear_commands(&self) {
        self.observed.lock().unwrap().clear();
    }
}

impl ProviderAdapter for SwitchMockAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.id,
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                compact: self.compact,
                subagents: true,
                subagent_cancel: true,
                inject_history: self.inject_history,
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
                    label: None,
                    account: None,
                },
            )
        })
    }

    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        if let Some(key) = &self.continuation_key {
            return Some(key.clone());
        }
        Some(format!("{}:{}", self.id, settings.effective_instance_id()))
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let id = self.id;
        let inject_behavior = self.inject_behavior.clone();
        let hold_turn = self.hold_turn.clone();
        let emit_subagent = self.emit_subagent_on_turn.clone();
        let next_session_seq = self.next_session_seq.clone();
        let observed = self.observed.clone();
        let seen_native_sessions = self.seen_native_sessions.clone();
        let last_event_tx = self.last_event_tx.clone();
        let last_turn_id = self.last_turn_id.clone();
        let next_tool_error = self.next_tool_error.clone();
        let next_response = self.next_response.clone();

        Box::pin(async move {
            seen_native_sessions
                .lock()
                .unwrap()
                .push(context.native_session.clone());
            let native_session = match context.native_session {
                Some(existing) => existing,
                None => {
                    let mut seq = next_session_seq.lock().unwrap();
                    *seq += 1;
                    format!("{id}-session-{}", *seq)
                }
            };
            let (cmd_tx, mut cmd_rx) = mpsc::channel(32);
            let (ev_tx, ev_rx) = mpsc::channel(64);
            *last_event_tx.lock().unwrap() = Some(ev_tx.clone());

            tokio::spawn(async move {
                let mut pending_inline: Option<String> = None;
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::InjectHistory {
                            handoff_id,
                            items,
                            fallback_inline_text,
                        } => {
                            observed
                                .lock()
                                .unwrap()
                                .push(ObservedCommand::InjectHistory {
                                    item_count: items.len(),
                                });
                            let behavior = *inject_behavior.lock().unwrap();
                            match behavior {
                                InjectBehavior::Succeed => {
                                    pending_inline = None;
                                    if let Some(hid) = handoff_id {
                                        let _ = ev_tx
                                            .send(ProviderEvent::HistoryInjectionResult {
                                                handoff_id: hid,
                                                outcome: HistoryInjectionOutcome::Injected,
                                            })
                                            .await;
                                    }
                                }
                                InjectBehavior::DowngradeInline => {
                                    pending_inline = fallback_inline_text;
                                    if let Some(hid) = handoff_id {
                                        let _ = ev_tx
                                            .send(ProviderEvent::HistoryInjectionResult {
                                                handoff_id: hid,
                                                outcome: HistoryInjectionOutcome::DowngradedInline,
                                            })
                                            .await;
                                    }
                                }
                                InjectBehavior::DisconnectUncertain => {
                                    let _ = ev_tx
                                        .send(ProviderEvent::Disconnected {
                                            reason: "timed out during inject_items".into(),
                                        })
                                        .await;
                                    return;
                                }
                            }
                        }
                        ProviderCommand::Start { turn_id, mut input } => {
                            if let Some(fb) = pending_inline.take() {
                                input.prompt = format!("{fb}\n\n{}", input.prompt);
                            }
                            *last_turn_id.lock().unwrap() = Some(turn_id);
                            observed.lock().unwrap().push(ObservedCommand::Start {
                                prompt: input.prompt.clone(),
                            });
                            let _ = ev_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: native_session.clone(),
                                })
                                .await;
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if *emit_subagent.lock().unwrap() {
                                let _ = ev_tx
                                    .send(ProviderEvent::SubagentLifecycle {
                                        turn_id,
                                        update: SubagentLifecycleUpdate {
                                            native_subagent_id: "sub-1".into(),
                                            parent_tool_call_id: None,
                                            name: "Researcher".into(),
                                            role: Some("explore".into()),
                                            task_title: Some("Scanning".into()),
                                            prompt_preview: None,
                                            status: SubagentStatus::Running,
                                            can_cancel: true,
                                            has_detailed_stream: true,
                                            current_step_summary: Some("Reading".into()),
                                            error: None,
                                        },
                                    })
                                    .await;
                            }
                            let maybe_tool_err = next_tool_error.lock().unwrap().take();
                            if let Some(tool_err) = maybe_tool_err {
                                let _ = ev_tx
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        kind: ToolKind::Command,
                                        tool_name: "bash".into(),
                                        title: "Run check".into(),
                                        command: Some("cargo test".into()),
                                        input: None,
                                    })
                                    .await;
                                let _ = ev_tx
                                    .send(ProviderEvent::ToolCallCompleted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        status: ToolCallStatus::Failed,
                                        output: None,
                                        result: None,
                                        exit_code: Some(1),
                                        error: Some(tool_err),
                                    })
                                    .await;
                            }
                            if *hold_turn.lock().unwrap() {
                                continue;
                            }
                            let reply = next_response.lock().unwrap().clone();
                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: reply,
                                })
                                .await;
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => {
                            let _ = ev_tx
                                .send(ProviderEvent::Disconnected {
                                    reason: "shutdown".into(),
                                })
                                .await;
                            return;
                        }
                        _ => {}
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

/// Mutable in-memory `ProviderInstanceResolver` supporting multi-instance setups and instance deletion.
struct DynamicResolver {
    instances: RwLock<HashMap<String, ResolvedProviderInstance>>,
}

impl DynamicResolver {
    /// Creates an empty resolver.
    fn new() -> Self {
        Self {
            instances: RwLock::new(HashMap::new()),
        }
    }

    /// Registers an enabled provider instance mapping `instance_id -> provider`.
    fn add(&self, instance_id: &str, provider: &str, display_name: &str) {
        let mut settings = ProviderSettings::new(provider);
        settings.instance_id = Some(instance_id.to_string());
        self.instances.write().unwrap().insert(
            instance_id.to_string(),
            ResolvedProviderInstance {
                instance_id: instance_id.to_string(),
                display_name: display_name.to_string(),
                accent_color: None,
                enabled: true,
                sanitized_settings: settings.clone(),
                runtime_settings: settings,
            },
        );
    }

    /// Deletes an instance to simulate a zombie thread referencing a removed instance.
    fn remove(&self, instance_id: &str) {
        self.instances.write().unwrap().remove(instance_id);
    }
}

impl ProviderInstanceResolver for DynamicResolver {
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        self.instances
            .read()
            .unwrap()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("missing instance {instance_id}"))
    }

    fn exists(&self, instance_id: &str) -> bool {
        self.instances.read().unwrap().contains_key(instance_id)
    }
}

/// Waits until `turn_id` reaches a terminal status in the thread snapshot.
async fn wait_turn_terminal(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) -> TurnStatus {
    for _ in 0..200 {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(turn) = snap.turns.iter().find(|t| t.id == turn_id)
            && turn.status.is_terminal()
        {
            return turn.status;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("turn {turn_id} did not reach terminal state");
}

/// Sends a standard prompt turn and awaits completion.
async fn run_turn(runtime: &AgentRuntime, thread_id: Uuid, prompt: &str) -> Uuid {
    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt: prompt.into(),
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode: PermissionMode::default(),
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    let status = wait_turn_terminal(runtime, thread_id, turn_id).await;
    assert_eq!(status, TurnStatus::Completed);
    turn_id
}

#[tokio::test]
async fn same_continuation_identity_reuses_session_without_handoff() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new(
        "claude",
        false,
        Some("claude-shared-store"),
    ));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("claude-b", "claude", "Claude B");

    let runtime = AgentRuntime::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [claude.clone() as Arc<dyn ProviderAdapter>],
        resolver,
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    run_turn(&runtime, thread.id, "First prompt").await;
    let before = runtime.snapshot(thread.id).await.unwrap().thread;
    let original_session = before.native_session.clone().unwrap();

    let preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-b".into(),
            target_model_id: Some("claude-sonnet".into()),
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(preview.strategy, ContextHandoffStrategy::SameIdentityResume);
    assert!(preview.same_continuation_identity);
    assert!(preview.will_reuse_existing_binding);
    assert_eq!(preview.estimated_carried_turns, 0);

    let committed = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-b".into(),
            target_model_id: Some("claude-sonnet".into()),
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    assert_eq!(committed.thread.instance_id, "claude-b");
    assert_eq!(
        committed.thread.native_session.as_deref(),
        Some(original_session.as_str())
    );
    assert_eq!(committed.thread.model_id.as_deref(), Some("claude-sonnet"));

    claude.clear_commands();
    let next_turn = run_turn(&runtime, thread.id, "Follow up").await;
    let cmds = claude.commands();
    assert!(matches!(
        cmds.as_slice(),
        [ObservedCommand::Start { prompt, .. }] if prompt == "Follow up"
    ));

    let snap = runtime.snapshot(thread.id).await.unwrap();
    let turn = snap.turns.iter().find(|t| t.id == next_turn).unwrap();
    assert!(turn.items.iter().any(|item| matches!(
        item,
        TurnItem::Handoff {
            strategy: ContextHandoffStrategy::SameIdentityResume,
            ..
        }
    )));
}

#[tokio::test]
async fn cross_provider_full_summary_and_ping_pong_delta_reuse() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", false, None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", false, None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = AgentRuntime::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
        resolver,
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    run_turn(&runtime, thread.id, "Initial goal Alpha").await;
    run_turn(&runtime, thread.id, "Second step Beta").await;
    let claude_session = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session
        .unwrap();

    // Switch claude-a -> opencode-a (FullSummary, InlinePrepend)
    let preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(preview.strategy, ContextHandoffStrategy::FullSummary);
    assert!(!preview.will_reuse_existing_binding);
    assert_eq!(preview.estimated_carried_turns, 2);
    assert_eq!(preview.estimated_omitted_turns, 0);

    let commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: Some("gpt-5".into()),
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    assert_eq!(commit.thread.instance_id, "opencode-a");
    assert!(commit.thread.native_session.is_none());
    let handoff = commit.handoff.unwrap();
    assert_eq!(
        handoff.delivery_mode,
        ContextHandoffDeliveryMode::InlinePrepend
    );
    assert_eq!(handoff.carried_turn_count, 2);
    assert!(handoff.carried_text.contains("<earlier_conversation>"));
    assert!(handoff.carried_text.contains("Initial goal Alpha"));
    assert!(handoff.carried_text.contains("Second step Beta"));

    // Compaction interlock: unbound switched thread refuses /compact and preserves pending handoff.
    let compact_err = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread.id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap_err();
    assert_eq!(
        compact_err.code(),
        CommandFailureCode::CompactionEmptyThread
    );

    // Send turn 3 on opencode-a -> provider receives prepended context while SQLite prompt stays clean.
    let t3 = run_turn(&runtime, thread.id, "Third step Gamma").await;
    let oc_cmds = opencode.commands();
    let Some(ObservedCommand::Start { prompt, .. }) = oc_cmds.last() else {
        panic!("expected Start on opencode");
    };
    assert!(prompt.contains("<earlier_conversation>"));
    assert!(prompt.contains("Initial goal Alpha"));
    assert!(prompt.ends_with("Third step Gamma"));

    let snap_after_t3 = runtime.snapshot(thread.id).await.unwrap();
    let turn3 = snap_after_t3.turns.iter().find(|t| t.id == t3).unwrap();
    assert_eq!(turn3.prompt, "Third step Gamma");
    assert!(turn3.items.iter().any(|i| matches!(
        i,
        TurnItem::Handoff {
            carried_turn_count: 2,
            ..
        }
    )));

    let updated_handoff = runtime
        .get_thread_context_handoff(thread.id, handoff.id)
        .await
        .unwrap();
    assert_eq!(
        updated_handoff.delivery_status,
        ContextHandoffDeliveryStatus::Inline
    );
    assert_eq!(updated_handoff.turn_id, Some(t3));

    let bindings = runtime
        .list_thread_session_bindings(thread.id)
        .await
        .unwrap();
    assert_eq!(bindings.len(), 2);

    // Ping-pong back to claude-a -> DeltaSinceLastSeen, reuses existing binding in place (still 2 rows).
    let return_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        return_preview.strategy,
        ContextHandoffStrategy::DeltaSinceLastSeen
    );
    assert!(return_preview.will_reuse_existing_binding);
    assert_eq!(return_preview.estimated_carried_turns, 1);

    let return_commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    assert_eq!(
        return_commit.thread.native_session.as_deref(),
        Some(claude_session.as_str())
    );
    let bindings_after = runtime
        .list_thread_session_bindings(thread.id)
        .await
        .unwrap();
    assert_eq!(bindings_after.len(), 2);

    claude.clear_commands();
    run_turn(&runtime, thread.id, "Back on Claude").await;
    let claude_cmds = claude.commands();
    let Some(ObservedCommand::Start { prompt, .. }) = claude_cmds.last() else {
        panic!("expected Start on claude");
    };
    assert!(prompt.contains("Third step Gamma"));
    assert!(!prompt.contains("Initial goal Alpha"));
}

#[tokio::test]
async fn codex_native_inject_two_phase_downgrade_and_uncertain_no_duplicate() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", false, None));
    let codex = Arc::new(SwitchMockAdapter::new("codex", true, None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("codex-a", "codex", "Codex A");
    resolver.add("codex-b", "codex", "Codex B");
    resolver.add("codex-c", "codex", "Codex C");

    let runtime = AgentRuntime::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            codex.clone() as Arc<dyn ProviderAdapter>,
        ],
        resolver,
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Seed turn").await;

    // 1. NativeInject succeeds -> delivery_status pending -> injected, Start prompt clean.
    *codex.inject_behavior.lock().unwrap() = InjectBehavior::Succeed;
    let c1 = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "codex-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    let h1 = c1.handoff.unwrap();
    assert_eq!(h1.delivery_mode, ContextHandoffDeliveryMode::NativeInject);
    assert_eq!(h1.delivery_status, ContextHandoffDeliveryStatus::Pending);

    run_turn(&runtime, thread.id, "After native inject").await;
    let h1_done = runtime
        .get_thread_context_handoff(thread.id, h1.id)
        .await
        .unwrap();
    assert_eq!(
        h1_done.delivery_status,
        ContextHandoffDeliveryStatus::Injected
    );
    let cmds1 = codex.commands();
    assert!(matches!(
        cmds1.as_slice(),
        [
            ObservedCommand::InjectHistory { item_count, .. },
            ObservedCommand::Start { prompt, .. }
        ] if *item_count >= 2 && prompt == "After native inject"
    ));

    // 2. Explicit RPC rejection downgrades to inline seamlessly.
    codex.clear_commands();
    *codex.inject_behavior.lock().unwrap() = InjectBehavior::DowngradeInline;
    let c2 = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "codex-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    let h2 = c2.handoff.unwrap();
    run_turn(&runtime, thread.id, "After downgrade").await;
    let h2_done = runtime
        .get_thread_context_handoff(thread.id, h2.id)
        .await
        .unwrap();
    assert_eq!(
        h2_done.delivery_status,
        ContextHandoffDeliveryStatus::Inline
    );
    assert_eq!(
        h2_done.delivery_mode,
        ContextHandoffDeliveryMode::InlinePrepend
    );
    let cmds2 = codex.commands();
    assert!(matches!(
        cmds2.as_slice(),
        [
            ObservedCommand::InjectHistory { .. },
            ObservedCommand::Start { prompt, .. }
        ] if prompt.contains("<earlier_conversation>") && prompt.ends_with("After downgrade")
    ));

    // 3. Uncertain timeout/disconnect -> Failed and NEVER re-injected on retry turn!
    codex.clear_commands();
    *codex.inject_behavior.lock().unwrap() = InjectBehavior::DisconnectUncertain;
    let c3 = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "codex-c".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    let h3 = c3.handoff.unwrap();
    let failed_turn = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            failed_turn,
            TurnInput {
                prompt: "Uncertain turn".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode: PermissionMode::default(),
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, failed_turn).await,
        TurnStatus::Failed
    );
    let h3_failed = runtime
        .get_thread_context_handoff(thread.id, h3.id)
        .await
        .unwrap();
    assert_eq!(
        h3_failed.delivery_status,
        ContextHandoffDeliveryStatus::Failed
    );

    // Retry turn must NOT call InjectHistory again!
    codex.clear_commands();
    *codex.inject_behavior.lock().unwrap() = InjectBehavior::Succeed;
    run_turn(&runtime, thread.id, "Retry turn").await;
    let retry_cmds = codex.commands();
    assert!(matches!(
        retry_cmds.as_slice(),
        [ObservedCommand::Start { prompt, .. }] if prompt == "Retry turn"
    ));
}

#[tokio::test]
async fn fresh_start_guards_subagent_gate_and_zombie_rescue() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", false, None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", false, None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = AgentRuntime::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
        resolver.clone(),
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    // Active turn blocks preview & commit.
    *claude.hold_turn.lock().unwrap() = true;
    *claude.emit_subagent_on_turn.lock().unwrap() = true;
    let active_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            active_turn_id,
            TurnInput {
                prompt: "Busy".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode: PermissionMode::default(),
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let err = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            carry_context: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        err.code(),
        CommandFailureCode::ProviderSwitchActiveTurnBlocked
    );

    // Finish parent turn while keeping subagent running (emit Completed on parent, then spawn background subagent).
    let tx = claude.last_event_tx.lock().unwrap().clone().unwrap();
    tx.send(ProviderEvent::TurnFinished {
        turn_id: active_turn_id,
        status: TurnStatus::Completed,
        error: None,
        failure: None,
    })
    .await
    .unwrap();
    wait_turn_terminal(&runtime, thread.id, active_turn_id).await;
    // Emit a fresh background running subagent after turn completion.
    tx.send(ProviderEvent::SubagentLifecycle {
        turn_id: active_turn_id,
        update: SubagentLifecycleUpdate {
            native_subagent_id: "bg-sub".into(),
            parent_tool_call_id: None,
            name: "Background Watcher".into(),
            role: None,
            task_title: None,
            prompt_preview: None,
            status: SubagentStatus::Running,
            can_cancel: true,
            has_detailed_stream: false,
            current_step_summary: None,
            error: None,
        },
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;

    let preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            carry_context: false,
        })
        .await
        .unwrap();
    assert_eq!(preview.strategy, ContextHandoffStrategy::FreshStart);
    assert_eq!(preview.active_subagent_count, 1);

    // Without force_cancel_subagents -> blocked!
    let blocked = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
            force_cancel_subagents: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        blocked.code(),
        CommandFailureCode::ProviderSwitchActiveTurnBlocked
    );

    // Delete claude-a so thread becomes a zombie deleted-instance thread, then rescue it with force_cancel_subagents: true!
    resolver.remove("claude-a");
    let zombie = runtime.snapshot(thread.id).await.unwrap().thread;
    assert!(zombie.instance_deleted);

    let rescued = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
            force_cancel_subagents: true,
        })
        .await
        .unwrap();
    assert!(!rescued.thread.instance_deleted);
    assert_eq!(rescued.thread.instance_id, "opencode-a");
    let subs = runtime.list_thread_subagents(thread.id).await.unwrap();
    assert!(subs.subagents.iter().all(|s| s.status.is_terminal()));

    // FreshStart sends zero carried context.
    run_turn(&runtime, thread.id, "Fresh prompt").await;
    let oc_cmds = opencode.commands();
    assert!(matches!(
        oc_cmds.as_slice(),
        [ObservedCommand::Start { prompt, .. }] if prompt == "Fresh prompt"
    ));
}

#[tokio::test]
async fn deterministic_handoff_enforces_64kib_6kib_512b_and_anchoring() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", false, None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", false, None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = AgentRuntime::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
        resolver,
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    // Run 18 turns with huge 9 KiB replies and 1 KiB tool errors to exceed 64 KiB total budget.
    let big_reply = format!("REPLY_HEAD_{}", "X".repeat(9 * 1024));
    let big_tool_err = format!("TOOL_ERR_{}", "E".repeat(1024));
    for i in 1..=18 {
        *claude.next_response.lock().unwrap() = format!("ANS_{i}_{big_reply}");
        if i == 1 {
            *claude.next_tool_error.lock().unwrap() = Some(big_tool_err.clone());
        }
        run_turn(&runtime, thread.id, &format!("PROMPT_{i}_ANCHOR")).await;
    }

    let committed = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    let handoff = committed.handoff.unwrap();
    assert!(
        handoff.carried_text.len() <= 64 * 1024,
        "carried text exceeded 64 KiB: {}",
        handoff.carried_text.len()
    );
    assert_eq!(handoff.carried_turn_count + handoff.omitted_turn_count, 18);
    assert!(handoff.omitted_turn_count > 0);
    // First goal and final turn MUST both be anchored!
    assert!(handoff.carried_text.contains("PROMPT_1_ANCHOR"));
    assert!(handoff.carried_text.contains("PROMPT_18_ANCHOR"));
    assert!(handoff.carried_text.contains("ANS_18_"));
    // Single message & single tool summary truncation markers must be present.
    assert!(handoff.carried_text.contains("…[truncated]"));
    // Verify individual tool line is <= 512 UTF-8 bytes.
    for line in handoff.carried_text.lines() {
        if line.starts_with("- [tool:") {
            assert!(
                line.len() <= 512,
                "tool summary exceeded 512 B: {}",
                line.len()
            );
        }
    }
}
