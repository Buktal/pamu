//! Black-box integration acceptance tests for `ScheduledTaskService`:
//! hard task/run caps, pre-check gate pass/skip preserving `/command` and `@` references,
//! misfire grace window, three destination modes (`fresh_session` / `new_thread` / `continue_thread`),
//! auto-pause on bound thread archive/delete, one-shot `run_now` vs scheduled `tick`,
//! and workspace protection / relocation / merge.

use crate::common::ProviderCapabilitiesTestExt;

use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    MAX_RUNS_PER_SCHEDULED_TASK, MAX_SCHEDULED_TASKS, RuntimeBuilder, RuntimeError,
    RuntimeServices, StaticManagedWorktreeRoots,
    scheduled_tasks::{
        CreateScheduledTaskInput, SCHEDULED_TASK_RUN_RETENTION_DAYS, ScheduledTaskDestinationMode,
        ScheduledTaskError, ScheduledTaskLifecycleStatus, ScheduledTaskRunStatus,
        ScheduledTaskSkipReason, ScheduledTaskWorktreeConfig, TaskSchedule,
    },
};
use pamu_provider_api::{
    ClaudeInstanceConfig, PermissionMode, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderConfig, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderInstanceConfig, ProviderInstanceResolver, ProviderKind,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance,
    ResolvedRuntimeContext, SessionContext, TurnInput, TurnStatus, WorkspaceReference,
    WorkspaceReferenceKind, compute_config_fingerprint,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Minimal in-memory `ProviderInstanceResolver` registering a single mock `"claude"` instance.
struct TestInstanceResolver {
    data_dir: PathBuf,
    instances: Mutex<HashMap<String, ProviderInstanceConfig>>,
}

impl TestInstanceResolver {
    /// Creates an in-memory resolver seeded with enabled instance `"claude"`.
    fn new(data_dir: PathBuf) -> Arc<Self> {
        let mut map = HashMap::new();
        map.insert(
            "claude".to_string(),
            ProviderInstanceConfig {
                id: "claude".to_string(),
                provider_kind: ProviderKind::Claude,
                display_name: "Claude".to_string(),
                accent_color: Some(ProviderKind::Claude.default_accent_color()),
                enabled: true,
                builtin_default: true,
                environment: Vec::new(),
                config: ProviderConfig::Claude(ClaudeInstanceConfig::default()),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                last_permission_mode: None,
                last_model_id: None,
                last_reasoning_effort: None,
            },
        );
        Arc::new(Self {
            data_dir,
            instances: Mutex::new(map),
        })
    }
}

impl ProviderInstanceResolver for TestInstanceResolver {
    /// Resolves `instance_id` to a synthetic local launch spec without reading host secrets.
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let guard = self.instances.lock().unwrap();
        let instance = guard.get(instance_id).ok_or_else(|| {
            pamu_provider_api::InstanceResolveError::NotFound(instance_id.to_string())
        })?;
        let fingerprint = compute_config_fingerprint(
            instance.provider_kind,
            &instance.config,
            &instance.environment,
        );
        let sanitized_spec = ProviderLaunchSpec {
            provider: instance.provider_kind.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: None,
            server_url: None,
            provider_config: Some(instance.config.clone()),
        };
        let runtime_launch = pamu_provider_api::ResolvedProviderLaunch {
            spec: sanitized_spec.clone(),
            runtime: ResolvedRuntimeContext {
                environment: Vec::new(),
                server_password: None,
                api_key: None,
                data_dir: Some(self.data_dir.clone()),
                config_fingerprint: Some(fingerprint),
                secret_values: Vec::new(),
                acp_registry_launch: None,
            },
        };
        Ok(ResolvedProviderInstance {
            instance_id: instance.id.clone(),
            display_name: instance.display_name.clone(),
            accent_color: instance.accent_color,
            enabled: instance.enabled,
            sanitized_spec,
            runtime_launch,
        })
    }

    /// Reports whether `instance_id` exists in the synthetic store.
    fn exists(&self, instance_id: &str) -> bool {
        self.instances.lock().unwrap().contains_key(instance_id)
    }
}

/// Shared log capturing `(resume_session, TurnInput)` for every dispatched turn.
type RecordedTurns = Arc<Mutex<Vec<(Option<String>, TurnInput)>>>;

/// Recording mock provider capturing received inputs, native session bindings, and optional turn holds.
struct ScheduleMockAdapter {
    received: RecordedTurns,
    session_counter: Arc<AtomicUsize>,
    hold_turns: Arc<AtomicBool>,
    start_barrier: Option<Arc<tokio::sync::Barrier>>,
}

impl ScheduleMockAdapter {
    /// Creates a new recording mock adapter registered under `"claude"`.
    fn new() -> (Arc<Self>, RecordedTurns) {
        Self::with_start_barrier(None)
    }

    /// Creates a recording mock adapter whose turns synchronize at `start_barrier` before finishing.
    fn with_start_barrier(
        start_barrier: Option<Arc<tokio::sync::Barrier>>,
    ) -> (Arc<Self>, RecordedTurns) {
        let received = Arc::new(Mutex::new(Vec::new()));
        let adapter = Arc::new(Self {
            received: Arc::clone(&received),
            session_counter: Arc::new(AtomicUsize::new(0)),
            hold_turns: Arc::new(AtomicBool::new(false)),
            start_barrier,
        });
        (adapter, received)
    }
}

