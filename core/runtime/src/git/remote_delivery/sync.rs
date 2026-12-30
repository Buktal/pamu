//! Controlled cancellable `git fetch --prune` and two-phase `git pull` execution.
//! Phase 1 runs `git fetch --prune` lock-free under the active delivery exit/cancel barrier;
//! Phase 2 acquires only the short `git_dir` lock for the local merge/rebase integration step.

use std::{sync::Arc, time::Duration};

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    GitError, RuntimeError,
    git_delivery::{
        ActiveGitDeliveryEntry, ActiveGitDeliveryRegistry, GIT_PUSH_MAX_OUTPUT_BYTES,
        GIT_REMOTE_SYNC_TIMEOUT_MS, GitDeliveryKind, GitPullStrategy, GitPushFailureKind,
        GitRemoteSyncResult, GitRemoteSyncStatus,
    },
    workspace::{ResolvedExecutionRoot, normalize_identity_key},
};

use super::{
    push::classify_git_push_failure,
    runner::{
        RemoteCommandOutcome, RemoteGitCommandParams, refresh_snapshot_blocking,
        run_interactive_remote_git_command,
    },
};
use crate::git::{
    cli::{GitCli, ResolvedRepository, run_git_blocking},
    diff::unavailable_reason_to_error,
    locks::GitLockCoordinator,
    types::GitStatusSnapshot,
};

/// Result bundle returned by `run_fetch_for_resolved_root` and `run_pull_for_resolved_root`.
pub(crate) struct RemoteSyncExecutionReport {
    pub result: GitRemoteSyncResult,
    pub repo_root_str: String,
    pub should_notify_changed: bool,
}

/// Runs a lock-free cancellable `git fetch --prune` under the active delivery registry and refreshes status.
pub(crate) async fn run_fetch_for_resolved_root(
    cli: Arc<GitCli>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    resolved_root: &ResolvedExecutionRoot,
    operation_id: String,
) -> Result<RemoteSyncExecutionReport, RuntimeError> {
    let repo =
        resolve_repo_blocking(Arc::clone(&cli), resolved_root.execution_path.clone()).await?;
    let git_binary = cli
        .resolve_binary()
        .ok_or(RuntimeError::Git(GitError::Unavailable))?;
    let guard = delivery_registry.register(ActiveGitDeliveryEntry {
        operation_id: operation_id.clone(),
        kind: GitDeliveryKind::Fetch,
        workspace_id: resolved_root.workspace_id,
        execution_root: resolved_root.execution_path.to_string_lossy().into_owned(),
        branch_name: None,
        remote_name: None,
    });
    let fetch_args = vec!["fetch".to_string(), "--prune".to_string()];
    let timeout = Duration::from_millis(GIT_REMOTE_SYNC_TIMEOUT_MS);
    let outcome = run_interactive_remote_git_command(
        RemoteGitCommandParams {
            git_binary: &git_binary,
            repo_root: &repo.repo_root,
            args: &fetch_args,
            timeout,
            max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
            is_push: false,
        },
        &guard,
    )
    .await?;
    drop(guard);

    let ok = matches!(
        outcome,
        RemoteCommandOutcome::Exited {
            exit_code: Some(0),
            ..
        }
    );
    if ok {
        cli.invalidate_repo_cache(&repo.repo_root);
    }

    let repo_root_str = repo.repo_root_str.clone();
    let snapshot = refresh_snapshot_blocking(
        cli,
        resolved_root.workspace_id,
        repo,
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git post-fetch status task failed",
    )
    .await?;
    let result = map_fetch_outcome_to_result(operation_id, outcome, snapshot, timeout);
    Ok(RemoteSyncExecutionReport {
        result,
        repo_root_str,
        should_notify_changed: ok,
    })
}

