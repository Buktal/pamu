//! Controlled non-force `git push` subprocess execution enforcing explicit refspecs,
//! user-native Git/SSH credential reuse, 5-minute timeout, 2 MiB per-stream output cap,
//! cooperative cancellation with full process-tree reclamation, and redacted stderr classification.

use std::{collections::VecDeque, path::Path, process::Stdio, sync::Arc, time::Duration};

use pamu_platform::process::{
    DEFAULT_PIPE_DRAIN_TIMEOUT, ManagedChild, command as build_tokio_process_command,
};
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};
use tokio_util::task::AbortOnDropHandle;

use crate::{
    GitError, RuntimeError,
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryGuard, ActiveGitDeliveryRegistry, GitDeliveryKind,
        GitPushBounds, GitPushBranchRequest, GitPushFailureKind, GitPushPreview,
        PushInvalidationTargets,
    },
    workspace::ResolvedExecutionRoot,
};

use super::{
    cli::{GitCli, ResolvedRepository, apply_interactive_remote_git_env_async},
    diff::unavailable_reason_to_error,
    remote::{ResolvedPushPlan, resolve_push_plan},
    status::collect_status_for_resolved,
    types::{GitPushBranchResult, GitStatusSummary},
};

/// Maximum UTF-8 bytes returned inside `GitPushBranchResult.output_excerpt` for UI diagnostics.
const PUSH_OUTPUT_EXCERPT_MAX_BYTES: usize = 32 * 1024;

/// Maximum time to drain stdout/stderr pipes after cancelling or timing out a `git push` child tree,
/// preventing detached hook descendants that keep pipe FDs open from stalling cancellation indefinitely.
const CANCELLED_STREAM_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Parameters required to execute one controlled non-force `git push` subprocess.
pub(crate) struct ControlledPushParams<'a> {
    pub git_binary: &'a Path,
    pub repo_root: &'a Path,
    pub remote_name: &'a str,
    pub expected_branch: &'a str,
    pub target_branch: &'a str,
    pub set_upstream: bool,
    pub bounds: GitPushBounds,
}

/// Raw structured outcome of a controlled `git push` subprocess execution.
#[derive(Clone, Debug)]
pub(crate) struct ControlledPushOutcome {
    pub ok: bool,
    pub failure_kind: Option<GitPushFailureKind>,
    pub output_excerpt: Option<String>,
    pub output_truncated: bool,
    pub message: Option<String>,
}

/// Complete push execution report returned to `GitService::push_git_branch` for post-push hooks.
pub(crate) struct PushExecutionReport {
    pub result: GitPushBranchResult,
    pub repo_root_str: String,
    pub invalidation: Option<PushInvalidationTargets>,
}

/// Resolves repository geometry and pre-flight push plan on Tokio's blocking pool.
async fn resolve_repo_and_plan_blocking(
    cli: Arc<GitCli>,
    exec_path: std::path::PathBuf,
    remote_override: Option<String>,
) -> Result<(ResolvedRepository, Result<ResolvedPushPlan, GitPushPreview>), RuntimeError> {
    tokio::task::spawn_blocking(move || {
        let repo = cli
            .resolve_repository(&exec_path)
            .map_err(unavailable_reason_to_error)?;
        let plan = resolve_push_plan(&cli, &repo.repo_root, remote_override.as_deref())?;
        Ok::<_, RuntimeError>((repo, plan))
    })
    .await
    .map_err(|_| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            "git resolve push plan task failed",
        )))
    })?
}

/// Collects deduplicated fetch/push remote URLs and local/target branch names for PR cache invalidation.
pub(crate) fn build_push_invalidation_targets(plan: &ResolvedPushPlan) -> PushInvalidationTargets {
    let mut remote_urls = Vec::new();
    for candidate in [
        plan.raw_fetch_url.as_deref(),
        Some(plan.raw_remote_url.as_str()),
    ]
    .into_iter()
    .flatten()
    {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && !remote_urls.iter().any(|existing| existing == trimmed) {
            remote_urls.push(trimmed.to_string());
        }
    }

    let mut branches = Vec::new();
    for candidate in [plan.local_branch.as_str(), plan.target_branch.as_str()] {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && !branches.iter().any(|existing| existing == trimmed) {
            branches.push(trimmed.to_string());
        }
    }

    PushInvalidationTargets {
        remote_urls,
        branches,
    }
}

