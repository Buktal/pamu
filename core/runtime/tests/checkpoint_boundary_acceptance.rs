//! Four-class boundary & anomaly integration acceptance suite for workspace checkpoints.
//! Exercises the workspace checkpoint subsystem exclusively through public `RuntimeServices`,
//! `AgentRuntime`, and `CheckpointService` APIs across normal, interrupted, at-limit, and
//! over-limit scenarios:
//! 1. Three-way coexistence (user unstaged + staged edits, Agent turn modify/create/delete,
//!    subsequent external edits, unsaved editor buffers, selective safe restore, explicit
//!    conflict overwrite, and TOCTOU rejection).
//! 2. Cumulative multi-turn restore and `HEAD` reflog attribution filtering (`git pull` /
//!    `git checkout` / `git merge` upstream imports excluded).
//! 3. Crash reconciliation (`applying -> interrupted`) with both `rollback_interrupted_restore`
//!    and `dismiss_interrupted_restore`, plus real mid-way write failure automatic `pre-restore`
//!    rollback without test-only hooks.
//! 4. Capacity & timeout ceilings: baseline timeout (`skipped_timeout` non-blocking), 64/65
//!    per-thread FIFO pruning, exact 8 MiB / 8 MiB + 1 B diff truncation, 16/17 per-repo
//!    scratch capture index LRU eviction, and 500/501 changed files summary truncation with
//!    full Git tree restorability of the 501st file.
//! 5. Environment & concurrency isolation: non-Git directory (`non_git`), parallel managed
//!    worktrees, `delete_thread` batch ref cleanup, and Windows Unicode paths / NTFS junction
//!    & symlink safe deletion without ever following targets.
#![allow(clippy::disallowed_methods)]

mod common;

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER,
    CheckpointError, CheckpointPolicy, MAX_CAPTURE_INDEXES_PER_REPO, MAX_CHECKPOINT_FILES_SUMMARY,
    MAX_CHECKPOINTS_PER_THREAD, RuntimeError, RuntimeServices, RuntimeServicesOptions,
    StaticManagedWorktreeRoots,
    checkpoints::{
        CheckpointDiffMode, CheckpointDiffRequest, CheckpointFileChangeKind,
        CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
        CheckpointRestoreScope, CheckpointStatus, PreviewCheckpointRestoreRequest,
        RestoreCheckpointRequest, TurnCheckpointSummary, after_ref_name, before_ref_name,
        pre_restore_ref_name, thread_ref_prefix,
    },
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus, TurnStatus,
    },
    worktrees::ThreadWorktreeStrategy,
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use rusqlite::{Connection, params};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

use common::wait_turn_terminal;

/// Closure executed inside a scripted turn's execution root to simulate real Agent file/Git mutations.
type TurnAction = Box<dyn FnOnce(&Path, Uuid) + Send + 'static>;

/// Scripted provider adapter executing per-turn filesystem/Git actions and optional concurrency gates.
struct ScriptedCheckpointAdapter {
    actions: Arc<StdMutex<HashMap<String, TurnAction>>>,
    gated_prompts: Arc<StdMutex<HashSet<String>>>,
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
    active_count: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
}

impl ScriptedCheckpointAdapter {
    /// Creates a new scripted adapter alongside a channel reporting started turn IDs.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                actions: Arc::new(StdMutex::new(HashMap::new())),
                gated_prompts: Arc::new(StdMutex::new(HashSet::new())),
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
                active_count: Arc::new(AtomicUsize::new(0)),
                max_concurrent: Arc::new(AtomicUsize::new(0)),
            }),
            started_rx,
        )
    }

    /// Registers a closure to execute inside the turn's workspace when `prompt` runs.
    fn register_action(
        &self,
        prompt: impl Into<String>,
        action: impl FnOnce(&Path, Uuid) + Send + 'static,
    ) {
        self.actions
            .lock()
            .unwrap()
            .insert(prompt.into(), Box::new(action));
    }

    /// Marks `prompt` as gated so the turn pauses after starting until `release(turn_id)` is called.
    fn mark_gated(&self, prompt: impl Into<String>) {
        self.gated_prompts.lock().unwrap().insert(prompt.into());
    }

    /// Releases a previously gated turn so it runs its action and finishes cleanly.
    async fn release(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(tx) = self.gates.lock().await.remove(&turn_id) {
                let _ = tx.send(());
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

impl ProviderAdapter for ScriptedCheckpointAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "checkpoint-acceptance-provider",
            name: "Checkpoint Acceptance Provider",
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
        let actions = Arc::clone(&self.actions);
        let gated_prompts = Arc::clone(&self.gated_prompts);
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        let active_count = Arc::clone(&self.active_count);
        let max_concurrent = Arc::clone(&self.max_concurrent);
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
                            let _ = event_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);

                            let is_gated = gated_prompts.lock().unwrap().remove(&input.prompt);
                            let mut status = TurnStatus::Completed;
                            if is_gated {
                                let (gate_tx, mut gate_rx) = oneshot::channel();
                                gates.lock().await.insert(turn_id, gate_tx);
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
                            }

                            if status == TurnStatus::Completed {
                                let action = actions.lock().unwrap().remove(&input.prompt);
                                if let Some(action) = action {
                                    let ws = workspace.clone();
                                    tokio::task::spawn_blocking(move || action(&ws, turn_id))
                                        .await
                                        .expect("scripted turn action panicked");
                                }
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
                        | ProviderCommand::CancelSubagent { .. }
                        | ProviderCommand::InjectHistory { .. } => {}
                    }
                }
            });

            Ok(ProviderSession { commands, events })
        })
    }
}

/// Runs a local `git` command in `cwd` and asserts exit status `0`, returning trimmed stdout.
fn run_git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_AUTHOR_NAME", "User Dev")
        .env("GIT_AUTHOR_EMAIL", "dev@example.com")
        .env("GIT_COMMITTER_NAME", "User Dev")
        .env("GIT_COMMITTER_EMAIL", "dev@example.com")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed in {}:\nstdout={}\nstderr={}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Initializes a fresh Git repository on `main` with deterministic LF line endings and one base commit.
fn init_git_repo(repo: &Path) {
    fs::create_dir_all(repo).unwrap();
    run_git(repo, &["init", "-b", "main"]);
    run_git(repo, &["config", "user.name", "User Dev"]);
    run_git(repo, &["config", "user.email", "dev@example.com"]);
    run_git(repo, &["config", "core.autocrlf", "false"]);
    fs::write(repo.join("README.md"), "base readme\n").unwrap();
    run_git(repo, &["add", "-A"]);
    run_git(repo, &["commit", "-m", "initial commit"]);
}

