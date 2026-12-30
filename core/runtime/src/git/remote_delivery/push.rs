//! Controlled non-force `git push` planning, execution via shared remote subprocess runner,
//! and credential-redacted stderr failure classification.

use std::{path::Path, sync::Arc};

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    GitError, RuntimeError,
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryGuard, ActiveGitDeliveryRegistry, GitDeliveryKind,
        GitPushBounds, GitPushBranchRequest, GitPushFailureKind, GitPushPreview,
        PushInvalidationTargets,
    },
    workspace::ResolvedExecutionRoot,
};

use super::runner::{
    RemoteCommandOutcome, RemoteGitCommandParams, refresh_snapshot_blocking,
    run_interactive_remote_git_command,
};
use crate::git::{
    cli::{GitCli, ResolvedRepository, run_git_blocking},
    diff::unavailable_reason_to_error,
    remote::{ResolvedPushPlan, resolve_push_plan},
    types::{GitPushBranchResult, GitStatusSummary},
};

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
    run_git_blocking("git resolve push plan task failed", move || {
        let repo = cli
            .resolve_repository(&exec_path)
            .map_err(unavailable_reason_to_error)?;
        let plan = resolve_push_plan(&cli, &repo.repo_root, remote_override.as_deref())?;
        Ok((repo, plan))
    })
    .await
}

/// Collects deduplicated fetch/push and sibling remote URLs plus branch names for PR cache invalidation.
pub(crate) fn build_push_invalidation_targets(plan: &ResolvedPushPlan) -> PushInvalidationTargets {
    let mut remote_urls = Vec::new();
    for candidate in [
        plan.raw_fetch_url.as_deref(),
        Some(plan.raw_remote_url.as_str()),
    ]
    .into_iter()
    .flatten()
    .chain(plan.all_remote_urls.iter().map(String::as_str))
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
            return build_early_push_report(cli, resolved_root, repo, |summary| {
                build_unavailable_push_result(operation_id, unavailable, summary)
            })
            .await;
        }
    };

    if plan.local_branch != expected_branch {
        return build_early_push_report(cli, resolved_root, repo, |summary| {
            build_branch_changed_push_result(operation_id, plan, expected_branch, summary)
        })
        .await;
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
    let snapshot = refresh_snapshot_blocking(
        cli,
        resolved_root.workspace_id,
        repo,
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git post-push status task failed",
    )
    .await?;
    Ok(build_settled_push_report(
        operation_id,
        repo_root_str,
        plan,
        outcome,
        request.set_upstream,
        snapshot.summary,
    ))
}

/// Executes a non-force `git push` using explicit refspecs via the shared remote runner.
pub(crate) async fn execute_controlled_push(
    params: ControlledPushParams<'_>,
    delivery_guard: &ActiveGitDeliveryGuard,
) -> Result<ControlledPushOutcome, RuntimeError> {
    let mut args = vec!["push".to_string()];
    // Never allow `--force` or `--force-with-lease`; only optional `--set-upstream` is permitted.
    if params.set_upstream {
        args.push("--set-upstream".to_string());
    }
    let refspec = format!(
        "refs/heads/{}:refs/heads/{}",
        params.expected_branch, params.target_branch
    );
    args.push("--".to_string());
    args.push(params.remote_name.to_string());
    args.push(refspec);

    let outcome = run_interactive_remote_git_command(
        RemoteGitCommandParams {
            git_binary: params.git_binary,
            repo_root: params.repo_root,
            args: &args,
            timeout: params.bounds.timeout,
            max_output_bytes: params.bounds.max_output_bytes,
            is_push: true,
        },
        delivery_guard,
    )
    .await?;

    Ok(match outcome {
        RemoteCommandOutcome::Cancelled {
            output_excerpt,
            output_truncated,
        } => ControlledPushOutcome {
            ok: false,
            failure_kind: Some(GitPushFailureKind::Cancelled),
            output_excerpt,
            output_truncated,
            message: Some("Git push was cancelled".to_string()),
        },
        RemoteCommandOutcome::TimedOut {
            output_excerpt,
            output_truncated,
        } => ControlledPushOutcome {
            ok: false,
            failure_kind: Some(GitPushFailureKind::Timeout),
            output_excerpt,
            output_truncated,
            message: Some(format!(
                "Git push timed out after {} seconds",
                params.bounds.timeout.as_secs().max(1)
            )),
        },
        RemoteCommandOutcome::Exited {
            exit_code: Some(0),
            output_excerpt,
            output_truncated,
            ..
        } => ControlledPushOutcome {
            ok: true,
            failure_kind: None,
            output_excerpt,
            output_truncated,
            message: None,
        },
        RemoteCommandOutcome::Exited {
            stderr,
            output_excerpt,
            output_truncated,
            ..
        } => {
            let (failure_kind, message) = classify_git_push_failure(&stderr);
            ControlledPushOutcome {
                ok: false,
                failure_kind: Some(failure_kind),
                output_excerpt,
                output_truncated,
                message: Some(message.to_string()),
            }
        }
    })
}

/// Refreshes status and builds an early non-push `PushExecutionReport` with no cache invalidation.
async fn build_early_push_report(
    cli: Arc<GitCli>,
    resolved_root: &ResolvedExecutionRoot,
    repo: ResolvedRepository,
    build_result: impl FnOnce(GitStatusSummary) -> GitPushBranchResult,
) -> Result<PushExecutionReport, RuntimeError> {
    let repo_root_str = repo.repo_root_str.clone();
    let snapshot = refresh_snapshot_blocking(
        cli,
        resolved_root.workspace_id,
        repo,
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git post-push status task failed",
    )
    .await?;
    Ok(PushExecutionReport {
        result: build_result(snapshot.summary),
        repo_root_str,
        invalidation: None,
    })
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
