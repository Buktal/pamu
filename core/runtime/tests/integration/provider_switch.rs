//! Integration acceptance tests for same-thread provider switching and deterministic
//! context handoff:
//! - Same `continuation_identity` zero-handoff resume (`SameIdentityResume`);
//! - Cross-provider one-way `FullSummary` inline handoff (`Pending -> Delivered`) and fresh
//!   target session binding on return switches;
//! - `FreshStart`, compaction interlock, deleted-instance zombie rescue, and active-turn guards;
//! - Deterministic 16k-token / 64 KiB budget clipping, 6 KiB message cap, 512 B tool cap, and
//!   first-goal + final-reply anchoring.

use crate::common::ProviderCapabilitiesTestExt;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    model::{CreateThread, TurnItem},
    session_ops::{
        CommitProviderSwitchRequest, CompactThreadRequest, ContextHandoffStatus,
        ContextHandoffStrategy, ProviderSwitchPreviewRequest,
    },
};
use pamu_provider_api::{
    CompactionTrigger, PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture, ProviderInstanceResolver,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance, SessionContext,
    ToolCallStatus, ToolKind, TurnInput, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Captured provider command observation for assertions.
#[derive(Clone, Debug)]
enum ObservedCommand {
    Start {
        prompt: String,
        handoff_context: Option<String>,
    },
}

/// Configurable mock provider adapter supporting custom continuation identity, subagent emission,
/// and turn holding.
struct SwitchMockAdapter {
    id: &'static str,
    compact: bool,
    continuation_key: Arc<Mutex<Option<String>>>,
    hold_turn: Arc<Mutex<bool>>,
    next_session_seq: Arc<Mutex<u32>>,
    observed: Arc<Mutex<Vec<ObservedCommand>>>,
    seen_native_sessions: Arc<Mutex<Vec<Option<String>>>>,
    last_event_tx: Arc<Mutex<Option<mpsc::Sender<ProviderEvent>>>>,
    last_turn_id: Arc<Mutex<Option<Uuid>>>,
    next_tool_error: Arc<Mutex<Option<String>>>,
    next_response: Arc<Mutex<String>>,
    fail_before_bind: Arc<Mutex<Option<String>>>,
    last_skills: Arc<Mutex<Vec<pamu_provider_api::SkillReference>>>,
    force_none_identity: Arc<Mutex<bool>>,
}

impl SwitchMockAdapter {
    /// Builds a mock adapter with configurable provider ID and continuation identity key.
    fn new(id: &'static str, continuation_key: Option<&str>) -> Self {
        Self {
            id,
            compact: true,
            continuation_key: Arc::new(Mutex::new(continuation_key.map(str::to_string))),
            hold_turn: Arc::new(Mutex::new(false)),
            next_session_seq: Arc::new(Mutex::new(0)),
            observed: Arc::new(Mutex::new(Vec::new())),
            seen_native_sessions: Arc::new(Mutex::new(Vec::new())),
            last_event_tx: Arc::new(Mutex::new(None)),
            last_turn_id: Arc::new(Mutex::new(None)),
            next_tool_error: Arc::new(Mutex::new(None)),
            next_response: Arc::new(Mutex::new("ok".into())),
            fail_before_bind: Arc::new(Mutex::new(None)),
            last_skills: Arc::new(Mutex::new(Vec::new())),
            force_none_identity: Arc::new(Mutex::new(false)),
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
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.tool_progress = true;
                caps.interrupt = true;
                caps.approval = true;
                caps.question = true;
                caps.resume = true;
                caps.compact = self.compact;
                caps.subagents = true;
                caps.subagent_cancel = true;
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
                    label: None,
                    account: None,
                },
            )
        })
    }

    fn continuation_identity(
        &self,
        settings: &pamu_provider_api::ResolvedProviderLaunch,
    ) -> Option<String> {
        if *self.force_none_identity.lock().unwrap() {
            return None;
        }
        if let Some(key) = self.continuation_key.lock().unwrap().as_ref() {
            return Some(key.clone());
        }
        Some(format!("{}:{}", self.id, settings.effective_instance_id()))
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let id = self.id;
        let hold_turn = self.hold_turn.clone();
        let next_session_seq = self.next_session_seq.clone();
        let observed = self.observed.clone();
        let seen_native_sessions = self.seen_native_sessions.clone();
        let last_event_tx = self.last_event_tx.clone();
        let last_turn_id = self.last_turn_id.clone();
        let next_tool_error = self.next_tool_error.clone();
        let next_response = self.next_response.clone();
        let fail_before_bind = self.fail_before_bind.clone();
        let last_skills = self.last_skills.clone();

        Box::pin(async move {
            seen_native_sessions
                .lock()
                .unwrap()
                .push(context.native_session_id.clone());
            let native_session_id = match context.native_session_id {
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
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            let fail_err = fail_before_bind.lock().unwrap().take();
                            if let Some(err) = fail_err {
                                let _ = ev_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Failed,
                                        error: Some(err),
                                        failure: None,
                                    })
                                    .await;
                                continue;
                            }
                            *last_turn_id.lock().unwrap() = Some(turn_id);
                            *last_skills.lock().unwrap() = input.skills.clone();
                            observed.lock().unwrap().push(ObservedCommand::Start {
                                prompt: input.prompt.clone(),
                                handoff_context: input.handoff_context.clone(),
                            });
                            let _ = ev_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: native_session_id.clone(),
                                })
                                .await;
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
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
        let mut settings = ProviderLaunchSpec::new(provider);
        settings.instance_id = Some(instance_id.to_string());
        self.instances.write().unwrap().insert(
            instance_id.to_string(),
            ResolvedProviderInstance {
                instance_id: instance_id.to_string(),
                display_name: display_name.to_string(),
                accent_color: None,
                enabled: true,
                sanitized_spec: settings.clone(),
                runtime_launch: pamu_provider_api::ResolvedProviderLaunch::from_spec(settings),
            },
        );
    }

    /// Deletes an instance to simulate a zombie thread referencing a removed instance.
    fn remove(&self, instance_id: &str) {
        self.instances.write().unwrap().remove(instance_id);
    }
}

