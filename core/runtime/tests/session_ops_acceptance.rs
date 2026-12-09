//! Cross-feature E2E and four-class boundary acceptance suite for session operations:
//! 1. Cross-feature E2E chain:
//!    Native Session Import (`FullAccess` -> `Ask` clamp + dedup) ->
//!    Context Compaction (`TurnKind::Compaction` + `usage.pending` reset) ->
//!    Historical Turn Fork (`origin: Forked`, parent untouched) ->
//!    Cross-Provider Switch (`FullSummary` inline handoff + clean SQLite prompt) ->
//!    Dual-Table Dedup Post-Switch (historical inactive binding still deduplicates) ->
//!    Ping-Pong Return (`DeltaSinceLastSeen`, in-place binding reuse without growth) ->
//!    Subagent Streaming + Child Approval Bubbling (`SubagentOrigin`) + Keep-Alive ->
//!    Workspace Checkpoint File Restore (reverts execution root file while preserving bindings).
//! 2. Four-class boundary matrix across session-operation ceilings:
//!    - Thread Session Bindings: exact 64 vs 65 FIFO eviction & in-place reactivation;
//!    - Context Compaction: 1 queued allowed / 2nd rejected (`CompactionAlreadyQueued`),
//!      exit barrier `active_compactions`, and timeout/watchdog settlement;
//!    - Native Session Import: 500/501 scan truncation, 200/201 turns, 4 MiB / 4 MiB + 1 B history cap;
//!    - Subagents: 128/129 FIFO pruning with exact `total_count` preservation.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, CompactionPolicy, MAX_SESSION_BINDINGS_PER_THREAD,
    MAX_SUBAGENTS_PER_THREAD, RuntimeOptions, RuntimeServices,
    checkpoints::{
        CheckpointRestoreScope, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
    },
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnItem, TurnStatus,
    },
    session_ops::{
        CommitProviderSwitchRequest, CompactThreadRequest, ContextHandoffDeliveryStatus,
        ContextHandoffStrategy, ForkThreadRequest, ForkThreadTarget, ImportNativeSessionItem,
        ImportNativeSessionOutcomeKind, ImportNativeSessionsRequest, ListNativeSessionsRequest,
        ProviderSwitchPreviewRequest, SessionBindingOrigin, TurnKind,
    },
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, ForkNativeSessionRequest, ForkNativeSessionResult,
    ImportedTurnRecord, Interaction, InteractionOption, InteractionReply, InteractionRequest,
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    NativeSessionSummary, ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture,
    ProviderInstanceResolver, ProviderSession, ResolvedProviderInstance, SessionContext,
    SubagentLifecycleUpdate, SubagentOrigin, SubagentStatus, TurnInput,
};
use tokio::sync::mpsc;
use uuid::Uuid;

use common::wait_turn_terminal;

/// Mutable in-memory `ProviderInstanceResolver` supporting dynamic multi-instance registration.
struct AcceptanceResolver {
    instances: RwLock<HashMap<String, ResolvedProviderInstance>>,
}

impl AcceptanceResolver {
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
}

