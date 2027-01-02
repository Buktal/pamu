//! Git remote delivery four-class boundary and anomaly black-box integration acceptance suite.
//! Exercises `RuntimeServices`, `AgentRuntime`, `GitService`, `PullRequestService`,
//! `ManagedWorktreeService`, `GitHubCliProvider`, and `GhCliRunner` exclusively through
//! public interfaces using real local bare Git remote repositories and real stub `gh` CLI
//! executables (zero test-only production hooks).
//!
//! Coverage matrix (Normal / Interrupted / At-Limit / Over-Limit):
//! 1. End-to-end delivery loop: Agent turn modifies file -> Git diff -> stage -> commit ->
//!    `preview_git_push` -> `push_git_branch` (first-time `--set-upstream`) ->
//!    `prepare_pull_request` (inherits `pamu-merge-base`) -> `create_pull_request` (auto-links
//!    thread) -> `get_branch_pull_request` (review decision + deduplicated/sorted CI checks) ->
//!    `list_pull_request_linked_threads` returning multiple threads & excluding deleted threads.
//! 2. Failure & continuation matrix: bare remote race triggering `non_fast_forward` + rebase &
//!    retry success; `auth_failed` / `permission_denied` / `remote_rejected` classification with
//!    zero URL-credential leakage; missing remote & `detached_head` rejection; default-branch
//!    confirmation gate; existing open PR returning `opened_existing`; push succeeded + PR create
//!    permission denied -> retry continuation without re-pushing; non-GitHub remote honest
//!    downgrade with compare URL.
//! 3. Interrupted push: slow `pre-push` hook cancellation via `cancel_git_push` (reclaiming child
//!    process tree & clearing `active_git_deliveries`) and push timeout reclamation.
//! 4. Outgoing commit preview ceiling: 50 / 51 commits (`commits_truncated == false` at 50,
//!    `true` at 51 with `commits.len() == 50` and `ahead_count == 51`).
//! 5. Push output ceiling: 2 MiB / 2 MiB + 1 B truncation while preserving failure classification
//!    and credential redaction on overflow.
//! 6. `gh` CLI concurrency cap (4) and timeout process-tree reclamation via real stub `gh` binary.
//! 7. PR memory cache 128 / 129 LRU eviction and exponential failure backoff (60s -> 120s -> 240s)
//!    with `force_refresh` bypass.
//! 8. Uncapped per-thread PR links: 20 concurrent PRs link cleanly without 16-item cap rejection
//!    or eviction of `closed`/`merged` links.
//! 9. Two parallel managed worktrees pushing distinct branches concurrently without blocking each
//!    other.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]

use crate::common::{self, ProviderCapabilitiesTestExt, run_git};

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use common::wait_turn_terminal;
use pamu_agent_runtime::{
    CommandFailureCode, ExecutionRoot, GH_CLI_MAX_CONCURRENCY, GIT_PUSH_MAX_OUTPUT_BYTES,
    GIT_PUSH_PREVIEW_MAX_COMMITS, GITLAB_MAX_CHILD_PIPELINES, GITLAB_PIPELINE_FETCH_CONCURRENCY,
    GitError, GitHubCliProvider, GitLabCliProvider, GitPushBounds, PR_CACHE_MAX_ENTRIES,
    PR_CACHE_TTL_MS, PullRequestError, PullRequestProvider, PullRequestProviderRegistry,
    PullRequestService, RuntimeError, RuntimeServicesOptions, StaticManagedWorktreeRoots,
    git::{GitCommitRequest, GitDiffScope, classify_git_push_failure},
    model::CreateThread,
    pull_requests::{
        BranchPullRequestStatusRequest, CheckoutPullRequestThreadOptions,
        CheckoutPullRequestWorktreeRequest, CreateProviderPullRequestParams,
        CreatePullRequestOutcome, CreatePullRequestRequest, GhBinaryPolicy, GhCliRunner,
        GitDeliveryKind, GitPushBranchRequest, GitPushFailureKind, GitPushPreviewRequest,
        GlabBinaryPolicy, GlabCliRunner, PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES,
        PR_FAILURE_BACKOFF_BASE_MS, PreparePullRequestRequest, ProviderAuthProbe,
        PullRequestBranchRef, PullRequestCheck, PullRequestCheckGroup, PullRequestCheckLogRequest,
        PullRequestCheckLogUnavailableReason, PullRequestCheckStatus, PullRequestChecksState,
        PullRequestForgeKind, PullRequestLinkSource, PullRequestLinkedThreadsRequest,
        PullRequestMergeability, PullRequestProviderFuture, PullRequestReviewDecision,
        PullRequestReviewThreadsRequest, PullRequestReviewerState, PullRequestSnapshot,
        PullRequestState, PullRequestUnavailableReason,
    },
    worktrees::ThreadWorktreeStrategy,
};
use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, SessionContext, TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Converts a filesystem path to forward slashes so Git hooks (`#!/bin/sh`) handle Windows paths cleanly.
fn posix_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Initializes a real bare remote repository and a working clone with one pushed commit on `main`.
/// Configures `origin` fetch URL to `display_fetch_url` (e.g. GitHub/GitLab URL) while routing
/// `origin` push URL to the real local bare repository so `git push` performs genuine Git transfers.
fn init_repo_with_bare_remote(root: &Path, display_fetch_url: Option<&str>) -> (PathBuf, PathBuf) {
    common::clone_template_repo_with_bare_remote(root, display_fetch_url)
}

/// Writes an executable hook script inside `hook_path` (`#!/bin/sh`, executable on Unix).
fn write_git_hook(hook_path: &Path, body: &str) {
    if let Some(parent) = hook_path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(hook_path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(hook_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(hook_path, perms).unwrap();
    }
}

/// Minimal provider adapter that modifies a designated workspace file during a live turn.
struct WritingAgentAdapter {
    target_rel_path: String,
    target_content: String,
}

impl WritingAgentAdapter {
    /// Creates an adapter whose turns write `content` to `rel_path` inside the session workspace.
    fn new(rel_path: impl Into<String>, content: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            target_rel_path: rel_path.into(),
            target_content: content.into(),
        })
    }
}

impl ProviderAdapter for WritingAgentAdapter {
    /// Returns static metadata for the git-delivery writing fixture provider.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "delivery-agent-fixture",
            name: "Delivery Agent Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
            }),
        }
    }

    /// Reports the fixture provider as authenticated and available.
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

    /// Handles `Start` by writing the configured workspace file and completing the turn.
    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let workspace = context.workspace;
        let rel_path = self.target_rel_path.clone();
        let content = self.target_content.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let dest = workspace.join(&rel_path);
                            if let Some(parent) = dest.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            fs::write(&dest, &content).expect("agent fixture write file");
                            let _ = evt_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("Updated {rel_path}"),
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

/// File-backed stub `gh` executable fixture allowing stateful CLI behavior without network I/O.
struct StubGhCli {
    binary_path: PathBuf,
    state_dir: PathBuf,
}

impl StubGhCli {
    /// Installs a cross-platform stub `gh` executable in `root/gh-stub/` reading JSON fixtures from disk.
    fn install(root: &Path) -> Self {
        let state_dir = root.join("gh-stub");
        fs::create_dir_all(&state_dir).unwrap();

        let auth_json = r#"{
  "hosts": {
    "github.com": [
      {
        "state": "success",
        "active": true,
        "host": "github.com",
        "login": "buktal"
      }
    ]
  }
}"#;
        fs::write(state_dir.join("auth.json"), auth_json).unwrap();
        fs::write(state_dir.join("pr_list.json"), "[]").unwrap();
        fs::write(state_dir.join("pr_view.json"), "{}").unwrap();
        fs::write(
            state_dir.join("create_url.txt"),
            "https://github.com/Buktal/pamu/pull/42\n",
        )
        .unwrap();

        let binary_path = write_stateful_gh_stub(&state_dir);
        Self {
            binary_path,
            state_dir,
        }
    }

    /// Sets the JSON payload copied into `pr_list.json` once `gh pr create` succeeds.
    fn set_pr_list_after_create_json(&self, json: &str) {
        fs::write(self.state_dir.join("pr_list_after_create.json"), json).unwrap();
    }

    /// Sets the JSON payload returned by `gh pr view`.
    fn set_pr_view_json(&self, json: &str) {
        fs::write(self.state_dir.join("pr_view.json"), json).unwrap();
    }

    /// Configures `gh pr create` to fail with `stderr_message` (or clears the error when `None`).
    fn set_create_error(&self, stderr_message: Option<&str>) {
        let err_path = self.state_dir.join("create_error.txt");
        match stderr_message {
            Some(msg) => fs::write(err_path, msg).unwrap(),
            None => {
                let _ = fs::remove_file(err_path);
            }
        }
    }

    /// Returns how many times `gh pr create` was successfully executed by the stub binary.
    fn create_invocations(&self) -> usize {
        fs::read_to_string(self.state_dir.join("create_calls.log"))
            .map(|text| text.lines().filter(|line| !line.trim().is_empty()).count())
            .unwrap_or(0)
    }

    /// Builds a real `GitHubCliProvider` backed by this stub `gh` executable.
    fn provider(&self) -> Arc<dyn PullRequestProvider> {
        Arc::new(GitHubCliProvider::from_runner(Arc::new(GhCliRunner::new(
            GhBinaryPolicy::Custom(self.binary_path.clone()),
        ))))
    }
}

/// Writes the platform-appropriate stateful stub `gh` script (`gh.cmd` on Windows, `gh` on Unix).
fn write_stateful_gh_stub(state_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let bin = state_dir.join("gh.cmd");
        let dir = state_dir.to_string_lossy();
        let script = format!(
            "@echo off\r\n\
set \"STUB_DIR={dir}\"\r\n\
if \"%~1\"==\"--version\" goto :do_version\r\n\
if \"%~1\"==\"auth\" goto :do_auth\r\n\
if \"%~1\"==\"pr\" if \"%~2\"==\"list\" goto :do_pr_list\r\n\
if \"%~1\"==\"pr\" if \"%~2\"==\"view\" goto :do_pr_view\r\n\
if \"%~1\"==\"pr\" if \"%~2\"==\"create\" goto :do_pr_create\r\n\
echo unexpected gh args: %* 1>&2\r\n\
exit /b 1\r\n\
:do_version\r\n\
echo gh version 2.67.0 ^(2026-12-01^)\r\n\
exit /b 0\r\n\
:do_auth\r\n\
type \"%STUB_DIR%\\auth.json\"\r\n\
exit /b 0\r\n\
:do_pr_list\r\n\
type \"%STUB_DIR%\\pr_list.json\"\r\n\
exit /b 0\r\n\
:do_pr_view\r\n\
type \"%STUB_DIR%\\pr_view.json\"\r\n\
exit /b 0\r\n\
:do_pr_create\r\n\
if exist \"%STUB_DIR%\\create_error.txt\" goto :do_pr_create_err\r\n\
echo created>>\"%STUB_DIR%\\create_calls.log\"\r\n\
if exist \"%STUB_DIR%\\pr_list_after_create.json\" copy /Y \"%STUB_DIR%\\pr_list_after_create.json\" \"%STUB_DIR%\\pr_list.json\" >NUL\r\n\
type \"%STUB_DIR%\\create_url.txt\"\r\n\
exit /b 0\r\n\
:do_pr_create_err\r\n\
type \"%STUB_DIR%\\create_error.txt\" 1>&2\r\n\
exit /b 1\r\n"
        );
        fs::write(&bin, script).unwrap();
        bin
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = state_dir.join("gh");
        let dir = state_dir.to_string_lossy();
        let script = format!(
            "#!/bin/sh\n\
STUB_DIR=\"{dir}\"\n\
if [ \"$1\" = \"--version\" ]; then\n\
  echo \"gh version 2.67.0 (2026-12-01)\"\n\
  exit 0\n\
fi\n\
if [ \"$1\" = \"auth\" ]; then\n\
  cat \"$STUB_DIR/auth.json\"\n\
  exit 0\n\
fi\n\
if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"list\" ]; then\n\
  cat \"$STUB_DIR/pr_list.json\"\n\
  exit 0\n\
fi\n\
if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then\n\
  cat \"$STUB_DIR/pr_view.json\"\n\
  exit 0\n\
fi\n\
if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"create\" ]; then\n\
  if [ -f \"$STUB_DIR/create_error.txt\" ]; then\n\
    cat \"$STUB_DIR/create_error.txt\" >&2\n\
    exit 1\n\
  fi\n\
  echo created >> \"$STUB_DIR/create_calls.log\"\n\
  if [ -f \"$STUB_DIR/pr_list_after_create.json\" ]; then\n\
    cp \"$STUB_DIR/pr_list_after_create.json\" \"$STUB_DIR/pr_list.json\"\n\
  fi\n\
  cat \"$STUB_DIR/create_url.txt\"\n\
  exit 0\n\
fi\n\
echo \"unexpected gh args: $*\" >&2\n\
exit 1\n"
        );
        fs::write(&bin, script).unwrap();
        let mut perms = fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&bin, perms).unwrap();
        bin
    }
}

/// Writes a cross-platform stub `gh` executable measuring simultaneous active concurrency and hang timeouts.
fn write_gh_concurrency_stub(state_dir: &Path) -> PathBuf {
    fs::create_dir_all(state_dir.join("active")).unwrap();
    #[cfg(windows)]
    {
        let bin = state_dir.join("gh-conc.cmd");
        let dir = state_dir.to_string_lossy();
        let script = format!(
            "@echo off\r\n\
setlocal enabledelayedexpansion\r\n\
set \"STUB_DIR={dir}\"\r\n\
if \"%~1\"==\"hang\" (\r\n\
  ping -n 20 127.0.0.1 >NUL\r\n\
  exit /b 0\r\n\
)\r\n\
set \"MARKER=%STUB_DIR%\\active\\%~2.lock\"\r\n\
echo active>\"!MARKER!\"\r\n\
set /a COUNT=0\r\n\
for %%F in (\"%STUB_DIR%\\active\\*.lock\") do set /a COUNT+=1\r\n\
echo !COUNT!>>\"%STUB_DIR%\\counts-%~2.log\"\r\n\
ping -n 2 127.0.0.1 >NUL\r\n\
del /Q \"!MARKER!\" 2>NUL\r\n\
echo ok-%~2\r\n\
exit /b 0\r\n"
        );
        fs::write(&bin, script).unwrap();
        bin
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = state_dir.join("gh-conc");
        let dir = state_dir.to_string_lossy();
        let script = format!(
            "#!/bin/sh\n\
STUB_DIR=\"{dir}\"\n\
if [ \"$1\" = \"hang\" ]; then\n\
  sleep 20\n\
  exit 0\n\
fi\n\
MARKER=\"$STUB_DIR/active/$2.lock\"\n\
echo active > \"$MARKER\"\n\
COUNT=$(ls -1 \"$STUB_DIR/active\"/*.lock 2>/dev/null | wc -l | tr -d ' ')\n\
echo \"$COUNT\" > \"$STUB_DIR/counts-$2.log\"\n\
sleep 0.25\n\
rm -f \"$MARKER\"\n\
echo \"ok-$2\"\n\
exit 0\n"
        );
        fs::write(&bin, script).unwrap();
        let mut perms = fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&bin, perms).unwrap();
        bin
    }
}