impl ProviderInstanceResolver for DynamicResolver {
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
                    "missing instance {instance_id}"
                ))
            })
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
                skills: Vec::new(),
                handoff_context: None,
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
        Some("claude-shared-store"),
    ));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("claude-b", "claude", "Claude B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [claude.clone() as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    run_turn(&runtime, thread.id, "First prompt").await;
    let before = runtime.snapshot(thread.id).await.unwrap().thread;
    let original_session = before.native_session_id.clone().unwrap();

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
    assert_eq!(preview.estimated_carried_turns, 0);

    let committed = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-b".into(),
            target_model_id: Some("claude-sonnet".into()),
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(committed.thread.instance_id, "claude-b");
    assert_eq!(
        committed.thread.native_session_id.as_deref(),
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
async fn cross_provider_full_summary_inline_handoff_and_fresh_return_binding() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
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
        .native_session_id
        .unwrap();

    // Switch claude-a -> opencode-a (one-way FullSummary inline handoff)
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
    assert!(!preview.same_continuation_identity);
    assert_eq!(preview.estimated_carried_turns, 2);
    assert_eq!(preview.estimated_omitted_turns, 0);

    let commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: Some("gpt-5".into()),
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(commit.thread.instance_id, "opencode-a");
    assert!(commit.thread.native_session_id.is_none());
    let handoff = commit.handoff.unwrap();
    assert_eq!(handoff.status, ContextHandoffStatus::Pending);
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

    // Send turn 3 on opencode-a -> provider receives separate handoff_context while prompt stays clean.
    let t3 = run_turn(&runtime, thread.id, "Third step Gamma").await;
    let oc_cmds = opencode.commands();
    let Some(ObservedCommand::Start {
        prompt,
        handoff_context,
    }) = oc_cmds.last()
    else {
        panic!("expected Start on opencode");
    };
    assert_eq!(prompt, "Third step Gamma");
    let ctx = handoff_context
        .as_deref()
        .expect("expected handoff_context");
    assert!(ctx.contains("<earlier_conversation>"));
    assert!(ctx.contains("Initial goal Alpha"));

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
    assert_eq!(updated_handoff.status, ContextHandoffStatus::Delivered);
    assert_eq!(updated_handoff.turn_id, Some(t3));

    // Returning to claude-a later resumes its parked session via DeltaResume carrying only turn 3!
    let return_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(return_preview.strategy, ContextHandoffStrategy::DeltaResume);
    assert_eq!(return_preview.estimated_carried_turns, 1);

    let return_commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        return_commit.thread.native_session_id.as_deref(),
        Some(claude_session.as_str())
    );

    claude.clear_commands();
    run_turn(&runtime, thread.id, "Back on Claude").await;
    let rebound_session = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session_id
        .unwrap();
    assert_eq!(rebound_session, claude_session);
    let claude_cmds = claude.commands();
    let Some(ObservedCommand::Start {
        prompt,
        handoff_context,
    }) = claude_cmds.last()
    else {
        panic!("expected Start on claude");
    };
    assert_eq!(prompt, "Back on Claude");
    let delta_ctx = handoff_context
        .as_deref()
        .expect("expected delta handoff_context");
    assert!(!delta_ctx.contains("Initial goal Alpha"));
    assert!(delta_ctx.contains("Third step Gamma"));
}

