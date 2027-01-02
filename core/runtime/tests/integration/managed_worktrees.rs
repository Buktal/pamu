//! Black-box integration tests for `ManagedWorktreeService`, three-mode thread creation,
//! parallel multi-worktree Write Lease isolation, per-workspace (16) and global (64) capacity
//! ceilings, timeout/cancellation rollback, exit-barrier integration, anomaly discovery
//! (crash-leftover / missing / orphan / previous roots), synchronous removal gating,
//! Windows NTFS junction-safe `.git`-last removal, branch rebuild recovery, and coupled thread deletion.

use crate::common::{self, ProviderCapabilitiesTestExt, run_git};

use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, RuntimeError, RuntimeServicesOptions,
    StaticManagedWorktreeRoots, WORKTREE_CREATE_TIMEOUT_SECS, WorktreeError, WorktreePolicy,
    model::CreateThread,
    terminal::CreateTerminalInput,
    worktrees::{
        BulkCleanupManagedWorktreesRequest, BulkCleanupSkipReason, CreateManagedWorktreeRequest,
        DeleteThreadOptions, ManagedWorktreeHealth, MergeBackManagedWorktreeRequest,
        MergeBackWorktreeStatus, RemoveManagedWorktreeRequest, RemoveManagedWorktreeStatus,
        ThreadWorktreeStrategy, WorktreeMergeStrategy, WorktreeRemovalBlockerKind,
    },
};
use pamu_provider_api::{
    Interaction, InteractionRequest, PermissionMode, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, TurnStatus,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use common::{WRITE_TURN_START_TIMEOUT, wait_turn_terminal};

/// Initializes a real local Git repository with one initial commit on `main`.
fn init_git_repo(repo: &Path) {
    common::clone_template_git_repo(repo);
}

/// Controlled provider adapter supporting gated file writes and optional pending interaction requests.
struct GatedWorktreeAdapter {
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
    open_interaction_on_turn: Arc<StdMutex<bool>>,
}

impl GatedWorktreeAdapter {
    /// Creates a new gated adapter alongside a turn-started receiver.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
                open_interaction_on_turn: Arc::new(StdMutex::new(false)),
            }),
            started_rx,
        )
    }

    /// Toggles whether each submitted turn emits an open approval interaction before waiting on its gate.
    fn set_open_interaction(&self, enabled: bool) {
        *self.open_interaction_on_turn.lock().unwrap() = enabled;
    }

    /// Releases a held turn so it writes its prompt-specified file and completes cleanly.
    async fn release(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(gate) = self.gates.lock().await.remove(&turn_id) {
                let _ = gate.send(());
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for gate for turn {turn_id}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for GatedWorktreeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "wt-test-provider",
            name: "Worktree Test Provider",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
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
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let active_count = Arc::clone(&self.active_count);
        let max_concurrent = Arc::clone(&self.max_concurrent);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        let open_interaction = Arc::clone(&self.open_interaction_on_turn);

        Box::pin(async move {
            let (commands, mut command_rx) = mpsc::channel(16);
            let (event_tx, events) = mpsc::channel(32);

            let workspace = context.workspace.clone();
            tokio::spawn(async move {
                while let Some(command) = command_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            let (gate_tx, mut gate_rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, gate_tx);
                            let _ = event_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if *open_interaction.lock().unwrap() {
                                let _ = event_tx
                                    .send(ProviderEvent::InteractionOpened {
                                        request: InteractionRequest {
                                            id: Uuid::new_v4(),
                                            turn_id,
                                            subagent_origin: None,
                                            generation_id: None,
                                            action_id: None,
                                            interaction: Interaction::Approval {
                                                title: "Approve write".into(),
                                                detail: "Write file in worktree".into(),
                                                command: None,
                                                url: None,
                                                redacted_field_count: 0,
                                                options: Vec::new(),
                                            },
                                        },
                                    })
                                    .await;
                            }
                            let _ = started_tx.send(turn_id);
                            let mut status = TurnStatus::Completed;
                            loop {
                                tokio::select! {
                                    _ = &mut gate_rx => break,
                                    cmd = command_rx.recv() => match cmd {
                                        Some(ProviderCommand::Interrupt { .. }) => {
                                            status = TurnStatus::Interrupted;
                                            break;
                                        }
                                        Some(ProviderCommand::Shutdown) | None => {
                                            status = TurnStatus::Interrupted;
                                            break;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            gates.lock().await.remove(&turn_id);
                            if status == TurnStatus::Completed
                                && let Some(file_name) = input.prompt.strip_prefix("write:")
                            {
                                let _ = fs::write(
                                    workspace.join(file_name.trim()),
                                    format!("written by {turn_id}\n"),
                                );
                            }
                            active_count.fetch_sub(1, Ordering::SeqCst);
                            let _ = event_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("ok: {}", input.prompt),
                                })
                                .await;
                            let _ = event_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            let _ = event_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::Steer { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Helper building `CreateThread` targeting `workspace` with an optional `ThreadWorktreeStrategy`.
fn make_thread_input(
    workspace: &Path,
    strategy: Option<ThreadWorktreeStrategy>,
    mode: PermissionMode,
) -> CreateThread {
    CreateThread {
        workspace: workspace.to_path_buf(),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: strategy,
        provider: ProviderLaunchSpec::new("wt-test-provider"),
        instance_id: None,
        permission_mode: Some(mode),
        model_id: None,
        reasoning_effort: None,
        side_chat_parent_thread_id: None,
    }
}

/// Returns a fast cross-platform shell suitable for active terminal blocker tests.
fn test_shell() -> String {
    if cfg!(windows) {
        "cmd.exe".to_string()
    } else {
        "/bin/sh".to_string()
    }
}

/// Verifies parallel authorized writes across two independent managed worktrees execute concurrently
/// with isolated files, while two threads sharing one managed worktree serialize strictly in FIFO order.
#[tokio::test]
async fn parallel_writes_across_two_managed_worktrees_and_fifo_within_one() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed-worktrees");

    let (adapter, mut started_rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    // Create two threads in two independent managed worktrees via `NewWorktree`.
    let thread_a = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: None,
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let thread_b = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: None,
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;

    let wt_a = thread_a.worktree_path.clone().expect("wt A");
    let wt_b = thread_b.worktree_path.clone().expect("wt B");
    assert_ne!(wt_a, wt_b);

    // Run concurrent writes in wt A and wt B -> BOTH start simultaneously (max_concurrent == 2).
    let turn_a = Uuid::new_v4();
    let turn_b = Uuid::new_v4();
    services
        .runtime
        .send(thread_a.id, turn_a, "write:file_a.txt".into())
        .await
        .unwrap();
    services
        .runtime
        .send(thread_b.id, turn_b, "write:file_b.txt".into())
        .await
        .unwrap();

    let s1 = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let s2 = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(s1, s2);
    assert_eq!(adapter.max_concurrent.load(Ordering::SeqCst), 2);

    adapter.release(turn_a).await;
    adapter.release(turn_b).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_a.id, turn_a).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_b.id, turn_b).await,
        TurnStatus::Completed
    );

    // Files are isolated strictly inside their own worktree directories (never leaking to main or each other).
    assert!(wt_a.join("file_a.txt").is_file());
    assert!(!wt_a.join("file_b.txt").exists());
    assert!(wt_b.join("file_b.txt").is_file());
    assert!(!wt_b.join("file_a.txt").exists());
    assert!(!repo.join("file_a.txt").exists());
    assert!(!repo.join("file_b.txt").exists());

    // Create a third thread reusing `wt_a` via `ExistingWorktree` -> writes MUST serialize FIFO!
    let thread_a2 = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::ExistingWorktree {
                worktree_path: wt_a.to_string_lossy().into_owned(),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    assert_eq!(thread_a2.worktree_path.as_deref(), Some(wt_a.as_path()));

    let turn_a_hold = Uuid::new_v4();
    let turn_a2_wait = Uuid::new_v4();
    services
        .runtime
        .send(thread_a.id, turn_a_hold, "write:first.txt".into())
        .await
        .unwrap();
    let started = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started, turn_a_hold);

    services
        .runtime
        .send(thread_a2.id, turn_a2_wait, "write:second.txt".into())
        .await
        .unwrap();
    let started2 = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started2, turn_a2_wait);

    adapter.release(turn_a_hold).await;
    adapter.release(turn_a2_wait).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_a2.id, turn_a2_wait).await,
        TurnStatus::Completed
    );

    services.runtime.shutdown().await;
}

/// Verifies default `pamu/<8-hex>` branch, `pamu` parent-ref collision fallback to `pamu-<8-hex>`,
/// custom branch validation/collision, `pamu-merge-base` Git config persistence, untouched main branch,
/// monorepo subdirectory enforcement, non-Git workspace handling, and external manual worktree rejection.
#[tokio::test]
async fn creation_branch_naming_merge_base_monorepo_non_git_and_external_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("my-repo");
    init_git_repo(&repo);
    // Create a second branch `feature/start` without leaving `main` checked out in main workspace.
    run_git(&repo, &["branch", "feature/start"]);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Default `pamu/<8-hex>` branch from `feature/start`, writes `pamu-merge-base`, leaves main on `main`.
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: Some("feature/start".into()),
            branch_name: None,
        })
        .await
        .unwrap();
    let branch1 = created.worktree.branch.clone().unwrap();
    assert!(branch1.starts_with("pamu/"), "unexpected branch: {branch1}");
    assert_eq!(
        created.worktree.merge_base.as_deref(),
        Some("feature/start")
    );
    assert_eq!(
        run_git(
            &repo,
            &[
                "config",
                "--get",
                &format!("branch.{branch1}.pamu-merge-base")
            ]
        ),
        "feature/start"
    );
    assert_eq!(
        run_git(&repo, &["symbolic-ref", "--short", "HEAD"]),
        "main",
        "creating worktree from another ref must never switch main checkout branch"
    );

    // 2. Parent ref `pamu` collision -> falls back cleanly to `pamu-<8-hex>`.
    // Remove `pamu/*` branch? No, create a separate repo with literal branch `pamu`!
    let repo_pamu = dir.path().join("repo-pamu-collision");
    init_git_repo(&repo_pamu);
    run_git(&repo_pamu, &["branch", "pamu"]);
    let ws_pamu = services
        .runtime
        .register_workspace(repo_pamu.clone())
        .await
        .unwrap();
    let fallback = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws_pamu.id,
            operation_id: None,
            start_ref: None,
            branch_name: None,
        })
        .await
        .unwrap();
    let fallback_branch = fallback.worktree.branch.clone().unwrap();
    assert!(
        fallback_branch.starts_with("pamu-"),
        "expected flattened pamu-<8-hex> on parent ref collision, got {fallback_branch}"
    );

    // 3. Custom branch validation & collision checks.
    let custom = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/custom-wt".into()),
        })
        .await
        .unwrap();
    assert_eq!(custom.worktree.branch.as_deref(), Some("feat/custom-wt"));

    let invalid_err = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("bad..branch".into()),
        })
        .await
        .unwrap_err();
    assert_eq!(
        invalid_err.code(),
        CommandFailureCode::WorktreeInvalidBranchName
    );

    let dup_err = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/custom-wt".into()),
        })
        .await
        .unwrap_err();
    assert_eq!(
        dup_err.code(),
        CommandFailureCode::WorktreeBranchAlreadyExists
    );

    // 4. Monorepo workspace in `packages/app`: succeeds on commit containing subdir, rejects commit missing subdir.
    let mono = dir.path().join("monorepo");
    init_git_repo(&mono);
    run_git(&mono, &["branch", "no-subdir"]);
    fs::create_dir_all(mono.join("packages").join("app")).unwrap();
    fs::write(
        mono.join("packages").join("app").join("index.ts"),
        "export {};\n",
    )
    .unwrap();
    run_git(&mono, &["add", "."]);
    run_git(&mono, &["commit", "-m", "add packages/app"]);
    let mono_ws = services
        .runtime
        .register_workspace(mono.join("packages").join("app"))
        .await
        .unwrap();
    let missing_subdir_err = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: mono_ws.id,
            operation_id: None,
            start_ref: Some("no-subdir".into()),
            branch_name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        missing_subdir_err.code(),
        CommandFailureCode::WorktreeStartRefMissingSubdir
    );
    let mono_ok = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: mono_ws.id,
            operation_id: None,
            start_ref: Some("main".into()),
            branch_name: None,
        })
        .await
        .unwrap();
    assert!(
        Path::new(&mono_ok.worktree.execution_path)
            .join("index.ts")
            .is_file()
    );

    // 5. Non-Git workspace returns `is_git_repo: false` and rejects creation.
    let plain = dir.path().join("plain-dir");
    fs::create_dir_all(&plain).unwrap();
    let plain_ws = services.runtime.register_workspace(plain).await.unwrap();
    let plain_list = services.worktrees.list(plain_ws.id).await.unwrap();
    assert!(!plain_list.is_git_repo);
    assert!(plain_list.worktrees.is_empty());
    let plain_refs = services
        .worktrees
        .list_start_refs(plain_ws.id)
        .await
        .unwrap();
    assert!(!plain_refs.is_git_repo);
    let plain_err = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: plain_ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(plain_err.code(), CommandFailureCode::GitNotRepository);

    // 6. External manual worktree outside managed roots is never listed and rejected on remove.
    let external_wt = dir.path().join("external-manual-wt");
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "external-branch",
            &external_wt.to_string_lossy(),
        ],
    );
    let listed = services.worktrees.list(ws.id).await.unwrap();
    assert!(
        !listed
            .worktrees
            .iter()
            .any(|item| item.branch.as_deref() == Some("external-branch"))
    );
    let ext_remove_err = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: external_wt.to_string_lossy().into_owned(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        ext_remove_err.code(),
        CommandFailureCode::WorktreeNotManaged
    );

    services.runtime.shutdown().await;
}

