//! Black-box integration tests for Pamu's local Git CLI service, 8 MiB diff cap,
//! mixed staged/unstaged commit semantics, branch conflict diagnostics, Write Lease
//! mutual exclusion, and debounced `.git` metadata watcher.
#![allow(clippy::disallowed_methods)]

use crate::common;

use std::{collections::HashMap, fs, path::Path, process::Command, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    ExecutionRoot, GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBinaryPolicy,
    RuntimeError, RuntimeServices, RuntimeServicesOptions,
    git::{
        GitBranchMutationKind, GitChangeKind, GitCommitRequest, GitDiffScope,
        GitOperationInProgress, GitUnavailableReason,
    },
    model::{
        CreateThread, PermissionMode, ProviderAuthStatus, ProviderCapabilities,
        ProviderDescription, ProviderSettings, ProviderStatus,
    },
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

/// Runs a local `git` helper command directly inside a test fixture directory and asserts exit 0.
fn run_git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LANGUAGE", "C")
        .env("LC_ALL", "C")
        .args(args)
        .output()
        .expect("git executable must be available for integration tests");
    assert!(
        output.status.success(),
        "git {:?} failed in {:?}: stderr={}",
        args,
        dir,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// Initializes a test Git repository with local `user.name`, `user.email`, and disabled autocrlf.
fn init_repo(dir: &Path) {
    run_git(dir, &["init", "-b", "main"]);
    run_git(dir, &["config", "user.name", "Pamu Tester"]);
    run_git(dir, &["config", "user.email", "tester@pamu.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
}

/// Opens a fresh `RuntimeServices` bundle backed by a temporary SQLite database.
fn open_services(
    db_dir: &Path,
    providers: Vec<Arc<dyn ProviderAdapter>>,
    options: RuntimeServicesOptions,
) -> RuntimeServices {
    RuntimeServices::open_with_options(&db_dir.join("agent.sqlite3"), providers, options).unwrap()
}

/// Minimal test provider that holds a started mutating turn open until released by the test.
struct HoldingLeaseAdapter {
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl HoldingLeaseAdapter {
    /// Creates a controlled adapter and receiver notifying when a turn enters execution.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases the held turn so it completes cleanly and drops its workspace write lease.
    async fn release(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(gate) = self.gates.lock().await.remove(&turn_id) {
                let _ = gate.send(());
                return;
            }
            assert!(tokio::time::Instant::now() < deadline, "gate missing");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for HoldingLeaseAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "git-lease-fixture",
            name: "Git Lease Fixture",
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

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let (tx, rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, tx);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);
                            let _ = rx.await;
                            let _ = evt_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: pamu_agent_runtime::model::TurnStatus::Completed,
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
                events: evt_rx,
            })
        })
    }
}