#[tokio::test]
async fn fresh_start_active_turn_guard_and_zombie_rescue() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver.clone())
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Read-only switch preview succeeds during an active turn while commit remains blocked.
    *claude.hold_turn.lock().unwrap() = true;
    let active_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            active_turn_id,
            TurnInput {
                prompt: "Busy".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
                permission_mode: PermissionMode::default(),
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            carry_context: false,
        })
        .await
        .expect("read-only preview_provider_switch must succeed while a turn is active");
    assert_eq!(preview.to_instance_id, "opencode-a");

    let commit_err = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        commit_err.code(),
        CommandFailureCode::ProviderSwitchActiveTurnBlocked
    );

    // Finish parent turn cleanly, then delete claude-a to create a zombie deleted-instance thread and rescue it.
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

    resolver.remove("claude-a");
    let zombie = runtime.snapshot(thread.id).await.unwrap().thread;
    assert!(zombie.instance_deleted);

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

    let rescued = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
        })
        .await
        .unwrap();
    assert!(!rescued.thread.instance_deleted);
    assert_eq!(rescued.thread.instance_id, "opencode-a");

    // FreshStart sends zero carried context and marks handoff delivered immediately.
    run_turn(&runtime, thread.id, "Fresh prompt").await;
    let oc_cmds = opencode.commands();
    assert!(matches!(
        oc_cmds.as_slice(),
        [ObservedCommand::Start {
            prompt,
            handoff_context: None,
        }] if prompt == "Fresh prompt"
    ));
}

#[tokio::test]
async fn deterministic_handoff_enforces_64kib_6kib_512b_and_anchoring() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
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

#[tokio::test]
async fn cross_provider_handoff_survives_restart_and_prepends_on_first_turn() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let thread_id;
    let handoff_id;
    {
        let runtime = pamu_agent_runtime::RuntimeBuilder::new(
            &db_path,
            [
                claude.clone() as Arc<dyn ProviderAdapter>,
                opencode.clone() as Arc<dyn ProviderAdapter>,
            ],
        )
        .instance_resolver(resolver.clone())
        .build()
        .unwrap();

        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws.clone(),
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: Some("claude-a".into()),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                permission_mode: Some(PermissionMode::default()),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        thread_id = thread.id;
        *claude.next_response.lock().unwrap() = "Stored goal context".into();
        run_turn(&runtime, thread_id, "Persist across restart").await;

        let committed = runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id,
                target_instance_id: "opencode-a".into(),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        let handoff = committed.handoff.unwrap();
        assert_eq!(handoff.status, ContextHandoffStatus::Pending);
        handoff_id = handoff.id;

        runtime.shutdown().await;
    }

    // Reopen runtime cold from SQLite; first OpenCode turn must hydrate and deliver the pending handoff.
    let reopened = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();
    run_turn(&reopened, thread_id, "After restart prompt").await;
    reopened.shutdown().await;

    let opencode_cmds = opencode.commands();
    let Some(ObservedCommand::Start {
        prompt,
        handoff_context,
    }) = opencode_cmds.last()
    else {
        panic!("expected Start on opencode after restart");
    };
    assert_eq!(prompt, "After restart prompt");
    assert!(
        handoff_context
            .as_deref()
            .is_some_and(|ctx| ctx.contains("Persist across restart"))
    );

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let status: String = conn
        .query_row(
            "SELECT status FROM thread_context_handoffs WHERE id = ?",
            rusqlite::params![handoff_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "delivered");
}