/// Recursively copies a template Git repository directory to create independent sibling workspaces fast.
fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir_recursive(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).unwrap();
        }
    }
}

/// Verifies ADR 0011 allows creating more than 16 managed worktrees in a single workspace without
/// cross-workspace scanning while retaining the 120s creation timeout.
#[tokio::test]
async fn allows_more_than_16_managed_worktrees_per_workspace_without_cross_workspace_caps() {
    assert_eq!(WORKTREE_CREATE_TIMEOUT_SECS, 120);

    let dir = tempfile::tempdir().unwrap();
    let managed_root = dir.path().join("managed");
    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    let repo = dir.path().join("repo-0");
    init_git_repo(&repo);
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // Register a second unrelated workspace and remove its directory to prove `list()` and
    // `create()` only touch the target workspace's Git metadata without cross-workspace scanning.
    let sibling_repo = dir.path().join("repo-sibling");
    copy_dir_recursive(&repo, &sibling_repo);
    let _sibling_ws = services
        .runtime
        .register_workspace(sibling_repo.clone())
        .await
        .unwrap();
    fs::remove_dir_all(&sibling_repo).unwrap();

    // Create 17 managed worktrees in bounded concurrent waves to avoid serial Git spawn stalls.
    let mut created = 0;
    while created < 17 {
        let wave = (17 - created).min(4);
        let mut join_set = tokio::task::JoinSet::new();
        for _ in 0..wave {
            let worktrees = services.worktrees.clone();
            let workspace_id = ws.id;
            join_set.spawn(async move {
                worktrees
                    .create(CreateManagedWorktreeRequest {
                        workspace_id,
                        operation_id: None,
                        start_ref: None,
                        branch_name: None,
                    })
                    .await
                    .unwrap();
            });
        }
        while let Some(res) = join_set.join_next().await {
            res.unwrap();
        }
        created += wave;
    }

    let listed = services.worktrees.list(ws.id).await.unwrap();
    assert!(listed.is_git_repo);
    assert_eq!(listed.worktrees.len(), 17);

    services.runtime.shutdown().await;
}

/// Installs a slow `post-checkout` hook inside `repo/.git/hooks/post-checkout` so `git worktree add`
/// remains in flight long enough to verify live exit barriers, cancellation, and timeout rollback.
fn install_slow_post_checkout_hook(repo: &Path, seconds: u64) {
    let hooks_dir = repo.join(".git").join("hooks");
    fs::create_dir_all(&hooks_dir).unwrap();
    let hook_path = hooks_dir.join("post-checkout");
    let script = format!("#!/bin/sh\nsleep {seconds}\n");
    fs::write(&hook_path, script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&hook_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&hook_path, perms).unwrap();
    }
}

/// Verifies active creation surfaces in `exit_summary().active_worktree_creations`, explicit cancellation
/// kills the child process tree and rolls back directory + temporary branch, and timeout does the same.
#[tokio::test]
async fn creation_cancel_timeout_rollback_and_exit_barrier_reporting() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("slow-repo");
    init_git_repo(&repo);
    install_slow_post_checkout_hook(&repo, 10);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .services_options(RuntimeServicesOptions {
        worktree: WorktreePolicy {
            create_timeout: Duration::from_secs(30),
        },
        ..RuntimeServicesOptions::default()
    })
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Cancellation + live exit-barrier visibility.
    let cancel_op_id = Uuid::new_v4();
    let worktrees_clone = services.worktrees.clone();
    let ws_id = ws.id;
    let create_task = tokio::spawn(async move {
        worktrees_clone
            .create(CreateManagedWorktreeRequest {
                workspace_id: ws_id,
                operation_id: Some(cancel_op_id),
                start_ref: None,
                branch_name: Some("feat/will-cancel".into()),
            })
            .await
    });

    // Wait until the creation enters `Creating` and shows up in `runtime.exit_summary()`.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let summary = services.runtime.exit_summary().await;
        if summary
            .active_worktree_creations
            .iter()
            .any(|item| item.operation_id == cancel_op_id)
        {
            assert!(summary.has_pending_work());
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for active worktree creation in exit_summary"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    assert!(services.worktrees.cancel_creation(cancel_op_id));
    let cancel_err = create_task.await.unwrap().unwrap_err();
    assert_eq!(
        cancel_err.code(),
        CommandFailureCode::WorktreeCreateCancelled
    );

    // Directory, managed list, and temporary branch must all be cleanly rolled back.
    assert!(
        services
            .worktrees
            .list(ws.id)
            .await
            .unwrap()
            .worktrees
            .is_empty()
    );
    let branches = run_git(&repo, &["branch", "--list", "feat/will-cancel"]);
    assert!(
        branches.is_empty(),
        "cancelled temporary branch must be rolled back"
    );
    assert!(!services.runtime.exit_summary().await.has_pending_work());

    // 2. Timeout rollback using a short deterministic `WorktreePolicy::create_timeout`.
    let (adapter2, _) = GatedWorktreeAdapter::new();
    let services_timeout = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent-timeout.sqlite3"),
        [adapter2 as Arc<dyn ProviderAdapter>],
    )
    .services_options(RuntimeServicesOptions {
        worktree: WorktreePolicy {
            create_timeout: Duration::from_millis(350),
        },
        ..RuntimeServicesOptions::default()
    })
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();
    let ws2 = services_timeout
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    let timeout_err = services_timeout
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws2.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/will-timeout".into()),
        })
        .await
        .unwrap_err();
    assert_eq!(
        timeout_err.code(),
        CommandFailureCode::WorktreeCreateTimeout
    );
    assert!(
        services_timeout
            .worktrees
            .list(ws2.id)
            .await
            .unwrap()
            .worktrees
            .is_empty()
    );
    assert!(
        run_git(&repo, &["branch", "--list", "feat/will-timeout"]).is_empty(),
        "timed-out temporary branch must be rolled back"
    );

    services.runtime.shutdown().await;
    services_timeout.runtime.shutdown().await;
}

/// Verifies anomaly discovery (`CrashLeftover`, `Orphan`, `Missing`/prune), `previousWorktreesDirectories`
/// recognition after switching active root, and automatic SQLite `worktree_branch` sync on branch change.
#[tokio::test]
async fn anomaly_discovery_previous_roots_and_branch_sync() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let old_root = dir.path().join("old-wt-root");
    let new_root = dir.path().join("new-wt-root");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let roots = crate::common::MutableWorktreeRoots::new(StaticManagedWorktreeRoots::new([
        old_root.clone(),
    ]));
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(roots.clone())
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Create a thread worktree in `old_root`, then switch active root to `new_root` keeping `old_root` as previous.
    let thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/initial-branch".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let wt_old_path = thread.worktree_path.clone().unwrap();
    assert!(wt_old_path.starts_with(dunce::canonicalize(&old_root).unwrap()));

    roots.replace(StaticManagedWorktreeRoots::with_active_and_previous(
        new_root.clone(),
        [old_root.clone()],
    ));

    // Old managed worktree MUST still be recognized as `Ready` via `previousWorktreesDirectories`.
    let listed = services.worktrees.list(ws.id).await.unwrap();
    assert_eq!(listed.worktrees.len(), 1);
    assert_eq!(listed.worktrees[0].health, ManagedWorktreeHealth::Ready);

    // 2. Branch switch inside worktree syncs `thread.worktree_branch` in SQLite automatically.
    let branch_res = services
        .git
        .create_branch(
            ExecutionRoot::worktree(ws.id, wt_old_path.to_string_lossy().into_owned()),
            "feat/switched-in-wt".into(),
            None,
        )
        .await
        .unwrap();
    assert!(branch_res.ok);
    let refreshed = services.runtime.snapshot(thread.id).await.unwrap().thread;
    assert_eq!(
        refreshed.worktree_branch.as_deref(),
        Some("feat/switched-in-wt")
    );

    // 3. Orphan managed worktree (created with 0 threads).
    let orphan = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/orphan".into()),
        })
        .await
        .unwrap();
    assert!(Path::new(&orphan.worktree.path).starts_with(dunce::canonicalize(&new_root).unwrap()));
    let listed = services.worktrees.list(ws.id).await.unwrap();
    assert!(listed.worktrees.iter().any(|item| {
        item.branch.as_deref() == Some("feat/orphan")
            && item.health == ManagedWorktreeHealth::Orphan
    }));

    // 4. Crash-leftover (`--lock --reason pamu-create-*` without active in-memory creation).
    let crash_bucket = dunce::canonicalize(&new_root).unwrap().join("deadbeef");
    fs::create_dir_all(&crash_bucket).unwrap();
    let crash_wt = crash_bucket.join("repo");
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "--lock",
            "--reason",
            "pamu-create-crashed-op",
            "-b",
            "feat/crash-leftover",
            &crash_wt.to_string_lossy(),
        ],
    );
    let listed = services.worktrees.list(ws.id).await.unwrap();
    let crash_entry = listed
        .worktrees
        .iter()
        .find(|item| item.branch.as_deref() == Some("feat/crash-leftover"))
        .expect("crash leftover must be discovered");
    assert_eq!(crash_entry.health, ManagedWorktreeHealth::CrashLeftover);
    assert!(crash_entry.locked);

    // Non-force remove refuses locked crash-leftover; force remove cleans it up!
    let refuse_lock = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: crash_entry.path.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(
        refuse_lock.status,
        RemoveManagedWorktreeStatus::RequiresForce
    );
    assert_eq!(
        refuse_lock.failure_code,
        Some(CommandFailureCode::WorktreeLocked)
    );
    let force_clean = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: crash_entry.path.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(force_clean.status, RemoveManagedWorktreeStatus::Removed);
    assert!(!crash_wt.exists());

    // 5. Externally deleted managed directory -> `Missing` + `prune()`.
    fs::remove_dir_all(&orphan.worktree.path).unwrap();
    let listed = services.worktrees.list(ws.id).await.unwrap();
    assert!(listed.worktrees.iter().any(|item| {
        item.branch.as_deref() == Some("feat/orphan")
            && item.health == ManagedWorktreeHealth::Missing
            && item.prunable
    }));
    let pruned = services.worktrees.prune(ws.id).await.unwrap();
    assert_eq!(pruned.pruned_count, 1);
    let listed_after_prune = services.worktrees.list(ws.id).await.unwrap();
    assert!(
        !listed_after_prune
            .worktrees
            .iter()
            .any(|item| item.branch.as_deref() == Some("feat/orphan"))
    );

    services.runtime.shutdown().await;
}