/// Verifies ordinary directories, simulated missing `git`, subdirectory workspaces, and unborn repos.
#[tokio::test]
async fn status_handles_plain_dir_missing_git_subdir_and_unborn_repo() {
    let db_dir = tempfile::tempdir().unwrap();
    let plain_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    let sub_dir = repo_dir.path().join("packages").join("app");
    fs::create_dir_all(&sub_dir).unwrap();
    init_repo(repo_dir.path());

    // 1. Plain non-Git directory returns structured `not_repository`.
    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let plain_ws = services
        .runtime
        .register_workspace(plain_dir.path().to_path_buf())
        .await
        .unwrap();
    let plain_status = services
        .git
        .status(ExecutionRoot::main(plain_ws.id))
        .await
        .unwrap();
    assert!(!plain_status.summary.available);
    assert_eq!(
        plain_status.summary.reason,
        Some(GitUnavailableReason::NotRepository)
    );
    assert!(plain_status.unstaged.is_empty());
    assert!(plain_status.staged.is_empty());

    // 2. Simulated missing `git` returns structured `git_unavailable`.
    let no_git_db = tempfile::tempdir().unwrap();
    let no_git_services = open_services(
        no_git_db.path(),
        Vec::new(),
        RuntimeServicesOptions {
            git_binary: GitBinaryPolicy::Disabled,
            ..RuntimeServicesOptions::default()
        },
    );
    let no_git_ws = no_git_services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();
    let unavailable_status = no_git_services
        .git
        .status(ExecutionRoot::main(no_git_ws.id))
        .await
        .unwrap();
    assert!(!unavailable_status.summary.available);
    assert_eq!(
        unavailable_status.summary.reason,
        Some(GitUnavailableReason::GitUnavailable)
    );

    // 3. Unborn repository (no HEAD yet) supports staging and unstaging via `git rm --cached` fallback.
    let sub_ws = services
        .runtime
        .register_workspace(sub_dir.clone())
        .await
        .unwrap();
    fs::write(sub_dir.join("hello.txt"), "line1\nline2\n").unwrap();
    let unborn_status = services
        .git
        .status(ExecutionRoot::main(sub_ws.id))
        .await
        .unwrap();
    assert!(unborn_status.summary.available);
    assert_eq!(
        unborn_status.summary.workspace_prefix.as_deref(),
        Some("packages/app")
    );
    assert_eq!(
        unborn_status.summary.current_branch.as_deref(),
        Some("main")
    );
    assert!(unborn_status.summary.head_oid.is_none());
    assert_eq!(unborn_status.unstaged.len(), 1);
    assert_eq!(unborn_status.unstaged[0].path, "packages/app/hello.txt");
    assert_eq!(
        unborn_status.unstaged[0].workspace_relative_path.as_deref(),
        Some("hello.txt")
    );
    assert_eq!(unborn_status.unstaged[0].kind, GitChangeKind::Untracked);
    assert_eq!(unborn_status.unstaged[0].additions, 2);

    // Stage using workspace-relative path, verify staged, then unstage on unborn repo.
    let after_stage = services
        .git
        .stage_files(
            ExecutionRoot::main(sub_ws.id),
            vec!["hello.txt".to_string()],
        )
        .await
        .unwrap();
    assert_eq!(after_stage.staged.len(), 1);
    assert_eq!(after_stage.staged[0].path, "packages/app/hello.txt");
    assert!(after_stage.unstaged.is_empty());

    let after_unstage = services
        .git
        .unstage_files(
            ExecutionRoot::main(sub_ws.id),
            vec!["packages/app/hello.txt".to_string()],
        )
        .await
        .unwrap();
    assert!(after_unstage.staged.is_empty());
    assert_eq!(after_unstage.unstaged.len(), 1);
    assert_eq!(after_unstage.unstaged[0].kind, GitChangeKind::Untracked);
}