#[tokio::test]
async fn first_dispatch_failure_before_bind_restages_pending_handoff_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    *claude.next_response.lock().unwrap() = "Claude diagnosis result".into();
    run_turn(&runtime, thread.id, "Retry recovery anchor").await;

    let committed = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    let handoff_id = committed.handoff.unwrap().id;

    // Force first dispatch on OpenCode to fail before emitting SessionBound/TurnStarted.
    *opencode.fail_before_bind.lock().unwrap() = Some("transient handshake failure".into());
    let failed_turn = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            failed_turn,
            TurnInput {
                prompt: "First attempt".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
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

    // Handoff stays `pending` in SQLite so the retry turn receives the carried summary.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let status: String = conn
            .query_row(
                "SELECT status FROM thread_context_handoffs WHERE id = ?",
                rusqlite::params![handoff_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "pending");
    }

    run_turn(&runtime, thread.id, "Retry turn succeeds").await;
    let opencode_cmds = opencode.commands();
    assert_eq!(opencode_cmds.len(), 1);
    let ObservedCommand::Start {
        prompt,
        handoff_context,
    } = &opencode_cmds[0];
    assert_eq!(prompt, "Retry turn succeeds");
    assert!(
        handoff_context
            .as_deref()
            .is_some_and(|ctx| ctx.contains("Retry recovery anchor"))
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn subsequent_switch_supersedes_unconsumed_pending_handoff_to_failed() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");
    resolver.add("claude-b", "claude", "Claude B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Original context anchor").await;

    let first_switch = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    let first_handoff_id = first_switch.handoff.unwrap().id;

    // Switch again immediately without running any turn on `opencode-a`.
    let second_switch = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    let second_handoff_id = second_switch.handoff.unwrap().id;

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let first_status: String = conn
            .query_row(
                "SELECT status FROM thread_context_handoffs WHERE id = ?",
                rusqlite::params![first_handoff_id],
                |row| row.get(0),
            )
            .unwrap();
        let second_status: String = conn
            .query_row(
                "SELECT status FROM thread_context_handoffs WHERE id = ?",
                rusqlite::params![second_handoff_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(first_status, "failed");
        assert_eq!(second_status, "pending");
    }

    run_turn(&runtime, thread.id, "Run on Claude B").await;
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let final_first: String = conn
        .query_row(
            "SELECT status FROM thread_context_handoffs WHERE id = ?",
            rusqlite::params![first_handoff_id],
            |row| row.get(0),
        )
        .unwrap();
    let final_second: String = conn
        .query_row(
            "SELECT status FROM thread_context_handoffs WHERE id = ?",
            rusqlite::params![second_handoff_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(final_first, "failed");
    assert_eq!(final_second, "delivered");

    runtime.shutdown().await;
}

/// Verifies `commit_provider_switch` rolls back thread binding and seq atomically if handoff persistence fails.
#[tokio::test]
async fn commit_provider_switch_rolls_back_binding_when_handoff_insert_fails() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Baseline turn before failed switch").await;
    let before_snap = runtime.snapshot(thread.id).await.unwrap();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER abort_handoff_insert BEFORE INSERT ON thread_context_handoffs
             BEGIN SELECT RAISE(ABORT, 'injected handoff failure'); END;",
        )
        .unwrap();
    }

    let switch_res = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-a".into(),
            target_model_id: Some("gpt-5".into()),
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await;
    assert!(switch_res.is_err(), "handoff insert abort must fail switch");

    let after_snap = runtime.snapshot(thread.id).await.unwrap();
    assert_eq!(after_snap.thread.instance_id, "claude-a");
    assert_eq!(after_snap.thread.provider.provider, "claude");
    assert_eq!(after_snap.thread.model_id, before_snap.thread.model_id);
    assert_eq!(
        after_snap.thread.native_session_id,
        before_snap.thread.native_session_id
    );
    assert_eq!(after_snap.seq, before_snap.seq);

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let handoff_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_context_handoffs WHERE thread_id = ?",
            rusqlite::params![thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(handoff_count, 0);

    run_turn(&runtime, thread.id, "Follow-up turn on intact claude").await;
    assert!(opencode.commands().is_empty());

    runtime.shutdown().await;
}

/// Verifies `FreshStart` provider switch behaves identically before and after a runtime restart:
/// `/compact` rejects with `CompactionEmptyThread`, and the first post-switch turn consumes the
/// pending handoff and records `TurnItem::Handoff { strategy: FreshStart, .. }` in both paths.
#[tokio::test]
async fn fresh_start_switch_matches_pre_and_post_restart_compact_and_handoff_behavior() {
    async fn run_scenario(restart_before_use: bool) -> (bool, usize, Vec<ContextHandoffStrategy>) {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("agent.sqlite3");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let make_runtime = || {
            let claude = Arc::new(SwitchMockAdapter::new("claude", None));
            let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
            let resolver = Arc::new(DynamicResolver::new());
            resolver.add("claude-a", "claude", "Claude A");
            resolver.add("opencode-a", "opencode", "OpenCode A");
            let runtime = pamu_agent_runtime::RuntimeBuilder::new(
                &db_path,
                [
                    claude.clone() as Arc<dyn ProviderAdapter>,
                    opencode.clone() as Arc<dyn ProviderAdapter>,
                ],
            )
            .instance_resolver(resolver)
            .build()
            .unwrap();
            (runtime, opencode)
        };

        let (runtime, mut opencode) = make_runtime();
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: Some("claude-a".into()),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                permission_mode: Some(PermissionMode::default()),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        run_turn(&runtime, thread.id, "Initial claude turn").await;

        let switch_res = runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id: thread.id,
                target_instance_id: "opencode-a".into(),
                target_model_id: Some("gpt-5".into()),
                target_reasoning_effort: None,
                carry_context: false,
            })
            .await
            .unwrap();
        assert_eq!(
            switch_res.handoff.expect("handoff record").strategy,
            ContextHandoffStrategy::FreshStart
        );

        let runtime = if restart_before_use {
            runtime.shutdown().await;
            let (restarted, new_opencode) = make_runtime();
            opencode = new_opencode;
            restarted
        } else {
            runtime
        };

        // `/compact` immediately after a FreshStart switch must reject identically pre/post restart.
        let compact_err = runtime
            .compact_thread(pamu_agent_runtime::session_ops::CompactThreadRequest {
                thread_id: thread.id,
                custom_instructions: None,
                trigger: pamu_provider_api::CompactionTrigger::Manual,
            })
            .await
            .expect_err("compact on empty post-FreshStart session must fail");
        let is_empty_err = matches!(
            compact_err,
            pamu_agent_runtime::RuntimeError::SessionOps(
                pamu_agent_runtime::SessionOpsError::CompactionEmptyThread
            )
        );

        // Sending a turn consumes the pending FreshStart handoff identically in both paths.
        run_turn(&runtime, thread.id, "First prompt after FreshStart").await;
        let snap = runtime.snapshot(thread.id).await.unwrap();
        let handoff_strategies: Vec<ContextHandoffStrategy> = snap
            .turns
            .iter()
            .flat_map(|t| t.items.iter())
            .filter_map(|item| match item {
                TurnItem::Handoff { strategy, .. } => Some(*strategy),
                _ => None,
            })
            .collect();
        let opencode_cmd_count = opencode.commands().len();
        runtime.shutdown().await;
        (is_empty_err, opencode_cmd_count, handoff_strategies)
    }

    let pre_restart = run_scenario(false).await;
    let post_restart = run_scenario(true).await;

    assert!(
        pre_restart.0,
        "pre-restart /compact must return CompactionEmptyThread"
    );
    assert_eq!(pre_restart, post_restart);
    assert_eq!(pre_restart.2, vec![ContextHandoffStrategy::FreshStart]);
}

