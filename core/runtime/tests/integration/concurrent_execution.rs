//! Integration tests verifying lock-free concurrent Agent execution, decoupled local Git
//! writes and remote pushes, non-blocking checkpoint restore warnings for overlapping active
//! threads, and unlocked side-chat thread permissions.

use crate::common::{ProviderCapabilitiesTestExt, run_git_raw as run_git, wait_turn_terminal};

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    ExecutionRoot, RuntimeBuilder,
    checkpoints::{
        CheckpointRestoreBlockedReason, CheckpointRestoreScope, PreviewCheckpointRestoreRequest,
        RestoreCheckpointRequest,
    },
    git_delivery::GitPushBranchRequest,
    model::CreateThread,
};
use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, SessionContext, TurnStatus,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

/// Controlled adapter holding every started turn open until released by the test.
struct ConcurrentTestAdapter {
    active: Arc<AtomicUsize>,
    max_active: Arc<AtomicUsize>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<(Uuid, PermissionMode)>,
}

impl ConcurrentTestAdapter {
    /// Creates a controlled adapter and receiver reporting `(turn_id, permission_mode)` on start.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<(Uuid, PermissionMode)>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases a held turn so it finishes with `TurnStatus::Completed`.
    async fn release(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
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

impl ProviderAdapter for ConcurrentTestAdapter {
    /// Returns test provider metadata supporting streaming and interruption.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "concurrent-fixture",
            name: "Concurrent Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
                caps.resume = true;
            }),
        }
    }

    /// Reports the fixture adapter as immediately available.
    fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    /// Spawns a session loop that tracks peak concurrency across all active turns.
    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let active = Arc::clone(&self.active);
        let max_active = Arc::clone(&self.max_active);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    if let ProviderCommand::Start { turn_id, input } = cmd {
                        let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                        max_active.fetch_max(current, Ordering::SeqCst);
                        let (tx, rx) = oneshot::channel();
                        gates.lock().await.insert(turn_id, tx);
                        let _ = evt_tx
                            .send(ProviderEvent::SessionBound {
                                turn_id,
                                native_session_id: format!("ses-{turn_id}"),
                            })
                            .await;
                        let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                        let _ = started_tx.send((turn_id, input.permission_mode));
                        let _ = rx.await;
                        let _ = evt_tx
                            .send(ProviderEvent::TextDelta {
                                turn_id,
                                text: format!("ok:{}", input.prompt),
                            })
                            .await;
                        let _ = evt_tx
                            .send(ProviderEvent::TurnFinished {
                                turn_id,
                                status: TurnStatus::Completed,
                                error: None,
                                failure: None,
                            })
                            .await;
                        active.fetch_sub(1, Ordering::SeqCst);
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

use pamu_provider_api::ResolvedProviderLaunch;

/// Initializes a Git repository with one committed file.
fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "user.email", "test@pamu.local"]);
    run_git(dir, &["config", "user.name", "Pamu Test"]);
    fs::write(dir.join("README.md"), "base\n").unwrap();
    run_git(dir, &["add", "README.md"]);
    run_git(dir, &["commit", "-m", "initial"]);
}