/// Runs a two-phase cancellable `git pull`: Phase 1 fetches lock-free with `--prune`;
/// Phase 2 acquires only `git_dir` to integrate `@{u}` via `ff_only`, `merge`, or `rebase`.
pub(crate) async fn run_pull_for_resolved_root(
    cli: Arc<GitCli>,
    locks: Arc<GitLockCoordinator>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    resolved_root: &ResolvedExecutionRoot,
    operation_id: String,
    strategy: GitPullStrategy,
) -> Result<RemoteSyncExecutionReport, RuntimeError> {
    let repo =
        resolve_repo_blocking(Arc::clone(&cli), resolved_root.execution_path.clone()).await?;
    let repo_root_str = repo.repo_root_str.clone();
    let initial = refresh_snapshot_blocking(
        Arc::clone(&cli),
        resolved_root.workspace_id,
        repo.clone(),
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git pre-pull status task failed",
    )
    .await?;

    if let Some(early) = validate_pull_preconditions(&operation_id, &initial) {
        return Ok(RemoteSyncExecutionReport {
            result: early,
            repo_root_str,
            should_notify_changed: false,
        });
    }

    let git_binary = cli
        .resolve_binary()
        .ok_or(RuntimeError::Git(GitError::Unavailable))?;
    let branch_name = initial.summary.current_branch.clone();
    let guard = delivery_registry.register(ActiveGitDeliveryEntry {
        operation_id: operation_id.clone(),
        kind: GitDeliveryKind::Pull,
        workspace_id: resolved_root.workspace_id,
        execution_root: resolved_root.execution_path.to_string_lossy().into_owned(),
        branch_name,
        remote_name: None,
    });
    let fetch_args = vec!["fetch".to_string(), "--prune".to_string()];
    let timeout = Duration::from_millis(GIT_REMOTE_SYNC_TIMEOUT_MS);
    let fetch_outcome = run_interactive_remote_git_command(
        RemoteGitCommandParams {
            git_binary: &git_binary,
            repo_root: &repo.repo_root,
            args: &fetch_args,
            timeout,
            max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
            is_push: false,
        },
        &guard,
    )
    .await?;
    if !matches!(
        fetch_outcome,
        RemoteCommandOutcome::Exited {
            exit_code: Some(0),
            ..
        }
    ) {
        drop(guard);
        let snapshot = refresh_snapshot_blocking(
            cli,
            resolved_root.workspace_id,
            repo,
            resolved_root.worktree_path.clone(),
            resolved_root.execution_root_key.clone(),
            "git post-fetch status task failed",
        )
        .await?;
        let result = map_fetch_outcome_to_result(operation_id, fetch_outcome, snapshot, timeout);
        return Ok(RemoteSyncExecutionReport {
            result,
            repo_root_str,
            should_notify_changed: false,
        });
    }

    execute_pull_phase2(PullPhase2Context {
        cli,
        locks,
        resolved_root,
        repo,
        repo_root_str,
        git_binary,
        operation_id,
        expected_branch: initial.summary.current_branch,
        strategy,
        timeout,
        guard,
    })
    .await
}

/// Bundled state carried from Phase 1 (`fetch --prune`) into locked Phase 2 integration.
struct PullPhase2Context<'a> {
    cli: Arc<GitCli>,
    locks: Arc<GitLockCoordinator>,
    resolved_root: &'a ResolvedExecutionRoot,
    repo: ResolvedRepository,
    repo_root_str: String,
    git_binary: std::path::PathBuf,
    operation_id: String,
    expected_branch: Option<String>,
    strategy: GitPullStrategy,
    timeout: Duration,
    guard: crate::git_delivery::ActiveGitDeliveryGuard,
}

/// Builds a cancelled Phase 2 report after refreshing the worktree status snapshot.
async fn finish_cancelled_pull_phase2(
    cli: Arc<GitCli>,
    resolved_root: &ResolvedExecutionRoot,
    repo: ResolvedRepository,
    repo_root_str: String,
    operation_id: String,
) -> Result<RemoteSyncExecutionReport, RuntimeError> {
    let snapshot = refresh_snapshot_blocking(
        cli,
        resolved_root.workspace_id,
        repo,
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git post-pull cancel status task failed",
    )
    .await?;
    let result = build_sync_failure(
        operation_id,
        GitRemoteSyncStatus::Cancelled,
        Some(GitPushFailureKind::Cancelled),
        "Git pull operation was cancelled".into(),
        None,
        false,
        snapshot,
    );
    Ok(RemoteSyncExecutionReport {
        result,
        repo_root_str,
        should_notify_changed: false,
    })
}