/// Verifies `thread_session_cursors` holds up to `MAX_THREAD_SESSION_CURSORS` (16) cursors per
/// thread and evicts the oldest non-active cursor by `updated_at` when a 17th instance binds.
#[tokio::test]
async fn cursor_pool_evicts_oldest_non_active_cursor_beyond_16() {
    use pamu_agent_runtime::session_ops::MAX_THREAD_SESSION_CURSORS;

    assert_eq!(MAX_THREAD_SESSION_CURSORS, 16);
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let resolver = Arc::new(DynamicResolver::new());
    for i in 0..=MAX_THREAD_SESSION_CURSORS {
        resolver.add(&format!("inst-{i:02}"), "claude", &format!("Inst {i:02}"));
    }

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [claude as Arc<dyn ProviderAdapter>])
            .instance_resolver(resolver)
            .build()
            .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("inst-00".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Turn on inst-00").await;

    for i in 1..MAX_THREAD_SESSION_CURSORS {
        tokio::time::sleep(Duration::from_millis(5)).await;
        runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id: thread.id,
                target_instance_id: format!("inst-{i:02}"),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: true,
            })
            .await
            .unwrap();
        run_turn(&runtime, thread.id, &format!("Turn on inst-{i:02}")).await;
    }

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ?",
                rusqlite::params![thread.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, MAX_THREAD_SESSION_CURSORS as i64);
    }

    tokio::time::sleep(Duration::from_millis(5)).await;
    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: format!("inst-{MAX_THREAD_SESSION_CURSORS:02}"),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Turn on inst-16").await;

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ?",
            rusqlite::params![thread.id],
            |row| row.get(0),
        )
        .unwrap();
    let oldest_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'inst-00'",
            rusqlite::params![thread.id],
            |row| row.get(0),
        )
        .unwrap();
    let newest_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'inst-16'",
            rusqlite::params![thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, MAX_THREAD_SESSION_CURSORS as i64);
    assert_eq!(oldest_exists, 0);
    assert_eq!(newest_exists, 1);
    runtime.shutdown().await;
}