/// Verifies multiple mutating turns execute in parallel across the same directory and
/// parent/child directories without queueing.
#[tokio::test]
async fn mutating_turns_execute_concurrently_in_same_and_nested_directories() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("monorepo");
    let child = root.join("packages").join("app");
    fs::create_dir_all(&child).unwrap();
    init_repo(&root);

    let (adapter, mut started_rx) = ConcurrentTestAdapter::new();
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();

    let t_root_1 = services
        .runtime
        .create_thread(CreateThread {
            workspace: root.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let t_root_2 = services
        .runtime
        .create_thread(CreateThread {
            workspace: root.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let t_child = services
        .runtime
        .create_thread(CreateThread {
            workspace: child,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let id1 = Uuid::new_v4();
    let id2 = Uuid::new_v4();
    let id3 = Uuid::new_v4();
    services
        .runtime
        .send(t_root_1.id, id1, "one".into())
        .await
        .unwrap();
    services
        .runtime
        .send(t_root_2.id, id2, "two".into())
        .await
        .unwrap();
    services
        .runtime
        .send(t_child.id, id3, "three".into())
        .await
        .unwrap();

    for _ in 0..3 {
        let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
    }
    assert_eq!(adapter.max_active.load(Ordering::SeqCst), 3);

    adapter.release(id1).await;
    adapter.release(id2).await;
    adapter.release(id3).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, t_root_1.id, id1).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&services.runtime, t_root_2.id, id2).await,
        TurnStatus::Completed
    );
    assert_eq!(
        wait_turn_terminal(&services.runtime, t_child.id, id3).await,
        TurnStatus::Completed
    );
    services.runtime.shutdown().await;
}

/// Verifies a slow remote `git push` never blocks starting a new mutating Agent turn
/// or staging local changes in the same repository.
#[tokio::test]
async fn slow_remote_push_does_not_block_agent_turns_or_local_git_staging() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("origin.git");
    let work = dir.path().join("work");
    let hooks_dir = remote.join("hooks");
    let gate_entered = dir.path().join("push_entered");
    let gate_release = dir.path().join("push_release");

    struct HookReleaseGuard {
        release_path: PathBuf,
        git: pamu_agent_runtime::GitService,
        operation_id: &'static str,
        armed: bool,
    }
    impl Drop for HookReleaseGuard {
        fn drop(&mut self) {
            let _ = fs::write(&self.release_path, "cleanup");
            if self.armed {
                let _ = self.git.cancel_git_push(self.operation_id);
            }
        }
    }

    fs::create_dir_all(&remote).unwrap();
    run_git(&remote, &["init", "--bare", "-b", "main"]);
    fs::create_dir_all(&hooks_dir).unwrap();
    let entered_posix = gate_entered.to_string_lossy().replace('\\', "/");
    let release_posix = gate_release.to_string_lossy().replace('\\', "/");
    let hook_path = hooks_dir.join("pre-receive");
    fs::write(
        &hook_path,
        format!(
            "#!/bin/sh\nENTERED=\"$PAMU_TEST_HOOK_ENTERED\"\nRELEASE=\"$PAMU_TEST_HOOK_RELEASE\"\nif [ -z \"$ENTERED\" ]; then ENTERED={entered_posix:?}; fi\nif [ -z \"$RELEASE\" ]; then RELEASE={release_posix:?}; fi\ntouch \"$ENTERED\"\ni=0\nwhile [ ! -f \"$RELEASE\" ] && [ \"$i\" -lt 600 ]; do\n  sleep 0.05\n  i=$((i + 1))\ndone\nexit 0\n"
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    init_repo(&work);
    run_git(
        &work,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    fs::write(work.join("pushed.txt"), "push me\n").unwrap();
    run_git(&work, &["add", "pushed.txt"]);
    run_git(&work, &["commit", "-m", "commit to push"]);
    fs::write(work.join("local.txt"), "stage concurrently\n").unwrap();

    let (adapter, mut started_rx) = ConcurrentTestAdapter::new();
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();
    let thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: work.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let mut hook_guard = HookReleaseGuard {
        release_path: gate_release.clone(),
        git: services.git.clone(),
        operation_id: "slow-push-op",
        armed: true,
    };

    let push_handle = tokio::spawn({
        let git = services.git.clone();
        async move {
            git.push_git_branch(GitPushBranchRequest {
                workspace_id: ws.id,
                worktree_path: None,
                operation_id: Some("slow-push-op".into()),
                expected_branch: "main".into(),
                remote_name: Some("origin".into()),
                set_upstream: true,
                confirm_default_branch: true,
            })
            .await
        }
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while !gate_entered.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "pre-receive hook did not start in time"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // While push is blocked inside the remote hook, both Agent turn and local Git staging proceed immediately.
    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(thread.id, turn_id, "during push".into())
        .await
        .unwrap();
    let (started_id, _) = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_id, turn_id);

    let staged = tokio::time::timeout(
        Duration::from_secs(5),
        services
            .git
            .stage_files(ExecutionRoot::main(ws.id), vec!["local.txt".into()]),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(staged.staged.len(), 1);

    // Release hook and turn so both finish cleanly.
    fs::write(&gate_release, "go").unwrap();
    let push_result = tokio::time::timeout(Duration::from_secs(15), push_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    hook_guard.armed = false;
    assert!(push_result.ok);
    adapter.release(turn_id).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );
    services.runtime.shutdown().await;
}

/// Verifies checkpoint restore is allowed while another thread is active in the same execution root,
/// surfaces a non-blocking `other_active_thread_count` warning in preview, and blocks only when
/// the target thread itself is active.
#[tokio::test]
async fn checkpoint_restore_warns_without_blocking_when_another_thread_is_active() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_repo(&repo);

    let (adapter, mut started_rx) = ConcurrentTestAdapter::new();
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();

    let target = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let sibling = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Run a completed turn on `target` that edits README.md so a restorable checkpoint exists.
    let target_turn = Uuid::new_v4();
    services
        .runtime
        .send(target.id, target_turn, "edit readme".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    fs::write(repo.join("README.md"), "modified\n").unwrap();
    adapter.release(target_turn).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, target.id, target_turn).await,
        TurnStatus::Completed
    );

    // Start an active turn on `sibling` in the exact same execution root.
    let sibling_turn = Uuid::new_v4();
    services
        .runtime
        .send(sibling.id, sibling_turn, "sibling active".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();

    // Preview on `target` MUST remain applicable with `other_active_thread_count == 1`.
    let preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: target.id,
            turn_id: target_turn,
            scope: CheckpointRestoreScope::Turn,
        })
        .await
        .unwrap();
    assert!(preview.can_apply);
    assert_eq!(preview.blocked_reason, None);
    assert_eq!(preview.other_active_thread_count, 1);

    // Preview on `target` while its own turn is active (and checkpoint is still `Ready`) MUST block
    // with `TurnActive`.
    let target_turn2 = Uuid::new_v4();
    services
        .runtime
        .send(target.id, target_turn2, "target active".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let blocked_self = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: target.id,
            turn_id: target_turn,
            scope: CheckpointRestoreScope::Turn,
        })
        .await
        .unwrap();
    assert!(!blocked_self.can_apply);
    assert_eq!(
        blocked_self.blocked_reason,
        Some(CheckpointRestoreBlockedReason::TurnActive)
    );
    assert_eq!(blocked_self.other_active_thread_count, 1);
    adapter.release(target_turn2).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, target.id, target_turn2).await,
        TurnStatus::Completed
    );

    // Applying restore succeeds while `sibling` stays active.
    let selected: Vec<String> = preview.files.iter().map(|f| f.path.clone()).collect();
    let _ = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: target.id,
            turn_id: target_turn,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: selected,
            allow_overwrite_conflicts: true,
        })
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo.join("README.md")).unwrap(),
        "base\n"
    );

    adapter.release(sibling_turn).await;
    let _ = wait_turn_terminal(&services.runtime, sibling.id, sibling_turn).await;
    services.runtime.shutdown().await;
}