/// Runs locked Phase 2 integration (`merge`/`rebase @{u}`) with cancellation and branch re-validation.
async fn execute_pull_phase2(
    ctx: PullPhase2Context<'_>,
) -> Result<RemoteSyncExecutionReport, RuntimeError> {
    let PullPhase2Context {
        cli,
        locks,
        resolved_root,
        repo,
        repo_root_str,
        git_binary,
        operation_id,
        expected_branch,
        strategy,
        timeout,
        guard,
    } = ctx;
    let git_dir_key = normalize_identity_key(&repo.git_dir.to_string_lossy());
    let _dir_lock = locks.lock_git_dir(&git_dir_key).await;
    if guard.is_cancelled() {
        drop(_dir_lock);
        drop(guard);
        return finish_cancelled_pull_phase2(cli, resolved_root, repo, repo_root_str, operation_id)
            .await;
    }

    let pre_phase2 = refresh_snapshot_blocking(
        Arc::clone(&cli),
        resolved_root.workspace_id,
        repo.clone(),
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git pre-integration status task failed",
    )
    .await?;
    let phase2_err = if pre_phase2.summary.current_branch != expected_branch {
        Some(build_sync_failure(
            operation_id.clone(),
            GitRemoteSyncStatus::Failed,
            Some(GitPushFailureKind::BranchChanged),
            "Active branch changed while fetching; retry pull on the current branch".into(),
            None,
            false,
            pre_phase2.clone(),
        ))
    } else {
        validate_pull_preconditions(&operation_id, &pre_phase2)
    };
    if let Some(early) = phase2_err {
        drop(_dir_lock);
        drop(guard);
        return Ok(RemoteSyncExecutionReport {
            result: early,
            repo_root_str,
            should_notify_changed: false,
        });
    }

    let phase2_args: Vec<String> = match strategy {
        GitPullStrategy::FfOnly => vec!["merge", "--ff-only", "@{u}"],
        GitPullStrategy::Merge => vec!["merge", "--no-edit", "@{u}"],
        GitPullStrategy::Rebase => vec!["rebase", "@{u}"],
    }
    .into_iter()
    .map(String::from)
    .collect();
    let integration_outcome = run_interactive_remote_git_command(
        RemoteGitCommandParams {
            git_binary: &git_binary,
            repo_root: &repo.repo_root,
            args: &phase2_args,
            timeout,
            max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
            is_push: false,
        },
        &guard,
    )
    .await?;
    drop(guard);
    drop(_dir_lock);

    cli.invalidate_repo_cache(&repo.repo_root);
    let snapshot = refresh_snapshot_blocking(
        cli,
        resolved_root.workspace_id,
        repo,
        resolved_root.worktree_path.clone(),
        resolved_root.execution_root_key.clone(),
        "git post-pull status task failed",
    )
    .await?;
    let result =
        map_pull_integration_outcome(operation_id, strategy, integration_outcome, snapshot);
    let should_notify_changed = result.ok || result.status == GitRemoteSyncStatus::Conflict;
    Ok(RemoteSyncExecutionReport {
        result,
        repo_root_str,
        should_notify_changed,
    })
}