impl ProviderAdapter for ScheduleMockAdapter {
    /// Reports resume-capable mock provider metadata.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Mock",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.resume = true;
            }),
        }
    }

    /// Returns an authenticated synthetic probe status.
    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Mock".into()),
                    account: None,
                },
            )
        })
    }

    /// Records every turn's incoming `resume_session` and `TurnInput` and completes or holds turns.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let received = Arc::clone(&self.received);
        let session_counter = Arc::clone(&self.session_counter);
        let hold_turns = Arc::clone(&self.hold_turns);
        let start_barrier = self.start_barrier.clone();
        let bound_at_connect = context.native_session_id;
        Box::pin(async move {
            let session_num = session_counter.fetch_add(1, Ordering::SeqCst) + 1;
            let native_id = format!("native-sched-{session_num}");
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (ev_tx, ev_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            received
                                .lock()
                                .unwrap()
                                .push((bound_at_connect.clone(), input));
                            let _ = ev_tx
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session_id: native_id.clone(),
                                })
                                .await;
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if let Some(barrier) = start_barrier.as_ref() {
                                barrier.wait().await;
                            }
                            if hold_turns.load(Ordering::SeqCst) {
                                while let Some(next_cmd) = cmd_rx.recv().await {
                                    match next_cmd {
                                        ProviderCommand::Interrupt { turn_id: int_id } => {
                                            let _ = ev_tx
                                                .send(ProviderEvent::TurnFinished {
                                                    turn_id: int_id,
                                                    status: TurnStatus::Interrupted,
                                                    error: None,
                                                    failure: None,
                                                })
                                                .await;
                                            break;
                                        }
                                        ProviderCommand::Shutdown => return,
                                        _ => {}
                                    }
                                }
                                continue;
                            }
                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "done".into(),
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
                        ProviderCommand::Interrupt { turn_id } => {
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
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

/// Opens a fresh isolated `RuntimeServices` bundle plus a registered temp workspace directory.
async fn open_fixture() -> (
    tempfile::TempDir,
    PathBuf,
    Uuid,
    RuntimeServices,
    Arc<ScheduleMockAdapter>,
    RecordedTurns,
) {
    let dir = tempfile::tempdir().unwrap();
    let workspace_dir = dir.path().join("repo");
    fs::create_dir_all(&workspace_dir).unwrap();
    fs::write(workspace_dir.join("README.md"), "# demo\n").unwrap();
    let (adapter, received) = ScheduleMockAdapter::new();
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter.clone() as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(workspace_dir.clone())
        .await
        .unwrap();
    (dir, workspace_dir, ws.id, services, adapter, received)
}

/// Constructs a baseline valid `CreateScheduledTaskInput` targeting `workspace_id`.
fn base_input(workspace_id: Uuid, title: &str) -> CreateScheduledTaskInput {
    CreateScheduledTaskInput {
        workspace_id,
        title: title.to_string(),
        prompt: "/review check README".to_string(),
        rich_prompt_json: None,
        references: Vec::new(),
        schedule: TaskSchedule::Interval {
            every_ms: 60_000,
            anchor_ms: chrono_now_ms() + 60_000,
        },
        destination_mode: ScheduledTaskDestinationMode::FreshSession,
        worktree_config: ScheduledTaskWorktreeConfig::WorkspaceRoot,
        instance_id: "claude".to_string(),
        model_id: None,
        reasoning_effort: None,
        permission_mode: PermissionMode::ReadOnly,
        gate_command: None,
        enabled: true,
    }
}

/// Returns current wall-clock epoch milliseconds.
fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// Polls until the given task's latest run settles out of `Running`.
async fn wait_latest_run_settled(
    services: &RuntimeServices,
    task_id: Uuid,
) -> pamu_agent_runtime::scheduled_tasks::ScheduledTaskRun {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let runs = services.scheduled_tasks.list_runs(task_id).await.unwrap();
        if let Some(latest) = runs.first()
            && latest.status != ScheduledTaskRunStatus::Running
        {
            return latest.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for scheduled run to settle"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn enforces_task_cap_and_run_history_pruning() {
    let (_dir, _ws_dir, ws_id, services, _adapter, _received) = open_fixture().await;
    let mut first_id = Uuid::nil();
    for i in 0..MAX_SCHEDULED_TASKS {
        let created = services
            .scheduled_tasks
            .create(base_input(ws_id, &format!("Task {i}")))
            .await
            .unwrap();
        if i == 0 {
            first_id = created.id;
        }
    }
    let overflow = services
        .scheduled_tasks
        .create(base_input(ws_id, "Overflow"))
        .await
        .unwrap_err();
    assert!(matches!(
        overflow,
        RuntimeError::ScheduledTask(ScheduledTaskError::LimitReached)
    ));

    // Delete all other tasks so pruning stays focused on task 0 across 101 runs.
    let mut input = base_input(ws_id, "Pruned");
    input.gate_command = Some("exit 1".to_string());
    let updated = services
        .scheduled_tasks
        .update(
            pamu_agent_runtime::scheduled_tasks::UpdateScheduledTaskInput {
                id: first_id,
                workspace_id: input.workspace_id,
                title: input.title,
                prompt: input.prompt,
                rich_prompt_json: input.rich_prompt_json,
                references: input.references,
                schedule: input.schedule,
                destination_mode: input.destination_mode,
                worktree_config: input.worktree_config,
                instance_id: input.instance_id,
                model_id: input.model_id,
                reasoning_effort: input.reasoning_effort,
                permission_mode: input.permission_mode,
                gate_command: input.gate_command,
                enabled: input.enabled,
            },
        )
        .await
        .unwrap();

    for _ in 0..=MAX_RUNS_PER_SCHEDULED_TASK {
        let _ = services.scheduled_tasks.run_now(updated.id).await.unwrap();
        let _ = wait_latest_run_settled(&services, updated.id).await;
    }
    let runs = services
        .scheduled_tasks
        .list_runs(updated.id)
        .await
        .unwrap();
    assert_eq!(runs.len(), MAX_RUNS_PER_SCHEDULED_TASK);
}

#[tokio::test]
async fn gate_command_skips_nonzero_and_preserves_prompt_and_refs_on_pass() {
    let (_dir, _ws_dir, ws_id, services, _adapter, received) = open_fixture().await;
    let mut skip_input = base_input(ws_id, "Gate skip");
    skip_input.gate_command = Some("exit 7".to_string());
    let skip_task = services.scheduled_tasks.create(skip_input).await.unwrap();
    let _ = services
        .scheduled_tasks
        .run_now(skip_task.id)
        .await
        .unwrap();
    let skip_run = wait_latest_run_settled(&services, skip_task.id).await;
    assert_eq!(skip_run.status, ScheduledTaskRunStatus::Skipped);
    assert_eq!(
        skip_run.skip_reason,
        Some(ScheduledTaskSkipReason::GateExitNonZero)
    );
    assert_eq!(skip_run.gate_exit_code, Some(7));
    assert!(received.lock().unwrap().is_empty());

    let mut pass_input = base_input(ws_id, "Gate pass");
    pass_input.gate_command = Some("exit 0".to_string());
    pass_input.references = vec![WorkspaceReference {
        relative_path: "README.md".to_string(),
        label: "README.md".to_string(),
        kind: WorkspaceReferenceKind::File,
    }];
    let pass_task = services.scheduled_tasks.create(pass_input).await.unwrap();
    let _ = services
        .scheduled_tasks
        .run_now(pass_task.id)
        .await
        .unwrap();
    let pass_run = wait_latest_run_settled(&services, pass_task.id).await;
    assert_eq!(pass_run.status, ScheduledTaskRunStatus::Succeeded);
    let captured = received.lock().unwrap().clone();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].1.prompt, "/review check README");
    assert_eq!(captured[0].1.references.len(), 1);
    assert_eq!(captured[0].1.references[0].relative_path, "README.md");
}

#[tokio::test]
async fn misfire_grace_and_once_manual_vs_scheduled_semantics() {
    let (_dir, _ws_dir, ws_id, services, _adapter, received) = open_fixture().await;
    let now_ms = chrono_now_ms();
    let mut once_input = base_input(ws_id, "One-shot");
    once_input.schedule = TaskSchedule::Once {
        run_at_ms: now_ms + 3_600_000,
    };
    let once = services.scheduled_tasks.create(once_input).await.unwrap();
    let original_next = once.next_run_at;

    // Manual run_now must leave enabled=true and preserve next_run_at.
    let _ = services.scheduled_tasks.run_now(once.id).await.unwrap();
    let _ = wait_latest_run_settled(&services, once.id).await;
    let after_manual = services
        .scheduled_tasks
        .list(Some(ws_id))
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.id == once.id)
        .unwrap();
    assert!(after_manual.enabled);
    assert_eq!(after_manual.next_run_at, original_next);

    // Late tick beyond 15m grace skips with MissedWindow and completes Once.
    services
        .scheduled_tasks
        .tick(original_next.unwrap() + 1_000_000)
        .await
        .unwrap();
    let after_late = services
        .scheduled_tasks
        .list(Some(ws_id))
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.id == once.id)
        .unwrap();
    assert!(!after_late.enabled);
    assert_eq!(
        after_late.lifecycle_status,
        ScheduledTaskLifecycleStatus::Completed
    );
    let runs = services.scheduled_tasks.list_runs(once.id).await.unwrap();
    assert_eq!(
        runs[0].skip_reason,
        Some(ScheduledTaskSkipReason::MissedWindow)
    );
    assert_eq!(received.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn destination_modes_busy_skip_and_archive_auto_pause() {
    let (_dir, _ws_dir, ws_id, services, adapter, received) = open_fixture().await;

    // FreshSession reuses the same bound_thread_id while resetting native_session (resume_session = None).
    let mut fresh_input = base_input(ws_id, "Fresh");
    fresh_input.destination_mode = ScheduledTaskDestinationMode::FreshSession;
    let fresh = services.scheduled_tasks.create(fresh_input).await.unwrap();
    let _ = services.scheduled_tasks.run_now(fresh.id).await.unwrap();
    let r1 = wait_latest_run_settled(&services, fresh.id).await;
    let _ = services.scheduled_tasks.run_now(fresh.id).await.unwrap();
    let r2 = wait_latest_run_settled(&services, fresh.id).await;
    assert_eq!(r1.thread_id, r2.thread_id);
    {
        let log = received.lock().unwrap();
        assert_eq!(log[0].0, None);
        assert_eq!(log[1].0, None);
    }

    // NewThread always creates a distinct thread.
    let mut new_input = base_input(ws_id, "New thread");
    new_input.destination_mode = ScheduledTaskDestinationMode::NewThread;
    let new_task = services.scheduled_tasks.create(new_input).await.unwrap();
    let _ = services.scheduled_tasks.run_now(new_task.id).await.unwrap();
    let n1 = wait_latest_run_settled(&services, new_task.id).await;
    let _ = services.scheduled_tasks.run_now(new_task.id).await.unwrap();
    let n2 = wait_latest_run_settled(&services, new_task.id).await;
    assert_ne!(n1.thread_id, n2.thread_id);

    // ContinueThread skips when bound thread is busy and auto-pauses when bound thread is archived.
    let mut cont_input = base_input(ws_id, "Continue");
    cont_input.destination_mode = ScheduledTaskDestinationMode::ContinueThread;
    let cont = services.scheduled_tasks.create(cont_input).await.unwrap();
    let _ = services.scheduled_tasks.run_now(cont.id).await.unwrap();
    let c1 = wait_latest_run_settled(&services, cont.id).await;
    let bound_id = c1.thread_id.unwrap();

    adapter.hold_turns.store(true, Ordering::SeqCst);
    let held_turn_id = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            bound_id,
            held_turn_id,
            TurnInput {
                prompt: "hold".into(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    let _ = services.scheduled_tasks.run_now(cont.id).await.unwrap();
    let busy_run = wait_latest_run_settled(&services, cont.id).await;
    assert_eq!(
        busy_run.skip_reason,
        Some(ScheduledTaskSkipReason::ThreadBusy)
    );

    adapter.hold_turns.store(false, Ordering::SeqCst);
    let _ = services.runtime.interrupt(bound_id, held_turn_id).await;
    let _ = crate::common::wait_turn_terminal(&services.runtime, bound_id, held_turn_id).await;
    let mut changed_rx = services.scheduled_tasks.subscribe_changed();
    let _ = services.runtime.archive_thread(bound_id).await.unwrap();
    let changed = tokio::time::timeout(Duration::from_secs(2), changed_rx.recv())
        .await
        .expect("archive_thread must emit scheduled tasks changed notification")
        .expect("changed channel must remain open");
    assert_eq!(changed.task_id, None);

    let after_archive = services
        .scheduled_tasks
        .list(Some(ws_id))
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.id == cont.id)
        .unwrap();
    assert!(!after_archive.enabled);
    assert_eq!(after_archive.bound_thread_id, None);
}

#[tokio::test]
async fn workspace_relocate_preserves_and_remove_cascades_scheduled_tasks() {
    let (dir, _ws_dir, ws_id, services, _adapter, _received) = open_fixture().await;
    let task = services
        .scheduled_tasks
        .create(base_input(ws_id, "Ws cascade"))
        .await
        .unwrap();

    let preview = services
        .runtime
        .preview_workspace_remove(ws_id)
        .await
        .unwrap();
    assert_eq!(preview.scheduled_task_count, 1);

    let moved_dir = dir.path().join("repo-moved");
    fs::create_dir_all(&moved_dir).unwrap();
    let relocated = services
        .runtime
        .relocate_workspace(ws_id, moved_dir.clone())
        .await
        .unwrap();
    let listed = services
        .scheduled_tasks
        .list(Some(relocated.id))
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, task.id);
    assert_eq!(listed[0].workspace_path, relocated.path);

    // Removing the workspace cascades scheduled tasks without touching its directory on disk.
    services
        .runtime
        .remove_workspace(relocated.id)
        .await
        .unwrap();
    assert!(
        services
            .scheduled_tasks
            .list(Some(relocated.id))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        moved_dir.is_dir(),
        "removing a workspace must never delete its directory on disk"
    );
}

#[tokio::test]
async fn run_history_retention_keeps_at_bound_and_prunes_over_bound() {
    let (dir, _ws_dir, ws_id, services, _adapter, _received) = open_fixture().await;
    let mut input = base_input(ws_id, "Retention bound");
    input.gate_command = Some("exit 1".to_string());
    let task = services.scheduled_tasks.create(input).await.unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    drop(services);

    // Seed one run safely within 90 days and one run strictly beyond 90 days while closed.
    let now_ms = chrono_now_ms();
    let retention_ms = SCHEDULED_TASK_RUN_RETENTION_DAYS * 86_400_000;
    let retained_id = Uuid::new_v4();
    let expired_id = Uuid::new_v4();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        for (run_id, started_at) in [
            (retained_id, now_ms - retention_ms + 30_000),
            (expired_id, now_ms - retention_ms - 1_000),
        ] {
            conn.execute(
                "INSERT INTO scheduled_task_runs (
                     id, task_id, trigger_kind, scheduled_at, status, skip_reason,
                     gate_exit_code, gate_output, error_message, thread_id, turn_id,
                     started_at, completed_at
                 ) VALUES (?1, ?2, 'manual', NULL, 'skipped', 'gate_exit_non_zero',
                           1, NULL, NULL, NULL, NULL, ?3, ?3)",
                rusqlite::params![run_id, task.id, started_at],
            )
            .unwrap();
        }
    }

    let (adapter, _received) = ScheduleMockAdapter::new();
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let reopened = RuntimeBuilder::new(db_path, [adapter as Arc<dyn ProviderAdapter>])
        .instance_resolver(resolver)
        .build_services()
        .unwrap();
    let _ = reopened.scheduled_tasks.run_now(task.id).await.unwrap();
    let _ = wait_latest_run_settled(&reopened, task.id).await;
    let runs = reopened.scheduled_tasks.list_runs(task.id).await.unwrap();
    assert!(runs.iter().any(|run| run.id == retained_id));
    assert!(!runs.iter().any(|run| run.id == expired_id));
}