/// Verifies side chat threads inherit their parent's initial permission mode, accept explicit
/// overrides on creation, switch modes freely, and execute turns without forcing `ReadOnly`.
#[tokio::test]
async fn side_chat_inherits_switches_and_executes_non_read_only_permission_modes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_repo(&repo);

    let (adapter, mut started_rx) = ConcurrentTestAdapter::new();
    let services = RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [Arc::clone(&adapter) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();

    let parent = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Omitting `permission_mode` on side-chat creation inherits parent's `AutoEdit`.
    let side_inherited = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: Some(parent.id),
        })
        .await
        .unwrap();
    assert_eq!(side_inherited.permission_mode, PermissionMode::AutoEdit);

    // Explicit `permission_mode` on creation is respected instead of forced to `ReadOnly`.
    let side_explicit = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("concurrent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: Some(parent.id),
        })
        .await
        .unwrap();
    assert_eq!(side_explicit.permission_mode, PermissionMode::FullAccess);

    // Switching permission mode freely on side chat persists and governs dispatched turns.
    let updated = services
        .runtime
        .set_thread_permission_mode(side_inherited.id, PermissionMode::FullAccess)
        .await
        .unwrap();
    assert_eq!(updated.permission_mode, PermissionMode::FullAccess);

    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(side_inherited.id, turn_id, "side write".into())
        .await
        .unwrap();
    let (started_id, dispatched_mode) =
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
    assert_eq!(started_id, turn_id);
    assert_eq!(dispatched_mode, PermissionMode::FullAccess);

    adapter.release(turn_id).await;
    assert_eq!(
        wait_turn_terminal(&services.runtime, side_inherited.id, turn_id).await,
        TurnStatus::Completed
    );
    services.runtime.shutdown().await;
}