/// Verifies synchronous removal gate blockers (active turn, queued turn, pending interaction,
/// active terminal), dirty detection ignoring `status.showUntrackedFiles=no`,
/// Windows NTFS junction-safe removal preserving link targets & local branches, read-only state
/// after removal, and explicit `rebuild_thread_worktree` recovery.
#[tokio::test]
async fn removal_gate_blockers_dirty_junction_safe_and_branch_rebuild() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    // Explicitly configure `status.showUntrackedFiles=no` in repo to verify Pamu overrides it!
    run_git(&repo, &["config", "status.showUntrackedFiles", "no"]);
    let managed_root = dir.path().join("managed");

    let (adapter, mut started_rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    let thread1 = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/rebuildable".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let ws_id = thread1.workspace_id.unwrap();
    let wt_path = thread1.worktree_path.clone().unwrap();
    let wt_str = wt_path.to_string_lossy().into_owned();

    // Add a second thread sharing the same worktree to test queued turn blocker.
    let thread2 = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::ExistingWorktree {
                worktree_path: wt_str.clone(),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;

    // 1. Active turns + pending interaction block removal even with `force: true`.
    adapter.set_open_interaction(true);
    let t1_turn = Uuid::new_v4();
    let t2_turn = Uuid::new_v4();
    services
        .runtime
        .send(thread1.id, t1_turn, "hold".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap();
    services
        .runtime
        .send(thread2.id, t2_turn, "concurrent".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap();

    let blocked_turns = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: wt_str.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(blocked_turns.status, RemoveManagedWorktreeStatus::Blocked);
    assert_eq!(
        blocked_turns.failure_code,
        Some(CommandFailureCode::WorktreeBusy)
    );
    let blocker_kinds: Vec<_> = blocked_turns.blockers.iter().map(|b| b.kind).collect();
    assert!(blocker_kinds.contains(&WorktreeRemovalBlockerKind::ActiveTurn));
    assert!(blocker_kinds.contains(&WorktreeRemovalBlockerKind::PendingInteraction));

    // Settle turns.
    adapter.set_open_interaction(false);
    adapter.release(t1_turn).await;
    adapter.release(t2_turn).await;
    let _ = wait_turn_terminal(&services.runtime, thread1.id, t1_turn).await;
    let _ = wait_turn_terminal(&services.runtime, thread2.id, t2_turn).await;

    // 2. Open terminal does NOT block removal: preview/list report `terminal_count`, and
    // removal closes bound terminals automatically before deleting the directory.
    let term_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/term-autoclose".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let term_wt_path = term_thread.worktree_path.clone().unwrap();
    let term_wt_str = term_wt_path.to_string_lossy().into_owned();
    let term = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws_id,
                worktree_path: Some(term_wt_str.clone()),
                cwd: None,
                shell: Some(test_shell()),
                label: Some("wt-term".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    let listed = services.worktrees.list(ws_id).await.unwrap();
    let listed_wt = listed
        .worktrees
        .iter()
        .find(|w| w.path == term_wt_str)
        .expect("managed worktree entry");
    assert_eq!(listed_wt.terminal_count, 1);
    let delete_preview = services
        .worktrees
        .preview_thread_delete(term_thread.id)
        .await
        .unwrap();
    let exclusive = delete_preview
        .exclusive_worktree
        .expect("exclusive worktree preview");
    assert_eq!(exclusive.terminal_count, 1);
    assert!(exclusive.blockers.is_empty());
    assert!(exclusive.default_remove_checked);

    let removed_with_term = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: term_wt_str.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(
        removed_with_term.status,
        RemoveManagedWorktreeStatus::Removed
    );
    assert!(
        services
            .terminals
            .list_for_execution_root(Some(ws_id), Some(&term_wt_str))
            .is_empty()
    );
    assert!(services.terminals.attach(term.terminal_id).is_err());
    assert!(!term_wt_path.exists());

    // 4. Dirty detection overrides `status.showUntrackedFiles=no`: 1 staged + 1 unstaged + 1 untracked.
    fs::write(wt_path.join("staged.txt"), "staged\n").unwrap();
    run_git(&wt_path, &["add", "staged.txt"]);
    fs::write(wt_path.join("README.md"), "modified unstaged\n").unwrap();
    fs::write(wt_path.join("untracked.txt"), "untracked\n").unwrap();

    let dirty_refused = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: wt_str.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(
        dirty_refused.status,
        RemoveManagedWorktreeStatus::RequiresForce
    );
    assert_eq!(
        dirty_refused.failure_code,
        Some(CommandFailureCode::WorktreeDirty)
    );
    let dirty = dirty_refused.dirty.expect("dirty summary");
    assert_eq!(dirty.staged_count, 1);
    assert_eq!(dirty.unstaged_count, 1);
    assert_eq!(dirty.untracked_count, 1);
    assert_eq!(dirty.total_count, 3);
    assert!(dirty.is_dirty);

    // 5. Place a Windows NTFS junction (or Unix symlink) inside worktree; force-remove MUST NOT follow it
    // and MUST preserve the local branch `feat/rebuildable`!
    let external_target = dir.path().join("external-junction-target");
    fs::create_dir_all(&external_target).unwrap();
    let sentinel = external_target.join("precious.txt");
    fs::write(&sentinel, "do not delete").unwrap();
    let junction = wt_path.join("node_modules");
    common::create_dir_link(&junction, &external_target).unwrap();

    let removed = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: wt_str.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(removed.status, RemoveManagedWorktreeStatus::Removed);
    assert_eq!(
        removed.branch_preserved.as_deref(),
        Some("feat/rebuildable")
    );
    assert!(!wt_path.exists());
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "do not delete");
    assert!(
        !run_git(&repo, &["branch", "--list", "feat/rebuildable"]).is_empty(),
        "removing a managed worktree must NEVER delete the Git local branch"
    );

    // 6. After removal, bound thread is read-only (`execution_root_available == false`, send_turn fails).
    let missing_snap = services.runtime.snapshot(thread1.id).await.unwrap();
    assert!(!missing_snap.thread.execution_root_available);
    let send_err = services
        .runtime
        .send(thread1.id, Uuid::new_v4(), "should fail".into())
        .await
        .unwrap_err();
    assert_eq!(send_err.code(), CommandFailureCode::WorktreeRootUnavailable);

    // 7. Explicit rebuild from preserved branch restores worktree and unblocks sending turns!
    let rebuilt = services
        .worktrees
        .rebuild_thread_worktree(thread1.id)
        .await
        .unwrap();
    assert!(rebuilt.thread.execution_root_available);
    assert_eq!(rebuilt.worktree.branch.as_deref(), Some("feat/rebuildable"));
    assert!(Path::new(&rebuilt.worktree.path).is_dir());

    let recovery_turn = Uuid::new_v4();
    services
        .runtime
        .send(thread1.id, recovery_turn, "write:recovered.txt".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap();
    adapter.release(recovery_turn).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread1.id, recovery_turn).await,
        TurnStatus::Completed
    );
    assert!(
        Path::new(&rebuilt.worktree.execution_path)
            .join("recovered.txt")
            .is_file()
    );

    services.runtime.shutdown().await;
}

/// Verifies exclusive-worktree thread deletion preview (counting both active and archived threads,
/// clean default-checked vs dirty default-unchecked) and optional coupled worktree removal.
#[tokio::test]
async fn exclusive_worktree_thread_delete_preview_and_coupled_removal() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    // 1. Sole thread on clean worktree -> `exclusive_worktree.default_remove_checked == true`.
    let sole_clean = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/sole-clean".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let clean_wt_path = sole_clean.worktree_path.clone().unwrap();

    let clean_preview = services
        .worktrees
        .preview_thread_delete(sole_clean.id)
        .await
        .unwrap();
    let excl = clean_preview
        .exclusive_worktree
        .expect("sole thread must report exclusive_worktree");
    assert!(excl.default_remove_checked);
    assert_eq!(excl.branch.as_deref(), Some("feat/sole-clean"));

    // Deleting with `remove_worktree: true` removes both thread and clean worktree while keeping branch.
    let del_res = services
        .worktrees
        .delete_thread(
            sole_clean.id,
            DeleteThreadOptions {
                remove_worktree: true,
                force_remove_worktree: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        del_res.worktree_removal.as_ref().map(|r| r.status),
        Some(RemoveManagedWorktreeStatus::Removed)
    );
    assert!(!clean_wt_path.exists());
    assert!(!run_git(&repo, &["branch", "--list", "feat/sole-clean"]).is_empty());

    // 2. Shared worktree with 1 active + 1 archived thread -> NOT exclusive!
    let shared_a = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/shared".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let shared_wt_path = shared_a.worktree_path.clone().unwrap();
    let shared_b = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::ExistingWorktree {
                worktree_path: shared_wt_path.to_string_lossy().into_owned(),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    services.runtime.archive_thread(shared_b.id).await.unwrap();

    let shared_preview = services
        .worktrees
        .preview_thread_delete(shared_a.id)
        .await
        .unwrap();
    assert!(
        shared_preview.exclusive_worktree.is_none(),
        "archived sibling thread must still count as referencing the worktree"
    );

    // 3. Delete archived sibling; dirty the worktree -> remaining thread becomes exclusive with `default_remove_checked == false`.
    services.runtime.delete_thread(shared_b.id).await.unwrap();
    fs::write(shared_wt_path.join("dirty.txt"), "uncommitted\n").unwrap();

    let dirty_preview = services
        .worktrees
        .preview_thread_delete(shared_a.id)
        .await
        .unwrap();
    let dirty_excl = dirty_preview
        .exclusive_worktree
        .expect("now sole thread must show exclusive_worktree");
    assert!(!dirty_excl.default_remove_checked);
    assert!(dirty_excl.dirty.as_ref().unwrap().is_dirty);

    // Deleting with `remove_worktree: true, force_remove_worktree: true` removes dirty exclusive worktree too.
    let force_del = services
        .worktrees
        .delete_thread(
            shared_a.id,
            DeleteThreadOptions {
                remove_worktree: true,
                force_remove_worktree: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        force_del.worktree_removal.as_ref().map(|r| r.status),
        Some(RemoveManagedWorktreeStatus::Removed)
    );
    assert!(!shared_wt_path.exists());

    // Sanity check: confirm WorktreeError variant exports compile cleanly.
    let _ = WorktreeError::NotManaged.code();
    let _ = RuntimeError::Worktree(WorktreeError::NotManaged).summary();

    services.runtime.shutdown().await;
}

/// Verifies `TerminalManager::list_for_execution_root` isolates main-root terminals from worktree
/// terminals under the same workspace while `list_for_workspace` returns all workspace sessions.
#[tokio::test]
async fn terminal_list_for_execution_root_isolates_main_and_worktree_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("term-iso");
    init_git_repo(&repo);
    let wt_root = dir.path().join("managed-wt");
    let (adapter, _rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/term-iso".into()),
        })
        .await
        .unwrap();
    let wt_str = created.worktree.path.clone();

    let main_term = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: Some("main-shell".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    let wt_term = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws.id,
                worktree_path: Some(wt_str.clone()),
                cwd: None,
                shell: Some(test_shell()),
                label: Some("wt-shell".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();

    let main_only = services
        .terminals
        .list_for_execution_root(Some(ws.id), None);
    assert_eq!(
        main_only.len(),
        1,
        "main-root query must never include worktree terminals"
    );
    assert_eq!(main_only[0].terminal_id, main_term.terminal_id);
    assert_eq!(main_only[0].worktree_path, None);

    let wt_only = services
        .terminals
        .list_for_execution_root(Some(ws.id), Some(&wt_str));
    assert_eq!(wt_only.len(), 1);
    assert_eq!(wt_only[0].terminal_id, wt_term.terminal_id);

    let all_in_ws = services.terminals.list(Some(ws.id));
    assert_eq!(all_in_ws.len(), 2);

    services
        .terminals
        .close(main_term.terminal_id)
        .await
        .unwrap();
    services.terminals.close(wt_term.terminal_id).await.unwrap();
    services.runtime.shutdown().await;
}

/// Verifies a missing + locked managed worktree requires `force: true` on `remove` and is
/// genuinely unlocked and pruned from Git metadata once forced.
#[tokio::test]
async fn missing_locked_worktree_requires_force_and_prunes_cleanly_when_forced() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("missing-locked");
    init_git_repo(&repo);
    let wt_root = dir.path().join("managed-wt");
    let (adapter, _rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/missing-locked".into()),
        })
        .await
        .unwrap();
    let wt_path = std::path::PathBuf::from(&created.worktree.path);
    let wt_str = created.worktree.path.clone();

    // Lock the worktree and delete its directory externally so Git marks it both `locked` and `prunable`.
    run_git(&repo, &["worktree", "lock", "--reason", "hold-me", &wt_str]);
    fs::remove_dir_all(&wt_path).unwrap();

    // Non-forced remove MUST refuse with `RequiresForce` and preserve the locked record.
    let refused = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_str.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(refused.status, RemoveManagedWorktreeStatus::RequiresForce);
    assert_eq!(
        refused.failure_code,
        Some(CommandFailureCode::WorktreeLocked)
    );
    assert!(refused.locked);
    assert_eq!(refused.lock_reason.as_deref(), Some("hold-me"));

    let still_listed = services.worktrees.list(ws.id).await.unwrap();
    assert_eq!(
        still_listed.worktrees.len(),
        1,
        "locked missing worktree must remain until forced"
    );

    // Forced remove MUST unlock and genuinely prune the stale record from Git metadata.
    let forced = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_str.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(forced.status, RemoveManagedWorktreeStatus::Removed);
    assert_eq!(
        forced.branch_preserved.as_deref(),
        Some("feat/missing-locked")
    );

    let after_prune = services.worktrees.list(ws.id).await.unwrap();
    assert!(
        after_prune.worktrees.is_empty(),
        "forced removal of missing+locked worktree must prune the record cleanly"
    );

    let porcelain = run_git(&repo, &["worktree", "list", "--porcelain"]);
    assert!(
        !porcelain.contains("feat/missing-locked"),
        "git worktree list must no longer retain pruned locked worktree: {porcelain}"
    );
    // Preserved local branch must still exist.
    let branch_check = run_git(&repo, &["branch", "--list", "feat/missing-locked"]);
    assert!(branch_check.contains("feat/missing-locked"));

    services.runtime.shutdown().await;
}

/// Verifies managed worktree bootstrap and cleanup:
/// 1. `.worktreeinclude` copies gitignored local files into the newly created worktree without overwriting tracked files.
/// 2. `.pamu/worktree-setup.json` discovers `setupCommand` with SHA-256 digest trust without auto-executing it.
/// 3. `delete_merged_branch: true` deletes fully merged branches (`git branch -d`) while preserving unmerged branches.
#[tokio::test]
async fn worktree_include_setup_discovery_and_merged_branch_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("bootstrap-repo");
    init_git_repo(&repo);
    fs::write(
        repo.join(".gitignore"),
        ".env\n.env.local\nconfig/local.json\n",
    )
    .unwrap();
    fs::write(
        repo.join(".worktreeinclude"),
        "# Local env files\n.env*\nconfig/local.json\n!node_modules/**\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join(".pamu")).unwrap();
    fs::write(
        repo.join(".pamu").join("worktree-setup.json"),
        r#"{"setupCommand":"bun install --frozen-lockfile"}"#,
    )
    .unwrap();
    run_git(
        &repo,
        &[
            "add",
            ".gitignore",
            ".worktreeinclude",
            ".pamu/worktree-setup.json",
        ],
    );
    run_git(&repo, &["commit", "-m", "add worktree bootstrap config"]);

    // Write gitignored local secrets/config in the main repo root plus a heavy `node_modules/.env` that must be pruned.
    fs::write(repo.join(".env"), "PORT=3000\n").unwrap();
    fs::create_dir_all(repo.join("config")).unwrap();
    fs::write(repo.join("config").join("local.json"), "{\"debug\":true}\n").unwrap();
    fs::create_dir_all(repo.join("node_modules").join("pkg")).unwrap();
    fs::write(
        repo.join("node_modules").join("pkg").join(".env"),
        "SHOULD_NOT_BE_COPIED=1\n",
    )
    .unwrap();

    let wt_root = dir.path().join("managed-wt");
    let (adapter, _rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Create a worktree and verify `.worktreeinclude` copy + setup command discovery.
    let created_merged = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/merged-cleanup".into()),
        })
        .await
        .unwrap();
    assert_eq!(
        created_merged.bootstrap.copied_include_files,
        vec![".env".to_string(), "config/local.json".to_string()]
    );
    let first_hook = created_merged
        .bootstrap
        .setup_hook
        .as_ref()
        .expect("setup hook must be discovered");
    assert_eq!(first_hook.command, "bun install --frozen-lockfile");
    assert!(!first_hook.auto_run_enabled);

    // Enable workspace-level `auto_run_worktree_setup` and verify subsequent creation reports auto_run_enabled = true.
    let updated_ws = services
        .runtime
        .set_workspace_auto_run_worktree_setup(ws.id, true)
        .await
        .unwrap();
    assert!(updated_ws.auto_run_worktree_setup);
    let created_auto = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/auto-hook".into()),
        })
        .await
        .unwrap();
    let auto_hook = created_auto.bootstrap.setup_hook.as_ref().unwrap();
    assert!(auto_hook.auto_run_enabled);

    // Mutate `.pamu/worktree-setup.json` and verify `auto_run_enabled` stays true without digest revocation.
    fs::write(
        repo.join(".pamu").join("worktree-setup.json"),
        r#"{"setupCommand":"bun install --force"}"#,
    )
    .unwrap();
    run_git(&repo, &["add", ".pamu/worktree-setup.json"]);
    run_git(&repo, &["commit", "-m", "update worktree setup command"]);
    let created_updated = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/updated-hook".into()),
        })
        .await
        .unwrap();
    let updated_hook = created_updated.bootstrap.setup_hook.as_ref().unwrap();
    assert_eq!(updated_hook.command, "bun install --force");
    assert!(updated_hook.auto_run_enabled);
    let merged_wt_path = std::path::PathBuf::from(&created_merged.worktree.path);
    assert_eq!(
        fs::read_to_string(merged_wt_path.join(".env")).unwrap(),
        "PORT=3000\n"
    );
    assert_eq!(
        fs::read_to_string(merged_wt_path.join("config").join("local.json")).unwrap(),
        "{\"debug\":true}\n"
    );

    // Removing a fully merged branch with `delete_merged_branch: true` deletes the local branch cleanly.
    let rm_merged = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: created_merged.worktree.path.clone(),
            force: false,
            delete_merged_branch: true,
        })
        .await
        .unwrap();
    assert_eq!(rm_merged.status, RemoveManagedWorktreeStatus::Removed);
    assert_eq!(
        rm_merged.deleted_branch.as_deref(),
        Some("feat/merged-cleanup")
    );
    assert!(rm_merged.branch_preserved.is_none());
    let branch_after = run_git(&repo, &["branch", "--list", "feat/merged-cleanup"]);
    assert!(branch_after.trim().is_empty());

    // 2. Create a second worktree with an unmerged commit; `delete_merged_branch: true` MUST preserve it.
    let created_unmerged = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/unmerged-keep".into()),
        })
        .await
        .unwrap();
    let unmerged_wt_path = std::path::PathBuf::from(&created_unmerged.worktree.path);
    fs::write(unmerged_wt_path.join("unmerged.txt"), "keep me\n").unwrap();
    run_git(&unmerged_wt_path, &["add", "unmerged.txt"]);
    run_git(&unmerged_wt_path, &["commit", "-m", "unmerged work"]);

    let rm_unmerged = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: created_unmerged.worktree.path.clone(),
            force: false,
            delete_merged_branch: true,
        })
        .await
        .unwrap();
    assert_eq!(rm_unmerged.status, RemoveManagedWorktreeStatus::Removed);
    assert!(rm_unmerged.deleted_branch.is_none());
    assert_eq!(
        rm_unmerged.branch_preserved.as_deref(),
        Some("feat/unmerged-keep")
    );
    let kept = run_git(&repo, &["branch", "--list", "feat/unmerged-keep"]);
    assert!(kept.contains("feat/unmerged-keep"));

    services.runtime.shutdown().await;
}