/// Builds a `CreateThread` payload using `AutoEdit` so turns trigger automatic checkpoint capture.
fn make_auto_edit_thread(
    workspace: &Path,
    strategy: Option<ThreadWorktreeStrategy>,
) -> CreateThread {
    CreateThread {
        workspace: workspace.to_path_buf(),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: strategy,
        provider: ProviderSettings::new("checkpoint-acceptance-provider"),
        instance_id: None,
        permission_mode: Some(PermissionMode::AutoEdit),
        model_id: None,
        reasoning_effort: None,
    }
}

/// Opens a `RuntimeServices` bundle wired to `adapter` with `checkpoint_policy`.
fn open_services(
    db_path: &Path,
    adapter: &Arc<ScriptedCheckpointAdapter>,
    checkpoint_policy: CheckpointPolicy,
) -> RuntimeServices {
    RuntimeServices::open_with_options(
        db_path,
        [Arc::clone(adapter) as Arc<dyn ProviderAdapter>],
        RuntimeServicesOptions {
            checkpoint: checkpoint_policy,
            ..RuntimeServicesOptions::default()
        },
    )
    .expect("open RuntimeServices")
}

/// Runs one scripted mutating turn and waits until both the turn and its checkpoint settle.
async fn run_turn_and_wait_checkpoint(
    services: &RuntimeServices,
    adapter: &ScriptedCheckpointAdapter,
    thread_id: Uuid,
    action: impl FnOnce(&Path, Uuid) + Send + 'static,
) -> (Uuid, TurnCheckpointSummary) {
    let turn_id = Uuid::new_v4();
    let prompt = format!("turn-{turn_id}");
    adapter.register_action(prompt.clone(), action);
    services
        .runtime
        .send(thread_id, turn_id, prompt)
        .await
        .expect("send turn");
    let status = wait_turn_terminal(&services.runtime, thread_id, turn_id).await;
    assert_eq!(status, TurnStatus::Completed);
    let summary = wait_checkpoint_settled(services, thread_id, turn_id).await;
    (turn_id, summary)
}

/// Polls the thread snapshot until `turn_id` carries a settled (non-`Capturing`) checkpoint summary.
async fn wait_checkpoint_settled(
    services: &RuntimeServices,
    thread_id: Uuid,
    turn_id: Uuid,
) -> TurnCheckpointSummary {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let snap = services.runtime.snapshot(thread_id).await.unwrap();
        if let Some(turn) = snap.turns.iter().find(|t| t.id == turn_id)
            && let Some(cp) = turn.checkpoint.clone()
            && cp.status != CheckpointStatus::Capturing
        {
            return *cp;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for checkpoint of turn {turn_id} to settle"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
}

/// Lists all hidden Git references under `prefix` inside `repo`.
fn list_hidden_refs(repo: &Path, prefix: &str) -> Vec<String> {
    let out = run_git(repo, &["for-each-ref", "--format=%(refname)", prefix]);
    out.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Captures the live working tree of `repo` into a detached hidden Git ref without touching user state.
fn create_hidden_snapshot_ref(repo: &Path, ref_name: &str) -> String {
    let tmp_index = repo
        .join(".git")
        .join(format!("test-idx-{}", Uuid::new_v4()));
    let head = run_git(repo, &["rev-parse", "HEAD"]);
    let env_idx = tmp_index.to_string_lossy().into_owned();

    let run_with_idx = |args: &[&str]| -> String {
        let output = Command::new("git")
            .current_dir(repo)
            .args(args)
            .env("GIT_INDEX_FILE", &env_idx)
            .env("GIT_AUTHOR_NAME", "Pamu Checkpoint")
            .env("GIT_AUTHOR_EMAIL", "checkpoint@pamu.local")
            .env("GIT_COMMITTER_NAME", "Pamu Checkpoint")
            .env("GIT_COMMITTER_EMAIL", "checkpoint@pamu.local")
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };

    run_with_idx(&["read-tree", &head]);
    run_with_idx(&["add", "-A"]);
    let tree = run_with_idx(&["write-tree"]);
    let commit = run_with_idx(&["commit-tree", &tree, "-p", &head, "-m", "pre-restore"]);
    let _ = fs::remove_file(&tmp_index);
    run_git(repo, &["update-ref", "--no-deref", ref_name, &commit]);
    commit
}

/// Inserts a synthetic `checkpoint_restore_txs` row with `status = 'applying'` into a closed SQLite DB
/// to simulate a hard process crash mid-restore.
#[allow(clippy::too_many_arguments)]
fn seed_applying_restore_tx(
    db_path: &Path,
    tx_id: Uuid,
    thread_id: Uuid,
    target_turn_id: Uuid,
    repo_root: &Path,
    pre_restore_ref: &str,
    pre_restore_commit: &str,
    selected_paths: &[&str],
) {
    let conn = Connection::open(db_path).unwrap();
    let root_str = repo_root.to_string_lossy().into_owned();
    let paths_json = serde_json::to_string(selected_paths).unwrap();
    conn.execute(
        "INSERT INTO checkpoint_restore_txs (
             id, thread_id, target_turn_id, scope, execution_root, repo_root,
             pre_restore_ref, pre_restore_commit, selected_paths_json,
             status, error_code, error_message, started_at, finished_at
         ) VALUES (?, ?, ?, 'turn', ?, ?, ?, ?, ?, 'applying', NULL, NULL, 1700000000000, NULL)",
        params![
            tx_id,
            thread_id,
            target_turn_id,
            &root_str,
            &root_str,
            pre_restore_ref,
            pre_restore_commit,
            paths_json,
        ],
    )
    .unwrap();
}

/// Counts subdirectory entries directly inside `dir` (returns 0 if `dir` does not exist).
fn count_subdirs(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .count()
}

/// Creates a directory symlink (Unix) or NTFS directory junction (Windows) at `link` pointing to `target`.
fn create_dir_link_or_junction(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                link.to_str().unwrap(),
                target.to_str().unwrap(),
            ])
            .status()
            .expect("spawn cmd mklink /J");
        assert!(status.success(), "mklink /J failed");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).expect("create symlink");
    }
}