/// Builds a rich `gh pr view` JSON document containing reviewers and duplicated CI check reruns.
fn rich_pr_view_json(number: u64, head_branch: &str, base_branch: &str) -> String {
    format!(
        r#"{{
  "number": {number},
  "url": "https://github.com/Buktal/pamu/pull/{number}",
  "title": "feat: deliver {head_branch}",
  "state": "OPEN",
  "isDraft": false,
  "baseRefName": "{base_branch}",
  "headRefName": "{head_branch}",
  "headRepositoryOwner": {{ "login": "Buktal" }},
  "isCrossRepository": false,
  "author": {{ "login": "buktal" }},
  "reviewDecision": "CHANGES_REQUESTED",
  "latestReviews": [
    {{ "author": {{ "login": "alice", "name": "Alice" }}, "state": "APPROVED", "submittedAt": "2026-12-03T10:00:00Z" }},
    {{ "author": {{ "login": "bob", "name": "Bob" }}, "state": "CHANGES_REQUESTED", "submittedAt": "2026-12-03T10:05:00Z" }}
  ],
  "statusCheckRollup": [
    {{
      "name": "unit-tests",
      "workflowName": "CI",
      "status": "COMPLETED",
      "conclusion": "FAILURE",
      "startedAt": "2026-12-03T09:50:00Z",
      "completedAt": "2026-12-03T09:51:00Z",
      "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/1"
    }},
    {{
      "name": "unit-tests",
      "workflowName": "CI",
      "status": "COMPLETED",
      "conclusion": "SUCCESS",
      "startedAt": "2026-12-03T09:55:00Z",
      "completedAt": "2026-12-03T09:56:00Z",
      "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/2"
    }},
    {{
      "name": "clippy",
      "workflowName": "CI",
      "status": "COMPLETED",
      "conclusion": "FAILURE",
      "isRequired": true,
      "startedAt": "2026-12-03T09:55:00Z",
      "completedAt": "2026-12-03T09:57:00Z",
      "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/3"
    }},
    {{
      "name": "build-windows",
      "workflowName": "Release",
      "status": "IN_PROGRESS",
      "startedAt": "2026-12-03T09:58:00Z",
      "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/4"
    }}
  ],
  "mergeable": "MERGEABLE",
  "mergeStateStatus": "BLOCKED",
  "additions": 18,
  "deletions": 2,
  "changedFiles": 1,
  "updatedAt": "2026-12-03T10:10:00Z"
}}"#
    )
}

/// Builds a `gh pr list` JSON array referencing one PR entry.
fn pr_list_json(number: u64, head_branch: &str, base_branch: &str) -> String {
    format!(
        r#"[{{
  "number": {number},
  "url": "https://github.com/Buktal/pamu/pull/{number}",
  "title": "feat: deliver {head_branch}",
  "state": "OPEN",
  "isDraft": false,
  "baseRefName": "{base_branch}",
  "headRefName": "{head_branch}",
  "headRepositoryOwner": {{ "login": "Buktal" }},
  "isCrossRepository": false,
  "author": {{ "login": "buktal" }},
  "updatedAt": "2026-12-03T10:10:00Z"
}}]"#
    )
}

/// Programmable in-memory `PullRequestProvider` for deterministic 128/129 cache and 16/17 link cap tests.
struct ScriptedPrProvider {
    by_branch: StdMutex<HashMap<String, PullRequestSnapshot>>,
    fail_branch: StdMutex<Option<(String, &'static str)>>,
    find_branch_calls: AtomicUsize,
    create_calls: AtomicUsize,
    next_pr_number: AtomicUsize,
}

impl ScriptedPrProvider {
    /// Creates an empty scripted provider with monotonically increasing PR numbers starting at `start_pr`.
    fn new(start_pr: usize) -> Arc<Self> {
        Arc::new(Self {
            by_branch: StdMutex::new(HashMap::new()),
            fail_branch: StdMutex::new(None),
            find_branch_calls: AtomicUsize::new(0),
            create_calls: AtomicUsize::new(0),
            next_pr_number: AtomicUsize::new(start_pr),
        })
    }

    /// Inserts or replaces a PR snapshot for `branch`.
    fn set_branch_pr(&self, branch: &str, snapshot: PullRequestSnapshot) {
        self.by_branch
            .lock()
            .unwrap()
            .insert(branch.to_string(), snapshot);
    }

    /// Configures a deterministic failure for `branch` (or clears failure when `None`).
    fn set_fail_branch(&self, target: Option<(&str, &'static str)>) {
        *self.fail_branch.lock().unwrap() = target.map(|(b, err)| (b.to_string(), err));
    }
}

impl PullRequestProvider for ScriptedPrProvider {
    /// Reports an authenticated GitHub account for `github.com`.
    fn probe_auth<'a>(
        &'a self,
        _host: &'a str,
    ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>> {
        Box::pin(async {
            Ok(ProviderAuthProbe {
                installed: true,
                version: Some("2.67.0".into()),
                authenticated: true,
                account: Some("buktal".into()),
                claimed_hosts: vec!["github.com".into()],
            })
        })
    }

    /// Returns an existing open PR for `branch.head_branch` if registered in `by_branch`.
    fn find_open_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        let found = self
            .by_branch
            .lock()
            .unwrap()
            .get(branch.head_branch)
            .filter(|pr| pr.state.is_open())
            .cloned();
        Box::pin(async move { Ok(found) })
    }

    /// Counts lookups, injects scripted failures when configured, or returns the branch's PR snapshot.
    fn find_branch_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        self.find_branch_calls.fetch_add(1, Ordering::SeqCst);
        let failure = self
            .fail_branch
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(b, _)| b == branch.head_branch)
            .map(|(_, err)| *err);
        let found = self
            .by_branch
            .lock()
            .unwrap()
            .get(branch.head_branch)
            .cloned();
        Box::pin(async move {
            if let Some(kind) = failure {
                return Err(match kind {
                    "timeout" => RuntimeError::PullRequest(PullRequestError::Timeout(
                        "simulated gh timeout".into(),
                    )),
                    "permission" => RuntimeError::PullRequest(PullRequestError::PermissionDenied),
                    _ => RuntimeError::PullRequest(PullRequestError::CommandFailed(
                        "simulated gh error".into(),
                    )),
                });
            }
            Ok(found)
        })
    }

    /// Looks up a PR snapshot by number across `by_branch`.
    fn view_pull_request<'a>(
        &'a self,
        _host: &'a str,
        _repository_key: &'a str,
        pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        let found = self
            .by_branch
            .lock()
            .unwrap()
            .values()
            .find(|pr| pr.number == pr_number)
            .cloned();
        Box::pin(async move {
            found.ok_or_else(|| {
                RuntimeError::PullRequest(PullRequestError::CommandFailed("not found".into()))
            })
        })
    }

    /// Records a creation call and stores a newly minted open/draft PR snapshot for `params.head_branch`.
    fn create_pull_request<'a>(
        &'a self,
        params: CreateProviderPullRequestParams,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
        self.create_calls.fetch_add(1, Ordering::SeqCst);
        let number = self.next_pr_number.fetch_add(1, Ordering::SeqCst) as u64;
        let snapshot = make_snapshot(
            number,
            &params.head_branch,
            &params.base_branch,
            if params.draft {
                PullRequestState::Draft
            } else {
                PullRequestState::Open
            },
        );
        self.by_branch
            .lock()
            .unwrap()
            .insert(params.head_branch, snapshot.clone());
        Box::pin(async move { Ok(snapshot) })
    }
}

/// Builds a deterministic `PullRequestSnapshot` for scripted boundary tests.
fn make_snapshot(
    number: u64,
    head_branch: &str,
    base_branch: &str,
    state: PullRequestState,
) -> PullRequestSnapshot {
    PullRequestSnapshot {
        forge_kind: PullRequestForgeKind::GitHub,
        host: "github.com".into(),
        repository_key: "Buktal/pamu".into(),
        number,
        url: format!("https://github.com/Buktal/pamu/pull/{number}"),
        title: format!("PR #{number} ({head_branch})"),
        state,
        is_draft: state == PullRequestState::Draft,
        head_branch: head_branch.into(),
        head_owner: None,
        is_cross_repository: Some(false),
        base_branch: base_branch.into(),
        author_login: Some("buktal".into()),
        review_decision: PullRequestReviewDecision::Approved,
        reviewers: Vec::new(),
        checks_state: PullRequestChecksState::Passing,
        checks: vec![PullRequestCheck {
            name: "ci".into(),
            workflow_name: Some("CI".into()),
            status: PullRequestCheckStatus::Success,
            group: PullRequestCheckGroup::Completed,
            description: None,
            details_url: None,
            is_required: true,
            started_at: None,
            completed_at: None,
        }],
        mergeability: PullRequestMergeability::Mergeable,
        merge_state_status: Some("CLEAN".into()),
        additions: 5,
        deletions: 1,
        changed_files: 1,
        updated_at: "2026-12-03T10:00:00Z".into(),
        fetched_at: 1_700_000_000_000,
    }
}

/// 1. End-to-end delivery loop: Agent turn modifies file -> Git diff -> stage -> commit ->
///    `preview_git_push` -> `push_git_branch` (first-time `--set-upstream`) ->
///    `prepare_pull_request` (inherits `pamu-merge-base`) -> `create_pull_request` (auto-links
///    thread) -> `get_branch_pull_request` (review decision + deduped/sorted CI checks) ->
///    `list_pull_request_linked_threads` returning multiple threads.
#[tokio::test]
async fn e2e_agent_to_pr_delivery_and_linked_threads() {
    let dir = tempfile::tempdir().unwrap();
    let (bare, work) =
        init_repo_with_bare_remote(dir.path(), Some("https://github.com/Buktal/pamu.git"));

    // Create a release base branch on remote and a feature branch inheriting `pamu-merge-base`.
    run_git(&work, &["checkout", "-b", "release/v2"]);
    run_git(&work, &["push", "--set-upstream", "origin", "release/v2"]);
    run_git(&work, &["checkout", "-b", "feat/e2e-delivery"]);
    run_git(
        &work,
        &[
            "config",
            "branch.feat/e2e-delivery.pamu-merge-base",
            "origin/release/v2",
        ],
    );

    let stub_gh = StubGhCli::install(dir.path());
    stub_gh.set_pr_list_after_create_json(&pr_list_json(42, "feat/e2e-delivery", "release/v2"));
    stub_gh.set_pr_view_json(&rich_pr_view_json(42, "feat/e2e-delivery", "release/v2"));

    let adapter =
        WritingAgentAdapter::new("src/delivered.rs", "pub fn delivered() -> bool { true }\n");
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .services_options(RuntimeServicesOptions::default())
    .pull_request_provider(stub_gh.provider())
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();
    let thread_a = services
        .runtime
        .create_thread(CreateThread {
            workspace: work.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("delivery-agent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    services
        .runtime
        .rename_thread(thread_a.id, "Delivery Author Thread".into())
        .await
        .unwrap();

    let thread_b = services
        .runtime
        .create_thread(CreateThread {
            workspace: work.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("delivery-agent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    services
        .runtime
        .rename_thread(thread_b.id, "Review Observer Thread".into())
        .await
        .unwrap();

    // 1. Agent modifies workspace via a real turn.
    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(thread_a.id, turn_id, "Add src/delivered.rs".into())
        .await
        .unwrap();
    assert_eq!(
        wait_turn_terminal(&services.runtime, thread_a.id, turn_id).await,
        TurnStatus::Completed
    );

    // 2. Git diff -> stage -> commit.
    let target = ExecutionRoot::main(ws.id);
    let diff = services
        .git
        .diff(
            target.clone(),
            "src/delivered.rs".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(diff.patch.contains("pub fn delivered() -> bool { true }"));

    let staged = services
        .git
        .stage_files(target.clone(), vec!["src/delivered.rs".into()])
        .await
        .unwrap();
    assert_eq!(staged.staged.len(), 1);

    let commit = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "feat: implement delivered helper".into(),
            include_unstaged: false,
            paths: None,
            amend: false,
        })
        .await
        .unwrap();
    let local_head = run_git(&work, &["rev-parse", "HEAD"]);
    assert_eq!(commit.commit_oid, local_head);

    // 3. Preview push & execute first-time push (`--set-upstream`) to real bare remote.
    let preview = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: ws.id,
            worktree_path: None,
            remote_override: None,
        })
        .await
        .unwrap();
    assert!(preview.available);
    assert_eq!(preview.local_branch.as_deref(), Some("feat/e2e-delivery"));
    assert_eq!(preview.remote_name.as_deref(), Some("origin"));
    assert!(preview.set_upstream);
    assert!(!preview.is_default_branch);
    assert_eq!(preview.ahead_count, 1);
    assert_eq!(preview.commits.len(), 1);
    assert!(!preview.commits_truncated);

    let pushed = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: Some("op-e2e-push".into()),
            expected_branch: "feat/e2e-delivery".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(pushed.ok, "push failed: {:?}", pushed.message);
    assert_eq!(
        pushed.upstream_branch.as_deref(),
        Some("origin/feat/e2e-delivery")
    );
    assert_eq!(
        run_git(&bare, &["rev-parse", "refs/heads/feat/e2e-delivery"]),
        local_head
    );

    // 4. `prepare_pull_request` inherits `pamu-merge-base` (`release/v2`).
    let prepared = services
        .pull_requests
        .prepare_pull_request(PreparePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: Some(thread_a.id),
            target_remote: None,
        })
        .await
        .unwrap();
    assert!(prepared.ready);
    assert!(prepared.branch_pushed);
    assert_eq!(prepared.default_base_branch.as_deref(), Some("release/v2"));
    assert_eq!(prepared.gh_account.as_deref(), Some("buktal"));
    assert!(prepared.existing_pull_request.is_none());

    // 5. `create_pull_request` via real stub `gh` CLI auto-links `thread_a`.
    let created = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: Some(thread_a.id),
            target_remote: None,
            base_branch: "release/v2".into(),
            title: "feat: implement delivered helper".into(),
            body: "End-to-end delivery body".into(),
            draft: false,
        })
        .await
        .unwrap();
    assert_eq!(created.outcome, CreatePullRequestOutcome::Created);
    assert_eq!(created.pull_request.number, 42);
    assert_eq!(stub_gh.create_invocations(), 1);

    // 6. `get_branch_pull_request` returns review decision, reviewers, deduplicated/sorted CI checks,
    //    and auto-links `thread_b`.
    let status = services
        .pull_requests
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: Some(thread_b.id),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(status.available);
    let pr = status.pull_request.expect("branch PR snapshot");
    assert_eq!(pr.number, 42);
    assert_eq!(
        pr.review_decision,
        PullRequestReviewDecision::ChangesRequested
    );
    assert_eq!(pr.reviewers.len(), 2);
    assert_eq!(pr.reviewers[0].login, "alice");
    assert_eq!(pr.reviewers[0].state, PullRequestReviewerState::Approved);
    assert_eq!(pr.reviewers[1].login, "bob");
    assert_eq!(
        pr.reviewers[1].state,
        PullRequestReviewerState::ChangesRequested
    );
    // Rerun of `CI / unit-tests` (FAILURE -> SUCCESS) deduplicates to 3 checks total,
    // sorted attention (`clippy`) -> running (`build-windows`) -> completed (`unit-tests`).
    assert_eq!(pr.checks_state, PullRequestChecksState::Failing);
    assert_eq!(pr.checks.len(), 3);
    assert_eq!(pr.checks[0].name, "clippy");
    assert_eq!(pr.checks[0].group, PullRequestCheckGroup::Attention);
    assert_eq!(pr.checks[1].name, "build-windows");
    assert_eq!(pr.checks[1].group, PullRequestCheckGroup::Running);
    assert_eq!(pr.checks[2].name, "unit-tests");
    assert_eq!(pr.checks[2].group, PullRequestCheckGroup::Completed);
    assert_eq!(pr.checks[2].status, PullRequestCheckStatus::Success);

    // 7. Reverse lookup returns both threads with accurate provenance, and excludes deleted threads.
    let linked = services
        .pull_requests
        .list_pull_request_linked_threads(PullRequestLinkedThreadsRequest {
            workspace_id: Some(ws.id),
            host: "github.com".into(),
            repository_key: "Buktal/pamu".into(),
            pr_number: 42,
        })
        .await
        .unwrap();
    assert_eq!(linked.len(), 2);
    let a_link = linked.iter().find(|t| t.thread_id == thread_a.id).unwrap();
    let b_link = linked.iter().find(|t| t.thread_id == thread_b.id).unwrap();
    assert_eq!(a_link.source, PullRequestLinkSource::Created);
    assert_eq!(b_link.source, PullRequestLinkSource::Discovered);

    services.runtime.delete_thread(thread_b.id).await.unwrap();
    let remaining = services
        .pull_requests
        .list_pull_request_linked_threads(PullRequestLinkedThreadsRequest {
            workspace_id: Some(ws.id),
            host: "github.com".into(),
            repository_key: "Buktal/pamu".into(),
            pr_number: 42,
        })
        .await
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].thread_id, thread_a.id);
}