/// Builds the settled `PushExecutionReport` from a completed subprocess outcome and refreshed status summary.
fn build_settled_push_report(
    operation_id: String,
    repo_root_str: String,
    plan: ResolvedPushPlan,
    outcome: ControlledPushOutcome,
    set_upstream: bool,
    summary: GitStatusSummary,
) -> PushExecutionReport {
    let invalidation = outcome.ok.then(|| build_push_invalidation_targets(&plan));
    let result = GitPushBranchResult {
        ok: outcome.ok,
        operation_id,
        failure_kind: outcome.failure_kind,
        remote_name: Some(plan.remote_name),
        remote_url: (!plan.redacted_remote_url.is_empty()).then_some(plan.redacted_remote_url),
        local_branch: Some(plan.local_branch),
        target_branch: Some(plan.target_branch),
        upstream_branch: summary.upstream_branch.clone(),
        set_upstream,
        output_excerpt: outcome.output_excerpt,
        output_truncated: outcome.output_truncated,
        message: outcome.message,
        summary,
    };
    PushExecutionReport {
        result,
        repo_root_str,
        invalidation,
    }
}

/// Executes pre-flight branch/default-branch validation, registers the active delivery guard,
/// runs controlled non-force `git push`, invalidates repo cache on success, and refreshes status.
pub(crate) async fn run_push_for_resolved_root(
    cli: Arc<GitCli>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    bounds: GitPushBounds,
    resolved_root: &ResolvedExecutionRoot,
    request: &GitPushBranchRequest,
    operation_id: String,
    expected_branch: &str,
) -> Result<PushExecutionReport, RuntimeError> {
    let (repo, plan_or_unavailable) = resolve_repo_and_plan_blocking(
        Arc::clone(&cli),
        resolved_root.execution_path.clone(),
        request.remote_name.clone(),
    )
    .await?;

    let plan = match plan_or_unavailable {
        Ok(plan) => plan,
        Err(unavailable) => {
            let repo_root_str = repo.repo_root_str.clone();
            let summary = refresh_summary_blocking(cli, resolved_root.workspace_id, repo).await?;
            return Ok(PushExecutionReport {
                result: build_unavailable_push_result(operation_id, unavailable, summary),
                repo_root_str,
                invalidation: None,
            });
        }
    };

    if plan.local_branch != expected_branch {
        let repo_root_str = repo.repo_root_str.clone();
        let summary = refresh_summary_blocking(cli, resolved_root.workspace_id, repo).await?;
        return Ok(PushExecutionReport {
            result: build_branch_changed_push_result(operation_id, plan, expected_branch, summary),
            repo_root_str,
            invalidation: None,
        });
    }

    if plan.is_default_branch && !request.confirm_default_branch {
        return Err(RuntimeError::Git(
            GitError::PushDefaultBranchConfirmationRequired,
        ));
    }

    let git_binary = cli
        .resolve_binary()
        .ok_or(RuntimeError::Git(GitError::Unavailable))?;
    let delivery_guard = delivery_registry.register(ActiveGitDeliveryEntry {
        operation_id: operation_id.clone(),
        kind: GitDeliveryKind::Push,
        workspace_id: resolved_root.workspace_id,
        execution_root: resolved_root.execution_path.to_string_lossy().into_owned(),
        branch_name: Some(plan.local_branch.clone()),
        remote_name: Some(plan.remote_name.clone()),
    });
    let outcome = execute_controlled_push(
        ControlledPushParams {
            git_binary: &git_binary,
            repo_root: &repo.repo_root,
            remote_name: &plan.remote_name,
            expected_branch,
            target_branch: &plan.target_branch,
            set_upstream: request.set_upstream,
            bounds,
        },
        &delivery_guard,
    )
    .await?;
    drop(delivery_guard);

    if outcome.ok {
        cli.invalidate_repo_cache(&repo.repo_root);
    }

    let repo_root_str = repo.repo_root_str.clone();
    let summary = refresh_summary_blocking(cli, resolved_root.workspace_id, repo).await?;
    Ok(build_settled_push_report(
        operation_id,
        repo_root_str,
        plan,
        outcome,
        request.set_upstream,
        summary,
    ))
}

/// Refreshes `GitStatusSummary` on Tokio's blocking pool after a push attempt settles.
async fn refresh_summary_blocking(
    cli: Arc<GitCli>,
    workspace_id: uuid::Uuid,
    repo: ResolvedRepository,
) -> Result<GitStatusSummary, RuntimeError> {
    tokio::task::spawn_blocking(move || {
        Ok::<_, RuntimeError>(
            collect_status_for_resolved(&cli, workspace_id, &repo, false)?.summary,
        )
    })
    .await
    .map_err(|_| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            "git post-push status task failed",
        )))
    })?
}