/// Verifies status numstats, 8 MiB exact and 8 MiB + 1 byte truncated diffs, binary diffs, and path boundary rejection.
#[tokio::test]
async fn diff_enforces_exact_8mib_cap_truncation_binary_and_path_guards() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(repo_dir.path().join("tracked.txt"), "alpha\nbeta\n").unwrap();
    fs::write(repo_dir.path().join("big.txt"), "").unwrap();
    fs::write(repo_dir.path().join("bin.dat"), [0u8, 1, 2, 3, 255]).unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Modify tracked text file, modify binary file, add untracked text file.
    fs::write(
        repo_dir.path().join("tracked.txt"),
        "alpha\nbeta-edited\ngamma\n",
    )
    .unwrap();
    fs::write(repo_dir.path().join("bin.dat"), [0u8, 9, 8, 7, 6, 5]).unwrap();
    fs::write(repo_dir.path().join("new.txt"), "one\ntwo\nthree\n").unwrap();

    let status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(status.summary.dirty);
    let tracked = status
        .unstaged
        .iter()
        .find(|e| e.path == "tracked.txt")
        .unwrap();
    assert_eq!(tracked.additions, 2);
    assert_eq!(tracked.deletions, 1);
    let new_entry = status
        .unstaged
        .iter()
        .find(|e| e.path == "new.txt")
        .unwrap();
    assert_eq!(new_entry.additions, 3);
    assert_eq!(new_entry.kind, GitChangeKind::Untracked);

    // Tracked diff has full patch and context pair.
    let tracked_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "tracked.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(!tracked_diff.truncated);
    assert!(!tracked_diff.is_binary);
    assert!(tracked_diff.patch.contains("+beta-edited"));
    assert_eq!(tracked_diff.old_content.as_deref(), Some("alpha\nbeta\n"));
    assert_eq!(
        tracked_diff.new_content.as_deref(),
        Some("alpha\nbeta-edited\ngamma\n")
    );

    // Untracked diff builds a valid unified patch.
    let untracked_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "new.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(!untracked_diff.truncated);
    assert!(!untracked_diff.is_binary);
    assert!(untracked_diff.patch.contains("+++ b/new.txt"));
    assert!(untracked_diff.patch.contains("+three"));
    assert_eq!(untracked_diff.old_content.as_deref(), Some(""));
    assert_eq!(
        untracked_diff.new_content.as_deref(),
        Some("one\ntwo\nthree\n")
    );

    // Binary file returns `is_binary: true` with empty patch.
    let bin_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "bin.dat".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(bin_diff.is_binary);
    assert!(bin_diff.patch.is_empty());
    assert!(!bin_diff.truncated);

    // Path traversal & `.git` paths are rejected.
    for bad in [
        "../outside.txt",
        ".git/config",
        ".git./HEAD",
        "C:\\Windows\\win.ini",
    ] {
        let err = services
            .git
            .diff(
                ExecutionRoot::main(ws.id),
                bad.into(),
                GitDiffScope::Unstaged,
            )
            .await
            .unwrap_err();
        assert!(
            matches!(
                err,
                RuntimeError::Git(pamu_agent_runtime::GitError::InvalidPath(_))
            ),
            "expected GitInvalidPath for {bad}, got {err:?}"
        );
    }

    // Measure exact header overhead for `big.txt` with a single added line, then construct exact 8 MiB and 8 MiB + 1 byte diffs.
    fs::write(repo_dir.path().join("big.txt"), "X\n").unwrap();
    let probe_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    let overhead = probe_diff.byte_length - 1; // 1 byte for 'X'
    let exact_payload_len = (GIT_DIFF_MAX_BYTES - overhead) as usize;
    let exact_content = format!("{}\n", "A".repeat(exact_payload_len));
    fs::write(repo_dir.path().join("big.txt"), &exact_content).unwrap();

    let exact_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert_eq!(exact_diff.byte_length, GIT_DIFF_MAX_BYTES);
    assert!(!exact_diff.truncated, "exact 8 MiB diff must not truncate");
    assert_eq!(exact_diff.patch.len() as u64, GIT_DIFF_MAX_BYTES);

    // 8 MiB + 1 byte diff triggers truncation to safe UTF-8 <= 256 KiB prefix.
    // Place multi-byte CJK chars around the 256 KiB mark to verify mid-codepoint truncation safety.
    let mut overflow_content = String::with_capacity(exact_payload_len + 16);
    for _ in 0..(GIT_DIFF_TRUNCATED_PREFIX_BYTES / 3 + 10) {
        overflow_content.push('中');
    }
    let remaining = (exact_payload_len + 1).saturating_sub(overflow_content.len());
    overflow_content.extend(std::iter::repeat_n('B', remaining));
    overflow_content.push('\n');
    fs::write(repo_dir.path().join("big.txt"), &overflow_content).unwrap();

    let overflow_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(overflow_diff.truncated, "8 MiB + 1 byte diff must truncate");
    assert!(overflow_diff.byte_length > GIT_DIFF_MAX_BYTES);
    assert_eq!(overflow_diff.limit_bytes, GIT_DIFF_MAX_BYTES);
    assert!(overflow_diff.patch.len() <= GIT_DIFF_TRUNCATED_PREFIX_BYTES);
    assert!(!overflow_diff.patch.ends_with('\u{FFFD}'));
    assert!(overflow_diff.old_content.is_none());
    assert!(overflow_diff.new_content.is_none());
}