/// 2. Failure & continuation matrix: bare remote race (`non_fast_forward` + rebase retry),
///    `auth_failed` / `permission_denied` / `remote_rejected` classification with zero credential
///    leakage, missing remote & `detached_head`, default-branch confirmation gate, existing open PR
///    (`opened_existing`), push-succeeded + PR permission-denied continuation without re-pushing,
///    and non-GitHub remote honest downgrade with compare URL.
#[tokio::test]
async fn failure_classification_redaction_and_continuation_matrix() {
    let dir = tempfile::tempdir().unwrap();
    let (bare, work) =
        init_repo_with_bare_remote(dir.path(), Some("https://github.com/Buktal/pamu.git"));

    let stub_gh = StubGhCli::install(dir.path());
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .services_options(RuntimeServicesOptions::default())
    .pull_request_provider(stub_gh.provider())
    .build_services()
    .unwrap();

    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // 2a. Default branch push without `confirm_default_branch` is rejected cleanly.
    fs::write(work.join("main-note.txt"), "main change\n").unwrap();
    run_git(&work, &["add", "main-note.txt"]);
    run_git(&work, &["commit", "-m", "chore: main commit"]);
    let default_err = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "main".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .expect_err("default branch push must require explicit confirmation");
    assert!(matches!(
        default_err,
        RuntimeError::Git(GitError::PushDefaultBranchConfirmationRequired)
    ));
    assert_eq!(
        default_err.code(),
        CommandFailureCode::GitPushDefaultBranchConfirmationRequired
    );
    // Reset main back cleanly and switch to feature branch for race tests.
    run_git(&work, &["reset", "--hard", "origin/main"]);
    run_git(&work, &["checkout", "-b", "feat/race-matrix"]);
    fs::write(work.join("base.txt"), "v1\n").unwrap();
    run_git(&work, &["add", "base.txt"]);
    run_git(&work, &["commit", "-m", "feat: base commit"]);
    let initial_push = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/race-matrix".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(initial_push.ok);

    // 2b. Bare remote race: a second clone pushes first -> primary gets `non_fast_forward`,
    //     rebases onto `origin/feat/race-matrix`, and retries successfully.
    let peer = dir.path().join("peer");
    run_git(
        dir.path(),
        &["clone", &posix_path(&bare), &posix_path(&peer)],
    );
    run_git(&peer, &["config", "user.name", "Peer Dev"]);
    run_git(&peer, &["config", "user.email", "peer@pamu.local"]);
    run_git(&peer, &["checkout", "feat/race-matrix"]);
    fs::write(peer.join("peer.txt"), "peer work\n").unwrap();
    run_git(&peer, &["add", "peer.txt"]);
    run_git(&peer, &["commit", "-m", "feat: competing remote commit"]);
    run_git(&peer, &["push", "origin", "feat/race-matrix"]);

    fs::write(work.join("local.txt"), "local work\n").unwrap();
    run_git(&work, &["add", "local.txt"]);
    run_git(&work, &["commit", "-m", "feat: local divergent commit"]);

    let nff = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/race-matrix".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(!nff.ok);
    assert_eq!(nff.failure_kind, Some(GitPushFailureKind::NonFastForward));

    // Fetch + rebase from bare remote, then retry push.
    run_git(
        &work,
        &[
            "fetch",
            &posix_path(&bare),
            "feat/race-matrix:refs/remotes/origin/feat/race-matrix",
        ],
    );
    run_git(&work, &["rebase", "refs/remotes/origin/feat/race-matrix"]);
    let retried = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/race-matrix".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(
        retried.ok,
        "rebase retry push failed: {:?}",
        retried.message
    );

    // 2c. Push succeeded + PR create permission denied -> retry continuation WITHOUT re-pushing,
    //     then second `create_pull_request` returns `opened_existing`.
    stub_gh.set_pr_list_after_create_json(&pr_list_json(55, "feat/race-matrix", "main"));
    stub_gh.set_pr_view_json(&rich_pr_view_json(55, "feat/race-matrix", "main"));
    stub_gh.set_create_error(Some(
        "HTTP 403: Resource not accessible by integration (https://ghp_secret999@github.com/Buktal/pamu)",
    ));

    let perm_err = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "feat: race matrix PR".into(),
            body: String::new(),
            draft: false,
        })
        .await
        .expect_err("HTTP 403 must map to PermissionDenied");
    assert!(
        matches!(
            perm_err,
            RuntimeError::PullRequest(PullRequestError::PermissionDenied)
        ),
        "expected PermissionDenied, got: {perm_err:?}"
    );
    assert!(!perm_err.to_string().contains("ghp_secret999"));

    // Clear permission error and retry PR creation directly without re-pushing.
    stub_gh.set_create_error(None);
    let created_after_retry = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "feat: race matrix PR".into(),
            body: String::new(),
            draft: false,
        })
        .await
        .unwrap();
    assert_eq!(
        created_after_retry.outcome,
        CreatePullRequestOutcome::Created
    );
    assert_eq!(created_after_retry.pull_request.number, 55);
    assert_eq!(stub_gh.create_invocations(), 1);

    // Subsequent `create_pull_request` detects the open PR and returns `OpenedExisting` without creating a duplicate.
    let reused = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "Duplicate attempt".into(),
            body: String::new(),
            draft: false,
        })
        .await
        .unwrap();
    assert_eq!(reused.outcome, CreatePullRequestOutcome::OpenedExisting);
    assert_eq!(reused.pull_request.number, 55);
    assert_eq!(stub_gh.create_invocations(), 1);

    // 2d. Server `pre-receive` rejection -> `RemoteRejected` + credential redaction in preview & stderr classifier.
    write_git_hook(
        &bare.join("hooks").join("pre-receive"),
        "#!/bin/sh\necho \"protected branch rule on https://alice:topSecretToken42@github.com/Buktal/pamu.git\" >&2\nexit 1\n",
    );
    fs::write(work.join("blocked.txt"), "blocked\n").unwrap();
    run_git(&work, &["add", "blocked.txt"]);
    run_git(&work, &["commit", "-m", "feat: rejected by server hook"]);
    let server_rejected = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/race-matrix".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(!server_rejected.ok);
    assert_eq!(
        server_rejected.failure_kind,
        Some(GitPushFailureKind::RemoteRejected)
    );
    let excerpt = server_rejected.output_excerpt.as_deref().unwrap_or("");
    assert!(!excerpt.contains("topSecretToken42"));
    assert!(excerpt.contains("[REDACTED]@github.com"));

    // Verify `preview_git_push` redacts embedded URL credentials cleanly.
    run_git(
        &work,
        &[
            "remote",
            "add",
            "cred-remote",
            "https://x-access-token:ghs_leakMeNot777@github.com/Buktal/pamu.git",
        ],
    );
    let cred_preview = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: ws.id,
            worktree_path: None,
            remote_override: Some("cred-remote".into()),
        })
        .await
        .unwrap();
    assert!(cred_preview.available);
    let preview_url = cred_preview.remote_url.as_deref().unwrap_or("");
    assert!(!preview_url.contains("ghs_leakMeNot777"));
    assert_eq!(preview_url, "https://[REDACTED]@github.com/Buktal/pamu.git");

    // Verify `auth_failed` and `permission_denied` classifier accuracy with embedded credentials.
    let (auth_kind, auth_msg) = classify_git_push_failure(
        "remote: Invalid username or token.\nfatal: Authentication failed for 'https://alice:s3cr3tPass@github.com/Buktal/pamu.git/'",
    );
    assert_eq!(auth_kind, GitPushFailureKind::AuthFailed);
    assert!(!auth_msg.contains("s3cr3tPass"));

    let (perm_kind, perm_msg) = classify_git_push_failure(
        "remote: Permission to Buktal/pamu.git denied to guest-user.\nfatal: unable to access 'https://guest:secret403@github.com/Buktal/pamu.git/': The requested URL returned error: 403",
    );
    assert_eq!(perm_kind, GitPushFailureKind::PermissionDenied);
    assert!(!perm_msg.contains("secret403"));

    // 2e. Missing remote & detached HEAD rejections.
    let no_remote_repo = dir.path().join("no-remote");
    fs::create_dir_all(&no_remote_repo).unwrap();
    run_git(&no_remote_repo, &["init", "-b", "main"]);
    run_git(&no_remote_repo, &["config", "user.name", "Pamu Acceptance"]);
    run_git(
        &no_remote_repo,
        &["config", "user.email", "acceptance@pamu.local"],
    );
    fs::write(no_remote_repo.join("a.txt"), "hello\n").unwrap();
    run_git(&no_remote_repo, &["add", "a.txt"]);
    run_git(&no_remote_repo, &["commit", "-m", "initial"]);
    let no_remote_ws = services
        .runtime
        .register_workspace(no_remote_repo.clone())
        .await
        .unwrap();

    let no_remote_preview = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: no_remote_ws.id,
            worktree_path: None,
            remote_override: None,
        })
        .await
        .unwrap();
    assert!(!no_remote_preview.available);
    assert_eq!(
        no_remote_preview.failure_kind,
        Some(GitPushFailureKind::NoRemote)
    );

    run_git(&no_remote_repo, &["checkout", "--detach", "HEAD"]);
    let detached_preview = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: no_remote_ws.id,
            worktree_path: None,
            remote_override: None,
        })
        .await
        .unwrap();
    assert!(!detached_preview.available);
    assert_eq!(
        detached_preview.failure_kind,
        Some(GitPushFailureKind::DetachedHead)
    );

    // 2f. Non-GitHub remote (GitLab): Git push succeeds, PR status & prepare honestly downgrade
    //     with `UnsupportedHost` + browser compare URL.
    let gl_root = dir.path().join("gitlab");
    fs::create_dir_all(&gl_root).unwrap();
    let (_gl_bare, gl_work) =
        init_repo_with_bare_remote(&gl_root, Some("https://gitlab.com/team/service.git"));
    run_git(&gl_work, &["checkout", "-b", "feat/gitlab-branch"]);
    fs::write(gl_work.join("gl.txt"), "gitlab change\n").unwrap();
    run_git(&gl_work, &["add", "gl.txt"]);
    run_git(&gl_work, &["commit", "-m", "feat: gitlab change"]);
    let gl_ws = services.runtime.register_workspace(gl_work).await.unwrap();

    let gl_push = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: gl_ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/gitlab-branch".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(gl_push.ok);

    let gl_status = services
        .pull_requests
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: gl_ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(!gl_status.available);
    assert_eq!(
        gl_status.unavailable_reason,
        Some(PullRequestUnavailableReason::UnsupportedHost)
    );
    assert_eq!(gl_status.forge_kind, PullRequestForgeKind::GitLab);
    assert!(
        gl_status
            .compare_url
            .as_deref()
            .is_some_and(|url| url.contains("gitlab.com/team/service/-/merge_requests/new"))
    );
}