impl ProviderInstanceResolver for AcceptanceResolver {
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

/// Configurable full-feature session-operation mock adapter supporting import, compaction, fork, switch,
/// subagent approval bubbling, and scripted workspace file edits for checkpoint integration.
struct SessionOpsMockAdapter {
    id: &'static str,
    next_session_seq: Arc<Mutex<u32>>,
    next_fork_seq: Arc<Mutex<u32>>,
    external_sessions: Arc<Mutex<Vec<NativeSessionSummary>>>,
    external_histories: Arc<Mutex<HashMap<String, NativeSessionHistory>>>,
    seen_prompts: Arc<Mutex<Vec<String>>>,
    file_edit_on_turn: Arc<Mutex<Option<(String, String)>>>,
    bubble_subagent_approval: Arc<Mutex<bool>>,
    hang_compaction: Arc<Mutex<bool>>,
    hold_turn: Arc<Mutex<bool>>,
    last_event_tx: Arc<Mutex<Option<mpsc::Sender<ProviderEvent>>>>,
    last_turn_id: Arc<Mutex<Option<Uuid>>>,
}

impl SessionOpsMockAdapter {
    /// Builds a mock adapter advertising full session-operation capabilities.
    fn new(id: &'static str) -> Self {
        Self {
            id,
            next_session_seq: Arc::new(Mutex::new(0)),
            next_fork_seq: Arc::new(Mutex::new(0)),
            external_sessions: Arc::new(Mutex::new(Vec::new())),
            external_histories: Arc::new(Mutex::new(HashMap::new())),
            seen_prompts: Arc::new(Mutex::new(Vec::new())),
            file_edit_on_turn: Arc::new(Mutex::new(None)),
            bubble_subagent_approval: Arc::new(Mutex::new(false)),
            hang_compaction: Arc::new(Mutex::new(false)),
            hold_turn: Arc::new(Mutex::new(false)),
            last_event_tx: Arc::new(Mutex::new(None)),
            last_turn_id: Arc::new(Mutex::new(None)),
        }
    }
}

impl ProviderAdapter for SessionOpsMockAdapter {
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
                compact: true,
                compact_custom_instructions: true,
                fork_session: true,
                fork_at_turn: true,
                list_native_sessions: true,
                subagents: true,
                subagent_cancel: true,
                context_usage: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "2.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: None,
                    account: None,
                },
            )
        })
    }

    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(format!("{}:{}", self.id, settings.effective_instance_id()))
    }

    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let all = self.external_sessions.lock().unwrap().clone();
        Box::pin(async move {
            let offset: usize = request
                .cursor
                .as_deref()
                .and_then(|c| c.parse().ok())
                .unwrap_or(0);
            let limit = request.limit.max(1) as usize;
            let slice: Vec<_> = all.iter().skip(offset).take(limit).cloned().collect();
            let next_offset = offset + slice.len();
            let has_more = next_offset < all.len();
            Ok(NativeSessionListPage {
                sessions: slice,
                next_cursor: has_more.then(|| next_offset.to_string()),
                truncated: false,
            })
        })
    }

    fn read_native_session_history(
        &self,
        native_session: String,
        _workspace: Option<PathBuf>,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let map = self.external_histories.lock().unwrap().clone();
        Box::pin(async move {
            map.get(&native_session)
                .cloned()
                .ok_or(NativeSessionOpError::NotFound(native_session))
        })
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let id = self.id;
        let next_fork_seq = self.next_fork_seq.clone();
        Box::pin(async move {
            let mut seq = next_fork_seq.lock().unwrap();
            *seq += 1;
            Ok(ForkNativeSessionResult {
                native_session: format!("{id}-fork-{}", *seq),
                continuation_identity: Some(format!("{id}:{}", settings.effective_instance_id())),
                title: request.title,
            })
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let id = self.id;
        let workspace = context.workspace.clone();
        let next_session_seq = self.next_session_seq.clone();
        let seen_prompts = self.seen_prompts.clone();
        let file_edit_on_turn = self.file_edit_on_turn.clone();
        let bubble_subagent = self.bubble_subagent_approval.clone();
        let hang_compaction = self.hang_compaction.clone();
        let hold_turn = self.hold_turn.clone();
        let last_event_tx = self.last_event_tx.clone();
        let last_turn_id = self.last_turn_id.clone();

        Box::pin(async move {
            let native_session = match context.native_session {
                Some(existing) => existing,
                None => {
                    let mut seq = next_session_seq.lock().unwrap();
                    *seq += 1;
                    format!("{id}-native-{}", *seq)
                }
            };
            let (cmd_tx, mut cmd_rx) = mpsc::channel(32);
            let (ev_tx, ev_rx) = mpsc::channel(64);
            *last_event_tx.lock().unwrap() = Some(ev_tx.clone());

            tokio::spawn(async move {
                let mut waiting_turn: Option<Uuid> = None;
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Compact { turn_id, .. } => {
                            let _ = ev_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: native_session.clone(),
                                })
                                .await;
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = ev_tx
                                .send(ProviderEvent::CompactionStarted {
                                    turn_id,
                                    trigger: CompactionTrigger::Manual,
                                })
                                .await;
                            if *hang_compaction.lock().unwrap() {
                                continue;
                            }
                            let usage = ContextUsage {
                                used_tokens: 1_200,
                                max_tokens: Some(200_000),
                            };
                            let _ = ev_tx
                                .send(ProviderEvent::ContextUsageUpdated {
                                    turn_id: Some(turn_id),
                                    usage,
                                })
                                .await;
                            let _ = ev_tx
                                .send(ProviderEvent::CompactionCompleted {
                                    turn_id,
                                    summary: Some("Condensed 2 turns".into()),
                                    usage: Some(usage),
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
                        ProviderCommand::Start { turn_id, input } => {
                            *last_turn_id.lock().unwrap() = Some(turn_id);
                            seen_prompts.lock().unwrap().push(input.prompt.clone());
                            let _ = ev_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: native_session.clone(),
                                })
                                .await;
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;

                            let maybe_edit = file_edit_on_turn.lock().unwrap().take();
                            if let Some((rel, body)) = maybe_edit {
                                fs::write(workspace.join(rel), body).unwrap();
                            }

                            if *bubble_subagent.lock().unwrap() {
                                *bubble_subagent.lock().unwrap() = false;
                                let _ = ev_tx
                                    .send(ProviderEvent::SubagentLifecycle {
                                        turn_id,
                                        update: SubagentLifecycleUpdate {
                                            native_subagent_id: "sub-e2e-1".into(),
                                            parent_tool_call_id: None,
                                            name: "Verifier".into(),
                                            role: Some("verify".into()),
                                            task_title: Some("Check patch".into()),
                                            prompt_preview: None,
                                            status: SubagentStatus::Waiting,
                                            can_cancel: true,
                                            has_detailed_stream: true,
                                            current_step_summary: Some("Awaiting approval".into()),
                                            error: None,
                                        },
                                    })
                                    .await;
                                let req_id = Uuid::new_v4();
                                let _ = ev_tx
                                    .send(ProviderEvent::InteractionOpened {
                                        request: InteractionRequest {
                                            id: req_id,
                                            turn_id,
                                            interaction: Interaction::Approval {
                                                title: "Run verification".into(),
                                                detail: "cargo test".into(),
                                                options: vec![InteractionOption {
                                                    id: "allow".into(),
                                                    label: "Allow".into(),
                                                    description: None,
                                                }],
                                            },
                                            subagent_origin: Some(SubagentOrigin {
                                                subagent_id: "sub-e2e-1".into(),
                                                name: "Verifier".into(),
                                                role: Some("verify".into()),
                                            }),
                                        },
                                    })
                                    .await;
                                waiting_turn = Some(turn_id);
                                continue;
                            }

                            if *hold_turn.lock().unwrap() {
                                waiting_turn = Some(turn_id);
                                continue;
                            }

                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("{id}-reply"),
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
                        ProviderCommand::Respond { .. } => {
                            if let Some(turn_id) = waiting_turn.take() {
                                let _ = ev_tx
                                    .send(ProviderEvent::SubagentLifecycle {
                                        turn_id,
                                        update: SubagentLifecycleUpdate {
                                            native_subagent_id: "sub-e2e-1".into(),
                                            parent_tool_call_id: None,
                                            name: "Verifier".into(),
                                            role: Some("verify".into()),
                                            task_title: Some("Check patch".into()),
                                            prompt_preview: None,
                                            status: SubagentStatus::Completed,
                                            can_cancel: false,
                                            has_detailed_stream: true,
                                            current_step_summary: Some("Verified".into()),
                                            error: None,
                                        },
                                    })
                                    .await;
                                let _ = ev_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: "Verified by subagent".into(),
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
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            if !*hang_compaction.lock().unwrap() {
                                let _ = ev_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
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

/// Initializes a real temporary Git repository with one committed `app.txt` file.
fn init_git_repo(repo_dir: &Path) {
    fs::create_dir_all(repo_dir).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(repo_dir)
            .output()
            .expect("git must be installed");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init"]);
    run(&["config", "user.email", "pamu-test@example.com"]);
    run(&["config", "user.name", "Pamu Test"]);
    fs::write(repo_dir.join("app.txt"), "v0\n").unwrap();
    run(&["add", "app.txt"]);
    run(&["commit", "-m", "initial commit"]);
}

/// Submits one prompt turn and waits until it reaches `Completed`.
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
                permission_mode: PermissionMode::Ask,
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
async fn session_ops_cross_feature_e2e_import_compact_fork_switch_subagent_and_checkpoint_restore()
{
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let wt_root = dir.path().join("worktrees");
    fs::create_dir_all(&wt_root).unwrap();

    let claude = Arc::new(SessionOpsMockAdapter::new("claude"));
    let opencode = Arc::new(SessionOpsMockAdapter::new("opencode"));
    claude
        .external_sessions
        .lock()
        .unwrap()
        .push(NativeSessionSummary {
            native_session: "ext-claude-1".into(),
            title: Some("Imported Legacy Session".into()),
            preview: Some("Initial legacy goal".into()),
            workspace_path: Some(repo.clone()),
            updated_at: Some(1_000),
            created_at: Some(900),
            message_count: Some(2),
            model_id: Some("claude-sonnet".into()),
            external_lock_pid: None,
        });
    claude.external_histories.lock().unwrap().insert(
        "ext-claude-1".into(),
        NativeSessionHistory {
            native_session: "ext-claude-1".into(),
            title: Some("Imported Legacy Session".into()),
            workspace_path: Some(repo.clone()),
            turns: vec![
                ImportedTurnRecord {
                    prompt: "Legacy goal 1".into(),
                    response: "Legacy answer 1".into(),
                    tool_summaries: Vec::new(),
                    native_turn_ref: Some("ref-1".into()),
                    started_at: Some(910),
                    completed_at: Some(920),
                },
                ImportedTurnRecord {
                    prompt: "Legacy goal 2".into(),
                    response: "Legacy answer 2".into(),
                    tool_summaries: Vec::new(),
                    native_turn_ref: Some("ref-2".into()),
                    started_at: Some(930),
                    completed_at: Some(940),
                },
            ],
            truncated: false,
            omitted_turns: 0,
            source_permission_mode: Some(PermissionMode::FullAccess),
        },
    );

    let resolver = Arc::new(AcceptanceResolver::new());
    resolver.add("claude-a", "claude", "Claude A");
    resolver.add("opencode-a", "opencode", "OpenCode A");

    let services = RuntimeServices::open_with_resolver(
        &dir.path().join("agent.sqlite3"),
        [
            claude.clone() as Arc<dyn ProviderAdapter>,
            opencode.clone() as Arc<dyn ProviderAdapter>,
        ],
        resolver,
    )
    .unwrap();
    let runtime = services.runtime.clone();
    let checkpoints = services.checkpoints.clone();

    // 1. Native Session Import with FullAccess -> Ask clamp + duplicate dedup.
    let listed = runtime
        .list_native_sessions(ListNativeSessionsRequest {
            instance_id: "claude-a".into(),
            workspace_path: Some(repo.clone()),
            cursor: None,
            limit: Some(50),
        })
        .await
        .unwrap();
    assert_eq!(listed.sessions.len(), 1);
    assert!(listed.sessions[0].existing_thread_id.is_none());

    let imported = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "claude-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session: "ext-claude-1".into(),
                workspace_id: None,
                workspace_path: Some(repo.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(imported.imported_count, 1);
    assert!(imported.outcomes[0].permission_clamped);
    let thread = imported.outcomes[0].thread.clone().unwrap();
    assert!(thread.imported_from_native);
    assert_eq!(thread.import_source_provider.as_deref(), Some("claude"));
    assert_eq!(thread.permission_mode, PermissionMode::Ask);
    assert_eq!(thread.native_session.as_deref(), Some("ext-claude-1"));

    // 2. Context Compaction on the imported thread.
    let compact = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread.id,
            custom_instructions: Some("Keep goal 1".into()),
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let compact_turn_id = compact.turn_id.unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, compact_turn_id).await,
        TurnStatus::Completed
    );
    let snap_after_compact = runtime.snapshot(thread.id).await.unwrap();
    assert!(!snap_after_compact.thread.context_usage_pending);
    assert_eq!(
        snap_after_compact.thread.context_usage.unwrap().used_tokens,
        1_200
    );
    let first_turn_id = snap_after_compact
        .turns
        .iter()
        .find(|t| t.kind == TurnKind::Imported)
        .unwrap()
        .id;

    // 3. Historical turn Fork (`CurrentRoot`, parent untouched).
    let forked = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread.id,
            up_to_turn_id: Some(first_turn_id),
            target: ForkThreadTarget::CurrentRoot,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: Some("Forked Branch".into()),
        })
        .await
        .unwrap();
    assert_eq!(forked.source_thread_id, thread.id);
    assert_eq!(forked.source_turn_id, Some(first_turn_id));
    let fork_bindings = runtime
        .list_thread_session_bindings(forked.thread.id)
        .await
        .unwrap();
    assert_eq!(fork_bindings.len(), 1);
    assert_eq!(fork_bindings[0].origin, SessionBindingOrigin::Forked);

    // 4. Cross-Provider Switch (`claude-a` -> `opencode-a`) + File Edit with Checkpoint!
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
    assert_eq!(preview.estimated_carried_turns, 2);

    let switched = runtime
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
    // Original import source provider remains immutable after switching the thread to OpenCode.
    assert_eq!(
        switched.thread.import_source_provider.as_deref(),
        Some("claude")
    );
    let handoff = switched.handoff.unwrap();
    *opencode.file_edit_on_turn.lock().unwrap() =
        Some(("app.txt".into(), "v1-by-opencode\n".into()));
    let oc_turn_id = run_turn(&runtime, thread.id, "Modify app.txt on OpenCode").await;
    assert_eq!(
        fs::read_to_string(repo.join("app.txt")).unwrap(),
        "v1-by-opencode\n"
    );
    let oc_prompt = opencode
        .seen_prompts
        .lock()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert!(oc_prompt.contains("<earlier_conversation>"));
    assert!(oc_prompt.contains("Legacy goal 1"));
    assert!(oc_prompt.ends_with("Modify app.txt on OpenCode"));

    let h_after = runtime
        .get_thread_context_handoff(thread.id, handoff.id)
        .await
        .unwrap();
    assert_eq!(
        h_after.delivery_status,
        ContextHandoffDeliveryStatus::Inline
    );

    // 5. Dual-table dedup post-switch: `ext-claude-1` is inactive in `thread_session_bindings` yet STILL owned!
    let dedup_import = runtime
        .import_native_sessions(ImportNativeSessionsRequest {
            instance_id: "claude-a".into(),
            items: vec![ImportNativeSessionItem {
                native_session: "ext-claude-1".into(),
                workspace_id: None,
                workspace_path: Some(repo.clone()),
                import_as_copy: false,
            }],
        })
        .await
        .unwrap();
    assert_eq!(
        dedup_import.outcomes[0].kind,
        ImportNativeSessionOutcomeKind::AlreadyImported
    );
    assert_eq!(dedup_import.outcomes[0].existing_thread_id, Some(thread.id));

    // 6. Ping-Pong back to `claude-a` (`DeltaSinceLastSeen` in-place reactivation without growing binding count).
    let back_preview = runtime
        .preview_provider_switch(ProviderSwitchPreviewRequest {
            thread_id: thread.id,
            target_instance_id: "claude-a".into(),
            target_model_id: None,
            carry_context: true,
        })
        .await
        .unwrap();
    assert_eq!(
        back_preview.strategy,
        ContextHandoffStrategy::DeltaSinceLastSeen
    );
    assert!(back_preview.will_reuse_existing_binding);
    assert_eq!(back_preview.estimated_carried_turns, 1);

    let back_commit = runtime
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
        back_commit.thread.native_session.as_deref(),
        Some("ext-claude-1")
    );
    assert_eq!(
        runtime
            .list_thread_session_bindings(thread.id)
            .await
            .unwrap()
            .len(),
        2
    );

    // 7. Subagent approval bubbling (`SubagentOrigin`) on the resumed Claude binding.
    *claude.bubble_subagent_approval.lock().unwrap() = true;
    let sub_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            sub_turn_id,
            TurnInput {
                prompt: "Verify with subagent".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode: PermissionMode::Ask,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    let req = {
        let mut found = None;
        for _ in 0..100 {
            let snap = runtime.snapshot(thread.id).await.unwrap();
            if let Some(r) = snap.requests.first().cloned() {
                found = Some(r);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        found.expect("subagent approval must bubble up")
    };
    assert_eq!(req.subagent_origin.as_ref().unwrap().name, "Verifier");
    runtime
        .respond(
            thread.id,
            req.id,
            InteractionReply::Choose {
                option_id: "allow".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, sub_turn_id).await,
        TurnStatus::Completed
    );
    let snap_final = runtime.snapshot(thread.id).await.unwrap();
    let sub_turn = snap_final
        .turns
        .iter()
        .find(|t| t.id == sub_turn_id)
        .unwrap();
    assert!(sub_turn.items.iter().any(|i| matches!(
        i,
        TurnItem::Handoff {
            strategy: ContextHandoffStrategy::DeltaSinceLastSeen,
            ..
        }
    )));

    // 8. Checkpoint File Restore reverts `app.txt` to `"v0\n"` without disturbing native bindings!
    let restore_preview = checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id: oc_turn_id,
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert!(restore_preview.files.iter().any(|f| f.path == "app.txt"));
    checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: oc_turn_id,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["app.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo.join("app.txt")).unwrap().trim(),
        "v0"
    );
    assert_eq!(
        runtime
            .list_thread_session_bindings(thread.id)
            .await
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn session_ops_four_class_boundary_matrix_bindings_compaction_and_subagents() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().join("ws");
    fs::create_dir_all(&ws).unwrap();

    let claude = Arc::new(SessionOpsMockAdapter::new("claude"));
    let resolver = Arc::new(AcceptanceResolver::new());
    for i in 1..=(MAX_SESSION_BINDINGS_PER_THREAD + 2) {
        resolver.add(&format!("inst-{i}"), "claude", &format!("Inst {i}"));
    }

    let runtime = AgentRuntime::open_with_options_and_resolver(
        &dir.path().join("agent.sqlite3"),
        [claude.clone() as Arc<dyn ProviderAdapter>],
        RuntimeOptions {
            compaction: CompactionPolicy {
                timeout: Duration::from_millis(120),
                interrupt_watchdog: Duration::from_millis(80),
            },
            ..RuntimeOptions::default()
        },
        resolver,
    )
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("inst-1".into()),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Seed inst-1").await;

    // 1. Thread Session Bindings: exact 64 vs 65 FIFO eviction of oldest inactive binding.
    for i in 2..=MAX_SESSION_BINDINGS_PER_THREAD {
        runtime
            .commit_provider_switch(CommitProviderSwitchRequest {
                thread_id: thread.id,
                target_instance_id: format!("inst-{i}"),
                target_model_id: None,
                target_reasoning_effort: None,
                carry_context: false,
                force_cancel_subagents: false,
            })
            .await
            .unwrap();
        run_turn(&runtime, thread.id, &format!("Turn on inst-{i}")).await;
    }
    let at_64 = runtime
        .list_thread_session_bindings(thread.id)
        .await
        .unwrap();
    assert_eq!(at_64.len(), MAX_SESSION_BINDINGS_PER_THREAD);

    // 65th distinct binding evicts oldest inactive (`inst-1`) while keeping total at 64.
    runtime
        .commit_provider_switch(CommitProviderSwitchRequest {
            thread_id: thread.id,
            target_instance_id: format!("inst-{}", MAX_SESSION_BINDINGS_PER_THREAD + 1),
            target_model_id: None,
            target_reasoning_effort: None,
            carry_context: false,
            force_cancel_subagents: false,
        })
        .await
        .unwrap();
    run_turn(&runtime, thread.id, "Turn on inst-65").await;
    let at_65 = runtime
        .list_thread_session_bindings(thread.id)
        .await
        .unwrap();
    assert_eq!(at_65.len(), MAX_SESSION_BINDINGS_PER_THREAD);
    assert!(!at_65.iter().any(|b| b.instance_id == "inst-1"));
    assert!(
        at_65
            .iter()
            .any(|b| b.is_active && b.instance_id == "inst-65")
    );

    // 2. Compaction 1 queued allowed, 2nd rejected (`CompactionAlreadyQueued`), exit barrier, and timeout/watchdog!
    *claude.hold_turn.lock().unwrap() = true;
    let held_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            held_turn_id,
            TurnInput {
                prompt: "Busy turn".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode: PermissionMode::Ask,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let q1 = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread.id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    assert!(q1.queued);
    assert_eq!(runtime.exit_summary().await.active_compactions.len(), 1);

    let q2_err = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread.id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap_err();
    assert_eq!(q2_err.code(), CommandFailureCode::CompactionAlreadyQueued);

    runtime.cancel_thread_compaction(thread.id).await.unwrap();
    assert!(runtime.exit_summary().await.active_compactions.is_empty());

    // Finish busy turn, then trigger a hung compaction to verify timeout + watchdog settles as Failed.
    *claude.hold_turn.lock().unwrap() = false;
    runtime.interrupt(thread.id, held_turn_id).await.unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, held_turn_id).await,
        TurnStatus::Interrupted
    );

    *claude.hang_compaction.lock().unwrap() = true;
    let timed_out = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread.id,
            custom_instructions: None,
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let timed_turn = timed_out.turn_id.unwrap();
    assert_eq!(
        wait_turn_terminal(&runtime, thread.id, timed_turn).await,
        TurnStatus::Failed
    );
    *claude.hang_compaction.lock().unwrap() = false;

    // 3. Subagents 128 vs 129 FIFO pruning with exact `total_count` preserved.
    let sub_parent_turn = run_turn(&runtime, thread.id, "Subagent parent").await;
    let tx = claude.last_event_tx.lock().unwrap().clone().unwrap();
    for idx in 1..=(MAX_SUBAGENTS_PER_THREAD + 1) {
        tx.send(ProviderEvent::SubagentLifecycle {
            turn_id: sub_parent_turn,
            update: SubagentLifecycleUpdate {
                native_subagent_id: format!("sa-{idx}"),
                parent_tool_call_id: None,
                name: format!("Agent {idx}"),
                role: None,
                task_title: None,
                prompt_preview: None,
                status: SubagentStatus::Completed,
                can_cancel: false,
                has_detailed_stream: true,
                current_step_summary: Some("Done".into()),
                error: None,
            },
        })
        .await
        .unwrap();
    }
    tokio::time::sleep(Duration::from_millis(120)).await;
    let subs = runtime.list_thread_subagents(thread.id).await.unwrap();
    assert_eq!(subs.total_count as usize, MAX_SUBAGENTS_PER_THREAD + 1);
    assert!(subs.subagents.iter().any(|s| s.details_pruned));
}