/// Verifies the core three-way coexistence scenario: existing staged + unstaged user edits,
/// Agent turn edits (modify/create/delete), subsequent external edits, and unsaved editor buffers.
#[tokio::test]
async fn three_way_coexistence_preserves_user_edits_staging_and_external_changes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    fs::write(repo.join("user_work.txt"), "initial user\n").unwrap();
    fs::write(repo.join("agent_modify.txt"), "before modify\n").unwrap();
    fs::write(repo.join("agent_delete.txt"), "before delete\n").unwrap();
    fs::write(repo.join("ext_conflict.txt"), "before ext\n").unwrap();
    fs::write(repo.join("editor_unsaved.txt"), "before unsaved\n").unwrap();
    fs::write(repo.join("toctou.txt"), "before toctou\n").unwrap();
    run_git(&repo, &["add", "-A"]);
    run_git(&repo, &["commit", "-m", "seed tracked files"]);

    // 1. User stages one edit, layers an unstaged edit on top, and keeps an untracked file.
    fs::write(repo.join("user_work.txt"), "user staged line\n").unwrap();
    run_git(&repo, &["add", "user_work.txt"]);
    fs::write(
        repo.join("user_work.txt"),
        "user staged line\nuser unstaged line\n",
    )
    .unwrap();
    fs::write(repo.join("user_notes.txt"), "user untracked note\n").unwrap();

    let staged_before = run_git(&repo, &["diff", "--cached"]);
    let head_before = run_git(&repo, &["rev-parse", "HEAD"]);
    let reflog_before = run_git(&repo, &["reflog", "--format=%H %gs"]);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    // 2. Agent mutating turn modifies, creates (in nested dir), and deletes files while ignoring user edits.
    let (turn_id, cp) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("agent_modify.txt"), "agent modified\n").unwrap();
        fs::create_dir_all(ws.join("generated")).unwrap();
        fs::write(ws.join("generated/agent_created.txt"), "agent created\n").unwrap();
        fs::remove_file(ws.join("agent_delete.txt")).unwrap();
        fs::write(ws.join("ext_conflict.txt"), "agent ext v1\n").unwrap();
        fs::write(ws.join("editor_unsaved.txt"), "agent unsaved v1\n").unwrap();
    })
    .await;

    assert_eq!(cp.status, CheckpointStatus::Ready);
    assert_eq!(cp.total_files, 5);
    let cp_paths: HashSet<&str> = cp.files.iter().map(|f| f.path.as_str()).collect();
    assert!(cp_paths.contains("agent_modify.txt"));
    assert!(cp_paths.contains("generated/agent_created.txt"));
    assert!(cp_paths.contains("agent_delete.txt"));
    assert!(cp_paths.contains("ext_conflict.txt"));
    assert!(cp_paths.contains("editor_unsaved.txt"));
    assert!(
        !cp_paths.contains("user_work.txt") && !cp_paths.contains("user_notes.txt"),
        "user's original edits must never be attributed to the Agent turn"
    );

    // User's real Git state remains 100% untouched.
    assert_eq!(run_git(&repo, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(run_git(&repo, &["diff", "--cached"]), staged_before);
    assert_eq!(
        run_git(&repo, &["reflog", "--format=%H %gs"]),
        reflog_before
    );

    // 3. Subsequent external modification on disk + unsaved editor buffer reported by host.
    fs::write(repo.join("ext_conflict.txt"), "external edit v2\n").unwrap();

    let preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id,
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: vec!["editor_unsaved.txt".into()],
        })
        .await
        .unwrap();
    assert!(preview.can_apply);
    assert_eq!(preview.blocked_reason, None);
    assert_eq!(preview.safe_count, 3);
    assert_eq!(preview.external_modified_count, 1);
    assert_eq!(preview.unsaved_in_editor_count, 1);

    let by_path: HashMap<&str, _> = preview.files.iter().map(|f| (f.path.as_str(), f)).collect();
    assert_eq!(
        by_path["agent_modify.txt"].classification,
        CheckpointRestoreFileClassification::Safe
    );
    assert!(by_path["agent_modify.txt"].default_selected);
    assert_eq!(
        by_path["generated/agent_created.txt"].kind,
        CheckpointFileChangeKind::Added
    );
    assert_eq!(
        by_path["agent_delete.txt"].kind,
        CheckpointFileChangeKind::Deleted
    );
    assert_eq!(
        by_path["ext_conflict.txt"].classification,
        CheckpointRestoreFileClassification::ExternalModified
    );
    assert!(!by_path["ext_conflict.txt"].default_selected);
    assert_eq!(
        by_path["editor_unsaved.txt"].classification,
        CheckpointRestoreFileClassification::UnsavedInEditor
    );
    assert!(!by_path["editor_unsaved.txt"].default_selected);

    // 4. Attempting to overwrite conflict without explicit confirmation is rejected cleanly.
    let unconfirmed_err = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["agent_modify.txt".into(), "ext_conflict.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: vec!["editor_unsaved.txt".into()],
        })
        .await
        .unwrap_err();
    assert!(matches!(
        unconfirmed_err,
        RuntimeError::Checkpoint(CheckpointError::ConflictConfirmationRequired)
    ));
    assert_eq!(
        fs::read_to_string(repo.join("agent_modify.txt")).unwrap(),
        "agent modified\n"
    );

    // 5. Selective safe restore restores ONLY the 3 safe files and preserves user + staging + conflicts 100%.
    let safe_res = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec![
                "agent_modify.txt".into(),
                "generated/agent_created.txt".into(),
                "agent_delete.txt".into(),
            ],
            allow_overwrite_conflicts: false,
            unsaved_paths: vec!["editor_unsaved.txt".into()],
        })
        .await
        .unwrap();
    assert_eq!(safe_res.status, CheckpointStatus::PartiallyRestored);
    assert_eq!(safe_res.restored_paths.len(), 3);
    assert_eq!(safe_res.skipped_paths.len(), 2);

    assert_eq!(
        fs::read_to_string(repo.join("agent_modify.txt")).unwrap(),
        "before modify\n"
    );
    assert!(!repo.join("generated/agent_created.txt").exists());
    assert!(!repo.join("generated").exists(), "empty parent dir pruned");
    assert_eq!(
        fs::read_to_string(repo.join("agent_delete.txt")).unwrap(),
        "before delete\n"
    );
    // User unstaged + staged + untracked + external conflict + editor unsaved all preserved 100%.
    assert_eq!(
        fs::read_to_string(repo.join("user_work.txt")).unwrap(),
        "user staged line\nuser unstaged line\n"
    );
    assert_eq!(run_git(&repo, &["diff", "--cached"]), staged_before);
    assert_eq!(
        fs::read_to_string(repo.join("user_notes.txt")).unwrap(),
        "user untracked note\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("ext_conflict.txt")).unwrap(),
        "external edit v2\n"
    );
    assert_eq!(
        fs::read_to_string(repo.join("editor_unsaved.txt")).unwrap(),
        "agent unsaved v1\n"
    );

    // 6. Explicit overwrite restores `ext_conflict.txt` while still preserving staging area.
    let overwrite_res = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["ext_conflict.txt".into()],
            allow_overwrite_conflicts: true,
            unsaved_paths: vec!["editor_unsaved.txt".into()],
        })
        .await
        .unwrap();
    assert_eq!(overwrite_res.restored_paths, vec!["ext_conflict.txt"]);
    assert_eq!(
        fs::read_to_string(repo.join("ext_conflict.txt")).unwrap(),
        "before ext\n"
    );
    assert_eq!(run_git(&repo, &["diff", "--cached"]), staged_before);

    // 7. TOCTOU external edit occurring between preview and restore rejects with ConflictConfirmationRequired.
    let (turn_toctou, _) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("toctou.txt"), "agent toctou\n").unwrap();
    })
    .await;
    let toctou_preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id: turn_toctou,
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(toctou_preview.safe_count, 1);

    fs::write(repo.join("toctou.txt"), "late external edit\n").unwrap();
    let toctou_err = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn_toctou,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["toctou.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap_err();
    assert!(matches!(
        toctou_err,
        RuntimeError::Checkpoint(CheckpointError::ConflictConfirmationRequired)
    ));
    assert_eq!(
        fs::read_to_string(repo.join("toctou.txt")).unwrap(),
        "late external edit\n"
    );
}