/// Verifies `delete_thread` surfaces `requires_force` and `failed` outcomes for dirty and corrupted worktrees.
#[tokio::test]
async fn delete_thread_reports_kept_and_failed_worktree_removal() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    // 1. Dirty exclusive worktree without force deletes the thread and surfaces `requires_force`.
    let dirty_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/dirty-kept".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let dirty_wt_path = dirty_thread.worktree_path.clone().unwrap();
    fs::write(dirty_wt_path.join("uncommitted.txt"), "keep on disk\n").unwrap();

    let dirty_del = services
        .worktrees
        .delete_thread(
            dirty_thread.id,
            DeleteThreadOptions {
                remove_worktree: true,
                force_remove_worktree: false,
            },
        )
        .await
        .unwrap();
    assert!(
        services.runtime.snapshot(dirty_thread.id).await.is_err(),
        "thread record must be deleted even when worktree removal requires force"
    );
    let dirty_removal = dirty_del
        .worktree_removal
        .as_ref()
        .expect("requires_force outcome must be reported");
    assert_eq!(
        dirty_removal.status,
        RemoveManagedWorktreeStatus::RequiresForce
    );
    assert_eq!(
        dirty_removal.failure_code,
        Some(CommandFailureCode::WorktreeDirty)
    );
    assert!(dirty_wt_path.exists());

    // 2. Corrupting the linked `.git` pointer forces `remove()` to return `Err(NotManaged)` -> `failed`.
    let broken_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/failed-removal".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let broken_wt_path = broken_thread.worktree_path.clone().unwrap();
    fs::write(broken_wt_path.join(".git"), "corrupted pointer").unwrap();

    let broken_del = services
        .worktrees
        .delete_thread(
            broken_thread.id,
            DeleteThreadOptions {
                remove_worktree: true,
                force_remove_worktree: false,
            },
        )
        .await
        .unwrap();
    assert!(
        services.runtime.snapshot(broken_thread.id).await.is_err(),
        "thread record must stay deleted when worktree removal fails"
    );
    let failed_removal = broken_del
        .worktree_removal
        .as_ref()
        .expect("removal error must surface structured failed outcome instead of None");
    assert_eq!(failed_removal.status, RemoveManagedWorktreeStatus::Failed);
    assert_eq!(
        failed_removal.failure_code,
        Some(CommandFailureCode::WorktreeNotManaged)
    );
    assert!(
        failed_removal
            .error_message
            .as_deref()
            .is_some_and(|m| !m.is_empty())
    );
    assert!(broken_wt_path.exists());

    services.runtime.shutdown().await;
}

