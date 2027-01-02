//! Controlled cancellable `git fetch` primitive for PR/MR checkout into managed worktrees.
//! Fetches target PR/MR refs into operation-scoped `refs/pamu/pr-fetch/<operation_id>` refs
//! without touching `HEAD`, `FETCH_HEAD`, or local branches, sharing native Git/SSH credentials
//! and cooperative cancellation through `ActiveGitDeliveryGuard`.

use std::{path::Path, sync::Arc, time::Duration};

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{
    GitError, PullRequestError, RuntimeError, WorktreeError,
    git::{
        GitService,
        cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, run_git_blocking},
        diff::unavailable_reason_to_error,
    },
    git_delivery::{
        ActiveGitDeliveryGuard, GIT_PUSH_MAX_OUTPUT_BYTES, GIT_REMOTE_SYNC_TIMEOUT_MS,
        GitPushFailureKind,
    },
};

use super::{
    push::classify_git_push_failure,
    runner::{RemoteCommandOutcome, RemoteGitCommandParams, run_interactive_remote_git_command},
};

/// Outcome of fetching a single PR/MR ref from a configured Git remote into a temporary local ref.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PrRefFetchOutcome {
    Fetched { output_excerpt: Option<String> },
    RemoteRefMissing { output_excerpt: Option<String> },
}

/// Validates a remote or ref argument before passing it to `git fetch`.
fn validate_fetch_arg(label: &str, value: &str) -> Result<String, RuntimeError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(char::is_control)
        || trimmed.contains(char::is_whitespace)
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid Git {label} for pull request checkout"),
        )));
    }
    Ok(trimmed.to_string())
}

/// Returns whether `git fetch` stderr indicates that the requested remote ref does not exist.
fn is_missing_remote_ref_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("couldn't find remote ref")
        || lower.contains("no such ref was fetched")
        || lower.contains("remote ref does not exist")
}

/// Maps a failed `RemoteCommandOutcome` from PR ref fetch into an actionable `RuntimeError`.
fn map_pr_fetch_failure(stderr: &str, output_excerpt: Option<String>) -> RuntimeError {
    let (kind, _) = classify_git_push_failure(stderr);
    match kind {
        GitPushFailureKind::AuthFailed => RuntimeError::Git(GitError::PushAuthFailed),
        GitPushFailureKind::PermissionDenied => {
            RuntimeError::PullRequest(PullRequestError::PermissionDenied)
        }
        GitPushFailureKind::Timeout => RuntimeError::Worktree(WorktreeError::CreateTimeout),
        GitPushFailureKind::Cancelled => RuntimeError::Worktree(WorktreeError::CreateCancelled),
        _ => {
            let detail = output_excerpt
                .or_else(|| {
                    let trimmed = stderr.trim();
                    (!trimmed.is_empty())
                        .then(|| redact_url(trimmed, UrlRedactionPolicy::GitRemote))
                })
                .unwrap_or_else(|| "Git fetch failed while checking out pull request".into());
            RuntimeError::PullRequest(PullRequestError::CommandFailed(detail))
        }
    }
}

/// Executes a controlled cancellable `git fetch --no-tags -- <remote> +<remote_ref>:<local_temp_ref>`.
async fn run_pr_ref_fetch(
    cli: &GitCli,
    repo_root: &Path,
    remote_name: &str,
    remote_ref: &str,
    local_temp_ref: &str,
    delivery_guard: &ActiveGitDeliveryGuard,
) -> Result<PrRefFetchOutcome, RuntimeError> {
    let remote = validate_fetch_arg("remote name", remote_name)?;
    let src_ref = validate_fetch_arg("remote ref", remote_ref)?;
    let dst_ref = validate_fetch_arg("temporary local ref", local_temp_ref)?;
    let git_binary = cli
        .resolve_binary()
        .ok_or(RuntimeError::Git(GitError::Unavailable))?;
    let refspec = format!("+{src_ref}:{dst_ref}");
    let args = vec![
        "fetch".to_string(),
        "--no-tags".to_string(),
        "--".to_string(),
        remote,
        refspec,
    ];
    let timeout = Duration::from_millis(GIT_REMOTE_SYNC_TIMEOUT_MS);
    let outcome = run_interactive_remote_git_command(
        RemoteGitCommandParams {
            git_binary: &git_binary,
            repo_root,
            args: &args,
            timeout,
            max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
            is_push: false,
        },
        delivery_guard,
    )
    .await?;

    match outcome {
        RemoteCommandOutcome::Exited {
            exit_code: Some(0),
            output_excerpt,
            ..
        } => {
            cli.invalidate_repo_cache(repo_root);
            Ok(PrRefFetchOutcome::Fetched { output_excerpt })
        }
        RemoteCommandOutcome::Cancelled { .. } => {
            Err(RuntimeError::Worktree(WorktreeError::CreateCancelled))
        }
        RemoteCommandOutcome::TimedOut { .. } => {
            Err(RuntimeError::Worktree(WorktreeError::CreateTimeout))
        }
        RemoteCommandOutcome::Exited {
            stderr,
            output_excerpt,
            ..
        } => {
            if is_missing_remote_ref_error(&stderr) {
                return Ok(PrRefFetchOutcome::RemoteRefMissing { output_excerpt });
            }
            Err(map_pr_fetch_failure(&stderr, output_excerpt))
        }
    }
}

impl GitService {
    /// Fetches `remote_ref` from `remote_name` into an operation-scoped `local_temp_ref`
    /// under `delivery_guard` without holding local Git locks or mutating `HEAD`/`refs/heads/*`.
    pub(crate) async fn fetch_pr_ref(
        &self,
        workspace_path: &Path,
        remote_name: &str,
        remote_ref: &str,
        local_temp_ref: &str,
        delivery_guard: &ActiveGitDeliveryGuard,
    ) -> Result<PrRefFetchOutcome, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let ws = workspace_path.to_path_buf();
        let repo = run_git_blocking("git resolve repo for pr fetch failed", move || {
            cli.resolve_repository(&ws)
                .map_err(unavailable_reason_to_error)
        })
        .await?;
        run_pr_ref_fetch(
            &self.inner.cli,
            &repo.repo_root,
            remote_name,
            remote_ref,
            local_temp_ref,
            delivery_guard,
        )
        .await
    }

    /// Best-effort deletion of a temporary `refs/pamu/pr-fetch/<operation_id>` ref after checkout or rollback.
    pub(crate) async fn delete_temp_ref_best_effort(&self, workspace_path: &Path, ref_name: &str) {
        let cli = Arc::clone(&self.inner.cli);
        let ws = workspace_path.to_path_buf();
        let full_ref = ref_name.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            let Ok(repo) = cli.resolve_repository(&ws) else {
                return;
            };
            let git_dir_arg = format!("--git-dir={}", repo.git_common_dir.to_string_lossy());
            let _ = cli.run(
                &repo.git_common_dir,
                &[&git_dir_arg, "update-ref", "-d", &full_ref],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            );
        })
        .await;
    }
}