/// Builds a non-throwing failed `GitPushBranchResult` when pre-flight push planning is unavailable.
fn build_unavailable_push_result(
    operation_id: String,
    unavailable: GitPushPreview,
    summary: GitStatusSummary,
) -> GitPushBranchResult {
    GitPushBranchResult {
        ok: false,
        operation_id,
        failure_kind: unavailable.failure_kind,
        remote_name: unavailable.remote_name,
        remote_url: unavailable.remote_url,
        local_branch: unavailable.local_branch,
        target_branch: unavailable.target_branch,
        upstream_branch: unavailable.upstream_branch,
        set_upstream: false,
        output_excerpt: None,
        output_truncated: false,
        message: unavailable.message,
        summary,
    }
}

/// Builds a `BranchChanged` failure result when HEAD moved away from `expected_branch` before push.
fn build_branch_changed_push_result(
    operation_id: String,
    plan: ResolvedPushPlan,
    expected_branch: &str,
    summary: GitStatusSummary,
) -> GitPushBranchResult {
    GitPushBranchResult {
        ok: false,
        operation_id,
        failure_kind: Some(GitPushFailureKind::BranchChanged),
        remote_name: Some(plan.remote_name),
        remote_url: (!plan.redacted_remote_url.is_empty()).then_some(plan.redacted_remote_url),
        local_branch: Some(plan.local_branch.clone()),
        target_branch: Some(plan.target_branch),
        upstream_branch: plan.upstream_branch,
        set_upstream: false,
        output_excerpt: None,
        output_truncated: false,
        message: Some(format!(
            "Checked out branch '{}' does not match expected branch '{}'",
            plan.local_branch, expected_branch
        )),
        summary,
    }
}

/// Captured bounded stream result from one subprocess pipe.
pub(super) struct BoundedStreamResult {
    pub(super) text: String,
    pub(super) truncated: bool,
}

/// Spawns and monitors a non-force `git push` using explicit refspecs, reclaiming the entire
/// child process tree on user cancellation or timeout while redacting embedded URL credentials.
pub(crate) async fn execute_controlled_push(
    params: ControlledPushParams<'_>,
    delivery_guard: &ActiveGitDeliveryGuard,
) -> Result<ControlledPushOutcome, RuntimeError> {
    if delivery_guard.is_cancelled() {
        return Ok(cancelled_push_outcome(None, false));
    }

    let command = build_push_command(&params);
    let mut child = ManagedChild::spawn(command).map_err(|error| {
        RuntimeError::Git(GitError::PushFailed(redact_url(
            &error,
            UrlRedactionPolicy::GitRemote,
        )))
    })?;

    let stdout_pipe = child.take_stdout();
    let stderr_pipe = child.take_stderr();
    let max_bytes = params.bounds.max_output_bytes;
    let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
        read_bounded_push_stream(stdout_pipe, max_bytes).await
    }));
    let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
        read_bounded_push_stream(stderr_pipe, max_bytes).await
    }));

    let wait_state = tokio::select! {
        biased;
        _ = delivery_guard.cancelled() => PushWaitState::Cancelled,
        _ = tokio::time::sleep(params.bounds.timeout) => PushWaitState::TimedOut,
        status = child.wait() => PushWaitState::Exited(status),
    };

    settle_controlled_push_outcome(
        wait_state,
        &mut child,
        stdout_task,
        stderr_task,
        params.bounds.timeout,
    )
    .await
}