/// Verifies multi-turn `cumulative` restore across overlapping/disjoint files and `HEAD` reflog
/// attribution filtering excluding upstream `git pull` / `git checkout` / `git merge` imports.
#[tokio::test]
async fn cumulative_restore_and_head_movement_attribution() {
    let dir = tempfile::tempdir().unwrap();
    let remote = dir.path().join("remote.git");
    let repo = dir.path().join("local");
    let peer = dir.path().join("peer");
    fs::create_dir_all(&remote).unwrap();
    run_git(&remote, &["init", "--bare", "-b", "main"]);
    init_git_repo(&repo);
    fs::write(repo.join("shared.txt"), "v0\n").unwrap();
    fs::write(repo.join("local_authored.txt"), "local v0\n").unwrap();
    run_git(&repo, &["add", "-A"]);
    run_git(&repo, &["commit", "-m", "seed shared"]);
    run_git(
        &repo,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    run_git(&repo, &["push", "-u", "origin", "main"]);

    // Create a side branch with its own file so mid-turn checkout/merge can be verified.
    run_git(&repo, &["checkout", "-b", "feature-side"]);
    fs::write(repo.join("side_only.txt"), "from side branch\n").unwrap();
    run_git(&repo, &["add", "side_only.txt"]);
    run_git(&repo, &["commit", "-m", "side commit"]);
    run_git(&repo, &["checkout", "main"]);

    // Peer pushes an upstream commit touching `upstream_pulled.txt`.
    run_git(
        dir.path(),
        &["clone", remote.to_str().unwrap(), peer.to_str().unwrap()],
    );
    run_git(&peer, &["config", "user.name", "Upstream Author"]);
    run_git(&peer, &["config", "user.email", "upstream@example.com"]);
    fs::write(peer.join("upstream_pulled.txt"), "from origin\n").unwrap();
    run_git(&peer, &["add", "upstream_pulled.txt"]);
    run_git(&peer, &["commit", "-m", "upstream commit"]);
    run_git(&peer, &["push", "origin", "main"]);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    // Part A: Multi-turn cumulative restore over overlapping (`shared.txt`) & disjoint files.
    let (turn1_id, cp1) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("shared.txt"), "v1\n").unwrap();
        fs::write(ws.join("turn1_only.txt"), "from turn 1\n").unwrap();
    })
    .await;
    assert_eq!(cp1.status, CheckpointStatus::Ready);

    let (turn2_id, cp2) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("shared.txt"), "v2\n").unwrap();
        fs::write(ws.join("turn2_only.txt"), "from turn 2\n").unwrap();
    })
    .await;
    assert_eq!(cp2.status, CheckpointStatus::Ready);

    let cum_preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id: turn1_id,
            scope: CheckpointRestoreScope::Cumulative,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(cum_preview.included_turn_ids, vec![turn1_id, turn2_id]);
    assert_eq!(cum_preview.safe_count, 3);
    assert_eq!(cum_preview.external_modified_count, 0);

    let cum_res = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn1_id,
            scope: CheckpointRestoreScope::Cumulative,
            selected_paths: vec![
                "shared.txt".into(),
                "turn1_only.txt".into(),
                "turn2_only.txt".into(),
            ],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(cum_res.status, CheckpointStatus::Restored);
    assert_eq!(fs::read_to_string(repo.join("shared.txt")).unwrap(), "v0\n");
    assert!(!repo.join("turn1_only.txt").exists());
    assert!(!repo.join("turn2_only.txt").exists());

    // Part B: Mid-turn `git pull --ff-only` and `git checkout` must exclude imported files.
    let (_turn_pull, cp_pull) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
            run_git(ws, &["pull", "--ff-only", "origin", "main"]);
            fs::write(ws.join("local_authored.txt"), "local v1\n").unwrap();
        })
        .await;
    let pull_paths: Vec<&str> = cp_pull.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(pull_paths, vec!["local_authored.txt"]);
    assert!(
        !pull_paths.contains(&"upstream_pulled.txt"),
        "upstream commit pulled during turn must be excluded from turn summary"
    );

    // Mid-turn `git checkout feature-side` brings in `side_only.txt`; only local edit is attributed.
    let (_turn_checkout, cp_checkout) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
            run_git(ws, &["checkout", "feature-side"]);
            fs::write(ws.join("local_authored.txt"), "local v2\n").unwrap();
        })
        .await;
    let checkout_paths: Vec<&str> = cp_checkout.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(checkout_paths, vec!["local_authored.txt"]);
    assert!(
        !checkout_paths.contains(&"side_only.txt"),
        "branch files brought in by git checkout must be excluded"
    );
}

