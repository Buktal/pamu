//! Additional four-class boundary & anomaly acceptance tests for managed worktrees closing
//! remaining black-box seams not duplicated in `managed_worktrees.rs` or `execution_root_isolation.rs`:
//! 1. Concurrent authorized writes + full local Git commits/branches across two distinct worktrees
//!    of the same repo while the busy worktree strictly rejects local Git writes.
//! 2. Orphan transition after deleting a thread with `remove_worktree: false`, and negative branch
//!    rebuild recovery (`WorktreeBranchNotFound`) when the preserved branch is deleted externally.
//! 3. Configurable root migration (`previousWorktreesDirectories`) retaining full management
//!    (listing, thread reuse, removal) and combining old + new root counts against the 16-entry cap
//!    with capacity re-opening cleanly after removing an old-root worktree.
//! 4. In-flight worktree creation blocking synchronous removal (`WorktreeRemovalBlockerKind::Creating`)
//!    and verifying zero leftover managed directories / branches after cancellation and timeout rollback.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, MAX_MANAGED_WORKTREES_PER_WORKSPACE, RuntimeServices,
    RuntimeServicesOptions, StaticManagedWorktreeRoots, WorktreePolicy,
    git::GitCommitRequest,
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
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

use common::wait_turn_terminal;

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
    fs::write(repo.join("README.md"), "initial\n").unwrap();
    run_git(repo, &["add", "README.md"]);
    run_git(repo, &["commit", "-m", "initial commit"]);
}

/// Installs a slow `post-checkout` hook so `git worktree add` stays active for cancellation/timeout tests.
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

/// Counts non-hidden directory entries currently present inside `dir` (0 when `dir` does not exist).
fn count_non_hidden_entries(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_none_or(|name| !name.starts_with('.'))
        })
        .count()
}

/// Controlled provider adapter allowing tests to hold and release mutating turns on demand.
struct BoundaryAdapter {
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl BoundaryAdapter {
    /// Creates a new gated adapter alongside its turn-started notification channel.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases a held turn so it writes its prompt-specified file and completes.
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

impl ProviderAdapter for BoundaryAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "wt-boundary-provider",
            name: "Worktree Boundary Provider",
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
        let workspace = context.workspace;

        Box::pin(async move {
            let (commands, mut command_rx) = mpsc::channel(16);
            let (event_tx, events) = mpsc::channel(32);

            tokio::spawn(async move {
                while let Some(command) = command_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            let (gate_tx, mut gate_rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, gate_tx);
                            let _ = event_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            let mut status = TurnStatus::Completed;
                            loop {
                                tokio::select! {
                                    _ = &mut gate_rx => break,
                                    cmd = command_rx.recv() => match cmd {
                                        Some(ProviderCommand::Interrupt { .. })
                                        | Some(ProviderCommand::Shutdown)
                                        | None => {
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
                                    format!("turn:{turn_id}\n"),
                                );
                            }
                            active_count.fetch_sub(1, Ordering::SeqCst);
                            let _ = event_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Respond { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. } => {}
                    }
                }
            });

            Ok(ProviderSession { commands, events })
        })
    }
}

/// Builds a `CreateThread` input targeting `workspace` with an optional managed worktree strategy.
fn make_thread_input(workspace: &Path, strategy: Option<ThreadWorktreeStrategy>) -> CreateThread {
    CreateThread {
        workspace: workspace.to_path_buf(),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: strategy,
        provider: ProviderSettings::new("wt-boundary-provider"),
        instance_id: None,
        permission_mode: Some(PermissionMode::AutoEdit),
        model_id: None,
        reasoning_effort: None,
    }
}