/// Verifies mixed staged/unstaged commits: `stagedOnly` subset via temp index preserves unstaged & other staged files,
/// while `includeUnstaged` commits the selected changes cleanly.
#[tokio::test]
async fn mixed_staged_and_unstaged_commits_preserve_unselected_work() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(repo_dir.path().join("a.txt"), "a-base\n").unwrap();
    fs::write(repo_dir.path().join("b.txt"), "b-base\n").unwrap();
    fs::write(repo_dir.path().join("c.txt"), "c-base\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "base"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Stage v1 of a.txt and b.txt, then edit a.txt to v2 (unstaged) and edit c.txt (unstaged only).
    fs::write(repo_dir.path().join("a.txt"), "a-staged-v1\n").unwrap();
    fs::write(repo_dir.path().join("b.txt"), "b-staged-v1\n").unwrap();
    services
        .git
        .stage_files(
            ExecutionRoot::main(ws.id),
            vec!["a.txt".into(), "b.txt".into()],
        )
        .await
        .unwrap();
    fs::write(repo_dir.path().join("a.txt"), "a-worktree-v2\n").unwrap();
    fs::write(repo_dir.path().join("c.txt"), "c-worktree-v1\n").unwrap();

    // Empty message must be rejected.
    let empty_err = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "   ".into(),
            include_unstaged: false,
            paths: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        empty_err,
        RuntimeError::Git(pamu_agent_runtime::GitError::EmptyCommitMessage)
    ));

    // 1. stagedOnly subset commit of ONLY `a.txt`:
    let first = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "commit staged a only".into(),
            include_unstaged: false,
            paths: Some(vec!["a.txt".into()]),
        })
        .await
        .unwrap();
    assert!(!first.commit_oid.is_empty());

    let stat1 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat1.contains("a.txt"));
    assert!(!stat1.contains("b.txt"));
    assert!(!stat1.contains("c.txt"));
    assert_eq!(
        run_git(repo_dir.path(), &["show", "HEAD:a.txt"]),
        "a-staged-v1\n"
    );

    // Verify b.txt is STILL staged, a.txt still has unstaged v2, and c.txt is STILL unstaged.
    let mid_status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert_eq!(mid_status.staged.len(), 1);
    assert_eq!(mid_status.staged[0].path, "b.txt");
    let unstaged_paths: Vec<&str> = mid_status
        .unstaged
        .iter()
        .map(|e| e.path.as_str())
        .collect();
    assert!(unstaged_paths.contains(&"a.txt"));
    assert!(unstaged_paths.contains(&"c.txt"));

    // 2. stagedOnly commit of remaining staged (`b.txt`) without explicit paths:
    services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "commit remaining staged b".into(),
            include_unstaged: false,
            paths: None,
        })
        .await
        .unwrap();
    let stat2 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat2.contains("b.txt"));
    assert!(!stat2.contains("a.txt"));
    assert!(!stat2.contains("c.txt"));

    // 3. includeUnstaged commit targeting ONLY `c.txt`:
    services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "commit unstaged c".into(),
            include_unstaged: true,
            paths: Some(vec!["c.txt".into()]),
        })
        .await
        .unwrap();
    let stat3 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat3.contains("c.txt"));
    assert!(!stat3.contains("a.txt"));

    let final_status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(final_status.staged.is_empty());
    assert_eq!(final_status.unstaged.len(), 1);
    assert_eq!(final_status.unstaged[0].path, "a.txt");
}