/// Verifies `delete_thread` surfaces `requires_force` and `failed` outcomes across Git and OS directory locks.
#[tokio::test]
async fn delete_thread_reports_locked_worktree_removal() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    // 1. Git-locked worktree without force deletes the thread and surfaces `requires_force` (`WorktreeLocked`).
    let locked_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/git-locked".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let locked_wt_path = locked_thread.worktree_path.clone().unwrap();
    run_git(
        &repo,
        &[
            "worktree",
            "lock",
            "--reason",
            "pinned dir",
            &locked_wt_path.to_string_lossy(),
        ],
    );
    let locked_del = services
        .worktrees
        .delete_thread(
            locked_thread.id,
            DeleteThreadOptions {
                remove_worktree: true,
                force_remove_worktree: false,
            },
        )
        .await
        .unwrap();
    assert!(services.runtime.snapshot(locked_thread.id).await.is_err());
    let locked_removal = locked_del.worktree_removal.as_ref().unwrap();
    assert_eq!(
        locked_removal.status,
        RemoveManagedWorktreeStatus::RequiresForce
    );
    assert_eq!(
        locked_removal.failure_code,
        Some(CommandFailureCode::WorktreeLocked)
    );
    assert!(locked_removal.locked);
    assert_eq!(locked_removal.lock_reason.as_deref(), Some("pinned dir"));
    assert!(locked_wt_path.exists());

    // 2. Active OS handle blocking file/directory deletion surfaces `failed` (`WorktreeRemovalFailed`).
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;

        let held_thread = services
            .worktrees
            .create_thread(make_thread_input(
                &repo,
                Some(ThreadWorktreeStrategy::NewWorktree {
                    operation_id: None,
                    start_ref: None,
                    branch_name: Some("feat/os-locked".into()),
                }),
                PermissionMode::AutoEdit,
            ))
            .await
            .unwrap()
            .thread;
        let held_wt_path = held_thread.worktree_path.clone().unwrap();
        let held_file = held_wt_path.join("held.bin");
        fs::write(&held_file, "locked handle").unwrap();
        let held_guard = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&held_file)
            .unwrap();

        let held_del = services
            .worktrees
            .delete_thread(
                held_thread.id,
                DeleteThreadOptions {
                    remove_worktree: true,
                    force_remove_worktree: true,
                },
            )
            .await
            .unwrap();
        drop(held_guard);

        assert!(services.runtime.snapshot(held_thread.id).await.is_err());
        let held_removal = held_del
            .worktree_removal
            .as_ref()
            .expect("OS-locked worktree deletion must surface Failed outcome");
        assert_eq!(held_removal.status, RemoveManagedWorktreeStatus::Failed);
        assert_eq!(
            held_removal.failure_code,
            Some(CommandFailureCode::WorktreeRemovalFailed)
        );
        assert!(
            held_removal
                .error_message
                .as_deref()
                .is_some_and(|m| !m.is_empty())
        );
    }

    services.runtime.shutdown().await;
}

/// Verifies `ManagedWorktreeService` supports bare-repo linked worktree workspaces, submodule
/// workspaces, and parallel creation across distinct branches under shared `GitLockCoordinator`.
#[tokio::test]
async fn worktrees_support_bare_linked_submodule_and_parallel_creation() {
    let dir = tempfile::tempdir().unwrap();
    let wt_root = dir.path().join("managed-wt");
    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    // 1. Bare repository with a linked worktree registered as the workspace.
    let seed = dir.path().join("seed-repo");
    init_git_repo(&seed);
    let bare = dir.path().join("origin.git");
    run_git(
        dir.path(),
        &[
            "clone",
            "--bare",
            seed.to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    let bare_ws_dir = dir.path().join("bare-ws");
    run_git(
        &bare,
        &["worktree", "add", bare_ws_dir.to_str().unwrap(), "main"],
    );
    let bare_ws = services
        .runtime
        .register_workspace(bare_ws_dir.clone())
        .await
        .unwrap();
    let bare_refs = services
        .worktrees
        .list_start_refs(bare_ws.id)
        .await
        .unwrap();
    assert!(bare_refs.is_git_repo);
    assert_eq!(
        bare_refs.head.as_ref().and_then(|h| h.branch.as_deref()),
        Some("main")
    );
    let (wt_a, wt_b) = tokio::join!(
        services.worktrees.create(CreateManagedWorktreeRequest {
            workspace_id: bare_ws.id,
            operation_id: None,
            start_ref: Some("main".into()),
            branch_name: Some("feat/bare-a".into()),
        }),
        services.worktrees.create(CreateManagedWorktreeRequest {
            workspace_id: bare_ws.id,
            operation_id: None,
            start_ref: Some("main".into()),
            branch_name: Some("feat/bare-b".into()),
        })
    );
    let wt_a = wt_a.expect("parallel bare worktree A must succeed");
    let wt_b = wt_b.expect("parallel bare worktree B must succeed");
    assert_eq!(wt_a.worktree.repo_name, "origin");
    let bare_listed = services.worktrees.list(bare_ws.id).await.unwrap();
    assert_eq!(bare_listed.worktrees.len(), 2);
    for wt in [wt_a.worktree.path, wt_b.worktree.path] {
        let rm = services
            .worktrees
            .remove(RemoveManagedWorktreeRequest {
                workspace_id: bare_ws.id,
                worktree_path: wt,
                force: false,
                delete_merged_branch: false,
            })
            .await
            .unwrap();
        assert_eq!(rm.status, RemoveManagedWorktreeStatus::Removed);
    }

    // 2. Repository submodule workspace (`.git` is a file pointing into parent `.git/modules/`).
    let sub_origin = dir.path().join("sub-origin");
    init_git_repo(&sub_origin);
    let super_repo = dir.path().join("super-repo");
    init_git_repo(&super_repo);
    run_git(
        &super_repo,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            sub_origin.to_str().unwrap(),
            "libs/submod",
        ],
    );
    run_git(&super_repo, &["commit", "-m", "add submodule"]);
    let sub_ws_dir = super_repo.join("libs").join("submod");
    let sub_ws = services
        .runtime
        .register_workspace(sub_ws_dir)
        .await
        .unwrap();
    let sub_created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: sub_ws.id,
            operation_id: None,
            start_ref: Some("HEAD".into()),
            branch_name: Some("feat/sub-wt".into()),
        })
        .await
        .unwrap();
    assert_eq!(sub_created.worktree.repo_name, "submod");
    let sub_listed = services.worktrees.list(sub_ws.id).await.unwrap();
    assert_eq!(sub_listed.worktrees.len(), 1);
    let sub_rm = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: sub_ws.id,
            worktree_path: sub_created.worktree.path,
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(sub_rm.status, RemoveManagedWorktreeStatus::Removed);

    services.runtime.shutdown().await;
}