/// Wait outcome for one spawned `git push` child process.
enum PushWaitState {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Reclaims any running child tree, drains bounded pipe tasks, and classifies push outcomes.
async fn settle_controlled_push_outcome(
    wait_state: PushWaitState,
    child: &mut ManagedChild,
    stdout_task: AbortOnDropHandle<BoundedStreamResult>,
    stderr_task: AbortOnDropHandle<BoundedStreamResult>,
    push_timeout: Duration,
) -> Result<ControlledPushOutcome, RuntimeError> {
    match wait_state {
        PushWaitState::Cancelled => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_push_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            Ok(cancelled_push_outcome(
                format_redacted_output_excerpt(&stdout.text, &stderr.text),
                stdout.truncated || stderr.truncated,
            ))
        }
        PushWaitState::TimedOut => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_push_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            Ok(ControlledPushOutcome {
                ok: false,
                failure_kind: Some(GitPushFailureKind::Timeout),
                output_excerpt: format_redacted_output_excerpt(&stdout.text, &stderr.text),
                output_truncated: stdout.truncated || stderr.truncated,
                message: Some(format!(
                    "Git push timed out after {} seconds",
                    push_timeout.as_secs().max(1)
                )),
            })
        }
        PushWaitState::Exited(Ok(status)) => {
            let (stdout, stderr) =
                drain_push_streams_bounded(stdout_task, stderr_task, DEFAULT_PIPE_DRAIN_TIMEOUT)
                    .await;
            let output_truncated = stdout.truncated || stderr.truncated;
            let output_excerpt = format_redacted_output_excerpt(&stdout.text, &stderr.text);
            if status.success() {
                return Ok(ControlledPushOutcome {
                    ok: true,
                    failure_kind: None,
                    output_excerpt,
                    output_truncated,
                    message: None,
                });
            }
            let (failure_kind, message) = classify_git_push_failure(&stderr.text);
            Ok(ControlledPushOutcome {
                ok: false,
                failure_kind: Some(failure_kind),
                output_excerpt,
                output_truncated,
                message: Some(message.to_string()),
            })
        }
        PushWaitState::Exited(Err(error)) => {
            let _ = child.kill_tree().await;
            let _ = drain_push_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            Err(RuntimeError::Git(GitError::PushFailed(redact_url(
                &error.to_string(),
                UrlRedactionPolicy::GitRemote,
            ))))
        }
    }
}

/// Builds a non-force `git push` `Command` with explicit refspec and user-native credential env.
fn build_push_command(params: &ControlledPushParams<'_>) -> Command {
    let mut command = build_tokio_process_command(params.git_binary);
    command
        .current_dir(params.repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .arg("-c")
        .arg("safe.bareRepository=explicit")
        .arg("-c")
        .arg("core.longpaths=true")
        .arg("push");

    // Never allow `--force` or `--force-with-lease`; only optional `--set-upstream` is permitted.
    if params.set_upstream {
        command.arg("--set-upstream");
    }

    let refspec = format!(
        "refs/heads/{}:refs/heads/{}",
        params.expected_branch, params.target_branch
    );
    command.arg("--").arg(params.remote_name).arg(refspec);

    apply_interactive_remote_git_env_async(&mut command);

    command
}

/// Reads an async pipe up to `max_bytes`, draining overflow without deadlocking the child process.
/// When overflow occurs, retains a bounded diagnostic tail (up to `PUSH_OUTPUT_EXCERPT_MAX_BYTES`)
/// within the `max_bytes` memory budget so trailing Git rejection/error lines remain classifiable.
async fn read_bounded_push_stream<R: AsyncRead + Unpin>(
    mut pipe: Option<R>,
    max_bytes: usize,
) -> BoundedStreamResult {
    let Some(ref mut reader) = pipe else {
        return BoundedStreamResult {
            text: String::new(),
            truncated: false,
        };
    };
    let mut collected = Vec::new();
    let tail_budget = max_bytes.min(PUSH_OUTPUT_EXCERPT_MAX_BYTES);
    let mut tail: VecDeque<u8> = VecDeque::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];

    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if collected.len() < max_bytes {
                    let take = (max_bytes - collected.len()).min(n);
                    collected.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                        push_bounded_tail(&mut tail, &chunk[take..n], tail_budget);
                    }
                } else if n > 0 {
                    truncated = true;
                    push_bounded_tail(&mut tail, &chunk[..n], tail_budget);
                }
            }
        }
    }

    if truncated && !tail.is_empty() {
        let keep_head = max_bytes.saturating_sub(tail.len().saturating_add(1));
        collected.truncate(keep_head);
        if keep_head > 0 {
            collected.push(b'\n');
        }
        collected.extend(tail);
    }

    BoundedStreamResult {
        text: String::from_utf8_lossy(&collected).into_owned(),
        truncated,
    }
}

/// Appends `bytes` into a bounded ring buffer retaining at most the last `cap` bytes.
fn push_bounded_tail(tail: &mut VecDeque<u8>, bytes: &[u8], cap: usize) {
    if cap == 0 || bytes.is_empty() {
        return;
    }
    let slice = if bytes.len() >= cap {
        tail.clear();
        &bytes[bytes.len() - cap..]
    } else {
        let overflow = tail.len().saturating_add(bytes.len()).saturating_sub(cap);
        if overflow > 0 {
            tail.drain(..overflow);
        }
        bytes
    };
    tail.extend(slice.iter().copied());
}