/// Verifies local branch listing, switch, create+switch, invalid names, overwrite conflict parsing,
/// merge conflicts, and in-progress rebase detection.
#[tokio::test]
async fn branch_operations_cover_switch_create_and_conflict_diagnostics() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(repo_dir.path().join("shared.txt"), "base\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Create feature branch and switch to it.
    let created = services
        .git
        .create_branch(ExecutionRoot::main(ws.id), "feature/one".into(), None)
        .await
        .unwrap();
    assert!(created.ok);
    assert!(created.created);
    assert!(created.did_change);
    assert_eq!(
        created.summary.current_branch.as_deref(),
        Some("feature/one")
    );

    // Commit a change to `shared.txt` and add `only-feature.txt` on `feature/one`.
    fs::write(repo_dir.path().join("shared.txt"), "feature-version\n").unwrap();
    fs::write(repo_dir.path().join("only-feature.txt"), "from-feature\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "feature commit"]);

    // List branches: current (`feature/one`) must appear first.
    let listed = services
        .git
        .list_branches(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(listed.available);
    assert_eq!(listed.current_branch.as_deref(), Some("feature/one"));
    assert_eq!(listed.branches[0].name, "feature/one");
    assert!(listed.branches[0].is_current);
    assert!(listed.branches.iter().any(|b| b.name == "main"));

    // Invalid branch name & duplicate branch name & missing target branch.
    let invalid = services
        .git
        .create_branch(ExecutionRoot::main(ws.id), "bad..branch".into(), None)
        .await
        .unwrap();
    assert!(!invalid.ok);
    assert_eq!(invalid.kind, GitBranchMutationKind::InvalidBranchName);

    let duplicate = services
        .git
        .create_branch(ExecutionRoot::main(ws.id), "main".into(), None)
        .await
        .unwrap();
    assert!(!duplicate.ok);
    assert_eq!(duplicate.kind, GitBranchMutationKind::BranchAlreadyExists);

    let missing = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "does-not-exist".into())
        .await
        .unwrap();
    assert!(!missing.ok);
    assert_eq!(missing.kind, GitBranchMutationKind::TargetBranchNotFound);

    // Tracked local change overwrite conflict when switching back to `main`.
    fs::write(repo_dir.path().join("shared.txt"), "dirty-tracked-edit\n").unwrap();
    let tracked_conflict = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "main".into())
        .await
        .unwrap();
    assert!(!tracked_conflict.ok);
    assert_eq!(
        tracked_conflict.kind,
        GitBranchMutationKind::TrackedChangesWouldBeOverwritten
    );
    assert_eq!(tracked_conflict.affected_paths, vec!["shared.txt"]);

    // Restore `shared.txt`, switch to `main`, and trigger untracked overwrite conflict against `only-feature.txt`.
    run_git(repo_dir.path(), &["restore", "shared.txt"]);
    let switched = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "main".into())
        .await
        .unwrap();
    assert!(switched.ok);
    assert_eq!(switched.summary.current_branch.as_deref(), Some("main"));

    fs::write(
        repo_dir.path().join("only-feature.txt"),
        "local-untracked\n",
    )
    .unwrap();
    let untracked_conflict = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "feature/one".into())
        .await
        .unwrap();
    assert!(!untracked_conflict.ok);
    assert_eq!(
        untracked_conflict.kind,
        GitBranchMutationKind::UntrackedChangesWouldBeOverwritten
    );
    assert_eq!(untracked_conflict.affected_paths, vec!["only-feature.txt"]);
    fs::remove_file(repo_dir.path().join("only-feature.txt")).unwrap();

    // Trigger a real merge conflict between `main` and `feature/one`.
    fs::write(repo_dir.path().join("shared.txt"), "main-conflicting\n").unwrap();
    run_git(repo_dir.path(), &["add", "shared.txt"]);
    run_git(repo_dir.path(), &["commit", "-m", "main diverge"]);
    let merge_output = Command::new("git")
        .current_dir(repo_dir.path())
        .args(["merge", "feature/one"])
        .output()
        .unwrap();
    assert!(!merge_output.status.success());

    let conflict_status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert_eq!(conflict_status.summary.conflicted_count, 1);
    assert_eq!(
        conflict_status.summary.operation_in_progress,
        Some(GitOperationInProgress::Merge)
    );
    let conflict_switch = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "feature/one".into())
        .await
        .unwrap();
    assert!(!conflict_switch.ok);
    assert_eq!(
        conflict_switch.kind,
        GitBranchMutationKind::ConflictsPresent
    );

    // Abort merge, then simulate an in-progress rebase marker in `.git/rebase-merge`.
    run_git(repo_dir.path(), &["merge", "--abort"]);
    let rebase_dir = repo_dir.path().join(".git").join("rebase-merge");
    fs::create_dir_all(&rebase_dir).unwrap();
    let rebase_status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert_eq!(
        rebase_status.summary.operation_in_progress,
        Some(GitOperationInProgress::Rebase)
    );
    let rebase_switch = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "feature/one".into())
        .await
        .unwrap();
    assert!(!rebase_switch.ok);
    assert_eq!(
        rebase_switch.kind,
        GitBranchMutationKind::OperationInProgress
    );
    fs::remove_dir_all(&rebase_dir).unwrap();
}