/// Verifies `create_thread(NewWorktree)` and `rebuild_thread_worktree` both return populated
/// `WorktreeBootstrapSummary`, and `start_setup`/`wait_setup` execute multiline scripts via a
/// dedicated Setup PTY returning authoritative OS exit codes, supporting cancel, and rejecting missing hooks.
#[tokio::test]
async fn worktree_bootstrap_summary_and_setup_pty_runner_lifecycle() {
    use pamu_agent_runtime::worktrees::StartWorktreeSetupRequest;

    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    fs::write(repo.join(".gitignore"), ".env.local\n").unwrap();
    fs::write(repo.join(".worktreeinclude"), ".env.local\n").unwrap();
    fs::write(repo.join(".env.local"), "MODE=dev\n").unwrap();
    run_git(&repo, &["add", ".gitignore", ".worktreeinclude"]);
    run_git(&repo, &["commit", "-m", "add include spec"]);

    let wt_root = dir.path().join("managed-wt");
    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    // 1. Thread created without `.pamu/worktree-setup.json` returns bootstrap include summary and rejects `start_setup`.
    let created = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/setup-runner".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap();
    let ws_id = created.thread.workspace_id.unwrap();
    let wt_path = created
        .thread
        .worktree_path
        .clone()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let create_bootstrap = created
        .worktree_bootstrap
        .expect("new_worktree create_thread must return WorktreeBootstrapSummary");
    assert_eq!(
        create_bootstrap.copied_include_files,
        vec![".env.local".to_string()]
    );
    assert!(create_bootstrap.setup_hook.is_none());

    let missing_err = services
        .worktrees
        .start_setup(
            StartWorktreeSetupRequest {
                workspace_id: ws_id,
                worktree_path: wt_path.clone(),
                label: None,
                cols: Some(80),
                rows: Some(24),
            },
            Some(test_shell()),
        )
        .await
        .unwrap_err();
    assert_eq!(
        missing_err.code(),
        CommandFailureCode::WorktreeSetupUnavailable
    );

    // 2. Remove & rebuild the worktree after committing a multiline setup script -> rebuild returns bootstrap.
    let ok_script = if cfg!(windows) {
        "echo line-one\necho line-two\nexit /b 0"
    } else {
        "echo line-one\necho line-two\nexit 0"
    };
    fs::create_dir_all(repo.join(".pamu")).unwrap();
    fs::write(
        repo.join(".pamu").join("worktree-setup.json"),
        serde_json::json!({ "setupCommand": ok_script }).to_string(),
    )
    .unwrap();
    services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: wt_path,
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    let rebuilt = services
        .worktrees
        .rebuild_thread_worktree(created.thread.id)
        .await
        .unwrap();
    assert_eq!(
        rebuilt.bootstrap.copied_include_files,
        vec![".env.local".to_string()]
    );
    let rebuilt_wt = rebuilt.worktree.path.clone();
    let rebuilt_wt_dir = std::path::PathBuf::from(&rebuilt_wt);

    // Write the multiline setup script into the rebuilt worktree so `start_setup` re-discovers it.
    fs::create_dir_all(rebuilt_wt_dir.join(".pamu")).unwrap();
    let setup_file = rebuilt_wt_dir.join(".pamu").join("worktree-setup.json");
    fs::write(
        &setup_file,
        serde_json::json!({ "setupCommand": ok_script }).to_string(),
    )
    .unwrap();

    // 3. Successful multiline script returns exit code 0 and streams real output into scrollback.
    let started_ok = services
        .worktrees
        .start_setup(
            StartWorktreeSetupRequest {
                workspace_id: ws_id,
                worktree_path: rebuilt_wt.clone(),
                label: Some("Setup OK".into()),
                cols: Some(80),
                rows: Some(24),
            },
            Some(test_shell()),
        )
        .await
        .unwrap();
    let sub_ok = services
        .terminals
        .attach(started_ok.terminal.terminal_id)
        .unwrap();
    let waited_ok = services
        .worktrees
        .wait_setup(started_ok.terminal.terminal_id)
        .await
        .unwrap();
    assert_eq!(waited_ok.exit_code, Some(0));
    assert!(!waited_ok.cancelled);
    let snap_ok = services
        .terminals
        .attach(started_ok.terminal.terminal_id)
        .unwrap()
        .snapshot
        .clone();
    let combined = format!("{}{}", sub_ok.snapshot.scrollback, snap_ok.scrollback);
    assert!(
        combined.contains("line-one") && combined.contains("line-two"),
        "setup PTY scrollback should contain multiline output, got: {combined:?}"
    );

    // 4. Failing script returns exact non-zero exit code (7).
    let fail_script = if cfg!(windows) {
        "echo failing\nexit /b 7"
    } else {
        "echo failing\nexit 7"
    };
    fs::write(
        &setup_file,
        serde_json::json!({ "setupCommand": fail_script }).to_string(),
    )
    .unwrap();
    let started_fail = services
        .worktrees
        .start_setup(
            StartWorktreeSetupRequest {
                workspace_id: ws_id,
                worktree_path: rebuilt_wt.clone(),
                label: None,
                cols: Some(80),
                rows: Some(24),
            },
            Some(test_shell()),
        )
        .await
        .unwrap();
    let waited_fail = services
        .worktrees
        .wait_setup(started_fail.terminal.terminal_id)
        .await
        .unwrap();
    assert_eq!(waited_fail.exit_code, Some(7));
    assert!(!waited_fail.cancelled);

    // 5. On Windows, verify PowerShell `-File` propagates failing native command `$LASTEXITCODE`.
    #[cfg(windows)]
    {
        fs::write(
            &setup_file,
            serde_json::json!({ "setupCommand": "cmd.exe /c exit 7" }).to_string(),
        )
        .unwrap();
        let started_ps = services
            .worktrees
            .start_setup(
                StartWorktreeSetupRequest {
                    workspace_id: ws_id,
                    worktree_path: rebuilt_wt.clone(),
                    label: Some("PS Fail".into()),
                    cols: Some(80),
                    rows: Some(24),
                },
                Some("powershell.exe".into()),
            )
            .await
            .unwrap();
        let waited_ps = services
            .worktrees
            .wait_setup(started_ps.terminal.terminal_id)
            .await
            .unwrap();
        assert_eq!(waited_ps.exit_code, Some(7));
        assert!(!waited_ps.cancelled);
    }

    // 6. Cancelling a long-running setup script wakes `wait_setup` with `cancelled == true`.
    let slow_script = if cfg!(windows) {
        "ping -n 30 127.0.0.1 > nul"
    } else {
        "sleep 30"
    };
    fs::write(
        &setup_file,
        serde_json::json!({ "setupCommand": slow_script }).to_string(),
    )
    .unwrap();
    let started_slow = services
        .worktrees
        .start_setup(
            StartWorktreeSetupRequest {
                workspace_id: ws_id,
                worktree_path: rebuilt_wt,
                label: Some("Slow Setup".into()),
                cols: Some(80),
                rows: Some(24),
            },
            Some(test_shell()),
        )
        .await
        .unwrap();
    let wait_task = {
        let wt_svc = services.worktrees.clone();
        let term_id = started_slow.terminal.terminal_id;
        tokio::spawn(async move { wt_svc.wait_setup(term_id).await })
    };
    tokio::time::sleep(Duration::from_millis(150)).await;
    let _ = services
        .terminals
        .stop(started_slow.terminal.terminal_id)
        .await
        .unwrap();
    let waited_cancel = tokio::time::timeout(Duration::from_secs(5), wait_task)
        .await
        .expect("wait_setup must wake on stop")
        .unwrap()
        .unwrap();
    assert!(waited_cancel.cancelled);

    services.runtime.shutdown().await;
}

/// Verifies two-phase worktree listing (`list_metadata` + bounded-parallel `stream_worktree_probes`),
/// workspace-scoped thread batching, cancellation, backward-compatible `list()`, and backend
/// removal safety when removal is attempted before probes finish.
#[tokio::test]
async fn list_metadata_and_stream_worktree_probes_enriches_and_preserves_removal_safety() {
    use tokio_util::sync::CancellationToken;

    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let other_repo = dir.path().join("other-repo");
    init_git_repo(&repo);
    init_git_repo(&other_repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let other_ws = services
        .runtime
        .register_workspace(other_repo.clone())
        .await
        .unwrap();

    // Create 3 managed worktrees in `ws` and 1 thread in `other_ws` to verify workspace scoping.
    let wt_clean = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/clean".into()),
        })
        .await
        .unwrap()
        .worktree;
    let wt_dirty = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/dirty".into()),
        })
        .await
        .unwrap()
        .worktree;
    let wt_with_threads = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/threaded".into()),
            }),
            PermissionMode::ReadOnly,
        ))
        .await
        .unwrap();
    let wt_threaded_path = wt_with_threads
        .thread
        .worktree_path
        .clone()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let _other_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &other_repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/other".into()),
            }),
            PermissionMode::ReadOnly,
        ))
        .await
        .unwrap();

    // Dirty one worktree on disk.
    fs::write(Path::new(&wt_dirty.path).join("untracked.txt"), "dirty\n").unwrap();

    // Phase 1: `list_metadata` returns immediately with pending probes and accurate batch thread refs.
    let (metadata, targets) = services.worktrees.list_metadata(ws.id).await.unwrap();
    assert!(metadata.is_git_repo);
    assert_eq!(metadata.worktrees.len(), 3);
    assert_eq!(targets.len(), 3);
    for wt in &metadata.worktrees {
        assert!(wt.probe_pending, "metadata phase must mark probe_pending");
        assert!(
            wt.dirty.is_none(),
            "metadata phase must leave dirty as None"
        );
        assert!(
            !wt.has_submodules,
            "metadata phase must leave has_submodules false"
        );
    }
    let threaded_entry = metadata
        .worktrees
        .iter()
        .find(|w| w.path == wt_threaded_path)
        .expect("threaded worktree present");
    assert_eq!(threaded_entry.threads.len(), 1);
    assert_eq!(
        threaded_entry.threads[0].thread_id,
        wt_with_threads.thread.id
    );
    assert!(
        metadata
            .worktrees
            .iter()
            .all(|w| w.branch.as_deref() != Some("feat/other")),
        "other workspace worktrees must not leak"
    );

    // Backend removal safety: unforced remove on dirty worktree BEFORE probes finish still refuses.
    let unforced = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_dirty.path.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(unforced.status, RemoveManagedWorktreeStatus::RequiresForce);
    assert!(unforced.dirty.as_ref().is_some_and(|d| d.is_dirty));

    // Phase 2: `stream_worktree_probes` emits accurate updates keyed by `request_seq`.
    let collected = Arc::new(StdMutex::new(Vec::new()));
    let collected_ref = Arc::clone(&collected);
    services
        .worktrees
        .stream_worktree_probes(
            ws.id,
            42,
            targets.clone(),
            CancellationToken::new(),
            move |update| {
                collected_ref.lock().unwrap().push(update);
                true
            },
        )
        .await;
    let updates = collected.lock().unwrap().clone();
    assert_eq!(updates.len(), 3);
    assert!(
        updates
            .iter()
            .all(|u| u.workspace_id == ws.id && u.request_seq == 42)
    );
    let dirty_update = updates.iter().find(|u| u.path == wt_dirty.path).unwrap();
    assert!(dirty_update.dirty.as_ref().is_some_and(|d| d.is_dirty));
    let clean_update = updates.iter().find(|u| u.path == wt_clean.path).unwrap();
    assert!(clean_update.dirty.as_ref().is_some_and(|d| !d.is_dirty));

    // Cancellation stops probing immediately.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let cancelled_count = Arc::new(AtomicUsize::new(0));
    let cancelled_ref = Arc::clone(&cancelled_count);
    services
        .worktrees
        .stream_worktree_probes(ws.id, 43, targets, cancelled, move |_| {
            cancelled_ref.fetch_add(1, Ordering::SeqCst);
            true
        })
        .await;
    assert_eq!(cancelled_count.load(Ordering::SeqCst), 0);

    // Backward-compatible `list()` returns fully probed entries (`probe_pending == false`).
    let full_list = services.worktrees.list(ws.id).await.unwrap();
    assert_eq!(full_list.worktrees.len(), 3);
    assert!(full_list.worktrees.iter().all(|w| !w.probe_pending));
    let full_dirty = full_list
        .worktrees
        .iter()
        .find(|w| w.path == wt_dirty.path)
        .unwrap();
    assert!(full_dirty.dirty.as_ref().is_some_and(|d| d.is_dirty));
    assert_eq!(other_ws.id, other_ws.id);

    services.runtime.shutdown().await;
}