#[tokio::test]
async fn new_worktree_setup_hook_trust_and_ephemeral_reclamation() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("repo");
    let managed_root = dir.path().join("worktrees");
    fs::create_dir_all(&managed_root).unwrap();
    crate::common::clone_template_git_repo(&ws_dir);
    fs::create_dir_all(ws_dir.join(".pamu")).unwrap();
    fs::write(
        ws_dir.join(".pamu").join("worktree-setup.json"),
        r#"{"setupCommand":"echo ran > hook.txt"}"#,
    )
    .unwrap();
    crate::common::run_git(&ws_dir, &["add", ".pamu/worktree-setup.json"]);
    crate::common::run_git(&ws_dir, &["commit", "-m", "add setup hook"]);

    let (adapter, _received) = ScheduleMockAdapter::new();
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([managed_root])))
    .build_services()
    .unwrap();
    let ws = services.runtime.register_workspace(ws_dir).await.unwrap();

    let mut input = base_input(ws.id, "Worktree hook");
    input.destination_mode = ScheduledTaskDestinationMode::ContinueThread;
    input.worktree_config = ScheduledTaskWorktreeConfig::NewWorktree {
        start_ref: None,
        branch_name: None,
    };
    let task = services.scheduled_tasks.create(input).await.unwrap();

    // Auto-run disabled: hook is skipped, clean ephemeral worktree is reclaimed, and thread detaches to root.
    let _ = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let first_run = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(first_run.status, ScheduledTaskRunStatus::Succeeded);
    let thread_id = first_run.thread_id.unwrap();
    let after_first = services.runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(after_first.thread.worktree_path, None);
    assert!(
        services
            .worktrees
            .list(ws.id)
            .await
            .unwrap()
            .worktrees
            .is_empty()
    );

    // Enable workspace-level `auto_run_worktree_setup` and change script content: hook still runs automatically.
    services
        .runtime
        .set_workspace_auto_run_worktree_setup(ws.id, true)
        .await
        .unwrap();
    let ws_repo_path = ws.path.clone();
    fs::write(
        ws_repo_path.join(".pamu").join("worktree-setup.json"),
        r#"{"setupCommand":"echo updated > hook.txt"}"#,
    )
    .unwrap();
    crate::common::run_git(&ws_repo_path, &["add", ".pamu/worktree-setup.json"]);
    crate::common::run_git(&ws_repo_path, &["commit", "-m", "update setup hook"]);

    let _ = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let second_run = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(second_run.status, ScheduledTaskRunStatus::Succeeded);
    assert_eq!(second_run.thread_id, Some(thread_id));
    let after_second = services.runtime.snapshot(thread_id).await.unwrap();
    let kept_wt = after_second
        .thread
        .worktree_path
        .expect("dirty ephemeral worktree must stay attached");
    assert_eq!(
        fs::read_to_string(kept_wt.join("hook.txt")).unwrap().trim(),
        "updated"
    );
}