/// 3. Interrupted push: slow `pre-push` hook cancellation via `cancel_git_push` reclaims the
///    subprocess tree and clears `active_git_deliveries`, and push timeout terminates cleanly.
#[tokio::test]
async fn interrupted_push_cancellation_and_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let (_bare, work) = init_repo_with_bare_remote(dir.path(), None);
    run_git(&work, &["checkout", "-b", "feat/slow-hook"]);
    fs::write(work.join("slow.txt"), "slow push\n").unwrap();
    run_git(&work, &["add", "slow.txt"]);
    run_git(&work, &["commit", "-m", "feat: slow hook test"]);

    let marker = dir.path().join("hook-started.flag");
    write_git_hook(
        &work.join(".git").join("hooks").join("pre-push"),
        &format!(
            "#!/bin/sh\necho started > \"{}\"\nsleep 25 &\nwait\n",
            posix_path(&marker)
        ),
    );

    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // 3a. Cancellation via `cancel_git_push` while observing `active_git_deliveries` exit barrier.
    let op_id = "op-cancel-slow-push".to_string();
    let git_clone = services.git.clone();
    let op_for_task = op_id.clone();
    let push_handle = tokio::spawn(async move {
        git_clone
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws.id,
                worktree_path: None,
                operation_id: Some(op_for_task),
                expected_branch: "feat/slow-hook".into(),
                remote_name: None,
                set_upstream: true,
                confirm_default_branch: false,
            })
            .await
    });

    let wait_deadline = Instant::now() + Duration::from_secs(10);
    while !marker.exists() {
        assert!(
            Instant::now() < wait_deadline,
            "timed out waiting for slow pre-push hook to start"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let exit_summary = services.runtime.exit_summary().await;
    assert_eq!(exit_summary.active_git_deliveries.len(), 1);
    assert_eq!(exit_summary.active_git_deliveries[0].operation_id, op_id);
    assert_eq!(
        exit_summary.active_git_deliveries[0].kind,
        GitDeliveryKind::Push
    );
    assert!(exit_summary.has_pending_work());

    let cancel_start = Instant::now();
    assert!(services.git.cancel_git_push(&op_id));
    let cancelled_result = tokio::time::timeout(Duration::from_secs(5), push_handle)
        .await
        .expect("cancelled push should terminate quickly")
        .unwrap()
        .unwrap();
    assert!(!cancelled_result.ok);
    assert_eq!(
        cancelled_result.failure_kind,
        Some(GitPushFailureKind::Cancelled)
    );
    assert!(cancel_start.elapsed() < Duration::from_secs(5));
    assert!(
        services
            .runtime
            .exit_summary()
            .await
            .active_git_deliveries
            .is_empty()
    );

    // 3b. Push timeout reclamation using bounded `GitPushBounds`.
    let _ = fs::remove_file(&marker);
    services.git.set_push_bounds(GitPushBounds {
        timeout: Duration::from_millis(350),
        max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
    });
    let timeout_start = Instant::now();
    let timed_out = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: Some("op-timeout-slow-push".into()),
            expected_branch: "feat/slow-hook".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(!timed_out.ok);
    assert_eq!(timed_out.failure_kind, Some(GitPushFailureKind::Timeout));
    assert!(timeout_start.elapsed() < Duration::from_secs(5));
    assert!(
        services
            .runtime
            .exit_summary()
            .await
            .active_git_deliveries
            .is_empty()
    );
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

/// Appends `count` real commits onto `branch` in a single `git fast-import` process and syncs the worktree.
fn fast_import_commits(repo: &Path, branch: &str, count: usize) {
    let mut script = String::new();
    for i in 1..=count {
        let content = format!("commit {i}\n");
        let msg = format!("chore: commit #{i}");
        script.push_str(&format!(
            "commit refs/heads/{branch}\n\
             committer Pamu Acceptance <acceptance@pamu.local> {} +0000\n\
             data {}\n{msg}\n",
            1_700_000_000 + i,
            msg.len(),
        ));
        if i == 1 {
            script.push_str(&format!("from refs/heads/{branch}^0\n"));
        }
        script.push_str(&format!(
            "M 100644 inline counter.txt\ndata {}\n{content}\n",
            content.len(),
        ));
    }
    let mut child = Command::new("git")
        .current_dir(repo)
        .args(["fast-import", "--quiet"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn git fast-import");
    {
        use std::io::Write;
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(script.as_bytes())
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "git fast-import failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    run_git(repo, &["reset", "--hard", "HEAD"]);
}

/// 4. Outgoing commit preview ceiling: 50 commits (`commits_truncated == false`) vs 51 commits
///    (`commits_truncated == true`, `commits.len() == 50`, `ahead_count == 51`).
#[tokio::test]
async fn push_preview_commit_ceiling_50_and_51() {
    let dir = tempfile::tempdir().unwrap();
    let (_bare, work) = init_repo_with_bare_remote(dir.path(), None);
    run_git(&work, &["checkout", "-b", "feat/commit-cap"]);

    fast_import_commits(&work, "feat/commit-cap", GIT_PUSH_PREVIEW_MAX_COMMITS);

    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // At-limit: exact 50 outgoing commits.
    let at_limit = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: ws.id,
            worktree_path: None,
            remote_override: None,
        })
        .await
        .unwrap();
    assert!(at_limit.available);
    assert_eq!(at_limit.ahead_count, GIT_PUSH_PREVIEW_MAX_COMMITS as u32);
    assert_eq!(at_limit.commits.len(), GIT_PUSH_PREVIEW_MAX_COMMITS);
    assert!(!at_limit.commits_truncated);

    // Over-limit: 51 outgoing commits -> truncated to 50 with accurate total `ahead_count == 51`.
    fs::write(work.join("counter.txt"), "commit 51\n").unwrap();
    run_git(&work, &["add", "counter.txt"]);
    run_git(&work, &["commit", "-m", "chore: commit #51"]);

    let over_limit = services
        .git
        .preview_git_push(GitPushPreviewRequest {
            workspace_id: ws.id,
            worktree_path: None,
            remote_override: None,
        })
        .await
        .unwrap();
    assert!(over_limit.available);
    assert_eq!(
        over_limit.ahead_count,
        (GIT_PUSH_PREVIEW_MAX_COMMITS + 1) as u32
    );
    assert_eq!(over_limit.commits.len(), GIT_PUSH_PREVIEW_MAX_COMMITS);
    assert!(over_limit.commits_truncated);
    assert_eq!(over_limit.commits[0].subject, "chore: commit #51");
}

/// 5. Push output ceiling: exact 2 MiB (`output_truncated == false`) vs 2 MiB + 1 B
///    (`output_truncated == true`) while preserving failure classification and credential redaction.
#[tokio::test]
async fn push_output_ceiling_2mib_and_overflow_with_redaction() {
    let dir = tempfile::tempdir().unwrap();
    let (_bare, work) = init_repo_with_bare_remote(dir.path(), None);
    run_git(&work, &["checkout", "-b", "feat/output-cap"]);

    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // Publish the branch first so subsequent pushes use `set_upstream: false` and emit zero
    // extra `git push` stdout bytes beyond the exact payload produced by the `pre-push` hook.
    run_git(
        &work,
        &["push", "--set-upstream", "origin", "feat/output-cap"],
    );

    // At-limit: exact 2 MiB stdout emitted by `pre-push` hook -> `output_truncated == false`.
    let exact_2mib = dir.path().join("exact-2mib.bin");
    fs::write(&exact_2mib, vec![b'a'; GIT_PUSH_MAX_OUTPUT_BYTES]).unwrap();
    write_git_hook(
        &work.join(".git").join("hooks").join("pre-push"),
        &format!("#!/bin/sh\ncat \"{}\"\nexit 0\n", posix_path(&exact_2mib)),
    );

    fs::write(work.join("out.txt"), "exact 2mib\n").unwrap();
    run_git(&work, &["add", "out.txt"]);
    run_git(&work, &["commit", "-m", "chore: exact 2mib output"]);

    let at_limit = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/output-cap".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(at_limit.ok, "at-limit push failed: {:?}", at_limit.message);
    assert!(!at_limit.output_truncated);

    // Over-limit: 2 MiB + 1 B stdout -> `output_truncated == true` on successful push.
    let over_2mib = dir.path().join("over-2mib.bin");
    let mut over_bytes = vec![b'b'; GIT_PUSH_MAX_OUTPUT_BYTES];
    over_bytes.push(b'Z');
    fs::write(&over_2mib, &over_bytes).unwrap();
    write_git_hook(
        &work.join(".git").join("hooks").join("pre-push"),
        &format!("#!/bin/sh\ncat \"{}\"\nexit 0\n", posix_path(&over_2mib)),
    );

    fs::write(work.join("out.txt"), "over 2mib\n").unwrap();
    run_git(&work, &["add", "out.txt"]);
    run_git(&work, &["commit", "-m", "chore: 2mib + 1b output"]);

    let over_limit = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/output-cap".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(over_limit.ok);
    assert!(over_limit.output_truncated);

    // Over-limit failing stderr (> 2 MiB filler BEFORE final credentialed auth error):
    // must still mark `output_truncated == true`, classify `AuthFailed`, and redact credentials.
    let overflow_err_file = dir.path().join("overflow-stderr.bin");
    let mut err_bytes = vec![b'x'; GIT_PUSH_MAX_OUTPUT_BYTES + 128];
    err_bytes.extend_from_slice(
        b"\nfatal: Authentication failed for 'https://alice:secretOverflow999@github.com/Buktal/pamu.git/'\n",
    );
    fs::write(&overflow_err_file, &err_bytes).unwrap();
    write_git_hook(
        &work.join(".git").join("hooks").join("pre-push"),
        &format!(
            "#!/bin/sh\ncat \"{}\" >&2\nexit 1\n",
            posix_path(&overflow_err_file)
        ),
    );

    fs::write(work.join("out.txt"), "overflow failure\n").unwrap();
    run_git(&work, &["add", "out.txt"]);
    run_git(&work, &["commit", "-m", "chore: overflow stderr failure"]);

    let failed_overflow = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/output-cap".into(),
            remote_name: None,
            set_upstream: false,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(!failed_overflow.ok);
    assert!(failed_overflow.output_truncated);
    assert_eq!(
        failed_overflow.failure_kind,
        Some(GitPushFailureKind::AuthFailed)
    );
    let excerpt = failed_overflow.output_excerpt.as_deref().unwrap_or("");
    assert!(!excerpt.contains("secretOverflow999"));
    assert!(excerpt.contains("[REDACTED]@github.com"));
}

/// 6. `gh` CLI concurrency ceiling (4) and timeout process-tree reclamation via real stub binary.
#[tokio::test]
async fn gh_cli_concurrency_cap_4_and_timeout_reclamation() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("gh-conc");
    let stub_bin = write_gh_concurrency_stub(&state_dir);

    // 6a. 8 concurrent invocations against cap 4 must all succeed with peak concurrency <= 4.
    let runner = Arc::new(GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(stub_bin.clone()),
        GH_CLI_MAX_CONCURRENCY,
        Duration::from_secs(15),
    ));
    let mut handles = Vec::new();
    for slot in 1..=8 {
        let r = Arc::clone(&runner);
        handles.push(tokio::spawn(async move {
            let slot_str = slot.to_string();
            let out = r.run(None, &["slot", &slot_str]).await.unwrap();
            assert!(out.succeeded(), "slot {slot} stderr={}", out.stderr);
            assert!(out.stdout.contains(&format!("ok-{slot}")));
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }

    let mut observed_peak = 0usize;
    for slot in 1..=8 {
        let log_path = state_dir.join(format!("counts-{slot}.log"));
        let raw = fs::read_to_string(&log_path).expect("slot count log");
        for line in raw.lines() {
            if let Ok(val) = line.trim().parse::<usize>() {
                observed_peak = observed_peak.max(val);
            }
        }
    }
    assert!(
        (2..=GH_CLI_MAX_CONCURRENCY).contains(&observed_peak),
        "expected peak gh concurrency in 2..={GH_CLI_MAX_CONCURRENCY}, got {observed_peak}"
    );

    // 6b. Timeout reclamation terminates a hanging `gh` child process promptly.
    let timeout_runner = GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(stub_bin),
        GH_CLI_MAX_CONCURRENCY,
        Duration::from_millis(250),
    );
    let started = Instant::now();
    let timeout_err = timeout_runner
        .run(None, &["hang", "timeout-slot"])
        .await
        .expect_err("hanging gh subprocess must time out");
    assert!(matches!(
        timeout_err,
        RuntimeError::PullRequest(PullRequestError::Timeout(_))
    ));
    assert_eq!(timeout_err.code(), CommandFailureCode::PullRequestTimeout);
    assert!(started.elapsed() < Duration::from_secs(5));
}

/// Updates multiple Git refs atomically in a single `git update-ref --stdin` transaction so tests
/// stay compatible with every ref backend (loose files, packed-refs, and reftable).
fn batch_update_refs(repo: &Path, updates: &[(String, &str)]) {
    let mut batch = String::new();
    for (ref_name, oid) in updates {
        batch.push_str(&format!("update {ref_name} {oid}\n"));
    }
    let mut child = Command::new("git")
        .current_dir(repo)
        .args(["update-ref", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(batch.as_bytes()).unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "git update-ref --stdin failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Switches `HEAD` to `refs/heads/<branch>` via Git plumbing without modifying the working tree.
fn switch_head_symbolic(repo: &Path, branch: &str) {
    run_git(
        repo,
        &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
    );
}

/// 7. PR memory cache 128 / 129 LRU eviction and exponential failure backoff (60s -> 120s -> 240s)
///    exercised strictly through `PullRequestService::get_branch_pull_request`.
#[tokio::test]
async fn pr_cache_128_129_lru_eviction_and_failure_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let (_bare, work) =
        init_repo_with_bare_remote(dir.path(), Some("https://github.com/Buktal/pamu.git"));

    let provider = ScriptedPrProvider::new(1000);
    let clock_ms = Arc::new(AtomicI64::new(10_000_000));
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .build_services()
    .unwrap();
    let pr_service = PullRequestService::with_cache_config(
        services.runtime.clone(),
        services.git.clone(),
        Arc::clone(&provider) as Arc<dyn PullRequestProvider>,
        PR_CACHE_MAX_ENTRIES,
        PR_CACHE_TTL_MS as i64,
        {
            let c = Arc::clone(&clock_ms);
            Arc::new(move || c.load(Ordering::SeqCst))
        },
    );
    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // Create 129 lightweight branches pointing at HEAD in one `git update-ref --stdin` batch.
    let head_oid = run_git(&work, &["rev-parse", "HEAD"]);
    let mut ref_updates = Vec::with_capacity(PR_CACHE_MAX_ENTRIES + 1);
    for i in 1..=(PR_CACHE_MAX_ENTRIES + 1) {
        let branch = format!("feat/cache-{i:03}");
        ref_updates.push((format!("refs/heads/{branch}"), head_oid.as_str()));
        provider.set_branch_pr(
            &branch,
            make_snapshot(i as u64, &branch, "main", PullRequestState::Open),
        );
    }
    batch_update_refs(&work, &ref_updates);

    // Seed entries #1 and #2 sequentially first so they are deterministically the two oldest cache
    // entries (`#1` oldest, `#2` second-oldest) regardless of parallel scheduling for `#3..=#128`.
    for i in 1..=2 {
        let branch = format!("feat/cache-{i:03}");
        switch_head_symbolic(&work, &branch);
        let res = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(res.available);
        assert!(!res.from_cache);
    }

    // Populate remaining entries `#3..=#128` concurrently across independent copies of the repo
    // sharing the same GitHub remote URL so `git status` spawns execute in parallel.
    const CACHE_WORKERS: usize = 8;
    let mut worker_workspaces = Vec::with_capacity(CACHE_WORKERS);
    for worker_idx in 0..CACHE_WORKERS {
        let worker_repo = dir.path().join(format!("work-cache-{worker_idx}"));
        copy_dir_recursive(&work, &worker_repo);
        let worker_ws = services
            .runtime
            .register_workspace(worker_repo.clone())
            .await
            .unwrap();
        worker_workspaces.push((worker_ws.id, worker_repo));
    }

    let mut join_set = tokio::task::JoinSet::new();
    for (worker_idx, (worker_ws_id, worker_repo)) in worker_workspaces.into_iter().enumerate() {
        let pr_service = pr_service.clone();
        join_set.spawn(async move {
            for i in (3 + worker_idx..=PR_CACHE_MAX_ENTRIES).step_by(CACHE_WORKERS) {
                let branch = format!("feat/cache-{i:03}");
                switch_head_symbolic(&worker_repo, &branch);
                let res = pr_service
                    .get_branch_pull_request(BranchPullRequestStatusRequest {
                        workspace_id: worker_ws_id,
                        worktree_path: None,
                        thread_id: None,
                        force_refresh: false,
                    })
                    .await
                    .unwrap();
                assert!(res.available);
                assert!(!res.from_cache);
            }
        });
    }
    while let Some(joined) = join_set.join_next().await {
        joined.unwrap();
    }
    assert_eq!(
        provider.find_branch_calls.load(Ordering::SeqCst),
        PR_CACHE_MAX_ENTRIES
    );

    // Touch `feat/cache-001` so it becomes MRU and `feat/cache-002` becomes LRU.
    switch_head_symbolic(&work, "feat/cache-001");
    let hit_001 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(hit_001.from_cache);
    assert_eq!(
        provider.find_branch_calls.load(Ordering::SeqCst),
        PR_CACHE_MAX_ENTRIES
    );

    // Querying 129th branch evicts LRU (`feat/cache-002`) while retaining MRU (`feat/cache-001`).
    switch_head_symbolic(&work, "feat/cache-129");
    let miss_129 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(!miss_129.from_cache);

    switch_head_symbolic(&work, "feat/cache-001");
    let still_cached_001 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(still_cached_001.from_cache);

    switch_head_symbolic(&work, "feat/cache-002");
    let evicted_002 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(!evicted_002.from_cache);

    // Exponential failure backoff: 60s -> 120s -> 240s, plus `force_refresh` bypass.
    provider.set_fail_branch(Some(("feat/cache-002", "timeout")));
    clock_ms.fetch_add(PR_CACHE_TTL_MS as i64 + 1, Ordering::SeqCst);

    let fail_1 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(!fail_1.available);
    assert_eq!(fail_1.retry_after_ms, Some(PR_FAILURE_BACKOFF_BASE_MS));

    let calls_after_fail_1 = provider.find_branch_calls.load(Ordering::SeqCst);
    clock_ms.fetch_add(10_000, Ordering::SeqCst);
    let cached_backoff = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(cached_backoff.from_cache);
    assert_eq!(cached_backoff.retry_after_ms, Some(50_000));
    assert_eq!(
        provider.find_branch_calls.load(Ordering::SeqCst),
        calls_after_fail_1
    );

    // Advance past 60s window -> 2nd consecutive failure doubles backoff to 120s.
    clock_ms.fetch_add(50_001, Ordering::SeqCst);
    let fail_2 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert_eq!(fail_2.retry_after_ms, Some(PR_FAILURE_BACKOFF_BASE_MS * 2));

    // Advance past 120s window -> 3rd consecutive failure doubles backoff to 240s.
    clock_ms.fetch_add(PR_FAILURE_BACKOFF_BASE_MS * 2 + 1, Ordering::SeqCst);
    let fail_3 = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert_eq!(fail_3.retry_after_ms, Some(PR_FAILURE_BACKOFF_BASE_MS * 4));

    // `force_refresh: true` bypasses active backoff and recovers immediately.
    provider.set_fail_branch(None);
    let recovered = pr_service
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(recovered.available);
    assert!(!recovered.from_cache);
}

/// 8. Uncapped per-thread PR links: linking 20 concurrent PRs succeeds cleanly without rejection or eviction.
#[tokio::test]
async fn per_thread_pr_links_persist_without_16_item_cap() {
    let dir = tempfile::tempdir().unwrap();
    let (_bare, work) =
        init_repo_with_bare_remote(dir.path(), Some("https://github.com/Buktal/pamu.git"));

    let provider = ScriptedPrProvider::new(200);
    let clock_ms = Arc::new(AtomicI64::new(50_000_000));
    let adapter = WritingAgentAdapter::new("noop.txt", "noop\n");
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();
    let pr_service = PullRequestService::with_cache_config(
        services.runtime.clone(),
        services.git.clone(),
        Arc::clone(&provider) as Arc<dyn PullRequestProvider>,
        PR_CACHE_MAX_ENTRIES,
        PR_CACHE_TTL_MS as i64,
        {
            let c = Arc::clone(&clock_ms);
            Arc::new(move || c.load(Ordering::SeqCst))
        },
    );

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
            provider: ProviderLaunchSpec::new("delivery-agent-fixture"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Create 20 local+remote-tracked branches in one `git update-ref --stdin` transaction so
    // `branch_pushed == true` across all ref backends (files and reftable) with a single spawn.
    let head_oid = run_git(&work, &["rev-parse", "HEAD"]);
    let mut ref_updates = Vec::with_capacity(40);
    for i in 1..=20 {
        ref_updates.push((format!("refs/heads/feat/link-{i:02}"), head_oid.as_str()));
        ref_updates.push((
            format!("refs/remotes/origin/feat/link-{i:02}"),
            head_oid.as_str(),
        ));
    }
    batch_update_refs(&work, &ref_updates);

    // Link 17 open/draft/closed/merged PRs via branch inspection + create 3 more without 16-item cap.
    for i in 1..=17_usize {
        let branch = format!("feat/link-{i:02}");
        let state = match i {
            1 => PullRequestState::Closed,
            2 => PullRequestState::Merged,
            3 => PullRequestState::Draft,
            _ => PullRequestState::Open,
        };
        provider.set_branch_pr(&branch, make_snapshot(i as u64, &branch, "main", state));
        clock_ms.fetch_add(1_000, Ordering::SeqCst);
        switch_head_symbolic(&work, &branch);
        let res = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread.id),
                force_refresh: true,
            })
            .await
            .unwrap();
        assert!(res.available);
    }

    for i in 18..=20 {
        clock_ms.fetch_add(1_000, Ordering::SeqCst);
        switch_head_symbolic(&work, &format!("feat/link-{i:02}"));
        let created = pr_service
            .create_pull_request(CreatePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread.id),
                target_remote: None,
                base_branch: "main".into(),
                title: format!("PR {i} without cap"),
                body: String::new(),
                draft: false,
            })
            .await
            .unwrap();
        assert_eq!(created.outcome, CreatePullRequestOutcome::Created);
    }

    let linked = pr_service
        .list_thread_pull_requests(thread.id)
        .await
        .unwrap();
    assert_eq!(linked.len(), 20);
    assert!(
        linked
            .iter()
            .any(|link| link.pr_number == 1 && link.state == PullRequestState::Closed)
    );
    assert!(
        linked
            .iter()
            .any(|link| link.pr_number == 3 && link.state == PullRequestState::Draft)
    );
}

/// 9. Two parallel managed worktrees push distinct branches concurrently without blocking each other.
#[tokio::test]
async fn parallel_managed_worktrees_push_distinct_branches_concurrently() {
    let dir = tempfile::tempdir().unwrap();
    let (bare, work) = init_repo_with_bare_remote(dir.path(), None);
    let managed_root = dir.path().join("managed-worktrees");

    let adapter = WritingAgentAdapter::new("unused.txt", "unused\n");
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
        .register_workspace(work.clone())
        .await
        .unwrap();

    // Provision two managed worktrees on distinct branches from `main`.
    let thread_a = services
        .worktrees
        .create_thread(CreateThread {
            workspace: work.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: Some("main".into()),
                branch_name: Some("feat/wt-alpha".into()),
            }),
            provider: ProviderLaunchSpec::new("delivery-agent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .thread;
    let thread_b = services
        .worktrees
        .create_thread(CreateThread {
            workspace: work.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id: None,
                start_ref: Some("main".into()),
                branch_name: Some("feat/wt-beta".into()),
            }),
            provider: ProviderLaunchSpec::new("delivery-agent-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .thread;

    let wt_a_path = thread_a.worktree_path.expect("wt A path");
    let wt_b_path = thread_b.worktree_path.expect("wt B path");
    let wt_a = wt_a_path.to_string_lossy().into_owned();
    let wt_b = wt_b_path.to_string_lossy().into_owned();

    // Stage and commit one distinct file inside each managed worktree.
    fs::write(wt_a_path.join("alpha.txt"), "alpha work\n").unwrap();
    fs::write(wt_b_path.join("beta.txt"), "beta work\n").unwrap();

    services
        .git
        .stage_files(
            ExecutionRoot::new(ws.id, Some(wt_a.clone())),
            vec!["alpha.txt".into()],
        )
        .await
        .unwrap();
    services
        .git
        .stage_files(
            ExecutionRoot::new(ws.id, Some(wt_b.clone())),
            vec!["beta.txt".into()],
        )
        .await
        .unwrap();

    let commit_a = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: Some(wt_a.clone()),
            message: "feat: alpha commit".into(),
            include_unstaged: false,
            paths: None,
            amend: false,
        })
        .await
        .unwrap();
    assert!(!commit_a.commit_oid.is_empty());
    let commit_b = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: Some(wt_b.clone()),
            message: "feat: beta commit".into(),
            include_unstaged: false,
            paths: None,
            amend: false,
        })
        .await
        .unwrap();
    assert!(!commit_b.commit_oid.is_empty());

    // Install a shared `pre-push` hook in `git_common_dir` that records a barrier rendezvous so
    // the test proves both worktree pushes genuinely overlap in flight simultaneously.
    let sync_dir = dir.path().join("parallel-sync");
    fs::create_dir_all(&sync_dir).unwrap();
    let overlap_flag = sync_dir.join("overlapped.flag");
    write_git_hook(
        &work.join(".git").join("hooks").join("pre-push"),
        &format!(
            "#!/bin/sh\n\
SYNC_DIR=\"{sync}\"\n\
read local_ref local_sha remote_ref remote_sha\n\
case \"$local_ref\" in\n\
  *alpha*) ME=\"alpha\"; OTHER=\"beta\" ;;\n\
  *) ME=\"beta\"; OTHER=\"alpha\" ;;\n\
esac\n\
echo ready > \"$SYNC_DIR/$ME.ready\"\n\
i=0\n\
while [ $i -lt 40 ]; do\n\
  if [ -f \"$SYNC_DIR/$OTHER.ready\" ]; then\n\
    echo overlapped > \"{overlap}\"\n\
    exit 0\n\
  fi\n\
  sleep 0.1\n\
  i=$((i + 1))\n\
done\n\
exit 0\n",
            sync = posix_path(&sync_dir),
            overlap = posix_path(&overlap_flag),
        ),
    );

    let (res_a, res_b) = tokio::join!(
        services.git.push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: Some(wt_a.clone()),
            operation_id: Some("op-wt-alpha".into()),
            expected_branch: "feat/wt-alpha".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        }),
        services.git.push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: Some(wt_b.clone()),
            operation_id: Some("op-wt-beta".into()),
            expected_branch: "feat/wt-beta".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
    );

    let push_a = res_a.unwrap();
    let push_b = res_b.unwrap();
    assert!(push_a.ok, "alpha push failed: {:?}", push_a.message);
    assert!(push_b.ok, "beta push failed: {:?}", push_b.message);
    assert!(
        overlap_flag.exists(),
        "expected both managed worktree pushes to overlap concurrently without blocking each other"
    );

    // Confirm both branches landed on the real bare remote with distinct commit SHAs.
    let alpha_remote_sha = run_git(&bare, &["rev-parse", "refs/heads/feat/wt-alpha"]);
    let beta_remote_sha = run_git(&bare, &["rev-parse", "refs/heads/feat/wt-beta"]);
    assert_eq!(
        alpha_remote_sha,
        run_git(Path::new(&wt_a), &["rev-parse", "HEAD"])
    );
    assert_eq!(
        beta_remote_sha,
        run_git(Path::new(&wt_b), &["rev-parse", "HEAD"])
    );
    assert_ne!(alpha_remote_sha, beta_remote_sha);
}