/// Awaits stdout/stderr capture tasks up to `drain_timeout`, aborting hung readers via
/// `AbortOnDropHandle` if a detached hook descendant keeps pipe descriptors open after exit.
pub(super) async fn drain_push_streams_bounded(
    stdout_task: AbortOnDropHandle<BoundedStreamResult>,
    stderr_task: AbortOnDropHandle<BoundedStreamResult>,
    drain_timeout: Duration,
) -> (BoundedStreamResult, BoundedStreamResult) {
    let empty = || BoundedStreamResult {
        text: String::new(),
        truncated: false,
    };
    let joined = tokio::time::timeout(drain_timeout, async {
        let (out, err) = tokio::join!(stdout_task, stderr_task);
        (
            out.unwrap_or_else(|_| empty()),
            err.unwrap_or_else(|_| empty()),
        )
    })
    .await;
    joined.unwrap_or_else(|_| (empty(), empty()))
}

/// Builds a cancelled `ControlledPushOutcome`.
fn cancelled_push_outcome(
    output_excerpt: Option<String>,
    output_truncated: bool,
) -> ControlledPushOutcome {
    ControlledPushOutcome {
        ok: false,
        failure_kind: Some(GitPushFailureKind::Cancelled),
        output_excerpt,
        output_truncated,
        message: Some("Git push was cancelled".to_string()),
    }
}

/// Combines stdout and stderr into a credential-redacted, UTF-8-safe diagnostic excerpt.
pub(crate) fn format_redacted_output_excerpt(stdout: &str, stderr: &str) -> Option<String> {
    let combined = match (stderr.trim(), stdout.trim()) {
        ("", "") => return None,
        (err, "") => err.to_string(),
        ("", out) => out.to_string(),
        (err, out) => format!("{err}\n{out}"),
    };
    let redacted = redact_url(&combined, UrlRedactionPolicy::GitRemote);
    if redacted.len() <= PUSH_OUTPUT_EXCERPT_MAX_BYTES {
        return Some(redacted);
    }
    // Keep the diagnostic tail where Git reports the final rejection/error summary.
    let start = redacted.ceil_char_boundary(redacted.len() - PUSH_OUTPUT_EXCERPT_MAX_BYTES);
    Some(redacted[start..].to_string())
}

/// Classifies `git push` stderr into a stable `GitPushFailureKind` and controlled English summary
/// after redacting any embedded credentials and prioritizing authoritative Git/SSH diagnostic lines.
pub fn classify_git_push_failure(stderr: &str) -> (GitPushFailureKind, &'static str) {
    let redacted = redact_url(stderr, UrlRedactionPolicy::GitRemote);
    let diagnostic_lines = extract_git_diagnostic_lines(&redacted);
    let diag_lower = diagnostic_lines.to_ascii_lowercase();
    let full_lower = redacted.to_ascii_lowercase();

    if diag_lower.contains("host key verification failed")
        || full_lower.contains("host key verification failed")
    {
        return (
            GitPushFailureKind::HostKeyUnverified,
            "SSH host key verification failed for the Git remote",
        );
    }

    if is_auth_failure(&diag_lower, &full_lower) {
        return (
            GitPushFailureKind::AuthFailed,
            "Git remote authentication failed; verify your Git or SSH credentials",
        );
    }

    if is_permission_denied(&diag_lower, &full_lower) {
        return (
            GitPushFailureKind::PermissionDenied,
            "Permission denied while pushing to the Git remote",
        );
    }

    if is_non_fast_forward(&diag_lower, &full_lower) {
        return (
            GitPushFailureKind::NonFastForward,
            "Remote has newer commits (non-fast-forward); pull or rebase before pushing again",
        );
    }

    if is_remote_rejected(&diag_lower) {
        return (
            GitPushFailureKind::RemoteRejected,
            "Remote rejected the push; check branch protection rules or server hooks",
        );
    }

    if is_remote_unreachable(&diag_lower, &full_lower) {
        return (
            GitPushFailureKind::RemoteUnreachable,
            "Could not reach the Git remote repository",
        );
    }

    if is_local_hook_failure(&diag_lower, &full_lower) {
        return (
            GitPushFailureKind::HookFailed,
            "Local pre-push hook aborted the push",
        );
    }

    (
        GitPushFailureKind::Unknown,
        "Git push failed with a non-zero exit status",
    )
}