/// Verifies crash recovery (`applying -> interrupted`) with both rollback and dismiss resolutions,
/// plus automatic `pre-restore` rollback when a real OS-level mid-way delete failure occurs.
#[tokio::test]
async fn interrupted_restore_crash_recovery_rollback_dismiss_and_midway_failure() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let db_path = dir.path().join("agent.sqlite3");
    init_git_repo(&repo);
    fs::write(repo.join("a.txt"), "a-v0\n").unwrap();
    run_git(&repo, &["add", "a.txt"]);
    run_git(&repo, &["commit", "-m", "seed a"]);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(&db_path, &adapter, CheckpointPolicy::default());
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    let (turn_id, cp) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("a.txt"), "a-v1\n").unwrap();
        fs::write(ws.join("b.txt"), "b-created\n").unwrap();
    })
    .await;
    assert_eq!(cp.status, CheckpointStatus::Ready);

    // Part A: Simulate crash leaving `applying` tx + valid `pre-restore` ref + half-restored disk.
    let tx_rollback = Uuid::new_v4();
    let pre_ref_1 = pre_restore_ref_name(thread.id, tx_rollback);
    let pre_commit_1 = create_hidden_snapshot_ref(&repo, &pre_ref_1);
    // Simulate half-applied restore on disk (`a.txt` already overwritten to v0 while `b.txt` remains).
    fs::write(repo.join("a.txt"), "a-v0\n").unwrap();
    drop(services);

    seed_applying_restore_tx(
        &db_path,
        tx_rollback,
        thread.id,
        turn_id,
        &repo,
        &pre_ref_1,
        &pre_commit_1,
        &["a.txt", "b.txt"],
    );

    // Reopen RuntimeServices -> startup reconciliation converts `applying` to `interrupted`.
    let services = open_services(&db_path, &adapter, CheckpointPolicy::default());
    let snap = services.runtime.snapshot(thread.id).await.unwrap();
    let interrupted = snap
        .interrupted_restore
        .expect("reconciled interrupted_restore must surface on ThreadSnapshot");
    assert_eq!(interrupted.tx_id, tx_rollback);
    assert!(interrupted.pre_restore_ref_available);

    // Restore previews are blocked while an interrupted restore is pending.
    let blocked_preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id,
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert!(!blocked_preview.can_apply);
    assert_eq!(
        blocked_preview.blocked_reason,
        Some(CheckpointRestoreBlockedReason::InterruptedRestorePending)
    );

    // Rollback restores exact pre-restore disk contents (`a-v1` + `b-created`) and deletes `pre-restore` ref.
    let rb = services
        .checkpoints
        .rollback_interrupted_restore(thread.id, tx_rollback)
        .await
        .unwrap();
    assert_eq!(rb.tx_id, tx_rollback);
    assert_eq!(fs::read_to_string(repo.join("a.txt")).unwrap(), "a-v1\n");
    assert_eq!(
        fs::read_to_string(repo.join("b.txt")).unwrap(),
        "b-created\n"
    );
    assert!(list_hidden_refs(&repo, &pre_ref_1).is_empty());
    assert!(
        services
            .runtime
            .snapshot(thread.id)
            .await
            .unwrap()
            .interrupted_restore
            .is_none()
    );

    // Part B: Crash reconciliation + `dismiss_interrupted_restore` preserves disk and cleans `pre-restore` ref.
    let tx_dismiss = Uuid::new_v4();
    let pre_ref_2 = pre_restore_ref_name(thread.id, tx_dismiss);
    let pre_commit_2 = create_hidden_snapshot_ref(&repo, &pre_ref_2);
    fs::write(repo.join("a.txt"), "kept-on-disk-after-dismiss\n").unwrap();
    drop(services);

    seed_applying_restore_tx(
        &db_path,
        tx_dismiss,
        thread.id,
        turn_id,
        &repo,
        &pre_ref_2,
        &pre_commit_2,
        &["a.txt"],
    );

    let services = open_services(&db_path, &adapter, CheckpointPolicy::default());
    assert_eq!(
        services
            .runtime
            .snapshot(thread.id)
            .await
            .unwrap()
            .interrupted_restore
            .unwrap()
            .tx_id,
        tx_dismiss
    );
    services
        .checkpoints
        .dismiss_interrupted_restore(thread.id, tx_dismiss)
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo.join("a.txt")).unwrap(),
        "kept-on-disk-after-dismiss\n"
    );
    assert!(list_hidden_refs(&repo, &pre_ref_2).is_empty());
    assert!(
        services
            .runtime
            .snapshot(thread.id)
            .await
            .unwrap()
            .interrupted_restore
            .is_none()
    );

    // Part C: Real mid-way OS write/delete failure triggers automatic `pre-restore` rollback.
    let (turn_midway, _) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("a.txt"), "a-v2-before-midway-fail\n").unwrap();
        fs::create_dir_all(ws.join("locked_dir")).unwrap();
        fs::write(ws.join("locked_dir/ephemeral.txt"), "delete me\n").unwrap();
    })
    .await;

    let locked_file = repo.join("locked_dir/ephemeral.txt");
    #[cfg(unix)]
    let locked_dir = repo.join("locked_dir");

    #[cfg(windows)]
    let _delete_blocker = {
        use std::os::windows::fs::OpenOptionsExt;
        // Grant READ | WRITE (allowing hash-object, pre-restore capture, and rollback writes)
        // while withholding FILE_SHARE_DELETE so `safe_delete_worktree_file` fails mid-restore.
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&locked_file)
            .expect("open file blocking delete")
    };
    #[cfg(unix)]
    let _dir_perm_guard = {
        use std::os::unix::fs::PermissionsExt;
        let orig = fs::metadata(&locked_dir).unwrap().permissions();
        let mut ro = orig.clone();
        ro.set_mode(0o555);
        fs::set_permissions(&locked_dir, ro).unwrap();
        (locked_dir.clone(), orig)
    };

    let midway_err = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn_midway,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["a.txt".into(), "locked_dir/ephemeral.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap_err();
    assert!(
        matches!(
            midway_err,
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(_))
        ),
        "expected RestoreFailed on mid-way delete failure, got {midway_err:?}"
    );

    #[cfg(windows)]
    drop(_delete_blocker);
    #[cfg(unix)]
    {
        let (path, orig) = _dir_perm_guard;
        let _ = fs::set_permissions(path, orig);
    }

    // Automatic `pre-restore` rollback restored `a.txt` back to its pre-restore content!
    assert_eq!(
        fs::read_to_string(repo.join("a.txt")).unwrap(),
        "a-v2-before-midway-fail\n"
    );
    assert!(locked_file.exists());
    // No lingering `pre-restore` refs or pending interrupted restore banner after clean rollback.
    assert!(
        list_hidden_refs(
            &repo,
            &format!("{}pre-restore/", thread_ref_prefix(thread.id))
        )
        .is_empty()
    );
    assert!(
        services
            .runtime
            .snapshot(thread.id)
            .await
            .unwrap()
            .interrupted_restore
            .is_none()
    );
}

/// Verifies the baseline capture timeout budget (`CHECKPOINT_BASELINE_TIMEOUT_MS == 5_000`)
/// skips the checkpoint (`skipped_timeout`) without blocking turn launch or file execution.
#[tokio::test]
async fn baseline_timeout_budget_skips_checkpoint_without_blocking_turn() {
    assert_eq!(CHECKPOINT_BASELINE_TIMEOUT_MS, 5_000);
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let tight_policy = CheckpointPolicy {
        baseline_timeout: Duration::ZERO,
        ..CheckpointPolicy::default()
    };
    let services = open_services(&dir.path().join("agent.sqlite3"), &adapter, tight_policy);
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    let (_turn_id, cp) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("completed_despite_timeout.txt"), "turn ran\n").unwrap();
    })
    .await;

    assert_eq!(cp.status, CheckpointStatus::SkippedTimeout);
    assert_eq!(
        fs::read_to_string(repo.join("completed_despite_timeout.txt")).unwrap(),
        "turn ran\n"
    );
    assert!(list_hidden_refs(&repo, &thread_ref_prefix(thread.id)).is_empty());
}