/// Writes a cross-platform stateful fake `glab` CLI executable backed by Node.js or Bun.
/// Records every invocation's argv and `GITLAB_HOST` env var, tracks peak concurrent child
/// pipeline fetches via lock files, and simulates auth fallbacks, nested subgroup API routes,
/// cross-fork MR creation, 25 child bridge pipelines, unresolved discussions, and large job traces.
fn write_stateful_glab_stub(state_dir: &Path) -> PathBuf {
    fs::create_dir_all(state_dir.join("active")).unwrap();
    let script_js = state_dir.join("fake-glab.mjs");
    let js_body = r#"import fs from "node:fs";
import path from "node:path";

const stateDir = process.env.PAMU_FAKE_GLAB_STATE_DIR;
const args = process.argv.slice(2);
const gitlabHost = process.env.GITLAB_HOST ?? null;

fs.appendFileSync(
  path.join(stateDir, "invocations.jsonl"),
  JSON.stringify({ args, gitlabHost }) + "\n",
);

const readState = (name, fallback = null) => {
  const p = path.join(stateDir, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fallback;
};
const writeState = (name, value) => {
  fs.writeFileSync(path.join(stateDir, name), JSON.stringify(value));
};

if (args[0] === "--version") {
  process.stdout.write("glab version 1.53.0 (2026-12-01)\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  const mode = readState("auth_mode.json", { mode: "all_fallback" });
  const hasAll = args.includes("--all");
  const hostIdx = args.indexOf("--hostname");
  const hostnameArg = hostIdx >= 0 ? args[hostIdx + 1] : null;

  if (gitlabHost) {
    if (hostnameArg) {
      process.stderr.write("ERROR: --hostname must not be combined with ported GITLAB_HOST\n");
      process.exit(1);
    }
    if (gitlabHost === "code.corp.internal:8443") {
      process.stdout.write(
        "code.corp.internal:8443\n  ✓ Logged in to code.corp.internal:8443 as ported-dev (GITLAB_TOKEN)\n",
      );
      process.exit(0);
    }
    process.stderr.write("x not logged in\n");
    process.exit(1);
  }

  if (mode.mode === "all_fallback") {
    if (!hasAll && !hostnameArg) {
      // Simulate modern glab only reporting default gitlab.com on bare `glab auth status`.
      process.stdout.write("gitlab.com\n  ✓ Logged in to gitlab.com as gl-user (config)\n");
      process.exit(0);
    }
    if (hasAll) {
      process.stdout.write(
        "gitlab.com\n  ✓ Logged in to gitlab.com as gl-user (config)\n" +
          "selfhosted.corp.internal\n  ✓ Logged in to selfhosted.corp.internal as corp-gl (config)\n",
      );
      process.exit(0);
    }
  } else if (mode.mode === "hostname_fallback") {
    if (!hasAll && !hostnameArg) {
      process.stderr.write("x no default host configured\n");
      process.exit(1);
    }
    if (hasAll) {
      process.stderr.write("unknown flag: --all\n");
      process.exit(1);
    }
    if (hostnameArg === "selfhosted.corp.internal") {
      process.stderr.write(
        "selfhosted.corp.internal\n  ✓ Logged in to selfhosted.corp.internal as corp-host-user (config)\n",
      );
      process.exit(0);
    }
  }
  process.stderr.write("x not logged in\n");
  process.exit(1);
}

if (args[0] === "api") {
  const hostIdx = args.indexOf("--hostname");
  const hostnameArg = hostIdx >= 0 ? args[hostIdx + 1] : null;
  if (gitlabHost && hostnameArg) {
    process.stderr.write("ERROR: ported host must use GITLAB_HOST, not --hostname\n");
    process.exit(1);
  }
  const methodIdx = args.indexOf("--method");
  const method = methodIdx >= 0 ? args[methodIdx + 1].toUpperCase() : "GET";
  const inputIdx = args.indexOf("--input");
  const inputPath = inputIdx >= 0 ? args[inputIdx + 1] : null;
  const endpoint = args[args.length - 1];

  // Track concurrency for pipeline child fetches.
  const pipeMatch = endpoint.match(/^projects\/([^/]+)\/pipelines\/(\d+)\/(jobs|bridges)/);
  if (pipeMatch) {
    const [, proj, pipeId, kind] = pipeMatch;
    const activeDir = path.join(stateDir, "active");
    const lockFile = path.join(activeDir, `${pipeId}-${kind}-${process.pid}-${Date.now()}.lock`);
    fs.writeFileSync(lockFile, "1");
    const currentActive = fs.readdirSync(activeDir).filter((f) => f.endsWith(".lock")).length;
    fs.appendFileSync(path.join(stateDir, "pipeline_concurrency.log"), `${currentActive}\n`);
    fs.appendFileSync(path.join(stateDir, "pipeline_fetches.log"), `${proj}:${pipeId}:${kind}\n`);

    // Brief busy-free delay via Atomics.wait so concurrent JoinSet tasks overlap measurably.
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, 25);
    try { fs.unlinkSync(lockFile); } catch {}

    const idNum = Number(pipeId);
    if (kind === "jobs") {
      if (idNum === 100) {
        process.stdout.write(JSON.stringify([
          {
            id: 5001,
            name: "root-lint",
            stage: "lint",
            status: "success",
            allow_failure: false,
            web_url: `https://${gitlabHost ?? hostnameArg ?? "gitlab.com"}/team/sub/deep/service/-/jobs/5001`,
            finished_at: "2026-12-03T10:01:00Z",
          },
          {
            id: 5002,
            name: "root-test",
            stage: "test",
            status: "failed",
            allow_failure: false,
            web_url: `https://${gitlabHost ?? hostnameArg ?? "gitlab.com"}/team/sub/deep/service/-/jobs/5002`,
            finished_at: "2026-12-03T10:02:00Z",
          },
        ]));
      } else {
        const childIdx = idNum - 1000;
        process.stdout.write(JSON.stringify([
          {
            id: 8000 + childIdx,
            name: "child-test",
            stage: "verify",
            status: childIdx === 1 ? "failed" : "success",
            allow_failure: false,
            web_url: `https://${gitlabHost ?? hostnameArg ?? "gitlab.com"}/team/downstream/-/jobs/${8000 + childIdx}`,
            finished_at: "2026-12-03T10:03:00Z",
          },
        ]));
      }
      process.exit(0);
    }

    if (kind === "bridges") {
      if (idNum === 100) {
        // Emit 25 child bridge pipelines + 1 self-cycle back to 100 to verify cap <= 20 & cycle safety.
        const bridges = [];
        for (let i = 1; i <= 25; i++) {
          bridges.push({
            id: 7000 + i,
            name: `bridge-${i}`,
            stage: "triggers",
            status: i === 1 ? "failed" : "success",
            allow_failure: false,
            downstream_pipeline: { id: 1000 + i, project_id: 901 },
          });
        }
        bridges.push({
          id: 7999,
          name: "cycle-bridge",
          stage: "triggers",
          status: "success",
          allow_failure: false,
          downstream_pipeline: { id: 100, project_id: 900 },
        });
        process.stdout.write(JSON.stringify(bridges));
      } else {
        process.stdout.write("[]");
      }
      process.exit(0);
    }
  }

  // Project ID lookup for cross-fork MRs.
  if (method === "GET" && endpoint === "projects/team%2Fsub%2Fdeep%2Fservice") {
    process.stdout.write(JSON.stringify({ id: 900 }));
    process.exit(0);
  }
  if (method === "GET" && endpoint === "projects/fork-user%2Fforks%2Fservice") {
    process.stdout.write(JSON.stringify({ id: 950 }));
    process.exit(0);
  }

  // POST create MR (must never be retried blindly).
  if (method === "POST" && endpoint.endsWith("/merge_requests")) {
    const body = inputPath ? JSON.parse(fs.readFileSync(inputPath, "utf8")) : {};
    fs.appendFileSync(
      path.join(stateDir, "create_posts.jsonl"),
      JSON.stringify({ endpoint, body, gitlabHost, hostnameArg }) + "\n",
    );
    const failCreate = readState("create_fail.json", null);
    if (failCreate) {
      process.stderr.write(failCreate.stderr + "\n");
      process.exit(1);
    }
    const createdMr = {
      iid: 19,
      web_url: `https://${gitlabHost ?? hostnameArg ?? "gitlab.com"}/team/sub/deep/service/-/merge_requests/19`,
      title: body.title,
      state: "opened",
      draft: body.title.startsWith("Draft:"),
      source_branch: body.source_branch,
      target_branch: body.target_branch,
      source_project_id: body.target_project_id ? 950 : 900,
      author: { username: "ported-dev", name: "Ported Dev" },
      reviewers: [{ username: "bob", name: "Bob" }],
      has_conflicts: false,
      detailed_merge_status: "mergeable",
      changes_count: "7",
      updated_at: "2026-12-03T10:05:00Z",
      head_pipeline: { id: 100, project_id: 900, status: "failed" },
    };
    writeState("mr_19.json", createdMr);
    writeState("mr_list.json", [createdMr]);
    process.stdout.write(JSON.stringify(createdMr));
    process.exit(0);
  }

  // List MRs for branch.
  if (method === "GET" && endpoint.startsWith("projects/team%2Fsub%2Fdeep%2Fservice/merge_requests?")) {
    const list = readState("mr_list.json", []);
    process.stdout.write(JSON.stringify(list));
    process.exit(0);
  }

  // MR detail.
  if (method === "GET" && endpoint === "projects/team%2Fsub%2Fdeep%2Fservice/merge_requests/19") {
    const mr = readState("mr_19.json", null);
    if (!mr) {
      process.stderr.write("404 Not Found\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(mr));
    process.exit(0);
  }

  // Approvals.
  if (method === "GET" && endpoint === "projects/team%2Fsub%2Fdeep%2Fservice/merge_requests/19/approvals") {
    process.stdout.write(JSON.stringify({
      approved: true,
      approvals_required: 1,
      approvals_left: 0,
      approved_by: [{ user: { username: "alice", name: "Alice" } }],
    }));
    process.exit(0);
  }

  // Unresolved discussions.
  if (method === "GET" && endpoint.startsWith("projects/team%2Fsub%2Fdeep%2Fservice/merge_requests/19/discussions")) {
    process.stdout.write(JSON.stringify([
      {
        id: "gl-disc-open",
        notes: [
          {
            id: 4001,
            body: "Fix panic in subgroup parser",
            author: { username: "alice", name: "Alice" },
            created_at: "2026-12-03T10:04:00Z",
            system: false,
            resolvable: true,
            resolved: false,
            position: {
              new_path: "src/parser.rs",
              old_path: "src/parser.rs",
              new_line: 42,
              old_line: 40,
            },
          },
          {
            id: 4002,
            body: "marked this merge request as ready",
            author: { username: "alice" },
            system: true,
            resolvable: false,
            resolved: false,
          },
        ],
      },
      {
        id: "gl-disc-resolved",
        notes: [
          {
            id: 4003,
            body: "Resolved comment",
            author: { username: "bob" },
            system: false,
            resolvable: true,
            resolved: true,
          },
        ],
      },
    ]));
    process.exit(0);
  }

  // Failing job trace (> 200 lines & > 16 KiB to verify strict tail cropping).
  if (
    method === "GET" &&
    (endpoint === "projects/team%2Fsub%2Fdeep%2Fservice/jobs/5002/trace" ||
      endpoint === "projects/team%2Fdownstream/jobs/8001/trace")
  ) {
    const lines = [];
    for (let i = 1; i <= 350; i++) {
      lines.push(`trace-line-${String(i).padStart(3, "0")}: ${"x".repeat(70)}`);
    }
    lines.push("FINAL_FAILURE_MARKER: assertion failed at src/parser.rs:42");
    process.stdout.write(lines.join("\n") + "\n");
    process.exit(0);
  }

  process.stderr.write(`unexpected glab api ${method} ${endpoint}\n`);
  process.exit(1);
}

process.stderr.write(`unexpected glab args: ${args.join(" ")}\n`);
process.exit(1);
"#;
    fs::write(&script_js, js_body).unwrap();

    let js_runtime = pamu_platform::process::find_executable_in_path("node")
        .or_else(|| pamu_platform::process::find_executable_in_path("bun"))
        .expect("node or bun must be installed in PATH for fake glab CLI integration test");

    #[cfg(windows)]
    {
        let bin = state_dir.join("glab.cmd");
        let script = format!(
            "@echo off\r\n\
set \"PAMU_FAKE_GLAB_STATE_DIR={}\"\r\n\
\"{}\" \"{}\" %*\r\n\
exit /b %ERRORLEVEL%\r\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        fs::write(&bin, script).unwrap();
        bin
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = state_dir.join("glab");
        let script = format!(
            "#!/bin/sh\n\
export PAMU_FAKE_GLAB_STATE_DIR='{}'\n\
exec '{}' '{}' \"$@\"\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        fs::write(&bin, script).unwrap();
        let mut perms = fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&bin, perms).unwrap();
        bin
    }
}

/// 10. Multi-forge routing and native GitLab (`glab`) end-to-end acceptance suite:
///     - Auth probe fallbacks: `glab auth status` -> `--all` fallback & `--hostname` fallback;
///     - Ported self-hosted domain (`code.corp.internal:8443`) routed exclusively via `GITLAB_HOST`
///       (never `--hostname`) across probe, MR list/view/create, pipelines, discussions, and logs;
///     - Deep nested subgroup URL encoding (`projects/team%2Fsub%2Fdeep%2Fservice/merge_requests`);
///     - Non-retried write op on 500 failure + duplicate open MR dedupe (`OpenedExisting`) + cross-fork MR;
///     - Bounded child bridge pipeline expansion (`25` bridges -> `<= 20` children expanded, peak
///       concurrency `<= 4`, self-cycle ignored);
///     - Unresolved discussions extraction (filtering system notes & resolved threads);
///     - Failing job trace tail cropping (`<= 16 KiB` / `<= 200` lines) + external check degradation;
///     - Unsupported forge (Bitbucket) continues returning `UnsupportedHost` with compare URL.
#[tokio::test]
async fn multi_forge_gitlab_cli_acceptance_covers_auth_port_subgroups_bridges_and_feedback() {
    let dir = tempfile::tempdir().unwrap();
    let glab_state = dir.path().join("glab-stub");
    let glab_bin = write_stateful_glab_stub(&glab_state);
    let gitlab_provider = Arc::new(GitLabCliProvider::from_runner(Arc::new(
        GlabCliRunner::new(GlabBinaryPolicy::Custom(glab_bin)),
    )));
    let gh_stub = StubGhCli::install(dir.path());
    let registry = PullRequestProviderRegistry::new()
        .with_github(gh_stub.provider())
        .with_gitlab(gitlab_provider.clone());

    // 10a. Auth probe fallback tests: `--all` fallback and `--hostname` fallback on self-hosted host.
    fs::write(
        glab_state.join("auth_mode.json"),
        r#"{"mode":"all_fallback"}"#,
    )
    .unwrap();
    let all_probe = gitlab_provider
        .probe_auth("selfhosted.corp.internal")
        .await
        .unwrap();
    assert!(all_probe.installed);
    assert!(all_probe.authenticated);
    assert_eq!(all_probe.version.as_deref(), Some("1.53.0"));
    assert_eq!(all_probe.account.as_deref(), Some("corp-gl"));
    assert!(
        all_probe
            .claimed_hosts
            .contains(&"selfhosted.corp.internal".to_string())
    );

    fs::write(
        glab_state.join("auth_mode.json"),
        r#"{"mode":"hostname_fallback"}"#,
    )
    .unwrap();
    let host_probe = gitlab_provider
        .probe_auth("selfhosted.corp.internal")
        .await
        .unwrap();
    assert!(host_probe.installed);
    assert!(host_probe.authenticated);
    assert_eq!(host_probe.account.as_deref(), Some("corp-host-user"));

    // 10b. Ported self-hosted custom GitLab domain with deep nested subgroups + cross-fork remote.
    let gl_root = dir.path().join("gitlab-ported");
    fs::create_dir_all(&gl_root).unwrap();
    let (_bare, work) = init_repo_with_bare_remote(
        &gl_root,
        Some("https://code.corp.internal:8443/team/sub/deep/service.git"),
    );
    run_git(&work, &["checkout", "-b", "feat/gitlab-nested"]);
    fs::write(work.join("feature.rs"), "pub fn ready() -> bool { true }\n").unwrap();
    run_git(&work, &["add", "feature.rs"]);
    run_git(&work, &["commit", "-m", "feat: add gitlab parser"]);

    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("agent.sqlite3"),
        Vec::<Arc<dyn ProviderAdapter>>::new(),
    )
    .pull_request_registry(registry)
    .build_services()
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(work.clone())
        .await
        .unwrap();

    // Push branch to real local bare remote first.
    let push_res = services
        .git
        .push_git_branch(GitPushBranchRequest {
            workspace_id: ws.id,
            worktree_path: None,
            operation_id: None,
            expected_branch: "feat/gitlab-nested".into(),
            remote_name: None,
            set_upstream: true,
            confirm_default_branch: false,
        })
        .await
        .unwrap();
    assert!(push_res.ok);

    // Prepare MR on ported custom host -> disambiguates as GitLab via `GITLAB_HOST` (zero `--hostname`).
    let prepared = services
        .pull_requests
        .prepare_pull_request(PreparePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
        })
        .await
        .unwrap();
    assert!(prepared.ready, "expected ready, got: {prepared:?}");
    assert_eq!(prepared.forge_kind, PullRequestForgeKind::GitLab);
    assert_eq!(prepared.host.as_deref(), Some("code.corp.internal:8443"));
    assert_eq!(
        prepared.repository_key.as_deref(),
        Some("team/sub/deep/service")
    );
    assert_eq!(prepared.gh_account.as_deref(), Some("ported-dev"));

    // 10c. Non-idempotent write op must NEVER blindly retry on 500 error.
    fs::write(
        glab_state.join("create_fail.json"),
        r#"{"stderr":"HTTP 500 Internal Server Error"}"#,
    )
    .unwrap();
    let create_err = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "feat: nested subgroup MR".into(),
            body: "Detailed MR body".into(),
            draft: true,
        })
        .await
        .expect_err("500 error must surface immediately without retrying");
    assert_eq!(
        create_err.code(),
        CommandFailureCode::PullRequestCommandFailed
    );
    let post_lines_after_err = fs::read_to_string(glab_state.join("create_posts.jsonl"))
        .unwrap()
        .lines()
        .count();
    assert_eq!(
        post_lines_after_err, 1,
        "non-idempotent MR POST must execute strictly once on failure"
    );

    // Clear simulated 500 failure -> create Draft MR succeeds and hydrates approvals + 20-capped child bridges.
    fs::remove_file(glab_state.join("create_fail.json")).unwrap();
    let created = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "feat: nested subgroup MR".into(),
            body: "Detailed MR body".into(),
            draft: true,
        })
        .await
        .unwrap();
    assert_eq!(created.outcome, CreatePullRequestOutcome::Created);
    let mr = &created.pull_request;
    assert_eq!(mr.forge_kind, PullRequestForgeKind::GitLab);
    assert_eq!(mr.number, 19);
    assert!(mr.is_draft);
    assert_eq!(mr.state, PullRequestState::Draft);
    assert_eq!(mr.title, "Draft: feat: nested subgroup MR");
    assert_eq!(mr.review_decision, PullRequestReviewDecision::Approved);
    assert_eq!(mr.checks_state, PullRequestChecksState::Failing);

    // Verify bounded child bridge expansion: 25 bridges -> strictly <= 20 child pipelines fetched & concurrency <= 4.
    let fetched_child_pipelines: std::collections::HashSet<String> =
        fs::read_to_string(glab_state.join("pipeline_fetches.log"))
            .unwrap()
            .lines()
            .filter_map(|line| {
                let mut parts = line.split(':');
                let proj = parts.next()?;
                let pipe_id = parts.next()?;
                (pipe_id != "100").then(|| format!("{proj}:{pipe_id}"))
            })
            .collect();
    assert_eq!(
        fetched_child_pipelines.len(),
        GITLAB_MAX_CHILD_PIPELINES,
        "expected exactly {GITLAB_MAX_CHILD_PIPELINES} child pipelines expanded from 25 bridges"
    );
    let peak_pipeline_conc = fs::read_to_string(glab_state.join("pipeline_concurrency.log"))
        .unwrap()
        .lines()
        .filter_map(|l| l.trim().parse::<usize>().ok())
        .max()
        .unwrap_or(0);
    assert!(
        (1..=GITLAB_PIPELINE_FETCH_CONCURRENCY).contains(&peak_pipeline_conc),
        "expected pipeline concurrency in 1..={GITLAB_PIPELINE_FETCH_CONCURRENCY}, got {peak_pipeline_conc}"
    );

    // 10d. Re-running `create_pull_request` dedupes the existing open MR (`OpenedExisting`, zero extra POST).
    let deduped = services
        .pull_requests
        .create_pull_request(CreatePullRequestRequest {
            workspace_id: ws.id,
            worktree_path: None,
            thread_id: None,
            target_remote: None,
            base_branch: "main".into(),
            title: "duplicate attempt".into(),
            body: String::new(),
            draft: false,
        })
        .await
        .unwrap();
    assert_eq!(deduped.outcome, CreatePullRequestOutcome::OpenedExisting);
    assert_eq!(deduped.pull_request.number, 19);
    assert_eq!(
        fs::read_to_string(glab_state.join("create_posts.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );

    // 10e. Unresolved discussions extraction (routes custom ported domain via host->forge cache without explicit forge_kind).
    let discussions = services
        .pull_requests
        .list_pull_request_review_threads(PullRequestReviewThreadsRequest {
            forge_kind: None,
            host: "code.corp.internal:8443".into(),
            repository_key: "team/sub/deep/service".into(),
            pr_number: 19,
        })
        .await
        .unwrap();
    assert_eq!(discussions.threads.len(), 1);
    assert_eq!(discussions.threads[0].id, "gl-disc-open");
    assert_eq!(discussions.threads[0].path, "src/parser.rs");
    assert_eq!(discussions.threads[0].line, Some(42));
    assert_eq!(discussions.threads[0].comments.len(), 1);

    // 10f. Failing job trace tail log cropped strictly to <= 16 KiB and <= 200 lines (including downstream child job URL!).
    let job_log = services
        .pull_requests
        .get_pull_request_check_log(PullRequestCheckLogRequest {
            forge_kind: Some(PullRequestForgeKind::GitLab),
            host: "code.corp.internal:8443".into(),
            repository_key: "team/sub/deep/service".into(),
            pr_number: 19,
            check_name: "child-test".into(),
            workflow_name: Some("bridge-1 / verify".into()),
            details_url: Some("https://code.corp.internal:8443/team/downstream/-/jobs/8001".into()),
        })
        .await
        .unwrap();
    assert!(job_log.available);
    assert!(job_log.truncated);
    assert_eq!(job_log.job_id, Some(8001));
    let excerpt = job_log.excerpt.as_deref().unwrap();
    assert!(excerpt.len() <= PR_CHECK_LOG_MAX_BYTES);
    assert!(excerpt.lines().count() <= PR_CHECK_LOG_MAX_LINES);
    assert!(excerpt.contains("FINAL_FAILURE_MARKER: assertion failed at src/parser.rs:42"));

    // External check degrades cleanly without failing.
    let external_log = services
        .pull_requests
        .get_pull_request_check_log(PullRequestCheckLogRequest {
            forge_kind: Some(PullRequestForgeKind::GitLab),
            host: "code.corp.internal:8443".into(),
            repository_key: "team/sub/deep/service".into(),
            pr_number: 19,
            check_name: "external/sonar".into(),
            workflow_name: None,
            details_url: Some("https://sonar.example.com/project/123".into()),
        })
        .await
        .unwrap();
    assert!(!external_log.available);
    assert_eq!(
        external_log.unavailable_reason,
        Some(PullRequestCheckLogUnavailableReason::NonGithubActions)
    );

    // 10g. Cross-fork MR creation sends `target_project_id` on source fork's URL-encoded endpoint.
    let fork_created = gitlab_provider
        .create_pull_request(CreateProviderPullRequestParams {
            host: "code.corp.internal:8443".into(),
            repository_key: "team/sub/deep/service".into(),
            head_branch: "feat/cross-fork".into(),
            head_owner: Some("fork-user".into()),
            head_repository_key: Some("fork-user/forks/service".into()),
            is_cross_repository: true,
            base_branch: "main".into(),
            title: "feat: cross-fork mr".into(),
            body: "fork body".into(),
            draft: false,
        })
        .await
        .unwrap();
    assert_eq!(fork_created.number, 19);
    let last_post: serde_json::Value = serde_json::from_str(
        fs::read_to_string(glab_state.join("create_posts.jsonl"))
            .unwrap()
            .lines()
            .last()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        last_post["endpoint"],
        "projects/fork-user%2Fforks%2Fservice/merge_requests"
    );
    assert_eq!(last_post["body"]["target_project_id"], 900);
    assert_eq!(last_post["gitlabHost"], "code.corp.internal:8443");
    assert!(last_post["hostnameArg"].is_null());

    // 10h. Verify EVERY ported-host invocation passed `GITLAB_HOST=code.corp.internal:8443` and NEVER `--hostname`.
    let invocations = fs::read_to_string(glab_state.join("invocations.jsonl")).unwrap();
    for line in invocations.lines() {
        let entry: serde_json::Value = serde_json::from_str(line).unwrap();
        if entry["gitlabHost"] == "code.corp.internal:8443" {
            let argv = entry["args"].as_array().unwrap();
            assert!(
                !argv.iter().any(|a| a == "--hostname"),
                "ported host invocation must never pass --hostname: {entry}"
            );
        }
    }

    // 10i. Bitbucket remains an honest `UnsupportedHost` downgrade with browser compare URL.
    let bb_root = dir.path().join("bitbucket");
    fs::create_dir_all(&bb_root).unwrap();
    let (_bb_bare, bb_work) =
        init_repo_with_bare_remote(&bb_root, Some("https://bitbucket.org/team/service.git"));
    run_git(&bb_work, &["checkout", "-b", "feat/bb-branch"]);
    let bb_ws = services.runtime.register_workspace(bb_work).await.unwrap();
    let bb_status = services
        .pull_requests
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: bb_ws.id,
            worktree_path: None,
            thread_id: None,
            force_refresh: false,
        })
        .await
        .unwrap();
    assert!(!bb_status.available);
    assert_eq!(
        bb_status.unavailable_reason,
        Some(PullRequestUnavailableReason::UnsupportedHost)
    );
    assert_eq!(bb_status.forge_kind, PullRequestForgeKind::Bitbucket);
    assert!(
        bb_status
            .compare_url
            .as_deref()
            .is_some_and(|u| u.contains("bitbucket.org/team/service/pull-requests/new"))
    );
}