/// Verifies an active Agent Write Lease immediately rejects Git writes while allowing Git reads.
#[tokio::test]
async fn active_agent_write_lease_blocks_git_writes_while_allowing_reads() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());
    fs::write(repo_dir.path().join("file.txt"), "v1\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);
    fs::write(repo_dir.path().join("file.txt"), "v2\n").unwrap();

    let (adapter, mut started_rx) = HoldingLeaseAdapter::new();
    let services = open_services(
        db_dir.path(),
        vec![adapter.clone()],
        RuntimeServicesOptions::default(),
    );

    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();
    let thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo_dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("git-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(thread.id, turn_id, "edit workspace".into())
        .await
        .unwrap();
    let started_id = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_id, turn_id);

    // Reads must succeed while lease is held, and report `write_lease_busy: true`.
    assert!(
        services
            .git
            .is_write_lease_busy(ExecutionRoot::main(ws.id))
            .await
            .unwrap()
    );
    let status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(status.summary.available);
    assert!(status.summary.write_lease_busy);

    let diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "file.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(diff.patch.contains("+v2"));

    let branches = services
        .git
        .list_branches(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(branches.available);

    // All Git writes must immediately fail with `RuntimeError::Git(pamu_agent_runtime::GitError::WriteLeaseBusy)`.
    assert!(matches!(
        services
            .git
            .stage_files(ExecutionRoot::main(ws.id), vec!["file.txt".into()])
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));
    assert!(matches!(
        services
            .git
            .unstage_files(ExecutionRoot::main(ws.id), vec!["file.txt".into()])
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));
    assert!(matches!(
        services
            .git
            .commit(GitCommitRequest {
                workspace_id: ws.id,
                worktree_path: None,
                message: "blocked".into(),
                include_unstaged: true,
                paths: None,
            })
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));
    assert!(matches!(
        services
            .git
            .switch_branch(ExecutionRoot::main(ws.id), "main".into())
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));
    assert!(matches!(
        services
            .git
            .create_branch(ExecutionRoot::main(ws.id), "blocked-branch".into(), None)
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));

    // Releasing the turn frees the lease and restores Git writes.
    adapter.release(turn_id).await;
    let terminal = common::wait_turn_terminal(&services.runtime, thread.id, turn_id).await;
    assert_eq!(terminal, pamu_agent_runtime::model::TurnStatus::Completed);
    assert!(
        !services
            .git
            .is_write_lease_busy(ExecutionRoot::main(ws.id))
            .await
            .unwrap()
    );

    let staged = services
        .git
        .stage_files(ExecutionRoot::main(ws.id), vec!["file.txt".into()])
        .await
        .unwrap();
    assert_eq!(staged.staged.len(), 1);
}

/// Verifies external `git switch` triggers a debounced `GitChangedEvent` with the new branch name.
#[tokio::test]
async fn metadata_watcher_emits_branch_change_within_debounce_window() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());
    fs::write(repo_dir.path().join("README.md"), "# Pamu\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    let mut rx = services.git.subscribe_changed();
    services
        .git
        .watch_execution_root(Some(ExecutionRoot::main(ws.id)))
        .await
        .unwrap();

    // Give the OS filesystem watcher a brief moment to arm before external mutation.
    tokio::time::sleep(Duration::from_millis(120)).await;
    run_git(repo_dir.path(), &["switch", "-c", "external-branch"]);

    let event = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let evt = rx.recv().await.unwrap();
            if evt.workspace_id == ws.id && evt.current_branch.as_deref() == Some("external-branch")
            {
                return evt;
            }
        }
    })
    .await
    .expect("expected GitChangedEvent after external git switch");

    assert_eq!(event.workspace_id, ws.id);
    assert_eq!(event.current_branch.as_deref(), Some("external-branch"));
    assert!(!event.detached_head);
    assert!(event.revision >= 1);

    // Live workspace listing immediately reflects the updated branch name.
    let workspaces = services.runtime.workspaces().await.unwrap();
    let updated_ws = workspaces.iter().find(|item| item.id == ws.id).unwrap();
    assert_eq!(updated_ws.git_branch.as_deref(), Some("external-branch"));

    // Cleanly tear down watcher.
    services.git.watch_execution_root(None).await.unwrap();
}