/// Validates operation-in-progress, detached HEAD, and upstream presence prior to pulling.
fn validate_pull_preconditions(
    operation_id: &str,
    snapshot: &GitStatusSnapshot,
) -> Option<GitRemoteSyncResult> {
    if snapshot.summary.operation_in_progress.is_some() {
        return Some(build_sync_failure(
            operation_id.to_string(),
            GitRemoteSyncStatus::Failed,
            Some(GitPushFailureKind::Unknown),
            "Finish or abort the in-progress Git operation before pulling".into(),
            None,
            false,
            snapshot.clone(),
        ));
    }
    if snapshot.summary.detached_head || snapshot.summary.current_branch.is_none() {
        return Some(build_sync_failure(
            operation_id.to_string(),
            GitRemoteSyncStatus::Failed,
            Some(GitPushFailureKind::DetachedHead),
            "Cannot pull from a detached HEAD state".into(),
            None,
            false,
            snapshot.clone(),
        ));
    }
    if snapshot.summary.remotes.is_empty() {
        return Some(build_sync_failure(
            operation_id.to_string(),
            GitRemoteSyncStatus::Failed,
            Some(GitPushFailureKind::NoRemote),
            "No Git remote is configured for this repository".into(),
            None,
            false,
            snapshot.clone(),
        ));
    }
    if snapshot.summary.upstream_branch.is_none() {
        return Some(build_sync_failure(
            operation_id.to_string(),
            GitRemoteSyncStatus::Failed,
            Some(GitPushFailureKind::Unknown),
            "Current branch has no upstream tracking branch configured".into(),
            None,
            false,
            snapshot.clone(),
        ));
    }
    None
}

/// Resolves repository geometry on Tokio's blocking pool.
async fn resolve_repo_blocking(
    cli: Arc<GitCli>,
    exec_path: std::path::PathBuf,
) -> Result<ResolvedRepository, RuntimeError> {
    run_git_blocking("git resolve repo task failed", move || {
        cli.resolve_repository(&exec_path)
            .map_err(unavailable_reason_to_error)
    })
    .await
}

/// Converts a `RemoteCommandOutcome` from `git fetch --prune` into `GitRemoteSyncResult`.
fn map_fetch_outcome_to_result(
    operation_id: String,
    outcome: RemoteCommandOutcome,
    snapshot: GitStatusSnapshot,
    timeout: Duration,
) -> GitRemoteSyncResult {
    match outcome {
        RemoteCommandOutcome::Exited {
            exit_code: Some(0),
            output_excerpt,
            output_truncated,
            ..
        } => GitRemoteSyncResult {
            ok: true,
            status: GitRemoteSyncStatus::Ok,
            operation_id,
            failure_kind: None,
            message: None,
            output_excerpt,
            output_truncated,
            summary: snapshot.summary.clone(),
            snapshot,
        },
        RemoteCommandOutcome::Cancelled {
            output_excerpt,
            output_truncated,
        } => build_sync_failure(
            operation_id,
            GitRemoteSyncStatus::Cancelled,
            Some(GitPushFailureKind::Cancelled),
            "Git remote operation was cancelled".into(),
            output_excerpt,
            output_truncated,
            snapshot,
        ),
        RemoteCommandOutcome::TimedOut {
            output_excerpt,
            output_truncated,
        } => build_sync_failure(
            operation_id,
            GitRemoteSyncStatus::Timeout,
            Some(GitPushFailureKind::Timeout),
            format!(
                "Git remote operation timed out after {} seconds",
                timeout.as_secs().max(1)
            ),
            output_excerpt,
            output_truncated,
            snapshot,
        ),
        RemoteCommandOutcome::Exited {
            stderr,
            output_excerpt,
            output_truncated,
            ..
        } => {
            let (kind, _) = classify_git_push_failure(&stderr);
            let message = match kind {
                GitPushFailureKind::AuthFailed => {
                    "Authentication failed while fetching from the Git remote".to_string()
                }
                GitPushFailureKind::PermissionDenied => {
                    "Permission denied while fetching from the Git remote".to_string()
                }
                GitPushFailureKind::RemoteRejected => {
                    "Git remote rejected the fetch request".to_string()
                }
                GitPushFailureKind::Timeout => "Git fetch timed out".to_string(),
                _ => output_excerpt
                    .clone()
                    .unwrap_or_else(|| "Git fetch failed with a non-zero exit status".into()),
            };
            build_sync_failure(
                operation_id,
                GitRemoteSyncStatus::Failed,
                Some(kind),
                message,
                output_excerpt,
                output_truncated,
                snapshot,
            )
        }
    }
}