/// Verifies per-thread FIFO checkpoint retention at the exact 64 / 65 boundary:
/// 64 retained checkpoints all remain restorable, while the 65th prunes the oldest ref to `pruned`.
#[tokio::test]
async fn thread_checkpoint_fifo_pruning_at_64_and_65() {
    assert_eq!(MAX_CHECKPOINTS_PER_THREAD, 64);
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    let mut turn_ids = Vec::with_capacity(65);
    for idx in 1..=64 {
        let (turn_id, cp) =
            run_turn_and_wait_checkpoint(&services, &adapter, thread.id, move |ws, _| {
                // Keep turns #1 and #2 as distinct created files for the restore assertions below,
                // and mutate the tracked README for turns #3..#64 to avoid O(N^2) untracked scans.
                let target = match idx {
                    1 => ws.join("step_01.txt"),
                    2 => ws.join("step_02.txt"),
                    _ => ws.join("README.md"),
                };
                fs::write(target, format!("turn {idx}\n")).unwrap();
            })
            .await;
        assert_eq!(cp.status, CheckpointStatus::Ready);
        turn_ids.push(turn_id);
    }

    // At-limit (64): all 64 checkpoints have before+after refs (128 refs) and oldest is still previewable.
    assert_eq!(
        list_hidden_refs(&repo, &thread_ref_prefix(thread.id)).len(),
        64 * 2
    );
    let oldest_preview = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id: turn_ids[0],
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert!(oldest_preview.can_apply);

    // Over-limit (65): triggers FIFO pruning of turn #1 while retaining turns #2..#65.
    let (turn_65, cp_65) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("step_65.txt"), "turn 65\n").unwrap();
    })
    .await;
    assert_eq!(cp_65.status, CheckpointStatus::Ready);
    turn_ids.push(turn_65);

    // FIFO pruning runs immediately after turn #65 broadcasts `Ready`; wait for turn #1 to settle to `Pruned`.
    let prune_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = services.runtime.snapshot(thread.id).await.unwrap();
        let first_status = snap
            .turns
            .iter()
            .find(|t| t.id == turn_ids[0])
            .unwrap()
            .checkpoint
            .as_ref()
            .unwrap()
            .status;
        if first_status == CheckpointStatus::Pruned {
            break;
        }
        assert!(
            tokio::time::Instant::now() < prune_deadline,
            "expected turn #1 checkpoint to be pruned after 65th checkpoint, still {first_status:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(list_hidden_refs(&repo, &before_ref_name(thread.id, turn_ids[0])).is_empty());
    assert!(list_hidden_refs(&repo, &after_ref_name(thread.id, turn_ids[0])).is_empty());
    assert_eq!(
        list_hidden_refs(&repo, &thread_ref_prefix(thread.id)).len(),
        64 * 2
    );

    // Turn #2 (oldest of the latest 64) remains `Ready` and fully restorable.
    let second_res = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn_ids[1],
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["step_02.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(second_res.status, CheckpointStatus::Restored);
    assert!(!repo.join("step_02.txt").exists());
}

/// Verifies the exact 8 MiB / 8 MiB + 1 B checkpoint diff preview ceiling:
/// exact 8 MiB is returned untruncated, while 8 MiB + 1 B is truncated with `\n\n[truncated]`.
#[tokio::test]
async fn diff_preview_ceiling_at_8_mib_and_8_mib_plus_1_byte() {
    assert_eq!(CHECKPOINT_DIFF_MAX_BYTES, 8 * 1024 * 1024);
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    fs::write(repo.join("payload.txt"), "seed\n").unwrap();
    run_git(&repo, &["add", "payload.txt"]);
    run_git(&repo, &["commit", "-m", "seed payload"]);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    // Probe the exact fixed header overhead for a 1-line replacement in `payload.txt`.
    let (probe_turn, _) = run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
        fs::write(ws.join("payload.txt"), "probe\n").unwrap();
    })
    .await;
    let probe_diff = services
        .checkpoints
        .get_checkpoint_diff(CheckpointDiffRequest {
            thread_id: thread.id,
            turn_id: probe_turn,
            mode: CheckpointDiffMode::Turn,
            scope: None,
            path: Some("payload.txt".into()),
        })
        .await
        .unwrap();
    // Header + `-seed\n` + `+` + `\n`; the probe content itself is 5 bytes ("probe").
    let fixed_overhead = probe_diff.diff.len() - "probe".len();
    // Reset `payload.txt` back to `"seed\n"` so the next turn has identical `-seed\n` and `@@ -1 +1 @@`.
    fs::write(repo.join("payload.txt"), "seed\n").unwrap();

    // Exact 8 MiB unified diff -> NOT truncated.
    let exact_len = CHECKPOINT_DIFF_MAX_BYTES - fixed_overhead;
    let exact_body = format!("{}\n", "a".repeat(exact_len));
    let (exact_turn, _) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, move |ws, _| {
            fs::write(ws.join("payload.txt"), &exact_body).unwrap();
        })
        .await;
    let exact_diff = services
        .checkpoints
        .get_checkpoint_diff(CheckpointDiffRequest {
            thread_id: thread.id,
            turn_id: exact_turn,
            mode: CheckpointDiffMode::Turn,
            scope: None,
            path: Some("payload.txt".into()),
        })
        .await
        .unwrap();
    assert!(!exact_diff.truncated);
    assert_eq!(exact_diff.diff.len(), CHECKPOINT_DIFF_MAX_BYTES);
    assert_eq!(exact_diff.total_bytes, CHECKPOINT_DIFF_MAX_BYTES as u64);
    assert!(!exact_diff.diff.ends_with(CHECKPOINT_DIFF_TRUNCATED_MARKER));

    // Reset `payload.txt` back to `"seed\n"`, then write exact 8 MiB + 1 B diff -> truncated.
    fs::write(repo.join("payload.txt"), "seed\n").unwrap();
    let over_body = format!("{}\n", "b".repeat(exact_len + 1));
    let (over_turn, _) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, move |ws, _| {
            fs::write(ws.join("payload.txt"), &over_body).unwrap();
        })
        .await;
    let over_diff = services
        .checkpoints
        .get_checkpoint_diff(CheckpointDiffRequest {
            thread_id: thread.id,
            turn_id: over_turn,
            mode: CheckpointDiffMode::Turn,
            scope: None,
            path: Some("payload.txt".into()),
        })
        .await
        .unwrap();
    assert!(over_diff.truncated);
    assert!(over_diff.diff.ends_with(CHECKPOINT_DIFF_TRUNCATED_MARKER));
    assert!(over_diff.diff.len() <= CHECKPOINT_DIFF_MAX_BYTES);
    assert_eq!(
        over_diff.total_bytes,
        (CHECKPOINT_DIFF_MAX_BYTES as u64) + 1
    );
}