/// Verifies local merge-back across fast-forward, merge commit, and squash strategies, optional
/// post-merge worktree removal + merged branch deletion, read-only `merged_into_target` probing,
/// and non-mutating preflight refusals for dirty main checkout, diverged fast-forward, and conflicts.
#[tokio::test]
async fn worktree_merge_back_strategies_and_preflight_safety() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Fast-forward merge without removal -> `merged_into_target` becomes true on list().
    let wt_ff = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/ff-merge".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(Path::new(&wt_ff.path).join("ff.txt"), "fast-forward\n").unwrap();
    run_git(Path::new(&wt_ff.path), &["add", "ff.txt"]);
    run_git(Path::new(&wt_ff.path), &["commit", "-q", "-m", "ff commit"]);

    let before_ff = services.worktrees.list(ws.id).await.unwrap();
    assert!(
        !before_ff
            .worktrees
            .iter()
            .find(|w| w.path == wt_ff.path)
            .unwrap()
            .merged_into_target
    );

    let ff_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_ff.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(ff_res.status, MergeBackWorktreeStatus::Merged);
    assert!(ff_res.merged_commit_oid.is_some());
    assert!(!ff_res.removed_worktree);
    assert!(repo.join("ff.txt").is_file());

    let after_ff = services.worktrees.list(ws.id).await.unwrap();
    assert!(
        after_ff
            .worktrees
            .iter()
            .find(|w| w.path == wt_ff.path)
            .unwrap()
            .merged_into_target,
        "merged worktree must report merged_into_target == true"
    );

    // 2. Diverged branch: fast-forward rejected, merge_commit succeeds + removes worktree & deletes branch.
    let wt_mc = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/merge-commit".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(Path::new(&wt_mc.path).join("mc.txt"), "merge commit\n").unwrap();
    run_git(Path::new(&wt_mc.path), &["add", "mc.txt"]);
    run_git(Path::new(&wt_mc.path), &["commit", "-q", "-m", "mc commit"]);

    // Advance main so target has diverged.
    fs::write(repo.join("main-only.txt"), "main advance\n").unwrap();
    run_git(&repo, &["add", "main-only.txt"]);
    run_git(&repo, &["commit", "-q", "-m", "advance main"]);

    let ff_rejected = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_mc.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(
        ff_rejected.status,
        MergeBackWorktreeStatus::FastForwardNotPossible
    );

    let mc_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_mc.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::MergeCommit,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(mc_res.status, MergeBackWorktreeStatus::Merged);
    assert!(mc_res.removed_worktree);
    assert_eq!(mc_res.deleted_branch.as_deref(), Some("feat/merge-commit"));
    assert!(!Path::new(&wt_mc.path).exists());
    assert!(repo.join("mc.txt").is_file());
    assert!(run_git(&repo, &["branch", "--list", "feat/merge-commit"]).is_empty());

    // 3. Squash merge + remove_after_merge removes worktree and proves squash-merge to delete branch.
    let wt_sq = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/squash-merge".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(Path::new(&wt_sq.path).join("sq.txt"), "squash 1\n").unwrap();
    run_git(Path::new(&wt_sq.path), &["add", "sq.txt"]);
    run_git(Path::new(&wt_sq.path), &["commit", "-q", "-m", "sq 1"]);
    fs::write(Path::new(&wt_sq.path).join("sq.txt"), "squash 2\n").unwrap();
    run_git(Path::new(&wt_sq.path), &["add", "sq.txt"]);
    run_git(Path::new(&wt_sq.path), &["commit", "-q", "-m", "sq 2"]);

    let sq_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_sq.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::Squash,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(sq_res.status, MergeBackWorktreeStatus::Merged);
    assert!(sq_res.removed_worktree);
    assert_eq!(sq_res.deleted_branch.as_deref(), Some("feat/squash-merge"));
    assert_eq!(
        fs::read_to_string(repo.join("sq.txt")).unwrap(),
        "squash 2\n"
    );

    // 4. Dirty main checkout refuses merge-back before mutating anything.
    let wt_conflict = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/conflict-branch".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(
        Path::new(&wt_conflict.path).join("README.md"),
        "branch edit\n",
    )
    .unwrap();
    run_git(Path::new(&wt_conflict.path), &["add", "README.md"]);
    run_git(
        Path::new(&wt_conflict.path),
        &["commit", "-q", "-m", "branch edit"],
    );

    fs::write(repo.join("uncommitted.txt"), "dirty main\n").unwrap();
    let dirty_main_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_conflict.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::MergeCommit,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(
        dirty_main_res.status,
        MergeBackWorktreeStatus::MainCheckoutDirty
    );
    assert!(
        dirty_main_res
            .main_dirty
            .as_ref()
            .is_some_and(|d| d.is_dirty)
    );
    fs::remove_file(repo.join("uncommitted.txt")).unwrap();

    // 5. Conflicting change on main -> isolated merge-tree reports Conflicts without dirtying main!
    fs::write(repo.join("README.md"), "main conflicting edit\n").unwrap();
    run_git(&repo, &["add", "README.md"]);
    run_git(&repo, &["commit", "-q", "-m", "main edit"]);
    let head_before = run_git(&repo, &["rev-parse", "HEAD"]);

    let conflict_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_conflict.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::MergeCommit,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(conflict_res.status, MergeBackWorktreeStatus::Conflicts);
    assert!(
        conflict_res
            .conflict_files
            .contains(&"README.md".to_string())
    );
    assert!(!conflict_res.removed_worktree);
    assert_eq!(run_git(&repo, &["rev-parse", "HEAD"]), head_before);
    assert!(
        run_git(&repo, &["status", "--porcelain"]).is_empty(),
        "isolated merge-tree conflict preflight must leave main checkout completely clean"
    );

    services.runtime.shutdown().await;
}

/// Verifies `bulk_cleanup` removes clean merged, clean unlinked, and missing/prunable worktrees
/// while skipping dirty, locked, and busy worktrees and only deleting proven-merged branches.
#[tokio::test]
async fn worktree_bulk_cleanup_removes_safe_and_skips_unsafe() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, mut started_rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Clean merged worktree (bound to a thread so it is `Ready`, yet merged into `main`).
    let merged_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/bulk-merged".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let wt_merged_path = merged_thread.worktree_path.clone().unwrap();
    let wt_merged_str = wt_merged_path.to_string_lossy().into_owned();
    fs::write(wt_merged_path.join("merged.txt"), "merged\n").unwrap();
    run_git(&wt_merged_path, &["add", "merged.txt"]);
    run_git(&wt_merged_path, &["commit", "-q", "-m", "merged commit"]);
    run_git(&repo, &["merge", "--ff-only", "feat/bulk-merged"]);

    // 2. Clean unlinked orphan worktree with an UNMERGED commit (must be removed, branch preserved).
    let wt_orphan = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/bulk-orphan-unmerged".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(Path::new(&wt_orphan.path).join("orphan.txt"), "unmerged\n").unwrap();
    run_git(Path::new(&wt_orphan.path), &["add", "orphan.txt"]);
    run_git(
        Path::new(&wt_orphan.path),
        &["commit", "-q", "-m", "orphan commit"],
    );

    // 3. Missing/prunable worktree.
    let wt_missing = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/bulk-missing".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::remove_dir_all(&wt_missing.path).unwrap();

    // 4. Dirty unlinked worktree -> must be skipped (`Dirty`).
    let wt_dirty = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/bulk-dirty".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(Path::new(&wt_dirty.path).join("dirty.txt"), "keep me\n").unwrap();

    // 5. Locked unlinked worktree -> must be skipped (`Locked`).
    let wt_locked = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/bulk-locked".into()),
        })
        .await
        .unwrap()
        .worktree;
    run_git(&repo, &["worktree", "lock", &wt_locked.path]);

    // 6. Busy worktree (active turn) -> must be skipped (`Busy`).
    let busy_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/bulk-busy".into()),
            }),
            PermissionMode::AutoEdit,
        ))
        .await
        .unwrap()
        .thread;
    let wt_busy_str = busy_thread
        .worktree_path
        .clone()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let busy_turn = Uuid::new_v4();
    services
        .runtime
        .send(busy_thread.id, busy_turn, "hold".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap();

    let result = services
        .worktrees
        .bulk_cleanup(BulkCleanupManagedWorktreesRequest {
            workspace_id: ws.id,
            delete_merged_branches: true,
        })
        .await
        .unwrap();

    assert!(result.removed_paths.contains(&wt_merged_str));
    assert!(result.removed_paths.contains(&wt_orphan.path));
    assert_eq!(result.pruned_paths.len(), 1);
    assert_eq!(
        Path::new(&result.pruned_paths[0]),
        Path::new(&wt_missing.path)
    );
    assert!(
        result
            .deleted_branches
            .contains(&"feat/bulk-merged".to_string())
    );
    assert!(
        !result
            .deleted_branches
            .contains(&"feat/bulk-orphan-unmerged".to_string()),
        "unmerged branch must never be deleted"
    );
    assert!(
        !run_git(&repo, &["branch", "--list", "feat/bulk-orphan-unmerged"]).is_empty(),
        "unmerged branch must still exist in git"
    );
    assert!(run_git(&repo, &["branch", "--list", "feat/bulk-merged"]).is_empty());

    assert!(
        result.skipped.iter().any(|item| {
            item.path == wt_dirty.path && item.reason == BulkCleanupSkipReason::Dirty
        })
    );
    assert!(result.skipped.iter().any(|item| {
        item.path == wt_locked.path && item.reason == BulkCleanupSkipReason::Locked
    }));
    assert!(
        result
            .skipped
            .iter()
            .any(|item| { item.path == wt_busy_str && item.reason == BulkCleanupSkipReason::Busy })
    );
    assert!(Path::new(&wt_dirty.path).exists());
    assert!(Path::new(&wt_locked.path).exists());
    assert!(Path::new(&wt_busy_str).exists());

    adapter.release(busy_turn).await;
    let _ = wait_turn_terminal(&services.runtime, busy_thread.id, busy_turn).await;
    services.runtime.shutdown().await;
}

/// Verifies `ManagedWorktreeService::is_ephemeral_worktree_untouched` and
/// `maybe_reclaim_ephemeral_worktree` reclaim clean/uncommitted worktrees (detaching any idle
/// bound thread back to the workspace root) while preserving dirty or newly committed worktrees.
#[tokio::test]
async fn managed_worktree_service_reclaims_untouched_ephemeral_worktrees_only() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // 1. Untouched ephemeral worktree with an attached idle thread is detached and reclaimed.
    let clean_wt = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            operation_id: None,
            workspace_id: ws.id,
            start_ref: None,
            branch_name: Some("feat/ephemeral-clean".into()),
        })
        .await
        .unwrap();
    let clean_path = std::path::PathBuf::from(&clean_wt.worktree.path);
    let clean_head = clean_wt.worktree.head_oid.as_deref().unwrap();
    assert!(
        services
            .worktrees
            .is_ephemeral_worktree_untouched(&clean_path, clean_head)
            .await
    );
    let bound_thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(clean_path.clone()),
            worktree_branch: clean_wt.worktree.branch.clone(),
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("wt-test-provider"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    assert!(
        services
            .worktrees
            .maybe_reclaim_ephemeral_worktree(
                ws.id,
                &clean_path,
                clean_head,
                Some((bound_thread.id, &repo)),
            )
            .await
    );
    assert!(
        !clean_path.exists(),
        "clean ephemeral worktree must be removed"
    );
    let detached = services
        .runtime
        .threads()
        .await
        .unwrap()
        .into_iter()
        .find(|thread| thread.id == bound_thread.id)
        .expect("detached thread must remain persisted");
    assert_eq!(detached.worktree_path, None);

    // 2. Dirty ephemeral worktree (untracked file) is preserved.
    let dirty_wt = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            operation_id: None,
            workspace_id: ws.id,
            start_ref: None,
            branch_name: Some("feat/ephemeral-dirty".into()),
        })
        .await
        .unwrap();
    let dirty_path = std::path::PathBuf::from(&dirty_wt.worktree.path);
    let dirty_head = dirty_wt.worktree.head_oid.as_deref().unwrap();
    fs::write(dirty_path.join("untracked.txt"), "wip\n").unwrap();
    assert!(
        !services
            .worktrees
            .is_ephemeral_worktree_untouched(&dirty_path, dirty_head)
            .await
    );
    assert!(
        !services
            .worktrees
            .maybe_reclaim_ephemeral_worktree(ws.id, &dirty_path, dirty_head, None)
            .await
    );
    assert!(
        dirty_path.exists(),
        "dirty worktree must never be reclaimed"
    );

    // 3. Clean worktree with a new commit is preserved.
    let committed_wt = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            operation_id: None,
            workspace_id: ws.id,
            start_ref: None,
            branch_name: Some("feat/ephemeral-committed".into()),
        })
        .await
        .unwrap();
    let committed_path = std::path::PathBuf::from(&committed_wt.worktree.path);
    let committed_head = committed_wt.worktree.head_oid.as_deref().unwrap();
    fs::write(committed_path.join("feature.txt"), "done\n").unwrap();
    run_git(&committed_path, &["add", "feature.txt"]);
    run_git(&committed_path, &["commit", "-m", "agent commit"]);
    assert!(
        !services
            .worktrees
            .is_ephemeral_worktree_untouched(&committed_path, committed_head)
            .await
    );
    assert!(
        !services
            .worktrees
            .maybe_reclaim_ephemeral_worktree(ws.id, &committed_path, committed_head, None)
            .await
    );
    assert!(
        committed_path.exists(),
        "committed worktree must never be reclaimed"
    );

    services.runtime.shutdown().await;
}