/// Verifies undelivered switch chain `A -> B -> A(no send) -> C -> A` preserves `A`'s cursor
/// watermark at turn 1 and carries both turn 2 (`B`) and turn 3 (`C`) on return to `A`.
#[tokio::test]
async fn undelivered_switch_chain_preserves_target_cursor_watermark() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let pi = Arc::new(SwitchMockAdapter::new("pi", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-b", "opencode", "OpenCode B");
    resolver.add("pi-c", "pi", "Pi C");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode as Arc<dyn ProviderAdapter>,
            pi as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Step A").await;
    let session_a = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session_id
        .unwrap();

    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Step B").await;

    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();

    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "pi-c".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Step C").await;

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let watermark: u32 = conn
        .query_row(
            "SELECT last_seen_turn_ordinal FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'claude-a'",
            rusqlite::params![thread.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(watermark, 1);

    let preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(preview.strategy, ContextHandoffStrategy::DeltaResume);
    assert_eq!(preview.estimated_carried_turns, 2);

    let commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        commit.thread.native_session_id.as_deref(),
        Some(session_a.as_str())
    );
    let carried = commit.handoff.unwrap().carried_text;
    assert!(!carried.contains("Step A"));
    assert!(carried.contains("Step B"));
    assert!(carried.contains("Step C"));

    claude.clear_commands();
    run_turn(&runtime, thread.id, "Step A resumed").await;
    let Some(ObservedCommand::Start {
        prompt,
        handoff_context,
    }) = claude.commands().last().cloned()
    else {
        panic!("expected Start on claude-a");
    };
    assert_eq!(prompt, "Step A resumed");
    let delivered = handoff_context.expect("expected delta handoff_context");
    assert!(delivered.contains("Step B"));
    assert!(delivered.contains("Step C"));
    runtime.shutdown().await;
}

/// Verifies `FreshStart` (`carry_context: false`) deletes the target instance's parked cursor so
/// the next turn starts a brand-new native session with no carried context.
#[tokio::test]
async fn fresh_start_switch_deletes_target_cursor_and_rebinds_new_session() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-b", "opencode", "OpenCode B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Original Claude session").await;
    let first_session = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session_id
        .unwrap();

    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Intermediate OpenCode turn").await;

    let fresh_commit = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
        })
        .await
        .unwrap();
    assert!(fresh_commit.thread.native_session_id.is_none());

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let cursor_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'claude-a'",
                rusqlite::params![thread.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cursor_count, 0);
    }

    claude.clear_commands();
    run_turn(&runtime, thread.id, "Brand new start").await;
    let new_session = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session_id
        .unwrap();
    assert_ne!(new_session, first_session);
    assert!(matches!(
        claude.commands().last(),
        Some(ObservedCommand::Start {
            prompt,
            handoff_context: None,
        }) if prompt == "Brand new start"
    ));
    runtime.shutdown().await;
}

/// Verifies a pure leading `/command` turn defers pending handoff consumption and preserves the
/// target cursor watermark until the next substantive user turn.
#[tokio::test]
async fn pure_leading_slash_command_defers_pending_handoff_until_substantive_turn() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-b", "opencode", "OpenCode B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Substantive goal alpha").await;

    let handoff = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap()
        .handoff
        .unwrap();

    run_turn(&runtime, thread.id, "/status").await;
    assert!(matches!(
        opencode.commands().last(),
        Some(ObservedCommand::Start {
            prompt,
            handoff_context: None,
        }) if prompt == "/status"
    ));
    assert_eq!(
        runtime
            .get_thread_context_handoff(thread.id, handoff.id)
            .await
            .unwrap()
            .status,
        ContextHandoffStatus::Pending
    );
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let watermark: u32 = conn
            .query_row(
                "SELECT last_seen_turn_ordinal FROM thread_session_cursors WHERE thread_id = ? AND instance_id = 'opencode-b'",
                rusqlite::params![thread.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(watermark, 0);
    }

    run_turn(&runtime, thread.id, "Continue work").await;
    let Some(ObservedCommand::Start {
        prompt,
        handoff_context,
    }) = opencode.commands().last().cloned()
    else {
        panic!("expected substantive Start on opencode-b");
    };
    assert_eq!(prompt, "Continue work");
    assert!(
        handoff_context
            .as_deref()
            .is_some_and(|ctx| ctx.contains("Substantive goal alpha"))
    );
    assert_eq!(
        runtime
            .get_thread_context_handoff(thread.id, handoff.id)
            .await
            .unwrap()
            .status,
        ContextHandoffStatus::Delivered
    );
    runtime.shutdown().await;
}