/// Verifies per-repository scratch capture index LRU eviction at the exact 16 / 17 ceiling.
#[tokio::test]
async fn capture_index_lru_eviction_at_16_and_17() {
    assert_eq!(MAX_CAPTURE_INDEXES_PER_REPO, 16);
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let index_store = repo.join(".git").join("pamu-checkpoint-indexes");

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );

    let mut threads = Vec::with_capacity(17);
    for idx in 1..=16 {
        let thread = services
            .runtime
            .create_thread(make_auto_edit_thread(&repo, None))
            .await
            .unwrap();
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, move |ws, _| {
            fs::write(ws.join(format!("idx_{idx:02}.txt")), format!("t{idx}\n")).unwrap();
        })
        .await;
        threads.push(thread.id);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // At-limit (16): exactly 16 capture index slots exist in `.git/pamu-checkpoint-indexes`.
    assert_eq!(count_subdirs(&index_store), 16);

    // Refresh thread #1 so thread #2 becomes the least-recently-used slot.
    let slot_names_before: HashSet<String> = fs::read_dir(&index_store)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    run_turn_and_wait_checkpoint(&services, &adapter, threads[0], |ws, _| {
        fs::write(ws.join("idx_01.txt"), "refreshed\n").unwrap();
    })
    .await;
    tokio::time::sleep(Duration::from_millis(5)).await;

    // Over-limit (17): creating a 17th thread slot evicts the single LRU slot (staying at 16).
    let thread_17 = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();
    run_turn_and_wait_checkpoint(&services, &adapter, thread_17.id, |ws, _| {
        fs::write(ws.join("idx_17.txt"), "t17\n").unwrap();
    })
    .await;

    assert_eq!(count_subdirs(&index_store), 16);
    let slot_names_after: HashSet<String> = fs::read_dir(&index_store)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        slot_names_before.difference(&slot_names_after).count(),
        1,
        "exactly one LRU index slot must be evicted when adding the 17th slot"
    );
    assert_eq!(
        slot_names_after.difference(&slot_names_before).count(),
        1,
        "the newly created 17th slot must be retained"
    );
}