/// Extracts Git-prefixed (`fatal:`, `error:`, `!`) and unprefixed SSH refusal lines, ignoring
/// arbitrary `remote:` hook noise that could spoof local classification.
fn extract_git_diagnostic_lines(redacted_stderr: &str) -> String {
    let mut kept = Vec::new();
    for line in redacted_stderr.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("fatal:")
            || trimmed.starts_with("error:")
            || trimmed.starts_with("! ")
            || trimmed.starts_with("!\t")
            || (!trimmed.starts_with("remote:") && is_ssh_transport_refusal_line(trimmed))
        {
            kept.push(line);
        }
    }
    kept.join("\n")
}

/// Returns whether an unprefixed stderr line matches an OpenSSH authentication or host-key refusal.
fn is_ssh_transport_refusal_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("permission denied (publickey")
        || lower.contains("permission denied (password")
        || lower.contains("permission denied (keyboard-interactive")
        || lower.contains("permission denied, please try again")
        || lower.contains("host key verification failed")
}

/// Detects HTTP/SSH authentication failures across authoritative Git/SSH diagnostics.
fn is_auth_failure(diag_lower: &str, full_lower: &str) -> bool {
    const PATTERNS: &[&str] = &[
        "authentication failed",
        "could not read username",
        "could not read password",
        "permission denied (publickey",
        "permission denied (password",
        "permission denied (keyboard-interactive",
        "permission denied, please try again",
        "terminal prompts disabled",
        "invalid username or token",
        "invalid username or password",
        "http basic: access denied",
    ];
    PATTERNS
        .iter()
        .any(|needle| diag_lower.contains(needle) || full_lower.contains(needle))
}

/// Detects repository write-permission denials (403 / denied to user) distinct from missing auth.
fn is_permission_denied(diag_lower: &str, full_lower: &str) -> bool {
    diag_lower.contains("returned error: 403")
        || full_lower.contains("the requested url returned error: 403")
        || full_lower.contains("permission to ") && full_lower.contains(" denied to ")
        || full_lower.contains("you do not have permission")
        || full_lower.contains("must have push access")
        || full_lower.contains("write access to repository not granted")
}

/// Detects non-fast-forward / fetch-first branch divergence rejections from Git push.
fn is_non_fast_forward(diag_lower: &str, full_lower: &str) -> bool {
    let has_rejected_line = diag_lower.contains("[rejected]")
        && (diag_lower.contains("(non-fast-forward)") || diag_lower.contains("(fetch first)"));
    let has_push_summary = diag_lower.contains("failed to push some refs");
    (has_rejected_line && has_push_summary)
        || full_lower
            .contains("updates were rejected because the tip of your current branch is behind")
        || full_lower.contains("updates were rejected because the remote contains work")
}

/// Detects server-side `[remote rejected]` lines (branch protection, pre-receive hook, etc.).
fn is_remote_rejected(diag_lower: &str) -> bool {
    diag_lower.contains("[remote rejected]")
}

/// Detects network, DNS, missing-repository, and transport reachability failures.
fn is_remote_unreachable(diag_lower: &str, full_lower: &str) -> bool {
    const PATTERNS: &[&str] = &[
        "could not read from remote repository",
        "does not appear to be a git repository",
        "could not resolve host",
        "failed to connect",
        "connection refused",
        "connection reset",
        "network is unreachable",
        "unable to access",
    ];
    if PATTERNS.iter().any(|needle| diag_lower.contains(needle)) {
        return true;
    }
    full_lower.contains("repository '") && full_lower.contains("' not found")
        || full_lower.contains("repository not found")
}

/// Detects local `pre-push` hook failures where Git aborted before pushing any ref to the server.
fn is_local_hook_failure(diag_lower: &str, full_lower: &str) -> bool {
    if full_lower.contains("pre-push") && diag_lower.contains("failed to push some refs") {
        return true;
    }
    // When a local `pre-push` hook exits non-zero, Git prints `error: failed to push some refs`
    // with neither a `[rejected]` nor `[remote rejected]` ref status line and no fatal transport error.
    diag_lower.contains("failed to push some refs")
        && !diag_lower.contains("[rejected]")
        && !diag_lower.contains("[remote rejected]")
        && !diag_lower.contains("fatal:")
}