#[tokio::test]
async fn dispatches_more_than_three_unrelated_workspaces_concurrently() {
    const WORKSPACE_COUNT: usize = 5;
    let dir = tempfile::tempdir().unwrap();
    let barrier = Arc::new(tokio::sync::Barrier::new(WORKSPACE_COUNT));
    let (adapter, received) = ScheduleMockAdapter::with_start_barrier(Some(barrier));
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build_services()
    .unwrap();

    let due_at = chrono_now_ms() + 10_000;
    let mut task_ids = Vec::with_capacity(WORKSPACE_COUNT);
    for idx in 0..WORKSPACE_COUNT {
        let ws_dir = dir.path().join(format!("repo-{idx}"));
        fs::create_dir_all(&ws_dir).unwrap();
        let ws = services.runtime.register_workspace(ws_dir).await.unwrap();
        let mut input = base_input(ws.id, &format!("Parallel task {idx}"));
        input.schedule = TaskSchedule::Once { run_at_ms: due_at };
        let created = services.scheduled_tasks.create(input).await.unwrap();
        task_ids.push(created.id);
    }

    // All 5 workspaces must enter ProviderCommand::Start concurrently to release the barrier.
    tokio::time::timeout(
        Duration::from_secs(5),
        services.scheduled_tasks.tick(due_at),
    )
    .await
    .expect("tick must not block waiting on slow dispatches")
    .unwrap();

    for task_id in task_ids {
        let run = wait_latest_run_settled(&services, task_id).await;
        assert_eq!(run.status, ScheduledTaskRunStatus::Succeeded);
    }
    assert_eq!(received.lock().unwrap().len(), WORKSPACE_COUNT);
    assert_eq!(services.scheduled_tasks.active_pre_turn_count(), 0);
}