/// Writes a cross-platform `core.sshCommand` wrapper routing `git fetch` to a local bare repo
/// with optional file-triggered auth failure (`ssh_fail_auth`) and delay (`ssh_delay_marker`).
fn configure_local_ssh_fetch_transport(work_repo: &Path, bare_repo: &Path, state_dir: &Path) {
    let ssh_script = state_dir.join("fake-ssh.sh");
    let body = format!(
        "#!/bin/sh\n\
if [ -f \"{state}/ssh_fail_auth\" ]; then\n\
  echo \"Permission denied (publickey).\" >&2\n\
  exit 128\n\
fi\n\
if [ -f \"{state}/ssh_delay_marker\" ]; then\n\
  touch \"{state}/ssh_started\"\n\
  sleep 15\n\
fi\n\
exec git-upload-pack \"{bare}\"\n",
        state = posix_path(state_dir),
        bare = posix_path(bare_repo),
    );
    write_git_hook(&ssh_script, &body);
    let ssh_cmd = format!("sh \"{}\"", posix_path(&ssh_script));
    run_git(work_repo, &["config", "core.sshCommand", &ssh_cmd]);
}

/// Writes a cross-platform fake `gh` CLI stub backed by Node.js/Bun for PR checkout acceptance tests.
fn write_pr_checkout_gh_stub(state_dir: &Path) -> PathBuf {
    fs::create_dir_all(state_dir).unwrap();
    let script_js = state_dir.join("fake-gh-checkout.mjs");
    let js_body = r#"import fs from "node:fs";
import path from "node:path";

const stateDir = process.env.PAMU_FAKE_GH_CHECKOUT_STATE;
const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("gh version 2.65.0 (2026-12-01)\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({
    hosts: {
      "github.com": [{ state: "success", active: true, login: "octocat" }]
    }
  }));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  const num = Number(args[2]);
  if (num === 404) {
    process.stderr.write("GraphQL: Could not resolve to a PullRequest with the number of 404.\n");
    process.exit(1);
  }
  const prs = JSON.parse(fs.readFileSync(path.join(stateDir, "prs.json"), "utf8"));
  const found = prs[String(num)];
  if (!found) {
    process.stderr.write(`GraphQL: Could not resolve to a PullRequest with the number of ${num}.\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(found));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write("[]");
  process.exit(0);
}

process.stderr.write(`unexpected gh args: ${args.join(" ")}\n`);
process.exit(1);
"#;
    fs::write(&script_js, js_body).unwrap();
    let js_runtime = pamu_platform::process::find_executable_in_path("node")
        .or_else(|| pamu_platform::process::find_executable_in_path("bun"))
        .expect("node or bun must be installed in PATH");

    #[cfg(windows)]
    {
        let bin = state_dir.join("gh.cmd");
        let script = format!(
            "@echo off\r\nset \"PAMU_FAKE_GH_CHECKOUT_STATE={}\"\r\n\"{}\" \"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        fs::write(&bin, script).unwrap();
        bin
    }
    #[cfg(not(windows))]
    {
        let bin = state_dir.join("gh");
        let script = format!(
            "#!/bin/sh\nexport PAMU_FAKE_GH_CHECKOUT_STATE=\"{}\"\nexec \"{}\" \"{}\" \"$@\"\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        write_git_hook(&bin, &script);
        bin
    }
}

/// Writes a cross-platform fake `glab` CLI stub backed by Node.js/Bun for MR checkout acceptance tests.
fn write_pr_checkout_glab_stub(state_dir: &Path) -> PathBuf {
    fs::create_dir_all(state_dir).unwrap();
    let script_js = state_dir.join("fake-glab-checkout.mjs");
    let js_body = r#"import fs from "node:fs";
import path from "node:path";

const stateDir = process.env.PAMU_FAKE_GLAB_CHECKOUT_STATE;
const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("glab version 1.53.0 (2026-12-01)\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write("gitlab.example.com\n  ✓ Logged in to gitlab.example.com as dev (config)\n");
  process.exit(0);
}

if (args[0] === "api") {
  const endpoint = args[args.length - 1];
  const mrMatch = endpoint.match(/^projects\/team%2Fsub%2Fservice\/merge_requests\/(\d+)$/);
  if (mrMatch) {
    const iid = mrMatch[1];
    const mrs = JSON.parse(fs.readFileSync(path.join(stateDir, "mrs.json"), "utf8"));
    const found = mrs[iid];
    if (!found) {
      process.stderr.write("404 Not Found\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(found));
    process.exit(0);
  }
  if (endpoint.endsWith("/approvals")) {
    process.stdout.write(JSON.stringify({ approved: true, approved_by: [{ user: { username: "reviewer" } }] }));
    process.exit(0);
  }
  const endpointPath = endpoint.split("?")[0];
  if (endpointPath.includes("/pipelines/") && endpointPath.endsWith("/jobs")) {
    process.stdout.write(JSON.stringify([
      { id: 101, name: "unit-tests", stage: "test", status: "success", allow_failure: false, web_url: "https://gitlab.example.com/team/sub/service/-/jobs/101" }
    ]));
    process.exit(0);
  }
  if (endpointPath.includes("/pipelines/") && endpointPath.endsWith("/bridges")) {
    process.stdout.write("[]");
    process.exit(0);
  }
  if (endpoint.startsWith("projects/team%2Fsub%2Fservice/merge_requests?")) {
    process.stdout.write("[]");
    process.exit(0);
  }
}

process.stderr.write(`unexpected glab args: ${args.join(" ")}\n`);
process.exit(1);
"#;
    fs::write(&script_js, js_body).unwrap();
    let js_runtime = pamu_platform::process::find_executable_in_path("node")
        .or_else(|| pamu_platform::process::find_executable_in_path("bun"))
        .expect("node or bun must be installed in PATH");

    #[cfg(windows)]
    {
        let bin = state_dir.join("glab.cmd");
        let script = format!(
            "@echo off\r\nset \"PAMU_FAKE_GLAB_CHECKOUT_STATE={}\"\r\n\"{}\" \"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        fs::write(&bin, script).unwrap();
        bin
    }
    #[cfg(not(windows))]
    {
        let bin = state_dir.join("glab");
        let script = format!(
            "#!/bin/sh\nexport PAMU_FAKE_GLAB_CHECKOUT_STATE=\"{}\"\nexec \"{}\" \"{}\" \"$@\"\n",
            state_dir.display(),
            js_runtime.display(),
            script_js.display()
        );
        write_git_hook(&bin, &script);
        bin
    }
}

/// Counts existing `refs/pamu/pr-fetch/*` refs in `repo` (must be 0 after completion/failure/cancel).
fn count_pr_fetch_temp_refs(repo: &Path) -> usize {
    let out = run_git(
        repo,
        &["for-each-ref", "--format=%(refname)", "refs/pamu/pr-fetch"],
    );
    out.lines().filter(|line| !line.trim().is_empty()).count()
}

/// End-to-end black-box acceptance test for Ticket #282 PR / MR checkout into managed worktrees:
/// covers GitHub `#123`, full GitHub URL fork collision (`main` -> `pamu/pr-77-<hex>`) with live
/// branch status resolution, GitLab `!45` + nested subgroup MR URL, `.worktreeinclude` & setup
/// discovery, auto thread<->PR/MR linking (`source = Linked`), error/auth atomic rollback, and
/// mid-fetch cooperative cancellation + `RuntimeExitSummary.active_git_deliveries` barrier.
#[tokio::test]
async fn pr_and_mr_worktree_checkout_acceptance_covers_github_gitlab_collisions_rollback_and_cancellation()
 {
    let dir = tempfile::tempdir().unwrap();
    let wt_root = dir.path().join("managed-worktrees");
    fs::create_dir_all(&wt_root).unwrap();

    // 1. Set up GitHub local + bare repo with `refs/pull/123/head` and `refs/pull/77/head`.
    let gh_dir = dir.path().join("gh-repo");
    let gh_state = dir.path().join("gh-state");
    fs::create_dir_all(&gh_dir).unwrap();
    fs::create_dir_all(&gh_state).unwrap();
    let (gh_bare, gh_work) =
        init_repo_with_bare_remote(&gh_dir, Some("git@github.com:org/repo.git"));
    configure_local_ssh_fetch_transport(&gh_work, &gh_bare, &gh_state);
    fs::write(gh_work.join(".worktreeinclude"), ".env.local\n").unwrap();
    fs::write(gh_work.join(".env.local"), "SECRET_DEV=1\n").unwrap();
    fs::create_dir_all(gh_work.join(".pamu")).unwrap();
    fs::write(
        gh_work.join(".pamu/worktree-setup.json"),
        r#"{"setupCommand":"echo ready"}"#,
    )
    .unwrap();
    run_git(&gh_work, &["add", ".pamu/worktree-setup.json"]);
    run_git(&gh_work, &["commit", "-m", "chore: add worktree setup"]);

    let main_sha = run_git(&gh_work, &["rev-parse", "main"]);
    // Create PR #123 commit and push into bare repo's `refs/pull/123/head` (without keeping local branch).
    run_git(&gh_work, &["checkout", "-b", "tmp-pr-123"]);
    fs::write(gh_work.join("pr123.txt"), "from pr 123\n").unwrap();
    run_git(&gh_work, &["add", "pr123.txt"]);
    run_git(&gh_work, &["commit", "-m", "feat: pr 123"]);
    let pr123_sha = run_git(&gh_work, &["rev-parse", "HEAD"]);
    run_git(
        &gh_work,
        &["push", &posix_path(&gh_bare), "HEAD:refs/pull/123/head"],
    );
    // Create fork PR #77 commit (headBranch == `main`!) and push to `refs/pull/77/head`.
    run_git(&gh_work, &["checkout", "main"]);
    run_git(&gh_work, &["checkout", "-b", "tmp-pr-77"]);
    fs::write(gh_work.join("fork77.txt"), "from fork pr 77\n").unwrap();
    run_git(&gh_work, &["add", "fork77.txt"]);
    run_git(&gh_work, &["commit", "-m", "feat: fork pr 77"]);
    let pr77_sha = run_git(&gh_work, &["rev-parse", "HEAD"]);
    run_git(
        &gh_work,
        &["push", &posix_path(&gh_bare), "HEAD:refs/pull/77/head"],
    );
    run_git(&gh_work, &["checkout", "main"]);
    run_git(&gh_work, &["branch", "-D", "tmp-pr-123"]);
    run_git(&gh_work, &["branch", "-D", "tmp-pr-77"]);

    fs::write(
        gh_state.join("prs.json"),
        serde_json::json!({
            "123": {
                "number": 123,
                "title": "Add PR checkout",
                "url": "https://github.com/org/repo/pull/123",
                "state": "OPEN",
                "isDraft": false,
                "headRefName": "feat/pr-123",
                "baseRefName": "main",
                "author": { "login": "octocat" },
                "reviewDecision": "APPROVED",
                "mergeable": "MERGEABLE",
                "latestReviews": [],
                "reviewRequests": [],
                "statusCheckRollup": [
                    { "__typename": "CheckRun", "name": "ci/test", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://github.com/org/repo/actions/runs/1/job/2" }
                ],
                "updatedAt": "2026-12-04T10:00:00Z"
            },
            "77": {
                "number": 77,
                "title": "Fork PR on main branch",
                "url": "https://github.com/org/repo/pull/77",
                "state": "OPEN",
                "isDraft": false,
                "headRefName": "main",
                "baseRefName": "main",
                "author": { "login": "contributor" },
                "reviewDecision": "CHANGES_REQUESTED",
                "mergeable": "MERGEABLE",
                "latestReviews": [],
                "reviewRequests": [],
                "statusCheckRollup": [
                    { "__typename": "CheckRun", "name": "ci/lint", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://github.com/org/repo/actions/runs/3/job/4" }
                ],
                "updatedAt": "2026-12-04T10:05:00Z"
            }
        })
        .to_string(),
    )
    .unwrap();

    // 2. Set up GitLab local + bare repo with nested subgroups and `refs/merge-requests/45/head`.
    let gl_dir = dir.path().join("gl-repo");
    let gl_state = dir.path().join("gl-state");
    fs::create_dir_all(&gl_dir).unwrap();
    fs::create_dir_all(&gl_state).unwrap();
    let (gl_bare, gl_work) =
        init_repo_with_bare_remote(&gl_dir, Some("git@gitlab.example.com:team/sub/service.git"));
    configure_local_ssh_fetch_transport(&gl_work, &gl_bare, &gl_state);
    run_git(&gl_work, &["checkout", "-b", "tmp-mr-45"]);
    fs::write(gl_work.join("mr45.txt"), "from gitlab mr 45\n").unwrap();
    run_git(&gl_work, &["add", "mr45.txt"]);
    run_git(&gl_work, &["commit", "-m", "feat: mr 45"]);
    let mr45_sha = run_git(&gl_work, &["rev-parse", "HEAD"]);
    run_git(
        &gl_work,
        &[
            "push",
            &posix_path(&gl_bare),
            "HEAD:refs/merge-requests/45/head",
        ],
    );
    run_git(&gl_work, &["checkout", "main"]);
    run_git(&gl_work, &["branch", "-D", "tmp-mr-45"]);

    fs::write(
        gl_state.join("mrs.json"),
        serde_json::json!({
            "45": {
                "iid": 45,
                "web_url": "https://gitlab.example.com/team/sub/service/-/merge_requests/45",
                "title": "GitLab nested MR 45",
                "state": "opened",
                "draft": false,
                "source_branch": "feat/gitlab-45",
                "target_branch": "main",
                "author": { "username": "dev" },
                "reviewers": [],
                "has_conflicts": false,
                "detailed_merge_status": "mergeable",
                "updated_at": "2026-12-04T10:10:00Z",
                "head_pipeline": { "id": 500, "project_id": 1, "status": "success" }
            }
        })
        .to_string(),
    )
    .unwrap();

    // 3. Boot RuntimeServices with real fake `gh` + `glab` providers and managed worktree root.
    let gh_bin = write_pr_checkout_gh_stub(&gh_state);
    let glab_bin = write_pr_checkout_glab_stub(&gl_state);
    let gh_provider = Arc::new(GitHubCliProvider::new(GhBinaryPolicy::Custom(gh_bin)));
    let gl_provider = Arc::new(GitLabCliProvider::new(GlabBinaryPolicy::Custom(glab_bin)));
    let pr_registry = PullRequestProviderRegistry::new()
        .with_github(gh_provider)
        .with_gitlab(gl_provider);

    let services = Arc::new(
        pamu_agent_runtime::RuntimeBuilder::new(
            dir.path().join("runtime.sqlite3"),
            [WritingAgentAdapter::new("noop.txt", "ok") as Arc<dyn ProviderAdapter>],
        )
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root.clone()])))
        .pull_request_registry(pr_registry)
        .build_services()
        .unwrap(),
    );
    let gh_ws = services
        .runtime
        .register_workspace(gh_work.clone())
        .await
        .unwrap();
    let gl_ws = services
        .runtime
        .register_workspace(gl_work.clone())
        .await
        .unwrap();

    let thread_opts = || CheckoutPullRequestThreadOptions {
        provider: ProviderLaunchSpec {
            provider: "delivery-agent-fixture".into(),
            instance_id: Some("delivery-agent-fixture".into()),
            executable_path: None,
            server_url: None,
            provider_config: None,
        },
        instance_id: Some("delivery-agent-fixture".into()),
        permission_mode: Some(PermissionMode::ReadOnly),
        model_id: None,
        reasoning_effort: None,
    };

    // 4. GitHub `#123` checkout: verifies fetch, branch preservation, `.worktreeinclude`, setup discovery,
    // auto thread link (`source = Linked`), live PR status, and zero leftover temp fetch refs.
    let gh_123 = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "#123".into(),
                operation_id: None,
                branch_name: None,
                thread: Some(thread_opts()),
            },
        )
        .await
        .unwrap();
    assert_eq!(gh_123.pull_request.number, 123);
    assert_eq!(gh_123.worktree.branch.as_deref(), Some("feat/pr-123"));
    assert!(!gh_123.branch_renamed_on_collision);
    assert_eq!(
        run_git(Path::new(&gh_123.worktree.path), &["rev-parse", "HEAD"]),
        pr123_sha
    );
    assert_eq!(
        fs::read_to_string(Path::new(&gh_123.worktree.path).join(".env.local")).unwrap(),
        "SECRET_DEV=1\n"
    );
    assert_eq!(
        gh_123
            .bootstrap
            .setup_hook
            .as_ref()
            .map(|h| h.command.as_str()),
        Some("echo ready")
    );
    let thread_123 = gh_123.thread.as_ref().expect("auto-created thread");
    let link_123 = gh_123.thread_link.as_ref().expect("auto-created link");
    assert_eq!(link_123.source, PullRequestLinkSource::Linked);
    assert_eq!(link_123.pr_number, 123);
    let linked_threads_123 = services
        .pull_requests
        .list_pull_request_linked_threads(PullRequestLinkedThreadsRequest {
            workspace_id: Some(gh_ws.id),
            host: "github.com".into(),
            repository_key: "org/repo".into(),
            pr_number: 123,
        })
        .await
        .unwrap();
    assert_eq!(linked_threads_123.len(), 1);
    assert_eq!(linked_threads_123[0].thread_id, thread_123.id);
    assert_eq!(count_pr_fetch_temp_refs(&gh_work), 0);

    // 5. Fork PR #77 via full GitHub URL whose head branch is `main` (collides with local `main`):
    // allocates `pamu/pr-77-<hex>`, keeps local `main` intact, and live PR status resolves PR #77!
    let gh_77 = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "https://github.com/org/repo/pull/77/files".into(),
                operation_id: None,
                branch_name: None,
                thread: Some(thread_opts()),
            },
        )
        .await
        .unwrap();
    assert!(gh_77.branch_renamed_on_collision);
    let gh_77_branch = gh_77.worktree.branch.as_deref().unwrap_or("");
    assert!(
        gh_77_branch.starts_with("pamu/pr-77-"),
        "expected collision-free pamu/pr-77-<hex>, got {gh_77_branch}"
    );
    assert_eq!(
        run_git(Path::new(&gh_77.worktree.path), &["rev-parse", "HEAD"]),
        pr77_sha
    );
    assert_eq!(
        run_git(&gh_work, &["rev-parse", "main"]),
        main_sha,
        "local main must never be clobbered by fork PR checkout"
    );
    let live_77 = services
        .pull_requests
        .get_branch_pull_request(BranchPullRequestStatusRequest {
            workspace_id: gh_ws.id,
            worktree_path: Some(gh_77.worktree.path.clone()),
            thread_id: gh_77.thread.as_ref().map(|t| t.id),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(live_77.available);
    let live_77_pr = live_77
        .pull_request
        .expect("renamed fork branch must still resolve PR #77 via branch.<name>.pamu-pr-ref");
    assert_eq!(live_77_pr.number, 77);
    assert_eq!(live_77_pr.checks_state, PullRequestChecksState::Failing);
    assert_eq!(
        live_77_pr.review_decision,
        PullRequestReviewDecision::ChangesRequested
    );
    assert_eq!(count_pr_fetch_temp_refs(&gh_work), 0);

    // 6. GitLab `!45` + full nested-subgroup MR URL checkout (`refs/merge-requests/45/head`).
    let gl_45 = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gl_ws.id,
                reference: "!45".into(),
                operation_id: None,
                branch_name: None,
                thread: Some(thread_opts()),
            },
        )
        .await
        .unwrap();
    assert_eq!(gl_45.pull_request.forge_kind, PullRequestForgeKind::GitLab);
    assert_eq!(gl_45.worktree.branch.as_deref(), Some("feat/gitlab-45"));
    assert!(!gl_45.branch_renamed_on_collision);
    assert_eq!(
        run_git(Path::new(&gl_45.worktree.path), &["rev-parse", "HEAD"]),
        mr45_sha
    );
    assert_eq!(
        gl_45.thread_link.as_ref().unwrap().source,
        PullRequestLinkSource::Linked
    );

    // Second checkout of the same MR via full nested-subgroup URL collides on `feat/gitlab-45`
    // and allocates `pamu/mr-45-<hex>`.
    let gl_45_url = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gl_ws.id,
                reference: "https://gitlab.example.com/team/sub/service/-/merge_requests/45".into(),
                operation_id: None,
                branch_name: None,
                thread: None,
            },
        )
        .await
        .unwrap();
    assert!(gl_45_url.branch_renamed_on_collision);
    assert!(
        gl_45_url
            .worktree
            .branch
            .as_deref()
            .is_some_and(|b| b.starts_with("pamu/mr-45-"))
    );
    assert_eq!(count_pr_fetch_temp_refs(&gl_work), 0);

    // 7. Error & rollback matrix: invalid ref, repo mismatch, 404, and git fetch auth failure
    // leave zero extra directories in managed worktree root and zero temp fetch refs.
    let wt_entries_before = fs::read_dir(&wt_root).unwrap().count();
    let invalid_err = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "not-a-valid-pr".into(),
                operation_id: None,
                branch_name: None,
                thread: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        invalid_err.code(),
        CommandFailureCode::PullRequestInvalidReference
    );

    let mismatch_err = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "https://github.com/other-org/other-repo/pull/123".into(),
                operation_id: None,
                branch_name: None,
                thread: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        mismatch_err.code(),
        CommandFailureCode::PullRequestRepositoryMismatch
    );

    let not_found_err = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "#404".into(),
                operation_id: None,
                branch_name: None,
                thread: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        not_found_err.code(),
        CommandFailureCode::PullRequestNotFound
    );

    fs::write(gh_state.join("ssh_fail_auth"), "1").unwrap();
    let auth_err = services
        .pull_requests
        .checkout_pull_request_worktree(
            &services.worktrees,
            CheckoutPullRequestWorktreeRequest {
                workspace_id: gh_ws.id,
                reference: "#123".into(),
                operation_id: None,
                branch_name: None,
                thread: None,
            },
        )
        .await
        .unwrap_err();
    fs::remove_file(gh_state.join("ssh_fail_auth")).unwrap();
    assert_eq!(auth_err.code(), CommandFailureCode::GitPushAuthFailed);
    assert_eq!(fs::read_dir(&wt_root).unwrap().count(), wt_entries_before);
    assert_eq!(count_pr_fetch_temp_refs(&gh_work), 0);

    // 8. Mid-fetch cooperative cancellation + `RuntimeExitSummary.active_git_deliveries` barrier.
    fs::write(gh_state.join("ssh_delay_marker"), "1").unwrap();
    let cancel_op_id = Uuid::new_v4();
    let services_clone = Arc::clone(&services);
    let cancel_task = tokio::spawn(async move {
        services_clone
            .pull_requests
            .checkout_pull_request_worktree(
                &services_clone.worktrees,
                CheckoutPullRequestWorktreeRequest {
                    workspace_id: gh_ws.id,
                    reference: "#123".into(),
                    operation_id: Some(cancel_op_id),
                    branch_name: None,
                    thread: None,
                },
            )
            .await
    });

    let started_marker = gh_state.join("ssh_started");
    let wait_deadline = Instant::now() + Duration::from_secs(10);
    while !started_marker.exists() && Instant::now() < wait_deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        started_marker.exists(),
        "fake ssh fetch process must start before cancellation"
    );

    let exit_summary = services.runtime.exit_summary().await;
    let cancel_op_str = cancel_op_id.to_string();
    assert!(
        exit_summary.active_git_deliveries.iter().any(|item| {
            item.operation_id == cancel_op_str && item.kind == GitDeliveryKind::CheckoutPullRequest
        }),
        "in-flight PR checkout fetch must appear in RuntimeExitSummary.active_git_deliveries"
    );
    assert!(
        exit_summary
            .active_worktree_creations
            .iter()
            .any(|item| item.operation_id == cancel_op_id),
        "in-flight PR checkout must appear in active_worktree_creations"
    );

    assert!(services.worktrees.cancel_creation(cancel_op_id));
    let cancel_result = tokio::time::timeout(Duration::from_secs(10), cancel_task)
        .await
        .expect("cancelled checkout must finish promptly")
        .unwrap()
        .expect_err("cancelled checkout must return WorktreeCreateCancelled");
    fs::remove_file(gh_state.join("ssh_delay_marker")).unwrap();
    assert_eq!(
        cancel_result.code(),
        CommandFailureCode::WorktreeCreateCancelled
    );
    let after_cancel_summary = services.runtime.exit_summary().await;
    assert!(after_cancel_summary.active_git_deliveries.is_empty());
    assert!(after_cancel_summary.active_worktree_creations.is_empty());
    assert_eq!(fs::read_dir(&wt_root).unwrap().count(), wt_entries_before);
    assert_eq!(count_pr_fetch_temp_refs(&gh_work), 0);
}