/// Verifies linked worktree resolution, `branch_in_other_worktree` detection, staged diffs,
/// and concurrent per-repo Git write serialization without `index.lock` errors.
#[tokio::test]
async fn linked_worktree_staged_diff_and_concurrent_writes_are_serialized() {
    let db_dir = tempfile::tempdir().unwrap();
    let base_dir = tempfile::tempdir().unwrap();
    let main_repo = base_dir.path().join("main-repo");
    let linked_wt = base_dir.path().join("linked-wt");
    fs::create_dir_all(&main_repo).unwrap();
    init_repo(&main_repo);

    fs::write(main_repo.join("one.txt"), "one\n").unwrap();
    fs::write(main_repo.join("two.txt"), "two\n").unwrap();
    run_git(&main_repo, &["add", "."]);
    run_git(&main_repo, &["commit", "-m", "initial"]);

    // Create a linked worktree checked out on `wt-branch`.
    run_git(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "wt-branch",
            linked_wt.to_str().unwrap(),
        ],
    );

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let main_ws = services
        .runtime
        .register_workspace(main_repo.clone())
        .await
        .unwrap();
    let wt_ws = services
        .runtime
        .register_workspace(linked_wt.clone())
        .await
        .unwrap();

    // Linked worktree resolves status cleanly on `wt-branch`.
    let wt_status = services
        .git
        .status(ExecutionRoot::main(wt_ws.id))
        .await
        .unwrap();
    assert!(wt_status.summary.available);
    assert_eq!(
        wt_status.summary.current_branch.as_deref(),
        Some("wt-branch")
    );

    // Switching main repo to `wt-branch` detects `branch_in_other_worktree`.
    let blocked = services
        .git
        .switch_branch(ExecutionRoot::main(main_ws.id), "wt-branch".into())
        .await
        .unwrap();
    assert!(!blocked.ok);
    assert_eq!(blocked.kind, GitBranchMutationKind::BranchInOtherWorktree);

    // Concurrent staging calls against the same repo must serialize cleanly without index.lock failure.
    fs::write(main_repo.join("one.txt"), "one-edited\n").unwrap();
    fs::write(main_repo.join("two.txt"), "two-edited\n").unwrap();
    let (res_a, res_b) = tokio::join!(
        services
            .git
            .stage_files(ExecutionRoot::main(main_ws.id), vec!["one.txt".into()]),
        services
            .git
            .stage_files(ExecutionRoot::main(main_ws.id), vec!["two.txt".into()]),
    );
    res_a.unwrap();
    res_b.unwrap();

    let after = services
        .git
        .status(ExecutionRoot::main(main_ws.id))
        .await
        .unwrap();
    assert_eq!(after.staged.len(), 2);

    // Staged diff returns full patch and old/new content pair.
    let staged_diff = services
        .git
        .diff(
            ExecutionRoot::main(main_ws.id),
            "one.txt".into(),
            GitDiffScope::Staged,
        )
        .await
        .unwrap();
    assert!(!staged_diff.truncated);
    assert!(!staged_diff.is_binary);
    assert!(staged_diff.patch.contains("+one-edited"));
    assert_eq!(staged_diff.old_content.as_deref(), Some("one\n"));
    assert_eq!(staged_diff.new_content.as_deref(), Some("one-edited\n"));
}

/// Verifies a staged `git mv old.txt new.txt` committed via `stagedOnly` subset commits both the
/// addition and paired deletion cleanly while leaving unrelated staged and unstaged changes intact.
#[tokio::test]
async fn staged_rename_commits_cleanly_in_staged_only_subset() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(
        repo_dir.path().join("old.txt"),
        "rename payload line 1\nrename payload line 2\n",
    )
    .unwrap();
    fs::write(repo_dir.path().join("other.txt"), "other-base\n").unwrap();
    fs::write(repo_dir.path().join("edit.txt"), "edit-base\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "base"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Stage a rename, stage an unrelated file, and create an unstaged edit.
    run_git(repo_dir.path(), &["mv", "old.txt", "new.txt"]);
    fs::write(repo_dir.path().join("other.txt"), "other-staged\n").unwrap();
    run_git(repo_dir.path(), &["add", "other.txt"]);
    fs::write(repo_dir.path().join("edit.txt"), "edit-unstaged\n").unwrap();

    // Commit ONLY the renamed destination path via `stagedOnly` subset.
    let result = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "commit staged rename only".into(),
            include_unstaged: false,
            paths: Some(vec!["new.txt".into()]),
        })
        .await
        .unwrap();
    assert!(!result.commit_oid.is_empty());

    let show_stat = run_git(
        repo_dir.path(),
        &["show", "--stat", "-M", "--format=", "HEAD"],
    );
    assert!(
        show_stat.contains("old.txt => new.txt"),
        "expected clean rename in commit stat, got:\n{show_stat}"
    );
    assert!(!show_stat.contains("other.txt"));
    assert!(!show_stat.contains("edit.txt"));

    let tree_files = run_git(repo_dir.path(), &["ls-tree", "--name-only", "HEAD"]);
    assert!(tree_files.lines().any(|line| line == "new.txt"));
    assert!(
        !tree_files.lines().any(|line| line == "old.txt"),
        "old.txt must be deleted in committed tree, got:\n{tree_files}"
    );

    // Real index must contain ONLY `other.txt` staged (no dangling deletion of `old.txt`),
    // and working tree must keep `edit.txt` unstaged.
    let post = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert_eq!(
        post.staged
            .iter()
            .map(|e| e.path.as_str())
            .collect::<Vec<_>>(),
        vec!["other.txt"],
        "unexpected staged entries after rename subset commit: {:?}",
        post.staged
    );
    assert_eq!(
        post.unstaged
            .iter()
            .map(|e| e.path.as_str())
            .collect::<Vec<_>>(),
        vec!["edit.txt"]
    );
}