#[tokio::test]
async fn pre_turn_gate_command_skips_exit_barrier_and_reaps_on_shutdown() {
    let (_dir, ws_dir, ws_id, services, _adapter, received) = open_fixture().await;
    let pid_file = ws_dir.join("gate.pid");
    let pid_path = pid_file.to_string_lossy().into_owned();
    let gate_cmd = if cfg!(windows) {
        let escaped = pid_path.replace('\'', "''");
        format!(
            "powershell -NoProfile -Command \"Set-Content -Path '{escaped}' -Value $PID -NoNewline; Start-Sleep -Seconds 30\""
        )
    } else {
        let escaped = pid_path.replace('\'', "'\\''");
        format!("echo $$ > '{escaped}'; exec sleep 30")
    };

    let mut input = base_input(ws_id, "Long gate");
    input.gate_command = Some(gate_cmd);
    let task = services.scheduled_tasks.create(input).await.unwrap();
    let _run_id = services.scheduled_tasks.run_now(task.id).await.unwrap();

    let pid_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let gate_pid: u32 = loop {
        if let Ok(raw) = fs::read_to_string(&pid_file)
            && let Ok(pid) = raw.trim().parse::<u32>()
        {
            break pid;
        }
        assert!(
            tokio::time::Instant::now() < pid_deadline,
            "timed out waiting for gate_command subprocess to record PID"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    assert!(pamu_platform::process::is_process_alive(gate_pid));
    assert_eq!(services.scheduled_tasks.active_pre_turn_count(), 1);

    let summary = services.runtime.exit_summary().await;
    assert!(
        !summary.has_pending_work(),
        "scheduled task pre-turn checks must not trigger exit confirmation"
    );

    let _outcome = tokio::time::timeout(Duration::from_secs(5), services.runtime.shutdown())
        .await
        .expect("shutdown must cancel gate_command promptly without waiting 30s");

    assert_eq!(services.scheduled_tasks.active_pre_turn_count(), 0);
    let latest = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(latest.status, ScheduledTaskRunStatus::Interrupted);
    assert!(received.lock().unwrap().is_empty());

    let reap_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while pamu_platform::process::is_process_alive(gate_pid) {
        assert!(
            tokio::time::Instant::now() < reap_deadline,
            "gate_command subprocess PID {gate_pid} was not reaped after shutdown"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn scheduled_task_new_worktree_headless_setup_injects_pamu_context_env_vars() {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("repo");
    let managed_root = dir.path().join("worktrees");
    fs::create_dir_all(&managed_root).unwrap();
    crate::common::clone_template_git_repo(&ws_dir);

    let setup_script = if cfg!(windows) {
        "(echo ROOT=%PAMU_ROOT_PATH%&echo WT=%PAMU_WORKTREE_PATH%&echo BRANCH=%PAMU_BRANCH%&echo BUCKET=%PAMU_WORKTREE_BUCKET%) > headless-setup-env.txt"
    } else {
        "printf 'ROOT=%s\\nWT=%s\\nBRANCH=%s\\nBUCKET=%s\\n' \"$PAMU_ROOT_PATH\" \"$PAMU_WORKTREE_PATH\" \"$PAMU_BRANCH\" \"$PAMU_WORKTREE_BUCKET\" > headless-setup-env.txt"
    };
    fs::create_dir_all(ws_dir.join(".pamu")).unwrap();
    fs::write(
        ws_dir.join(".pamu").join("worktree-setup.json"),
        serde_json::json!({ "setupCommand": setup_script }).to_string(),
    )
    .unwrap();
    crate::common::run_git(&ws_dir, &["add", ".pamu/worktree-setup.json"]);
    crate::common::run_git(&ws_dir, &["commit", "-m", "add setup env hook"]);

    let (adapter, _received) = ScheduleMockAdapter::new();
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([managed_root])))
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(ws_dir.clone())
        .await
        .unwrap();
    services
        .runtime
        .set_workspace_auto_run_worktree_setup(ws.id, true)
        .await
        .unwrap();

    let mut input = base_input(ws.id, "Headless setup env");
    input.destination_mode = ScheduledTaskDestinationMode::ContinueThread;
    input.worktree_config = ScheduledTaskWorktreeConfig::NewWorktree {
        start_ref: None,
        branch_name: Some("sched/setup-env".into()),
    };
    let task = services.scheduled_tasks.create(input).await.unwrap();

    let _ = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let run = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(run.status, ScheduledTaskRunStatus::Succeeded);

    let thread_id = run.thread_id.expect("thread created");
    let snap = services.runtime.snapshot(thread_id).await.unwrap();
    let wt_dir = snap
        .thread
        .worktree_path
        .expect("dirty ephemeral worktree must stay attached");
    let listed = services.worktrees.list(ws.id).await.unwrap();
    let wt_info = listed
        .worktrees
        .iter()
        .find(|entry| entry.branch.as_deref() == Some("sched/setup-env"))
        .expect("managed worktree info for sched/setup-env");

    let canonical_root = dunce::canonicalize(&ws_dir).unwrap();
    let canonical_wt = dunce::canonicalize(&wt_dir).unwrap();
    let recorded = fs::read_to_string(wt_dir.join("headless-setup-env.txt")).unwrap();
    let lines: Vec<&str> = recorded.lines().map(str::trim).collect();
    assert_eq!(
        lines,
        vec![
            format!("ROOT={}", canonical_root.to_string_lossy()),
            format!("WT={}", canonical_wt.to_string_lossy()),
            "BRANCH=sched/setup-env".to_string(),
            format!("BUCKET={}", wt_info.bucket),
        ]
    );

    services.runtime.shutdown().await;
}

#[tokio::test]
async fn due_queries_exclude_running_tasks_while_preserving_never_run_tasks() {
    let (_dir, _ws_dir, ws_id, services, adapter, _received) = open_fixture().await;
    let now_ms = chrono_now_ms();

    // Task A is never run (last_run_status IS NULL) and due at now + 10s.
    let mut input_a = base_input(ws_id, "Task A running");
    input_a.schedule = TaskSchedule::Once {
        run_at_ms: now_ms + 10_000,
    };
    let task_a = services.scheduled_tasks.create(input_a).await.unwrap();

    // Task B is never run (last_run_status IS NULL) and due later at now + 60s.
    let mut input_b = base_input(ws_id, "Task B never run");
    input_b.schedule = TaskSchedule::Once {
        run_at_ms: now_ms + 60_000,
    };
    let task_b = services.scheduled_tasks.create(input_b).await.unwrap();

    // Both tasks are never-run (`last_run_status IS NULL`); earliest due must be Task A.
    assert_eq!(
        services.scheduled_tasks.earliest_due_at().await.unwrap(),
        task_a.next_run_at
    );

    // Hold Task A in a running manual execution while its scheduled slot becomes overdue.
    adapter.hold_turns.store(true, Ordering::SeqCst);
    let _run_id = services.scheduled_tasks.run_now(task_a.id).await.unwrap();

    // While Task A is running, earliest_due_at must skip Task A and return Task B's slot.
    assert_eq!(
        services.scheduled_tasks.earliest_due_at().await.unwrap(),
        task_b.next_run_at
    );

    // Even if tick is called past Task A's misfire window, Task A must NOT be skipped or re-dispatched.
    services
        .scheduled_tasks
        .tick(task_a.next_run_at.unwrap() + 1_000_000)
        .await
        .unwrap();
    let runs_a = services.scheduled_tasks.list_runs(task_a.id).await.unwrap();
    assert_eq!(runs_a.len(), 1);
    assert_eq!(runs_a[0].status, ScheduledTaskRunStatus::Running);

    // Task B (never-run) WAS due at that timestamp and must be skipped cleanly as MissedWindow.
    let runs_b = services.scheduled_tasks.list_runs(task_b.id).await.unwrap();
    assert_eq!(runs_b.len(), 1);
    assert_eq!(
        runs_b[0].skip_reason,
        Some(ScheduledTaskSkipReason::MissedWindow)
    );

    // With Task B completed and Task A still running, earliest_due_at must be None (zero busy spin).
    assert_eq!(
        services.scheduled_tasks.earliest_due_at().await.unwrap(),
        None
    );

    // Interrupt Task A's held turn so it settles cleanly; its pending Once slot becomes visible again.
    adapter.hold_turns.store(false, Ordering::SeqCst);
    let _ = services.runtime.shutdown().await;
}

#[tokio::test]
async fn worktree_setup_hook_uses_independent_timeout_executes_multiline_and_preserves_failure_output()
 {
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("repo");
    let managed_root = dir.path().join("worktrees");
    fs::create_dir_all(&managed_root).unwrap();
    crate::common::clone_template_git_repo(&ws_dir);
    fs::create_dir_all(ws_dir.join(".pamu")).unwrap();

    // Multiline hook that sleeps ~450ms (longer than gate_timeout=150ms) and writes two files.
    let multiline_pass = if cfg!(windows) {
        "echo first > first.txt\npowershell -NoProfile -Command \"Start-Sleep -Milliseconds 450\"\necho second > second.txt"
    } else {
        "echo first > first.txt\nsleep 0.45\necho second > second.txt"
    };
    fs::write(
        ws_dir.join(".pamu").join("worktree-setup.json"),
        serde_json::to_string(&serde_json::json!({ "setupCommand": multiline_pass })).unwrap(),
    )
    .unwrap();
    crate::common::run_git(&ws_dir, &["add", ".pamu/worktree-setup.json"]);
    crate::common::run_git(&ws_dir, &["commit", "-m", "add multiline setup hook"]);

    let (adapter, _received) = ScheduleMockAdapter::new();
    let resolver = TestInstanceResolver::new(dir.path().to_path_buf());
    let mut options = pamu_agent_runtime::RuntimeServicesOptions::default();
    options.scheduled_task.gate_timeout = Duration::from_millis(150);
    options.scheduled_task.worktree_setup_timeout = Duration::from_secs(15);

    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([managed_root])))
    .services_options(options)
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(ws_dir.clone())
        .await
        .unwrap();
    services
        .runtime
        .set_workspace_auto_run_worktree_setup(ws.id, true)
        .await
        .unwrap();

    let mut input = base_input(ws.id, "Multiline worktree setup");
    input.destination_mode = ScheduledTaskDestinationMode::ContinueThread;
    input.worktree_config = ScheduledTaskWorktreeConfig::NewWorktree {
        start_ref: None,
        branch_name: None,
    };
    let task = services.scheduled_tasks.create(input).await.unwrap();

    let _ = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let pass_run = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(
        pass_run.status,
        ScheduledTaskRunStatus::Succeeded,
        "multiline setup hook exceeding gate_timeout must succeed under independent worktree_setup_timeout: {pass_run:?}"
    );
    let thread_id = pass_run.thread_id.unwrap();
    let snap = services.runtime.snapshot(thread_id).await.unwrap();
    let wt_path = snap
        .thread
        .worktree_path
        .expect("dirty ephemeral worktree must stay attached");
    assert_eq!(
        fs::read_to_string(wt_path.join("first.txt"))
            .unwrap()
            .trim(),
        "first"
    );
    assert_eq!(
        fs::read_to_string(wt_path.join("second.txt"))
            .unwrap()
            .trim(),
        "second"
    );

    // Multiline failing setup hook must preserve exit code and scrubbed output.
    let multiline_fail = if cfg!(windows) {
        "echo setup-step-1\necho api_key=synthetic-setup-secret 1>&2\nexit /b 17"
    } else {
        "echo setup-step-1\necho api_key=synthetic-setup-secret >&2\nexit 17"
    };
    fs::write(
        ws_dir.join(".pamu").join("worktree-setup.json"),
        serde_json::to_string(&serde_json::json!({ "setupCommand": multiline_fail })).unwrap(),
    )
    .unwrap();
    crate::common::run_git(&ws_dir, &["add", ".pamu/worktree-setup.json"]);
    crate::common::run_git(&ws_dir, &["commit", "-m", "add failing setup hook"]);

    let _ = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let fail_run = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(fail_run.status, ScheduledTaskRunStatus::Failed);
    assert_eq!(fail_run.gate_exit_code, Some(17));
    assert!(
        fail_run
            .error_message
            .as_deref()
            .is_some_and(|msg| msg.contains("17")),
        "expected exit code 17 in error_message: {:?}",
        fail_run.error_message
    );
    let output = fail_run
        .gate_output
        .expect("failed setup hook must retain scrubbed output");
    assert!(output.contains("setup-step-1"), "output was: {output}");
    assert!(
        !output.contains("synthetic-setup-secret"),
        "secret must be scrubbed from setup output: {output}"
    );
}

#[tokio::test]
async fn delete_cancels_in_flight_gate_and_interrupts_active_turn() {
    let (_dir, ws_dir, ws_id, services, adapter, received) = open_fixture().await;
    let pid_file = ws_dir.join("delete-gate.pid");
    let pid_path = pid_file.to_string_lossy().into_owned();
    let gate_cmd = if cfg!(windows) {
        let escaped = pid_path.replace('\'', "''");
        format!(
            "powershell -NoProfile -Command \"Set-Content -Path '{escaped}' -Value $PID -NoNewline; Start-Sleep -Seconds 30\""
        )
    } else {
        let escaped = pid_path.replace('\'', "'\\''");
        format!("echo $$ > '{escaped}'; exec sleep 30")
    };

    let mut gate_input = base_input(ws_id, "Delete during gate");
    gate_input.gate_command = Some(gate_cmd);
    let gate_task = services.scheduled_tasks.create(gate_input).await.unwrap();
    let _run_id = services
        .scheduled_tasks
        .run_now(gate_task.id)
        .await
        .unwrap();

    let pid_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let gate_pid: u32 = loop {
        if let Ok(raw) = fs::read_to_string(&pid_file)
            && let Ok(pid) = raw.trim().parse::<u32>()
        {
            break pid;
        }
        assert!(
            tokio::time::Instant::now() < pid_deadline,
            "timed out waiting for gate_command subprocess PID"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    assert!(pamu_platform::process::is_process_alive(gate_pid));

    // Deleting the running task must immediately cancel the gate subprocess without dispatching a turn.
    assert!(services.scheduled_tasks.delete(gate_task.id).await.unwrap());
    let reap_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while pamu_platform::process::is_process_alive(gate_pid) {
        assert!(
            tokio::time::Instant::now() < reap_deadline,
            "gate_command subprocess PID {gate_pid} was not reaped after task deletion"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let pre_turn_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while services.scheduled_tasks.active_pre_turn_count() > 0 {
        assert!(
            tokio::time::Instant::now() < pre_turn_deadline,
            "active_pre_turn_count did not settle to 0 after task deletion"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(received.lock().unwrap().is_empty());

    // Deleting a task while its agent turn is actively running must interrupt the turn promptly.
    adapter.hold_turns.store(true, Ordering::SeqCst);
    let turn_task = services
        .scheduled_tasks
        .create(base_input(ws_id, "Delete during turn"))
        .await
        .unwrap();
    let _run_id2 = services
        .scheduled_tasks
        .run_now(turn_task.id)
        .await
        .unwrap();
    let started_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while received.lock().unwrap().is_empty() {
        assert!(
            tokio::time::Instant::now() < started_deadline,
            "timed out waiting for scheduled turn to start"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let threads = services.runtime.threads().await.unwrap();
    let thread_id = threads[0].id;

    assert!(services.scheduled_tasks.delete(turn_task.id).await.unwrap());
    let interrupt_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let snap = services.runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .first()
            .is_some_and(|t| t.status == TurnStatus::Interrupted)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < interrupt_deadline,
            "deleting a scheduled task with an active turn must interrupt the turn: {:?}",
            snap.turns.first().map(|t| t.status)
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    adapter.hold_turns.store(false, Ordering::SeqCst);
}

#[tokio::test]
async fn run_now_returns_error_when_run_persistence_fails_and_releases_claim() {
    let (dir, _ws_dir, ws_id, services, _adapter, received) = open_fixture().await;
    let task = services
        .scheduled_tasks
        .create(base_input(ws_id, "Persistence failure"))
        .await
        .unwrap();
    let db_path = dir.path().join("agent.sqlite3");

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_sched_run_insert
             BEFORE INSERT ON scheduled_task_runs
             BEGIN
                 SELECT RAISE(ABORT, 'simulated persistence failure');
             END;",
        )
        .unwrap();
    }

    let err = services.scheduled_tasks.run_now(task.id).await.expect_err(
        "run_now must propagate persistence errors instead of returning an unpersisted run ID",
    );
    assert!(
        !matches!(
            err,
            RuntimeError::ScheduledTask(ScheduledTaskError::AlreadyRunning)
        ),
        "unexpected AlreadyRunning error: {err:?}"
    );
    assert!(received.lock().unwrap().is_empty());
    assert!(
        services
            .scheduled_tasks
            .list_runs(task.id)
            .await
            .unwrap()
            .is_empty()
    );

    // Once storage recovers, the failed claim must have been released so run_now succeeds cleanly.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("DROP TRIGGER fail_sched_run_insert;")
            .unwrap();
    }
    let _run_id = services.scheduled_tasks.run_now(task.id).await.unwrap();
    let settled = wait_latest_run_settled(&services, task.id).await;
    assert_eq!(settled.status, ScheduledTaskRunStatus::Succeeded);
}
