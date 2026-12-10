//! Black-box integration tests for unified `ExecutionRoot` addressing, ownership validation,
//! cross-subsystem worktree isolation (workspace files, local Git, integrated terminal), and
//! concurrent multi-worktree Write Lease scheduling vs FIFO serialization within one execution root.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, MAX_TERMINALS_PER_WORKSPACE, RuntimeCoreError, RuntimeError,
    RuntimeServices, RuntimeServicesOptions, StaticManagedWorktreeRoots, TerminalPolicy,
    git::{GitCommitRequest, GitDiffScope},
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
    terminal::CreateTerminalInput,
    workspace_files::{
        WorkspaceFilePreview, WorkspaceFileWriteResult, WorkspaceLineEnding,
        WriteWorkspaceFileRequest,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext, WorkspaceReference, WorkspaceReferenceKind,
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
        "git {:?} failed: stdout={} stderr={}",
        args,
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

/// Controlled provider adapter recording `SessionContext.workspace` and gating turn completion.
struct WorktreeLeaseAdapter {
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
    observed_workspaces: Arc<Mutex<HashMap<Uuid, PathBuf>>>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl WorktreeLeaseAdapter {
    /// Creates a new adapter alongside a turn-started notification receiver.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
                observed_workspaces: Arc::new(Mutex::new(HashMap::new())),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases a held turn so it completes cleanly.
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

impl ProviderAdapter for WorktreeLeaseAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "wt-lease-fixture",
            name: "Worktree Lease Fixture",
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
        let observed_workspaces = Arc::clone(&self.observed_workspaces);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        let workspace = context.workspace;
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            observed_workspaces
                                .lock()
                                .await
                                .insert(turn_id, workspace.clone());
                            let current = active_count.fetch_add(1, Ordering::SeqCst) + 1;
                            max_concurrent.fetch_max(current, Ordering::SeqCst);
                            let (release_tx, mut release_rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, release_tx);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            loop {
                                tokio::select! {
                                    _ = &mut release_rx => break,
                                    cmd = cmd_rx.recv() => match cmd {
                                        Some(ProviderCommand::Interrupt { .. })
                                        | Some(ProviderCommand::Shutdown)
                                        | None => break,
                                        _ => {}
                                    }
                                }
                            }
                            gates.lock().await.remove(&turn_id);
                            active_count.fetch_sub(1, Ordering::SeqCst);
                            let _ = evt_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => return,
                        ProviderCommand::Respond { .. }
                        | ProviderCommand::Interrupt { .. }
                        | ProviderCommand::Compact { .. }
                        | ProviderCommand::CancelSubagent { .. } => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies unified `ExecutionRoot` addressing across `WorkspaceFilesService`, `GitService`,
/// and `TerminalManager`: legitimate managed worktrees operate in full isolation from the main
/// workspace while unauthorized paths, unmanaged external worktrees, forged `.git` files, and
/// `.git` metadata targets are rejected with stable `CommandFailureCode`s.
#[tokio::test]
async fn execution_root_isolates_files_git_and_terminals_and_blocks_unauthorized_paths() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("demo-repo");
    let managed_root = dir.path().join("managed-worktrees");
    let wt_managed = managed_root.join("a1b2c3d4").join("demo-repo");
    let wt_external = dir.path().join("external-wt");
    let unrelated_dir = dir.path().join("unrelated");
    init_git_repo(&repo);
    fs::create_dir_all(wt_managed.parent().unwrap()).unwrap();
    fs::create_dir_all(&unrelated_dir).unwrap();

    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/a1b2c3d4",
            wt_managed.to_str().unwrap(),
            "HEAD",
        ],
    );
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "external-branch",
            wt_external.to_str().unwrap(),
            "HEAD",
        ],
    );

    let wt_managed_canonical = dunce::canonicalize(&wt_managed).unwrap();
    let wt_managed_str = wt_managed_canonical.to_string_lossy().into_owned();
    let wt_external_str = dunce::canonicalize(&wt_external)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let unrelated_str = dunce::canonicalize(&unrelated_dir)
        .unwrap()
        .to_string_lossy()
        .into_owned();

    // Put distinct files in main vs managed worktree so isolation is observable.
    fs::write(repo.join("main-only.txt"), "main only\n").unwrap();
    fs::write(wt_managed_canonical.join("wt-only.txt"), "worktree only\n").unwrap();

    let services = RuntimeServices::open_with_options(
        &dir.path().join("runtime.sqlite3"),
        [],
        RuntimeServicesOptions {
            terminal: TerminalPolicy {
                max_per_workspace: 2,
                max_global_active: 8,
                ..TerminalPolicy::default()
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

    let workspace = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();
    let main_root = ExecutionRoot::main(workspace.id);
    let wt_root = ExecutionRoot::worktree(workspace.id, wt_managed_str.clone());

    // 1. WorkspaceFilesService: directory listing, preview, CAS write, search, reference validation, and `.git` rejection.
    let main_entries = services
        .workspace_files
        .list_directory(main_root.clone(), None)
        .await
        .unwrap();
    assert!(
        main_entries
            .entries
            .iter()
            .any(|e| e.name == "main-only.txt")
    );
    assert!(!main_entries.entries.iter().any(|e| e.name == "wt-only.txt"));

    let wt_entries = services
        .workspace_files
        .list_directory(wt_root.clone(), None)
        .await
        .unwrap();
    assert!(wt_entries.entries.iter().any(|e| e.name == "wt-only.txt"));
    assert!(!wt_entries.entries.iter().any(|e| e.name == "main-only.txt"));

    let wt_preview = services
        .workspace_files
        .read_file_preview(wt_root.clone(), "wt-only.txt".into())
        .await
        .unwrap();
    let wt_rev = match wt_preview {
        WorkspaceFilePreview::Text {
            content, revision, ..
        } => {
            assert_eq!(content, "worktree only\n");
            revision.unwrap()
        }
        other => panic!("expected text preview, got {other:?}"),
    };

    let write_res = services
        .workspace_files
        .write_file(WriteWorkspaceFileRequest {
            workspace_id: workspace.id,
            worktree_path: Some(wt_managed_str.clone()),
            relative_path: "wt-only.txt".into(),
            content: "edited in worktree\n".into(),
            expected_revision: Some(wt_rev),
            has_utf8_bom: false,
            line_ending: WorkspaceLineEnding::Lf,
            force: false,
            allow_create_if_missing: false,
        })
        .await
        .unwrap();
    assert!(matches!(write_res, WorkspaceFileWriteResult::Saved { .. }));
    assert_eq!(
        fs::read_to_string(wt_managed_canonical.join("wt-only.txt")).unwrap(),
        "edited in worktree\n"
    );
    assert!(!repo.join("wt-only.txt").exists());

    // Reference validation & search scoped to worktree execution root.
    let validated = services
        .workspace_files
        .validate_references_in_root(
            wt_root.clone(),
            vec![
                WorkspaceReference {
                    relative_path: "wt-only.txt".into(),
                    label: "wt-only.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                },
                WorkspaceReference {
                    relative_path: "main-only.txt".into(),
                    label: "main-only.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                },
            ],
        )
        .await
        .unwrap();
    assert!(validated[0].valid);
    assert!(!validated[1].valid);

    // `.git` metadata access inside worktree is still strictly rejected.
    let git_err = services
        .workspace_files
        .read_file_preview(wt_root.clone(), ".git".into())
        .await
        .unwrap_err();
    assert_eq!(git_err.code(), CommandFailureCode::InvalidWorkspacePath);

    // Unauthorized execution roots (external unmanaged worktree, unrelated dir, relative path) are rejected.
    for bad_wt in [
        wt_external_str.clone(),
        unrelated_str.clone(),
        "../escape".into(),
    ] {
        let err = services
            .workspace_files
            .list_directory(ExecutionRoot::worktree(workspace.id, bad_wt), None)
            .await
            .unwrap_err();
        assert_eq!(err.code(), CommandFailureCode::InvalidExecutionRoot);
    }

    // 2. GitService: independent status, diff, staging, commit, and branch listing/switching per execution root.
    let main_status = services.git.status(main_root.clone()).await.unwrap();
    assert_eq!(main_status.summary.current_branch.as_deref(), Some("main"));
    assert_eq!(main_status.worktree_path, None);

    let wt_status = services.git.status(wt_root.clone()).await.unwrap();
    assert_eq!(
        wt_status.summary.current_branch.as_deref(),
        Some("pamu/a1b2c3d4")
    );
    assert_eq!(
        wt_status.worktree_path.as_deref(),
        Some(wt_managed_str.as_str())
    );
    assert!(
        wt_status
            .unstaged
            .iter()
            .any(|entry| entry.path == "wt-only.txt")
    );

    let wt_diff = services
        .git
        .diff(
            wt_root.clone(),
            "wt-only.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(wt_diff.patch.contains("edited in worktree"));

    let staged_snap = services
        .git
        .stage_files(wt_root.clone(), vec!["wt-only.txt".into()])
        .await
        .unwrap();
    assert_eq!(staged_snap.staged.len(), 1);
    assert_eq!(
        staged_snap.worktree_path.as_deref(),
        Some(wt_managed_str.as_str())
    );

    let commit_res = services
        .git
        .commit(GitCommitRequest {
            workspace_id: workspace.id,
            worktree_path: Some(wt_managed_str.clone()),
            message: "commit in managed worktree".into(),
            include_unstaged: false,
            paths: None,
        })
        .await
        .unwrap();
    assert_eq!(commit_res.branch.as_deref(), Some("pamu/a1b2c3d4"));
    // Main workspace stayed untouched on `main` with `main-only.txt` untracked.
    let main_after = services.git.status(main_root.clone()).await.unwrap();
    assert_eq!(main_after.summary.current_branch.as_deref(), Some("main"));
    assert!(
        main_after
            .unstaged
            .iter()
            .any(|e| e.path == "main-only.txt")
    );

    let bad_git = services
        .git
        .status(ExecutionRoot::worktree(
            workspace.id,
            wt_external_str.clone(),
        ))
        .await
        .unwrap_err();
    assert_eq!(bad_git.code(), CommandFailureCode::InvalidExecutionRoot);

    // 2b. Per-execution-root watchers emit events tagged with the watched worktree_path & execution_root_key.
    let mut dir_rx = services.workspace_files.subscribe_directories_changed();
    services
        .workspace_files
        .watch_execution_root_directories(Some(wt_root.clone()), vec![String::new()])
        .await
        .unwrap();
    let mut git_rx = services.git.subscribe_changed();
    services
        .git
        .watch_execution_root(Some(wt_root.clone()))
        .await
        .unwrap();
    fs::write(wt_managed_canonical.join("watch-trigger.txt"), "trigger\n").unwrap();
    let dir_ev = tokio::time::timeout(Duration::from_secs(5), dir_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(dir_ev.workspace_id, workspace.id);
    assert_eq!(
        dir_ev.worktree_path.as_deref(),
        Some(wt_managed_str.as_str())
    );
    assert!(!dir_ev.execution_root_key.is_empty());

    let _ = services
        .git
        .stage_files(wt_root.clone(), vec!["watch-trigger.txt".into()])
        .await
        .unwrap();
    let git_ev = tokio::time::timeout(Duration::from_secs(5), git_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(git_ev.workspace_id, workspace.id);
    assert_eq!(
        git_ev.worktree_path.as_deref(),
        Some(wt_managed_str.as_str())
    );
    assert!(!git_ev.execution_root_key.is_empty());
    services.workspace_files.clear_watches();
    services.git.watch_execution_root(None).await.unwrap();

    // 3. TerminalManager: independent per-execution-root tab cap (configured to 2 above) & worktree cwd.
    let t_main_1 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: None,
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    let t_main_2 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: None,
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(t_main_1.worktree_path, None);
    assert_eq!(t_main_2.worktree_path, None);

    // Main execution root is now at its 2-tab cap, so a 3rd main terminal fails...
    let main_cap_err = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: None,
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(
        main_cap_err.code(),
        CommandFailureCode::TerminalWorkspaceLimitReached
    );

    // ...yet creating a terminal in the managed worktree succeeds in its own execution-root bucket!
    let t_wt = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: Some(wt_managed_str.clone()),
                cwd: None,
                shell: None,
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(t_wt.worktree_path.as_deref(), Some(wt_managed_str.as_str()));
    assert_eq!(
        dunce::canonicalize(&t_wt.cwd).unwrap(),
        wt_managed_canonical
    );

    let wt_list = services
        .terminals
        .list_for_execution_root(Some(workspace.id), Some(&wt_managed_str));
    assert_eq!(wt_list.len(), 1);
    assert_eq!(wt_list[0].terminal_id, t_wt.terminal_id);

    // Unauthorized worktree terminal is rejected cleanly.
    let bad_term = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: Some(unrelated_str),
                cwd: None,
                shell: None,
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(bad_term.code(), CommandFailureCode::InvalidExecutionRoot);

    assert_eq!(MAX_TERMINALS_PER_WORKSPACE, 4);
    services.runtime.shutdown().await;
}

/// Verifies two threads in distinct managed worktrees of the SAME workspace run mutating turns
/// concurrently and allow independent Git writes, while two threads sharing one worktree strictly
/// serialize FIFO and block local Git writes only on that busy worktree.
#[tokio::test]
async fn write_leases_and_git_writes_run_concurrently_across_worktrees_and_serialize_within_one() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("concurrent-repo");
    let managed_root = dir.path().join("managed-worktrees");
    let wt_a = managed_root.join("1111aaaa").join("concurrent-repo");
    let wt_b = managed_root.join("2222bbbb").join("concurrent-repo");
    init_git_repo(&repo);
    fs::create_dir_all(wt_a.parent().unwrap()).unwrap();
    fs::create_dir_all(wt_b.parent().unwrap()).unwrap();

    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/1111aaaa",
            wt_a.to_str().unwrap(),
            "HEAD",
        ],
    );
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "pamu/2222bbbb",
            wt_b.to_str().unwrap(),
            "HEAD",
        ],
    );

    let wt_a_canon = dunce::canonicalize(&wt_a).unwrap();
    let wt_b_canon = dunce::canonicalize(&wt_b).unwrap();
    let wt_a_str = wt_a_canon.to_string_lossy().into_owned();
    let wt_b_str = wt_b_canon.to_string_lossy().into_owned();
    fs::write(wt_a_canon.join("a.txt"), "a\n").unwrap();
    fs::write(wt_b_canon.join("b.txt"), "b\n").unwrap();

    let (adapter, mut started_rx) = WorktreeLeaseAdapter::new();
    let services = RuntimeServices::open(
        &dir.path().join("runtime.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

    // Creating worktree threads registers ONLY the owning workspace, never the worktree paths.
    let thread_a1 = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(wt_a_canon.clone()),
            worktree_branch: Some("pamu/1111aaaa".into()),
            worktree_strategy: None,
            provider: ProviderSettings::new("wt-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    let thread_a2 = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(wt_a_canon.clone()),
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("wt-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    let thread_b = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: Some(wt_b_canon.clone()),
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("wt-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    let workspaces = services.runtime.workspaces().await.unwrap();
    assert_eq!(workspaces.len(), 1);
    let workspace_id = workspaces[0].id;
    assert_eq!(thread_a1.workspace_id, Some(workspace_id));
    assert_eq!(thread_a2.worktree_branch.as_deref(), Some("pamu/1111aaaa"));
    assert_eq!(thread_b.worktree_branch.as_deref(), Some("pamu/2222bbbb"));
    assert!(thread_a1.execution_root_available);

    // Start mutating turns on thread_a1 (wt_a) and thread_b (wt_b): BOTH must start concurrently!
    let turn_a1 = Uuid::new_v4();
    let turn_b = Uuid::new_v4();
    let turn_a2 = Uuid::new_v4();
    services
        .runtime
        .send(thread_a1.id, turn_a1, "edit in wt_a".into())
        .await
        .unwrap();
    services
        .runtime
        .send(thread_b.id, turn_b, "edit in wt_b".into())
        .await
        .unwrap();

    let first = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let second = tokio::time::timeout(WRITE_TURN_START_TIMEOUT, started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(first, second);
    assert_eq!(adapter.max_concurrent.load(Ordering::SeqCst), 2);

    // Verify each provider session received its own worktree directory as SessionContext.workspace.
    let observed = adapter.observed_workspaces.lock().await.clone();
    assert_eq!(observed.get(&turn_a1), Some(&wt_a_canon));
    assert_eq!(observed.get(&turn_b), Some(&wt_b_canon));

    // A second thread sharing wt_a MUST queue behind thread_a1 (FIFO).
    services
        .runtime
        .send(thread_a2.id, turn_a2, "queued in wt_a".into())
        .await
        .unwrap();
    let snap_a2 = services.runtime.snapshot(thread_a2.id).await.unwrap();
    assert_eq!(snap_a2.turns[0].status, TurnStatus::Queued);

    // Release turn_b so wt_b is idle while wt_a still holds its Agent write lease.
    adapter.release(turn_b).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_b.id, turn_b).await,
        TurnStatus::Completed
    );

    // Local Git writes on busy wt_a MUST fail with GitWriteLeaseBusy...
    let busy_err = services
        .git
        .stage_files(
            ExecutionRoot::worktree(workspace_id, wt_a_str.clone()),
            vec!["a.txt".into()],
        )
        .await
        .unwrap_err();
    assert_eq!(busy_err.code(), CommandFailureCode::GitWriteLeaseBusy);

    // ...while local Git writes on idle wt_b succeed concurrently!
    let staged_b = services
        .git
        .stage_files(
            ExecutionRoot::worktree(workspace_id, wt_b_str),
            vec!["b.txt".into()],
        )
        .await
        .unwrap();
    assert_eq!(staged_b.staged.len(), 1);

    // Releasing turn_a1 promotes queued turn_a2 in FIFO order.
    adapter.release(turn_a1).await;
    assert_eq!(
        tokio::time::timeout(WRITE_TURN_PROMOTION_TIMEOUT, started_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        turn_a2
    );
    adapter.release(turn_a2).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_a2.id, turn_a2).await,
        TurnStatus::Completed
    );

    // Removing wt_b on disk causes `execution_root_available` to flip to false and rejects new sends.
    run_git(
        &repo,
        &[
            "worktree",
            "remove",
            "--force",
            wt_b_canon.to_str().unwrap(),
        ],
    );
    let snap_b_missing = services.runtime.snapshot(thread_b.id).await.unwrap();
    assert!(!snap_b_missing.thread.execution_root_available);
    let send_err = services
        .runtime
        .send(thread_b.id, Uuid::new_v4(), "should fail read-only".into())
        .await
        .unwrap_err();
    assert!(matches!(
        send_err,
        RuntimeError::Core(RuntimeCoreError::WorktreeRootUnavailable)
    ));

    services.runtime.shutdown().await;
}