/// Verifies an active Agent write lease in one subdirectory workspace blocks Git writes and reports
/// `write_lease_busy` across sibling subdirectory workspaces and the repo root sharing `repo_root`.
#[tokio::test]
async fn active_agent_write_lease_blocks_git_writes_across_sibling_repo_workspaces() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    let app_dir = repo_dir.path().join("packages").join("app");
    let lib_dir = repo_dir.path().join("packages").join("lib");
    fs::create_dir_all(&app_dir).unwrap();
    fs::create_dir_all(&lib_dir).unwrap();
    init_repo(repo_dir.path());

    fs::write(app_dir.join("app.txt"), "app-v1\n").unwrap();
    fs::write(lib_dir.join("lib.txt"), "lib-v1\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);
    fs::write(lib_dir.join("lib.txt"), "lib-v2\n").unwrap();

    let (adapter, mut started_rx) = HoldingLeaseAdapter::new();
    let services = open_services(
        db_dir.path(),
        vec![adapter.clone()],
        RuntimeServicesOptions::default(),
    );

    let root_ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();
    let lib_ws = services
        .runtime
        .register_workspace(lib_dir.clone())
        .await
        .unwrap();
    let app_thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: app_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("git-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(app_thread.id, turn_id, "edit packages/app".into())
        .await
        .unwrap();
    let started_id = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_id, turn_id);

    // Sibling workspace `packages/lib` and repo root must both see `write_lease_busy: true` and reject Git writes.
    assert!(
        services
            .git
            .is_write_lease_busy(ExecutionRoot::main(lib_ws.id))
            .await
            .unwrap()
    );
    assert!(
        services
            .git
            .is_write_lease_busy(ExecutionRoot::main(root_ws.id))
            .await
            .unwrap()
    );
    assert!(
        services
            .git
            .status(ExecutionRoot::main(lib_ws.id))
            .await
            .unwrap()
            .summary
            .write_lease_busy
    );
    assert!(matches!(
        services
            .git
            .stage_files(ExecutionRoot::main(lib_ws.id), vec!["lib.txt".into()])
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));
    assert!(matches!(
        services
            .git
            .switch_branch(ExecutionRoot::main(root_ws.id), "main".into())
            .await,
        Err(RuntimeError::Git(
            pamu_agent_runtime::GitError::WriteLeaseBusy
        ))
    ));

    // Releasing the sibling Agent turn unblocks Git writes on `packages/lib`.
    adapter.release(turn_id).await;
    let terminal = tokio::time::timeout(
        Duration::from_secs(10),
        common::wait_turn_terminal(&services.runtime, app_thread.id, turn_id),
    )
    .await
    .unwrap();
    assert_eq!(terminal, pamu_agent_runtime::model::TurnStatus::Completed);
    assert!(
        !services
            .git
            .is_write_lease_busy(ExecutionRoot::main(lib_ws.id))
            .await
            .unwrap()
    );

    let staged = services
        .git
        .stage_files(ExecutionRoot::main(lib_ws.id), vec!["lib.txt".into()])
        .await
        .unwrap();
    assert_eq!(staged.staged.len(), 1);
}