/// Verifies that while worktree A holds an active authorized write turn, worktree B of the SAME
/// repository executes full local Git writes (stage -> commit -> create branch) without blocking,
/// whereas worktree A rejects local Git writes until its write lease releases.
#[tokio::test]
async fn parallel_worktree_writes_and_concurrent_local_git_commits_without_blocking() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, mut started_rx) = BoundaryAdapter::new();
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

    let thread_a = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/wt-a".into()),
            }),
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
                branch_name: Some("feat/wt-b".into()),
            }),
        ))
        .await
        .unwrap();

    let ws_id = thread_a.workspace_id.unwrap();
    let wt_a = thread_a.worktree_path.clone().unwrap();
    let wt_b = thread_b.worktree_path.clone().unwrap();
    let root_a = ExecutionRoot::worktree(ws_id, wt_a.to_string_lossy().into_owned());
    let root_b = ExecutionRoot::worktree(ws_id, wt_b.to_string_lossy().into_owned());

    fs::write(wt_a.join("a_local.txt"), "local a\n").unwrap();
    fs::write(wt_b.join("b_local.txt"), "local b\n").unwrap();

    // Hold an active authorized write turn in worktree A.
    let turn_a = Uuid::new_v4();
    services
        .runtime
        .send(thread_a.id, turn_a, "write:agent_a.txt".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_a
    );

    // Worktree A rejects local Git writes while holding its Write Lease.
    let busy_stage = services
        .git
        .stage_files(root_a.clone(), vec!["a_local.txt".into()])
        .await
        .unwrap_err();
    assert_eq!(busy_stage.code(), CommandFailureCode::GitWriteLeaseBusy);
    let busy_branch = services
        .git
        .create_branch(root_a.clone(), "feat/blocked-on-a".into(), None)
        .await
        .unwrap_err();
    assert_eq!(busy_branch.code(), CommandFailureCode::GitWriteLeaseBusy);

    // Worktree B executes full local Git writes (stage -> commit -> create branch) concurrently without blocking!
    let staged_b = services
        .git
        .stage_files(root_b.clone(), vec!["b_local.txt".into()])
        .await
        .unwrap();
    assert_eq!(staged_b.staged.len(), 1);
    let committed_b = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws_id,
            worktree_path: Some(wt_b.to_string_lossy().into_owned()),
            message: "commit on wt B while wt A writes".into(),
            include_unstaged: false,
            paths: None,
        })
        .await
        .unwrap();
    assert_eq!(committed_b.branch.as_deref(), Some("feat/wt-b"));
    let branch_b = services
        .git
        .create_branch(root_b.clone(), "feat/wt-b-next".into(), None)
        .await
        .unwrap();
    assert!(branch_b.ok);

    // Worktree B can ALSO start its own authorized write turn concurrently with A.
    let turn_b = Uuid::new_v4();
    services
        .runtime
        .send(thread_b.id, turn_b, "write:agent_b.txt".into())
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_b
    );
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

    // Once A releases its write lease, local Git writes on A succeed normally.
    let staged_a = services
        .git
        .stage_files(root_a, vec!["a_local.txt".into(), "agent_a.txt".into()])
        .await
        .unwrap();
    assert_eq!(staged_a.staged.len(), 2);

    services.runtime.shutdown().await;
}