/// Verifies the 500 / 501 changed files summary truncation ceiling while proving the 501st
/// file remains previewable and completely restorable via the hidden Git tree ref.
#[tokio::test]
async fn summary_truncation_at_500_and_501_files_still_restores_501st_file() {
    assert_eq!(MAX_CHECKPOINT_FILES_SUMMARY, 500);
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);

    let (adapter, _started) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    let thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();

    // At-limit (500 files): summary contains all 500 entries with `files_truncated == false`.
    let (_turn_500, cp_500) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
            let batch = ws.join("batch500");
            fs::create_dir_all(&batch).unwrap();
            for i in 0..500 {
                fs::write(batch.join(format!("f{i:03}.txt")), format!("{i}\n")).unwrap();
            }
        })
        .await;
    assert_eq!(cp_500.status, CheckpointStatus::Ready);
    assert_eq!(cp_500.files.len(), 500);
    assert_eq!(cp_500.total_files, 500);
    assert!(!cp_500.files_truncated);

    // Over-limit (501 files): summary truncates to 500 while preserving `total_files == 501`.
    let (turn_501, cp_501) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
            let batch = ws.join("batch501");
            fs::create_dir_all(&batch).unwrap();
            for i in 0..501 {
                fs::write(batch.join(format!("f{i:03}.txt")), format!("{i}\n")).unwrap();
            }
        })
        .await;
    assert_eq!(cp_501.status, CheckpointStatus::Ready);
    assert_eq!(cp_501.files.len(), 500);
    assert_eq!(cp_501.total_files, 501);
    assert!(cp_501.files_truncated);

    let summarized: HashSet<&str> = cp_501.files.iter().map(|f| f.path.as_str()).collect();
    let file_501 = "batch501/f500.txt";
    assert!(
        !summarized.contains(file_501),
        "501st file must be truncated out of the persisted summary list"
    );

    // Live preview loads the complete Git tree diff (all 501 files) and classifies the 501st as Safe.
    let preview_501 = services
        .checkpoints
        .preview_checkpoint_restore(PreviewCheckpointRestoreRequest {
            thread_id: thread.id,
            turn_id: turn_501,
            scope: CheckpointRestoreScope::Turn,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(preview_501.files.len(), 501);
    assert_eq!(preview_501.safe_count, 501);
    assert!(preview_501.files.iter().any(|f| f.path == file_501));

    // Restoring ONLY the 501st file deletes it cleanly via Git tree ref and marks PartiallyRestored.
    let partial = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn_501,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec![file_501.into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(partial.status, CheckpointStatus::PartiallyRestored);
    assert!(!repo.join(file_501).exists());
    assert!(repo.join("batch501/f000.txt").exists());

    // Restoring ALL 501 files in a second 501-file turn transitions both result and DB status to Restored.
    let (turn_501_full, _) =
        run_turn_and_wait_checkpoint(&services, &adapter, thread.id, |ws, _| {
            let batch = ws.join("batch501_full");
            fs::create_dir_all(&batch).unwrap();
            for i in 0..501 {
                fs::write(batch.join(format!("f{i:03}.txt")), format!("{i}\n")).unwrap();
            }
        })
        .await;
    let all_501_paths: Vec<String> = (0..501)
        .map(|i| format!("batch501_full/f{i:03}.txt"))
        .collect();
    let full = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: thread.id,
            turn_id: turn_501_full,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: all_501_paths,
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(full.status, CheckpointStatus::Restored);
    assert!(!repo.join("batch501_full").exists());
    let snap = services.runtime.snapshot(thread.id).await.unwrap();
    let persisted = snap
        .turns
        .iter()
        .find(|t| t.id == turn_501_full)
        .unwrap()
        .checkpoint
        .as_ref()
        .unwrap();
    assert_eq!(persisted.status, CheckpointStatus::Restored);
}

/// Verifies environment and isolation edges: non-Git directories (`non_git`), parallel managed
/// worktrees running concurrent checkpointed turns without interference, `delete_thread` zero-leftover
/// batch ref cleanup, and Windows Unicode paths / NTFS junction & symlink safe deletion.
#[tokio::test]
async fn environment_and_isolation_edges_non_git_parallel_worktrees_thread_delete_and_junctions() {
    let dir = tempfile::tempdir().unwrap();
    let plain_dir = dir.path().join("plain_non_git");
    fs::create_dir_all(&plain_dir).unwrap();
    let repo = dir.path().join("repo");
    init_git_repo(&repo);
    let managed_root = dir.path().join("managed_worktrees");

    let (adapter, mut started_rx) = ScriptedCheckpointAdapter::new();
    let services = open_services(
        &dir.path().join("agent.sqlite3"),
        &adapter,
        CheckpointPolicy::default(),
    );
    services
        .runtime
        .set_worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([
            managed_root.clone()
        ])));

    // 1. Non-Git directory honestly records `non_git` and never initializes `.git`.
    let non_git_thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&plain_dir, None))
        .await
        .unwrap();
    let (_ng_turn, ng_cp) =
        run_turn_and_wait_checkpoint(&services, &adapter, non_git_thread.id, |ws, _| {
            fs::write(ws.join("notes.txt"), "plain\n").unwrap();
        })
        .await;
    assert_eq!(ng_cp.status, CheckpointStatus::NonGit);
    assert!(!plain_dir.join(".git").exists());

    // 2. Two parallel managed worktrees execute concurrent turns & checkpoints without interfering.
    let wt_thread_a = services
        .worktrees
        .create_thread(make_auto_edit_thread(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/cp-wt-a".into()),
            }),
        ))
        .await
        .unwrap();
    let wt_thread_b = services
        .worktrees
        .create_thread(make_auto_edit_thread(
            &repo,
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: None,
                branch_name: Some("feat/cp-wt-b".into()),
            }),
        ))
        .await
        .unwrap();

    let wt_a_path = wt_thread_a.worktree_path.clone().unwrap();
    let wt_b_path = wt_thread_b.worktree_path.clone().unwrap();

    let turn_a = Uuid::new_v4();
    let turn_b = Uuid::new_v4();
    let prompt_a = format!("parallel-a-{turn_a}");
    let prompt_b = format!("parallel-b-{turn_b}");
    adapter.mark_gated(prompt_a.clone());
    adapter.mark_gated(prompt_b.clone());
    adapter.register_action(prompt_a.clone(), |ws, _| {
        fs::write(ws.join("wt_a_only.txt"), "from wt A\n").unwrap();
    });
    adapter.register_action(prompt_b.clone(), |ws, _| {
        fs::write(ws.join("wt_b_only.txt"), "from wt B\n").unwrap();
    });

    // Drain earlier non-Git turn notification before waiting for both parallel worktree turns.
    while started_rx.try_recv().is_ok() {}
    services
        .runtime
        .send(wt_thread_a.id, turn_a, prompt_a)
        .await
        .unwrap();
    services
        .runtime
        .send(wt_thread_b.id, turn_b, prompt_b)
        .await
        .unwrap();

    let mut started = HashSet::new();
    for _ in 0..2 {
        let id = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        started.insert(id);
    }
    assert!(started.contains(&turn_a) && started.contains(&turn_b));
    assert!(
        adapter.max_concurrent.load(Ordering::SeqCst) >= 2,
        "managed worktrees must run checkpointed turns concurrently"
    );

    adapter.release(turn_a).await;
    adapter.release(turn_b).await;
    let cp_a = wait_checkpoint_settled(&services, wt_thread_a.id, turn_a).await;
    let cp_b = wait_checkpoint_settled(&services, wt_thread_b.id, turn_b).await;
    assert_eq!(cp_a.status, CheckpointStatus::Ready);
    assert_eq!(cp_b.status, CheckpointStatus::Ready);
    assert_eq!(
        cp_a.files
            .iter()
            .map(|f| f.path.as_str())
            .collect::<Vec<_>>(),
        vec!["wt_a_only.txt"]
    );
    assert_eq!(
        cp_b.files
            .iter()
            .map(|f| f.path.as_str())
            .collect::<Vec<_>>(),
        vec!["wt_b_only.txt"]
    );

    // Restoring worktree A leaves worktree B untouched.
    services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: wt_thread_a.id,
            turn_id: turn_a,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["wt_a_only.txt".into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert!(!wt_a_path.join("wt_a_only.txt").exists());
    assert_eq!(
        fs::read_to_string(wt_b_path.join("wt_b_only.txt")).unwrap(),
        "from wt B\n"
    );

    // 3. `delete_thread` batch-deletes all `refs/pamu/checkpoints/<threadId>/*` with zero leftovers.
    assert!(!list_hidden_refs(&repo, &thread_ref_prefix(wt_thread_a.id)).is_empty());
    assert!(!list_hidden_refs(&repo, &thread_ref_prefix(wt_thread_b.id)).is_empty());
    services
        .runtime
        .delete_thread(wt_thread_a.id)
        .await
        .unwrap();
    assert!(
        list_hidden_refs(&repo, &thread_ref_prefix(wt_thread_a.id)).is_empty(),
        "deleted thread must leave zero checkpoint refs"
    );
    assert!(
        !list_hidden_refs(&repo, &thread_ref_prefix(wt_thread_b.id)).is_empty(),
        "sibling thread checkpoint refs must remain intact"
    );

    // 4. Windows Unicode/space path restoration + NTFS junction / symlink safe deletion never follows target.
    let main_thread = services
        .runtime
        .create_thread(make_auto_edit_thread(&repo, None))
        .await
        .unwrap();
    let unicode_rel = "src/中文 目录/note file.txt";
    let (turn_unicode, cp_unicode) =
        run_turn_and_wait_checkpoint(&services, &adapter, main_thread.id, move |ws, _| {
            let full = ws.join(unicode_rel);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(&full, "unicode content\n").unwrap();
        })
        .await;
    assert_eq!(cp_unicode.status, CheckpointStatus::Ready);
    services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: main_thread.id,
            turn_id: turn_unicode,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec![unicode_rel.into()],
            allow_overwrite_conflicts: false,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap();
    assert!(!repo.join(unicode_rel).exists());
    assert!(!repo.join("src/中文 目录").exists());

    // Junction/symlink parent traversal guard: turn creates `link_parent/victim.txt`, then
    // `link_parent` is swapped to an NTFS junction (Windows) or symlink (Unix) pointing outside the repo.
    let outside_target: PathBuf = dir.path().join("outside_precious");
    fs::create_dir_all(&outside_target).unwrap();
    fs::write(outside_target.join("victim.txt"), "precious outside\n").unwrap();

    let (turn_junc, _) =
        run_turn_and_wait_checkpoint(&services, &adapter, main_thread.id, |ws, _| {
            fs::create_dir_all(ws.join("link_parent")).unwrap();
            fs::write(ws.join("link_parent/victim.txt"), "precious outside\n").unwrap();
        })
        .await;

    fs::remove_dir_all(repo.join("link_parent")).unwrap();
    create_dir_link_or_junction(&repo.join("link_parent"), &outside_target);

    let junction_err = services
        .checkpoints
        .restore_checkpoint(RestoreCheckpointRequest {
            thread_id: main_thread.id,
            turn_id: turn_junc,
            scope: CheckpointRestoreScope::Turn,
            selected_paths: vec!["link_parent/victim.txt".into()],
            allow_overwrite_conflicts: true,
            unsaved_paths: Vec::new(),
        })
        .await
        .unwrap_err();
    assert!(
        matches!(
            junction_err,
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(_))
        ),
        "deleting through symlink/NTFS junction must fail safely, got {junction_err:?}"
    );
    assert_eq!(
        fs::read_to_string(outside_target.join("victim.txt")).unwrap(),
        "precious outside\n",
        "external junction target file must NEVER be deleted or modified"
    );
}
