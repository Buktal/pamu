//! Black-box integration tests for `ManagedWorktreeService`, three-mode thread creation,
//! parallel multi-worktree Write Lease isolation, per-workspace (16) and global (64) capacity
//! ceilings, timeout/cancellation rollback, exit-barrier integration, anomaly discovery
//! (crash-leftover / missing / orphan / previous roots), synchronous removal gating,
//! Windows NTFS junction-safe `.git`-last removal, branch rebuild recovery, and coupled thread deletion.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::Path,
    process::Command,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, MAX_MANAGED_WORKTREES_GLOBAL,
    MAX_MANAGED_WORKTREES_PER_WORKSPACE, RuntimeError, RuntimeServices, RuntimeServicesOptions,
    StaticManagedWorktreeRoots, WORKTREE_CREATE_TIMEOUT_SECS, WorktreeError, WorktreePolicy,
    model::{
        CreateThread, Interaction, InteractionRequest, PermissionMode, ProviderAuthStatus,
        ProviderCapabilities, ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
    terminal::CreateTerminalInput,
    worktrees::{
        CreateManagedWorktreeRequest, DeleteThreadOptions, ManagedWorktreeHealth,
        RemoveManagedWorktreeRequest, RemoveManagedWorktreeStatus, ThreadWorktreeStrategy,
        WorktreeRemovalBlockerKind,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use common::{WRITE_TURN_PROMOTION_TIMEOUT, WRITE_TURN_START_TIMEOUT, wait_turn_terminal};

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
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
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
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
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
                                            interaction: Interaction::Approval {
                                                title: "Approve write".into(),
                                                detail: "Write file in worktree".into(),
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
                        | ProviderCommand::CancelSubagent { .. } => {}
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
        provider: ProviderSettings::new("wt-test-provider"),
        instance_id: None,
        permission_mode: Some(mode),
        model_id: None,
        reasoning_effort: None,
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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
        .unwrap();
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
        .unwrap();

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
        .unwrap();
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
    let snap_a2 = services.runtime.snapshot(thread_a2.id).await.unwrap();
    assert_eq!(snap_a2.turns.last().unwrap().status, TurnStatus::Queued);
    assert!(
        tokio::time::timeout(Duration::from_millis(120), started_rx.recv())
            .await
            .is_err(),
        "second thread sharing wt_a must remain queued while first holds write lease"
    );

    adapter.release(turn_a_hold).await;
    let promoted = tokio::time::timeout(WRITE_TURN_PROMOTION_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(promoted, turn_a2_wait);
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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

/// Verifies ADR 0011 production capacity upper bounds: 16/17 per-workspace and 64/65 global
/// rejection without evicting any existing managed worktree.
#[tokio::test]
async fn enforces_per_workspace_16_and_global_64_limits_without_eviction() {
    assert_eq!(MAX_MANAGED_WORKTREES_PER_WORKSPACE, 16);
    assert_eq!(MAX_MANAGED_WORKTREES_GLOBAL, 64);
    assert_eq!(WORKTREE_CREATE_TIMEOUT_SECS, 120);

    let dir = tempfile::tempdir().unwrap();
    let managed_root = dir.path().join("managed");
    let (adapter, _) = GatedWorktreeAdapter::new();
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

    // Register 5 independent Git workspaces (4 * 16 = 64 + 1 workspace to hit 65 global),
    // cloning the initial repo directory on disk to avoid 4 redundant `git init` + `commit` cycles.
    let template_repo = dir.path().join("repo-0");
    init_git_repo(&template_repo);
    let mut workspaces = Vec::with_capacity(5);
    workspaces.push(
        services
            .runtime
            .register_workspace(template_repo.clone())
            .await
            .unwrap(),
    );
    for idx in 1..5 {
        let repo = dir.path().join(format!("repo-{idx}"));
        copy_dir_recursive(&template_repo, &repo);
        let ws = services.runtime.register_workspace(repo).await.unwrap();
        workspaces.push(ws);
    }

    // Fill workspace 0 to exactly 16; verify 17th is rejected without evicting any of the 16.
    for _ in 0..MAX_MANAGED_WORKTREES_PER_WORKSPACE {
        services
            .worktrees
            .create(CreateManagedWorktreeRequest {
                workspace_id: workspaces[0].id,
                operation_id: None,
                start_ref: None,
                branch_name: None,
            })
            .await
            .unwrap();
    }
    let ws_overflow = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: workspaces[0].id,
            operation_id: None,
            start_ref: None,
            branch_name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        ws_overflow.code(),
        CommandFailureCode::WorktreeWorkspaceLimitReached
    );
    let listed_ws0 = services.worktrees.list(workspaces[0].id).await.unwrap();
    assert_eq!(listed_ws0.workspace_count, 16);
    assert_eq!(listed_ws0.worktrees.len(), 16);

    // Fill 15 worktrees per workspace in parallel across independent workspaces 1..=3 (reaching 61
    // globally with 3 slots of headroom so concurrent in-flight admission never double-counts 64),
    // then create the final 3 slots (62..=64) sequentially.
    let fill_workspace = |ws_id: Uuid, count: usize| {
        let worktrees = services.worktrees.clone();
        async move {
            for _ in 0..count {
                worktrees
                    .create(CreateManagedWorktreeRequest {
                        workspace_id: ws_id,
                        operation_id: None,
                        start_ref: None,
                        branch_name: None,
                    })
                    .await
                    .unwrap();
            }
        }
    };
    let parallel_batch = MAX_MANAGED_WORKTREES_PER_WORKSPACE - 1;
    tokio::join!(
        fill_workspace(workspaces[1].id, parallel_batch),
        fill_workspace(workspaces[2].id, parallel_batch),
        fill_workspace(workspaces[3].id, parallel_batch),
    );
    for ws in &workspaces[1..4] {
        fill_workspace(ws.id, 1).await;
    }

    // 65th managed worktree in workspace 4 (which currently has 0) must fail with GlobalLimitReached.
    let global_overflow = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: workspaces[4].id,
            operation_id: None,
            start_ref: None,
            branch_name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        global_overflow.code(),
        CommandFailureCode::WorktreeGlobalLimitReached
    );
    let listed_ws4 = services.worktrees.list(workspaces[4].id).await.unwrap();
    assert_eq!(listed_ws4.workspace_count, 0);
    assert_eq!(listed_ws4.global_count, 64);
    // Earlier workspace entries were never evicted.
    assert_eq!(
        services
            .worktrees
            .list(workspaces[0].id)
            .await
            .unwrap()
            .worktrees
            .len(),
        16
    );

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
    let services = RuntimeServices::open_with_options(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
        RuntimeServicesOptions {
            worktree: WorktreePolicy {
                create_timeout: Duration::from_secs(30),
                ..WorktreePolicy::default()
            },
            ..RuntimeServicesOptions::default()
        },
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));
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
    let services_timeout = RuntimeServices::open_with_options(
        &dir.path().join("agent-timeout.sqlite3"),
        [adapter2 as Arc<dyn ProviderAdapter>],
        RuntimeServicesOptions {
            worktree: WorktreePolicy {
                create_timeout: Duration::from_millis(350),
                ..WorktreePolicy::default()
            },
            ..RuntimeServicesOptions::default()
        },
    )
    .unwrap();
    services_timeout
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new(
            [old_root.clone()],
        )));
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
        .unwrap();
    let wt_old_path = thread.worktree_path.clone().unwrap();
    assert!(wt_old_path.starts_with(dunce::canonicalize(&old_root).unwrap()));

    services.runtime.set_worktree_roots_provider(Arc::new(
        StaticManagedWorktreeRoots::with_active_and_previous(new_root.clone(), [old_root.clone()]),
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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
        .unwrap();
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
        .unwrap();

    // 1. Active turn + pending interaction + queued turn all block removal even with `force: true`.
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
        .send(thread2.id, t2_turn, "queued".into())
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
    assert!(blocker_kinds.contains(&WorktreeRemovalBlockerKind::QueuedTurn));
    assert!(blocker_kinds.contains(&WorktreeRemovalBlockerKind::PendingInteraction));

    // Settle turns.
    adapter.set_open_interaction(false);
    adapter.release(t1_turn).await;
    let _ = tokio::time::timeout(WRITE_TURN_PROMOTION_TIMEOUT, started_rx.recv())
        .await
        .unwrap();
    adapter.release(t2_turn).await;
    let _ = wait_turn_terminal(&services.runtime, thread1.id, t1_turn).await;
    let _ = wait_turn_terminal(&services.runtime, thread2.id, t2_turn).await;

    // 2. Active terminal blocks removal.
    let term = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws_id,
                worktree_path: Some(wt_str.clone()),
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
    let blocked_term = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: wt_str.clone(),
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(blocked_term.status, RemoveManagedWorktreeStatus::Blocked);
    assert!(
        blocked_term
            .blockers
            .iter()
            .any(|b| b.kind == WorktreeRemovalBlockerKind::ActiveTerminal)
    );
    services.terminals.close(term.terminal_id).await.unwrap();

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
    #[cfg(windows)]
    {
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &external_target.to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(status.success());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&external_target, &junction).unwrap();
    }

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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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
        .unwrap();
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
        .unwrap();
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
        .unwrap();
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])));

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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])));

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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root])));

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
        created_merged.copied_include_files,
        vec![".env".to_string(), "config/local.json".to_string()]
    );
    let first_hook = created_merged
        .setup_hook
        .as_ref()
        .expect("setup hook must be discovered");
    assert_eq!(first_hook.command, "bun install --frozen-lockfile");
    assert_eq!(first_hook.item_key, ".pamu/worktree-setup.json");
    assert_eq!(first_hook.declaration_digest.len(), 64);
    assert_eq!(
        first_hook.trust_status,
        pamu_agent_runtime::extensions::WorkspaceExtensionTrustStatus::Untrusted
    );

    // Grant SHA-256 trust for this exact setup command and verify subsequent creation reports Trusted.
    services
        .runtime
        .grant_workspace_extension_trust(
            pamu_agent_runtime::extensions::GrantWorkspaceExtensionTrustRequest {
                workspace_id: ws.id,
                worktree_path: None,
                items: vec![
                    pamu_agent_runtime::extensions::TrustWorkspaceExtensionItem {
                        extension_kind:
                            pamu_agent_runtime::extensions::WorkspaceExtensionKind::ProjectHook,
                        item_key: first_hook.item_key.clone(),
                        declaration_digest: first_hook.declaration_digest.clone(),
                    },
                ],
            },
        )
        .await
        .unwrap();
    let created_trusted = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/trusted-hook".into()),
        })
        .await
        .unwrap();
    let trusted_hook = created_trusted.setup_hook.as_ref().unwrap();
    assert_eq!(
        trusted_hook.trust_status,
        pamu_agent_runtime::extensions::WorkspaceExtensionTrustStatus::Trusted
    );
    assert_eq!(
        trusted_hook.declaration_digest,
        first_hook.declaration_digest
    );

    // Mutate `.pamu/worktree-setup.json` and verify digest mismatch falls back fail-closed to StaleDigest.
    fs::write(
        repo.join(".pamu").join("worktree-setup.json"),
        r#"{"setupCommand":"bun install --force"}"#,
    )
    .unwrap();
    run_git(&repo, &["add", ".pamu/worktree-setup.json"]);
    run_git(&repo, &["commit", "-m", "update worktree setup command"]);
    let created_stale = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/stale-hook".into()),
        })
        .await
        .unwrap();
    let stale_hook = created_stale.setup_hook.as_ref().unwrap();
    assert_eq!(stale_hook.command, "bun install --force");
    assert_ne!(stale_hook.declaration_digest, first_hook.declaration_digest);
    assert_eq!(
        stale_hook.trust_status,
        pamu_agent_runtime::extensions::WorkspaceExtensionTrustStatus::StaleDigest
    );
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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
        .unwrap();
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
        .unwrap();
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
    let services = RuntimeServices::open(
        &dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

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
        .unwrap();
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
            .unwrap();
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