/// Verifies deleting a thread without removing its managed worktree transitions that worktree to
/// `Orphan` (zero linked threads) for discovery & cleanup, and verifies `rebuild_thread_worktree`
/// fails with `WorktreeBranchNotFound` when the preserved branch was externally deleted.
#[tokio::test]
async fn orphan_transition_after_thread_deletion_and_missing_branch_rebuild_error() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = BoundaryAdapter::new();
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

    // 1. Thread created in new managed worktree starts as `Ready` with 1 linked thread.
    let thread_orphan = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/will-orphan".into()),
            }),
        ))
        .await
        .unwrap();
    let ws_id = thread_orphan.workspace_id.unwrap();
    let orphan_wt = thread_orphan.worktree_path.clone().unwrap();

    let before_del = services.worktrees.list(ws_id).await.unwrap();
    assert_eq!(before_del.worktrees.len(), 1);
    assert_eq!(before_del.worktrees[0].health, ManagedWorktreeHealth::Ready);
    assert_eq!(before_del.worktrees[0].threads.len(), 1);

    // Deleting the thread with `remove_worktree: false` leaves the directory intact as `Orphan`.
    let del_res = services
        .worktrees
        .delete_thread(
            thread_orphan.id,
            DeleteThreadOptions {
                remove_worktree: false,
                force_remove_worktree: false,
            },
        )
        .await
        .unwrap();
    assert!(del_res.worktree_removal.is_none());
    assert!(orphan_wt.is_dir());

    let after_del = services.worktrees.list(ws_id).await.unwrap();
    assert_eq!(after_del.worktrees.len(), 1);
    assert_eq!(after_del.worktrees[0].health, ManagedWorktreeHealth::Orphan);
    assert!(after_del.worktrees[0].threads.is_empty());

    // Orphan worktree can then be removed cleanly from management UI while preserving its branch.
    let removed = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: orphan_wt.to_string_lossy().into_owned(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(removed.status, RemoveManagedWorktreeStatus::Removed);
    assert_eq!(
        removed.branch_preserved.as_deref(),
        Some("feat/will-orphan")
    );
    assert!(!orphan_wt.exists());
    assert!(!run_git(&repo, &["branch", "--list", "feat/will-orphan"]).is_empty());

    // 2. Post-removal thread stays readable, and rebuilding fails cleanly if branch was deleted externally.
    let thread_gone = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/deleted-branch".into()),
            }),
        ))
        .await
        .unwrap();
    let gone_wt = thread_gone.worktree_path.clone().unwrap();
    let rm = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws_id,
            worktree_path: gone_wt.to_string_lossy().into_owned(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(rm.status, RemoveManagedWorktreeStatus::Removed);

    // User externally deletes the preserved local branch -> rebuild MUST fail with WorktreeBranchNotFound.
    run_git(&repo, &["branch", "-D", "feat/deleted-branch"]);
    let rebuild_err = services
        .worktrees
        .rebuild_thread_worktree(thread_gone.id)
        .await
        .unwrap_err();
    assert_eq!(
        rebuild_err.code(),
        CommandFailureCode::WorktreeBranchNotFound
    );
    // Thread history remains readable in read-only state.
    let snap = services.runtime.snapshot(thread_gone.id).await.unwrap();
    assert!(!snap.thread.execution_root_available);

    services.runtime.shutdown().await;
}

/// Verifies migrating `worktreesDirectory` to a new root retains full management (listing,
/// reusing in a new thread, and removing) of old-root worktrees via `previousWorktreesDirectories`,
/// counts old + new roots together against the 16-per-workspace ceiling, and re-opens capacity
/// immediately after removing one old-root worktree.
#[tokio::test]
async fn root_migration_combines_capacity_across_old_and_new_roots_and_reopens_after_removal() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let old_root = dir.path().join("old-root");
    let new_root = dir.path().join("new-root");

    let (adapter, _) = BoundaryAdapter::new();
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

    // Create 2 managed worktrees in `old_root`.
    let old_1 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/old-1".into()),
        })
        .await
        .unwrap();
    let old_2 = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/old-2".into()),
        })
        .await
        .unwrap();

    // Migrate active worktreesDirectory to `new_root` keeping `old_root` in `previousWorktreesDirectories`.
    services.runtime.set_worktree_roots_provider(Arc::new(
        StaticManagedWorktreeRoots::with_active_and_previous(new_root.clone(), [old_root.clone()]),
    ));

    // Reuse `old_1` in a brand-new thread after root migration -> succeeds seamlessly.
    let reused_thread = services
        .worktrees
        .create_thread(make_thread_input(
            &repo,
            Some(ThreadWorktreeStrategy::ExistingWorktree {
                worktree_path: old_1.worktree.path.clone(),
            }),
        ))
        .await
        .unwrap();
    assert_eq!(reused_thread.worktree_branch.as_deref(), Some("feat/old-1"));

    // Fill remaining 14 slots in `new_root` (2 old + 14 new = exact cap 16).
    for _ in 0..(MAX_MANAGED_WORKTREES_PER_WORKSPACE - 2) {
        let created = services
            .worktrees
            .create(CreateManagedWorktreeRequest {
                workspace_id: ws.id,
                operation_id: None,
                start_ref: None,
                branch_name: None,
            })
            .await
            .unwrap();
        assert!(
            Path::new(&created.worktree.path).starts_with(dunce::canonicalize(&new_root).unwrap())
        );
    }

    // 17th MUST be rejected because old + new roots share the single 16-per-workspace ceiling.
    let overflow = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        overflow.code(),
        CommandFailureCode::WorktreeWorkspaceLimitReached
    );

    // Removing `old_2` (living in `previousWorktreesDirectories`) succeeds and re-opens 1 slot!
    let rm_old = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: old_2.worktree.path.clone(),
            force: false,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(rm_old.status, RemoveManagedWorktreeStatus::Removed);

    let reopened = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/reopened-slot".into()),
        })
        .await
        .unwrap();
    assert_eq!(
        reopened.worktree.branch.as_deref(),
        Some("feat/reopened-slot")
    );
    let final_list = services.worktrees.list(ws.id).await.unwrap();
    assert_eq!(
        final_list.workspace_count,
        MAX_MANAGED_WORKTREES_PER_WORKSPACE
    );

    services.runtime.shutdown().await;
}