/// Verifies stored `carried_text` preserves raw `$skill` and `/command` text with zero U+2060
/// joiners, includes `[Referenced skills: ...]` footnotes, and marks failed turns explicitly.
#[tokio::test]
async fn handoff_includes_failed_status_skill_footnote_and_zero_word_joiners() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(ws.join(".claude/skills/deploy")).unwrap();
    std::fs::write(
        ws.join(".claude/skills/deploy/SKILL.md"),
        "---\nname: deploy\ndescription: Deploy app\n---\n",
    )
    .unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-b", "opencode", "OpenCode B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let turn_1 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn_1,
            TurnInput {
                prompt: "Run $deploy and /review".into(),
                skills: vec![pamu_provider_api::SkillReference {
                    name: "deploy".into(),
                    path: Some(".claude/skills/deploy/SKILL.md".into()),
                    resolved_path: None,
                    user_invocation_only: false,
                }],
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn_1).await,
        TurnStatus::Completed
    );

    *claude.fail_before_bind.lock().unwrap() = Some("upstream error".into());
    let turn_2 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn_2,
            TurnInput {
                prompt: "Retry broken step".into(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn_2).await,
        TurnStatus::Failed
    );

    let handoff = runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap()
        .handoff
        .unwrap();

    let text = &handoff.carried_text;
    assert!(text.contains("[Referenced skills: deploy (.claude/skills/deploy/SKILL.md)]"));
    assert!(text.contains("[status: failed]"));
    assert!(text.contains("$deploy"));
    assert!(text.contains("/review"));
    assert!(!text.contains('\u{2060}'));
    runtime.shutdown().await;
}

/// Verifies turn skills deduplicate and cap to `MAX_TURN_SKILLS` (16), strip `resolved_path` from
/// persisted `turns.skills_json`, and resolve only verified in-root `SKILL.md` paths.
#[tokio::test]
async fn turn_skills_cap_to_16_strip_resolved_path_and_reject_traversal() {
    use pamu_provider_api::{MAX_TURN_SKILLS, SkillReference};

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(ws.join(".claude/skills/skill-00")).unwrap();
    std::fs::write(
        ws.join(".claude/skills/skill-00/SKILL.md"),
        "---\nname: skill-00\ndescription: Verified skill\n---\n",
    )
    .unwrap();
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("SKILL.md"), "---\nname: evil\n---\n").unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", None));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [claude.clone() as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let mut skills = vec![
        SkillReference {
            name: "skill-00".into(),
            path: Some(".claude/skills/skill-00/SKILL.md".into()),
            resolved_path: Some(outside.join("SKILL.md").to_string_lossy().into_owned()),
            user_invocation_only: false,
        },
        SkillReference {
            name: "SKILL-00".into(),
            path: None,
            resolved_path: Some("../outside/SKILL.md".into()),
            user_invocation_only: false,
        },
    ];
    for idx in 1..=(MAX_TURN_SKILLS + 2) {
        skills.push(SkillReference {
            name: format!("skill-{idx:02}"),
            path: Some("../outside/SKILL.md".into()),
            resolved_path: Some(outside.join("SKILL.md").to_string_lossy().into_owned()),
            user_invocation_only: false,
        });
    }

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: "Use many skills".into(),
                skills,
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );

    let received = claude.last_skills.lock().unwrap().clone();
    assert_eq!(received.len(), MAX_TURN_SKILLS);
    let verified = received.iter().find(|s| s.name == "skill-00").unwrap();
    let verified_path = verified.resolved_path.as_deref().unwrap();
    assert!(verified_path.ends_with("SKILL.md"));
    assert!(!verified_path.contains("outside"));
    assert!(
        received
            .iter()
            .filter(|s| s.name != "skill-00")
            .all(|s| s.resolved_path.is_none())
    );

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let raw_json: String = conn
        .query_row(
            "SELECT skills_json FROM turns WHERE id = ?",
            rusqlite::params![turn_id],
            |row| row.get(0),
        )
        .unwrap();
    let parsed: Vec<serde_json::Value> = serde_json::from_str(&raw_json).unwrap();
    assert_eq!(parsed.len(), MAX_TURN_SKILLS);
    assert!(
        parsed
            .iter()
            .all(|item| item.get("resolvedPath").is_none() && item.get("resolved_path").is_none())
    );
    runtime.shutdown().await;
}