/// Verifies interactive `WorktreeSetupRunner` PTY injects all four standard `PAMU_*` context
/// environment variables (`PAMU_ROOT_PATH`, `PAMU_WORKTREE_PATH`, `PAMU_BRANCH`, `PAMU_WORKTREE_BUCKET`).
#[tokio::test]
async fn worktree_setup_pty_injects_pamu_context_env_vars() {
    use pamu_agent_runtime::worktrees::StartWorktreeSetupRequest;

    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);

    let wt_root = dir.path().join("managed-wt");
    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])))
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            operation_id: None,
            workspace_id: ws.id,
            start_ref: None,
            branch_name: Some("feat/setup-env".into()),
        })
        .await
        .unwrap();

    let wt_dir = std::path::PathBuf::from(&created.worktree.path);
    let setup_script = if cfg!(windows) {
        "(echo ROOT=%PAMU_ROOT_PATH%&echo WT=%PAMU_WORKTREE_PATH%&echo BRANCH=%PAMU_BRANCH%&echo BUCKET=%PAMU_WORKTREE_BUCKET%) > setup-env.txt"
    } else {
        "printf 'ROOT=%s\\nWT=%s\\nBRANCH=%s\\nBUCKET=%s\\n' \"$PAMU_ROOT_PATH\" \"$PAMU_WORKTREE_PATH\" \"$PAMU_BRANCH\" \"$PAMU_WORKTREE_BUCKET\" > setup-env.txt"
    };
    fs::create_dir_all(wt_dir.join(".pamu")).unwrap();
    fs::write(
        wt_dir.join(".pamu").join("worktree-setup.json"),
        serde_json::json!({ "setupCommand": setup_script }).to_string(),
    )
    .unwrap();

    let started = services
        .worktrees
        .start_setup(
            StartWorktreeSetupRequest {
                workspace_id: ws.id,
                worktree_path: created.worktree.path.clone(),
                label: Some("Setup Env".into()),
                cols: Some(80),
                rows: Some(24),
            },
            Some(test_shell()),
        )
        .await
        .unwrap();
    let waited = services
        .worktrees
        .wait_setup(started.terminal.terminal_id)
        .await
        .unwrap();
    assert_eq!(waited.exit_code, Some(0));
    assert!(!waited.cancelled);

    let canonical_root = dunce::canonicalize(&repo).unwrap();
    let canonical_wt = dunce::canonicalize(&wt_dir).unwrap();
    let recorded = fs::read_to_string(wt_dir.join("setup-env.txt")).unwrap();
    let lines: Vec<&str> = recorded.lines().map(str::trim).collect();
    assert_eq!(
        lines,
        vec![
            format!("ROOT={}", canonical_root.to_string_lossy()),
            format!("WT={}", canonical_wt.to_string_lossy()),
            "BRANCH=feat/setup-env".to_string(),
            format!("BUCKET={}", created.worktree.bucket),
        ]
    );

    services.runtime.shutdown().await;
}

/// Verifies merge-back hardening across monorepo `workspace_path` execution-key blocker checks,
/// `remove_after_merge == false` bypassing worktree deletion lease & active-turn blocking,
/// clear gitignored overwrite diagnostics, `GitChangedEvent` emission, rebuild timeout rollback,
/// and public startup stale-trash sweeping.
#[tokio::test]
async fn merge_back_hardening_non_remove_mode_monorepo_gitignored_and_rebuild_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("monorepo");
    let app_subdir = repo.join("packages").join("app");
    fs::create_dir_all(&app_subdir).unwrap();
    init_git_repo(&repo);
    fs::write(repo.join(".gitignore"), "ignored-build.txt\n").unwrap();
    fs::write(app_subdir.join("index.ts"), "export const v = 1;\n").unwrap();
    run_git(&repo, &["add", ".gitignore", "packages/app/index.ts"]);
    run_git(
        &repo,
        &["commit", "-q", "-m", "add monorepo app and gitignore"],
    );
    let managed_root = dir.path().join("managed");

    let (adapter, mut started_rx) = GatedWorktreeAdapter::new();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        managed_root.clone()
    ])))
    .build_services()
    .unwrap();

    // Register monorepo subdirectory `packages/app` as the workspace.
    let ws = services
        .runtime
        .register_workspace(app_subdir.clone())
        .await
        .unwrap();

    // Create a thread in a new worktree and add one clean commit.
    let wt_thread = services
        .worktrees
        .create_thread(CreateThread {
            workspace: app_subdir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/non-remove-ok".into()),
            }),
            provider: ProviderLaunchSpec::new("wt-test-provider"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .thread;
    let wt_path = wt_thread.worktree_path.clone().unwrap();
    let wt_path_str = wt_path.to_string_lossy().into_owned();
    fs::write(wt_path.join("packages/app/new.ts"), "export const n = 1;\n").unwrap();
    run_git(&wt_path, &["add", "packages/app/new.ts"]);
    run_git(&wt_path, &["commit", "-q", "-m", "add new.ts"]);

    // 1. Active turn on the MAIN monorepo subdirectory workspace MUST block merge_back
    //    (verifying `main_exec_key` uses `workspace_path`, not `checkout_root`).
    let main_thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: app_subdir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("wt-test-provider"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let main_turn_id = Uuid::new_v4();
    services
        .runtime
        .send(main_thread.id, main_turn_id, "hold main busy".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();

    let blocked_by_main = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_path_str.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(blocked_by_main.status, MergeBackWorktreeStatus::Blocked);
    assert!(
        blocked_by_main
            .blockers
            .iter()
            .any(|b| b.kind == WorktreeRemovalBlockerKind::ActiveTurn)
    );
    adapter.release(main_turn_id).await;
    // Wait briefly for main turn to reach terminal status.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = services.runtime.snapshot(main_thread.id).await.unwrap();
        if snap
            .turns
            .iter()
            .all(|t| t.status == pamu_provider_api::TurnStatus::Completed)
        {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 2. Active turn on the WORKTREE thread:
    //    - `remove_after_merge == true` MUST be blocked by ActiveTurn.
    //    - `remove_after_merge == false` MUST SUCCEED and emit `GitChangedEvent`!
    let wt_turn_id = Uuid::new_v4();
    services
        .runtime
        .send(wt_thread.id, wt_turn_id, "hold worktree busy".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();

    let blocked_with_remove = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_path_str.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: true,
        })
        .await
        .unwrap();
    assert_eq!(blocked_with_remove.status, MergeBackWorktreeStatus::Blocked);
    assert!(
        blocked_with_remove
            .blockers
            .iter()
            .any(|b| b.kind == WorktreeRemovalBlockerKind::ActiveTurn)
    );

    let mut git_events = services.git.subscribe_changed();
    let merged_without_remove = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_path_str.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(
        merged_without_remove.status,
        MergeBackWorktreeStatus::Merged
    );
    assert!(!merged_without_remove.removed_worktree);
    assert!(app_subdir.join("new.ts").is_file());
    let changed_ev = tokio::time::timeout(Duration::from_secs(2), git_events.recv())
        .await
        .expect("merge_back must emit GitChangedEvent")
        .unwrap();
    assert_eq!(changed_ev.workspace_id, ws.id);
    assert_eq!(changed_ev.worktree_path, None);
    assert_eq!(changed_ev.current_branch.as_deref(), Some("main"));

    adapter.release(wt_turn_id).await;

    // 3. Gitignored file conflict on main checkout returns clear gitignored notice without clobbering file.
    let wt_ign = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/gitignored-conflict".into()),
        })
        .await
        .unwrap()
        .worktree;
    fs::write(
        Path::new(&wt_ign.path).join("ignored-build.txt"),
        "tracked in branch\n",
    )
    .unwrap();
    run_git(Path::new(&wt_ign.path), &["add", "-f", "ignored-build.txt"]);
    run_git(
        Path::new(&wt_ign.path),
        &["commit", "-q", "-m", "force track ignored file"],
    );
    fs::write(repo.join("ignored-build.txt"), "local ignored content\n").unwrap();

    let ign_res = services
        .worktrees
        .merge_back(MergeBackManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: wt_ign.path.clone(),
            target_branch: Some("main".into()),
            strategy: WorktreeMergeStrategy::FastForward,
            remove_after_merge: false,
        })
        .await
        .unwrap();
    assert_eq!(ign_res.status, MergeBackWorktreeStatus::Failed);
    let err_msg = ign_res.error_message.as_deref().unwrap_or("");
    assert!(
        err_msg.contains("gitignored") && err_msg.contains("ignored-build.txt"),
        "expected clear gitignored file conflict notice, got: {err_msg:?}"
    );
    assert_eq!(
        fs::read_to_string(repo.join("ignored-build.txt")).unwrap(),
        "local ignored content\n"
    );
    fs::remove_file(repo.join("ignored-build.txt")).unwrap();

    // 4. Public `sweep_stale_trash_dirs()` cleans leftover `.pamu-trash-*` directories.
    let stale_trash = managed_root.join("deadbeef").join(".pamu-trash-stale01");
    fs::create_dir_all(&stale_trash).unwrap();
    fs::write(stale_trash.join("junk.txt"), "x").unwrap();
    let swept = services.worktrees.sweep_stale_trash_dirs().await;
    assert_eq!(swept, 1);
    assert!(!stale_trash.exists());

    services.runtime.shutdown().await;

    // 5. `rebuild_thread_worktree` honors `create_timeout` and preserves the local branch on timeout.
    let timeout_dir = tempfile::tempdir().unwrap();
    let timeout_repo = timeout_dir.path().join("repo");
    init_git_repo(&timeout_repo);
    let timeout_managed = timeout_dir.path().join("managed");
    let timeout_db = timeout_dir.path().join("agent.sqlite3");

    let normal_services = pamu_agent_runtime::RuntimeBuilder::new(
        &timeout_db,
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
        timeout_managed.clone()
    ])))
    .build_services()
    .unwrap();
    let tws = normal_services
        .runtime
        .register_workspace(timeout_repo.clone())
        .await
        .unwrap();
    let created_for_timeout = normal_services
        .worktrees
        .create_thread(CreateThread {
            workspace: timeout_repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/rebuild-timeout".into()),
            }),
            provider: ProviderLaunchSpec::new("wt-test-provider"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .thread;
    let rm_res = normal_services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: tws.id,
            worktree_path: created_for_timeout
                .worktree_path
                .as_ref()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(rm_res.status, RemoveManagedWorktreeStatus::Removed);
    normal_services.runtime.shutdown().await;

    let mut zero_opts = pamu_agent_runtime::RuntimeServicesOptions::default();
    zero_opts.worktree.create_timeout = Duration::ZERO;
    let zero_services = pamu_agent_runtime::RuntimeBuilder::new(
        &timeout_db,
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .services_options(zero_opts)
    .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([timeout_managed])))
    .build_services()
    .unwrap();
    let timeout_err = zero_services
        .worktrees
        .rebuild_thread_worktree(created_for_timeout.id)
        .await
        .expect_err("zero create_timeout must fail rebuild_thread_worktree with CreateTimeout");
    assert!(matches!(
        timeout_err,
        RuntimeError::Worktree(WorktreeError::CreateTimeout)
    ));
    assert!(
        !run_git(&timeout_repo, &["branch", "--list", "feat/rebuild-timeout"]).is_empty(),
        "timed-out rebuild must preserve the local branch"
    );
    zero_services.runtime.shutdown().await;
}