/// Verifies an in-flight worktree creation blocks synchronous removal with
/// `WorktreeRemovalBlockerKind::Creating`, and that both explicit cancellation and injectable
/// timeout leave zero partial bucket directories on disk and zero leftover branches.
#[tokio::test]
async fn inflight_creation_blocks_removal_and_leaves_zero_partial_dirs_after_cancel_and_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("slow-repo");
    init_git_repo(&repo);
    install_slow_post_checkout_hook(&repo, 10);
    let managed_root = dir.path().join("managed");

    let (adapter, _) = BoundaryAdapter::new();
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

    let op_id = Uuid::new_v4();
    let worktrees_clone = services.worktrees.clone();
    let ws_id = ws.id;
    let create_task = tokio::spawn(async move {
        worktrees_clone
            .create(CreateManagedWorktreeRequest {
                workspace_id: ws_id,
                operation_id: Some(op_id),
                start_ref: None,
                branch_name: Some("feat/creating-blocker".into()),
            })
            .await
    });

    // Wait until the worktree path is registered in Git and reported as `Creating`.
    let creating_path = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        loop {
            let listed = services.worktrees.list(ws.id).await.unwrap();
            if let Some(entry) = listed
                .worktrees
                .iter()
                .find(|item| item.health == ManagedWorktreeHealth::Creating)
            {
                break entry.path.clone();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for Creating worktree to appear in list()"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    };

    // Attempting to remove an in-flight creating worktree (even with force=true) MUST be blocked!
    let blocked = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: ws.id,
            worktree_path: creating_path,
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(blocked.status, RemoveManagedWorktreeStatus::Blocked);
    assert_eq!(blocked.failure_code, Some(CommandFailureCode::WorktreeBusy));
    assert!(
        blocked
            .blockers
            .iter()
            .any(|blocker| blocker.kind == WorktreeRemovalBlockerKind::Creating)
    );

    // Cancel creation and verify zero partial bucket directories & zero temporary branches remain.
    assert!(services.worktrees.cancel_creation(op_id));
    let cancel_err = create_task.await.unwrap().unwrap_err();
    assert_eq!(
        cancel_err.code(),
        CommandFailureCode::WorktreeCreateCancelled
    );
    assert_eq!(
        count_non_hidden_entries(&managed_root),
        0,
        "cancelled creation must leave zero bucket directories under managed_root"
    );
    assert!(run_git(&repo, &["branch", "--list", "feat/creating-blocker"]).is_empty());

    // Now verify injectable timeout rollback also leaves zero partial directories & branches.
    let (adapter2, _) = BoundaryAdapter::new();
    let timeout_services = RuntimeServices::open_with_options(
        &dir.path().join("agent-timeout.sqlite3"),
        [adapter2 as Arc<dyn ProviderAdapter>],
        RuntimeServicesOptions {
            worktree: WorktreePolicy {
                create_timeout: Duration::from_millis(400),
                ..WorktreePolicy::default()
            },
            ..RuntimeServicesOptions::default()
        },
    )
    .unwrap();
    timeout_services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));
    let ws2 = timeout_services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let timeout_err = timeout_services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: ws2.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/timeout-cleanup".into()),
        })
        .await
        .unwrap_err();
    assert_eq!(
        timeout_err.code(),
        CommandFailureCode::WorktreeCreateTimeout
    );
    assert_eq!(
        count_non_hidden_entries(&managed_root),
        0,
        "timed-out creation must leave zero bucket directories under managed_root"
    );
    assert!(run_git(&repo, &["branch", "--list", "feat/timeout-cleanup"]).is_empty());

    services.runtime.shutdown().await;
    timeout_services.runtime.shutdown().await;
}