/// Verifies `continuation_identity` transitions (`Some("a") -> Some("b")` and `None -> Some("c")`)
/// refuse stale parked cursors and fall back to `FullSummary`.
#[tokio::test]
async fn continuation_identity_change_or_none_falls_back_to_full_summary() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", Some("id-a")));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", Some("oc-1")));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-b", "opencode", "OpenCode B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Turn under id-a").await;

    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Turn on opencode").await;

    // 1. Changing claude-a's continuation identity from `id-a` to `id-b` must force FullSummary.
    *claude.continuation_key.lock().unwrap() = Some("id-b".into());
    let mismatch_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        mismatch_preview.strategy,
        ContextHandoffStrategy::FullSummary
    );

    // 2. A parked cursor with NULL continuation_identity must not match Some("id-b").
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE thread_session_cursors SET continuation_identity = NULL WHERE thread_id = ? AND instance_id = 'claude-a'",
            rusqlite::params![thread.id],
        )
        .unwrap();
    }
    let null_cursor_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        null_cursor_preview.strategy,
        ContextHandoffStrategy::FullSummary
    );

    // 3. Per ADR 0014, NULL matches only NULL (strict equality: never a wildcard against Some).
    *claude.force_none_identity.lock().unwrap() = true;
    let both_none_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        both_none_preview.strategy,
        ContextHandoffStrategy::DeltaResume
    );
    runtime.shutdown().await;
}

/// Verifies same-instance identity changes fall back to `FullSummary`, cross-instance
/// `DeltaResume` drops superseded cursor rows, and handoff projects trailing `pamu-quote` JSON.
#[tokio::test]
async fn same_instance_identity_change_stale_delta_cursor_and_handoff_quote_projection() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SwitchMockAdapter::new("claude", Some("id-a")));
    let opencode = Arc::new(SwitchMockAdapter::new("opencode", Some("oc-1")));
    let resolver = Arc::new(DynamicResolver::new());
    resolver.add("claude-a1", "claude", "Claude A1");
    resolver.add("claude-a2", "claude", "Claude A2");
    resolver.add("opencode-b", "opencode", "OpenCode B");

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-a1".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::default()),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let quote_prompt = concat!(
        "Check button spacing\n\n",
        "```pamu-quote\n",
        r#"[{"text":"Submit","sourceKind":"file","path":"src/btn.tsx"}]"#,
        "\n```"
    );
    run_turn(&runtime, thread.id, quote_prompt).await;

    // 1. Same-instance identity change (`id-a` -> `id-b`) must not blindly resume.
    *claude.continuation_key.lock().unwrap() = Some("id-b".into());
    let changed_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a1".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        changed_preview.strategy,
        ContextHandoffStrategy::FullSummary
    );

    // 2. Switching to OpenCode projects the trailing `pamu-quote` JSON instead of raw fence text.
    *claude.continuation_key.lock().unwrap() = Some("id-a".into());
    opencode.clear_commands();
    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "opencode-b".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Continue on OpenCode").await;
    let oc_cmds = opencode.commands();
    let handoff_ctx = oc_cmds
        .iter()
        .find_map(|cmd| match cmd {
            ObservedCommand::Start {
                handoff_context: Some(ctx),
                ..
            } => Some(ctx.as_str()),
            _ => None,
        })
        .expect("expected handoff_context on OpenCode turn");
    assert!(!handoff_ctx.contains("```pamu-quote"));
    assert!(handoff_ctx.contains("<attached_context>"));
    assert!(handoff_ctx.contains("Submit"));

    // 3. Returning via another instance (`claude-a2`) sharing `(claude, id-a)` uses DeltaResume
    // and deletes the superseded `(thread, claude-a1, s1)` cursor row.
    let delta_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a2".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(delta_preview.strategy, ContextHandoffStrategy::DeltaResume);
    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a2".into(),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: true,
        })
        .await
        .unwrap();

    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let cursor_instances: Vec<String> = conn
        .prepare(
            "SELECT instance_id FROM thread_session_cursors
             WHERE thread_id = ? AND provider_id = 'claude'
             ORDER BY instance_id ASC",
        )
        .unwrap()
        .query_map(rusqlite::params![thread.id], |row| row.get(0))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert_eq!(cursor_instances, vec!["claude-a2".to_string()]);
    runtime.shutdown().await;
}