/// Converts a Phase 2 merge/rebase outcome into `Ok`, `Cancelled`, `Conflict`, `Diverged`, `Timeout`, or `Failed`.
fn map_pull_integration_outcome(
    operation_id: String,
    strategy: GitPullStrategy,
    outcome: RemoteCommandOutcome,
    snapshot: GitStatusSnapshot,
) -> GitRemoteSyncResult {
    let (exit_code, stderr, excerpt, output_truncated) = match outcome {
        RemoteCommandOutcome::Cancelled {
            output_excerpt,
            output_truncated,
        } => {
            return build_sync_failure(
                operation_id,
                GitRemoteSyncStatus::Cancelled,
                Some(GitPushFailureKind::Cancelled),
                "Git pull operation was cancelled".into(),
                output_excerpt,
                output_truncated,
                snapshot,
            );
        }
        RemoteCommandOutcome::TimedOut {
            output_excerpt,
            output_truncated,
        } => {
            return build_sync_failure(
                operation_id,
                GitRemoteSyncStatus::Timeout,
                Some(GitPushFailureKind::Timeout),
                "Git pull integration timed out".into(),
                output_excerpt,
                output_truncated,
                snapshot,
            );
        }
        RemoteCommandOutcome::Exited {
            exit_code,
            stderr,
            output_excerpt,
            output_truncated,
        } => (exit_code, stderr, output_excerpt, output_truncated),
    };
    if exit_code == Some(0) {
        return GitRemoteSyncResult {
            ok: true,
            status: GitRemoteSyncStatus::Ok,
            operation_id,
            failure_kind: None,
            message: None,
            output_excerpt: excerpt,
            output_truncated,
            summary: snapshot.summary.clone(),
            snapshot,
        };
    }
    if snapshot.summary.conflicted_count > 0 {
        return build_sync_failure(
            operation_id,
            GitRemoteSyncStatus::Conflict,
            Some(GitPushFailureKind::Unknown),
            "Pull resulted in merge conflicts; resolve them before continuing".into(),
            excerpt,
            output_truncated,
            snapshot,
        );
    }
    let combined_lower =
        format!("{stderr}\n{}", excerpt.as_deref().unwrap_or("")).to_ascii_lowercase();
    if strategy == GitPullStrategy::FfOnly && is_non_fast_forward_pull_error(&combined_lower) {
        return build_sync_failure(
            operation_id,
            GitRemoteSyncStatus::Diverged,
            Some(GitPushFailureKind::NonFastForward),
            "Branch has diverged from upstream; choose Merge or Rebase to pull".into(),
            excerpt,
            output_truncated,
            snapshot,
        );
    }
    let message = redact_url(
        excerpt
            .as_deref()
            .unwrap_or("Git pull failed with a non-zero exit status"),
        UrlRedactionPolicy::GitRemote,
    );
    build_sync_failure(
        operation_id,
        GitRemoteSyncStatus::Failed,
        Some(GitPushFailureKind::Unknown),
        message,
        excerpt,
        output_truncated,
        snapshot,
    )
}

/// Returns whether local `merge --ff-only @{u}` stderr/stdout indicates branch divergence.
fn is_non_fast_forward_pull_error(lower: &str) -> bool {
    lower.contains("not possible to fast-forward")
        || lower.contains("non-fast-forward")
        || lower.contains("diverging branches")
        || lower.contains("cannot fast-forward")
}

/// Constructs a failed `GitRemoteSyncResult` pairing structured status with refreshed full snapshot.
fn build_sync_failure(
    operation_id: String,
    status: GitRemoteSyncStatus,
    failure_kind: Option<GitPushFailureKind>,
    message: String,
    output_excerpt: Option<String>,
    output_truncated: bool,
    snapshot: GitStatusSnapshot,
) -> GitRemoteSyncResult {
    GitRemoteSyncResult {
        ok: false,
        status,
        operation_id,
        failure_kind,
        message: Some(message),
        output_excerpt,
        output_truncated,
        summary: snapshot.summary.clone(),
        snapshot,
    }
}
