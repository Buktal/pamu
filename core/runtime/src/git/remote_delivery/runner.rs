//! Shared controlled subprocess execution for user-initiated remote Git operations
//! (`push`, `fetch`, `pull`) preserving native Git/SSH credentials, bounding pipe memory at
//! 2 MiB per stream, enforcing timeouts, and reclaiming full process trees on cancellation.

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
use uuid::Uuid;

use crate::{
    GitError, RuntimeError,
    git::{
        cli::{
            GitCli, ResolvedRepository, apply_interactive_remote_git_env_async, run_git_blocking,
        },
        status::collect_status_for_resolved,
        types::GitStatusSnapshot,
    },
    git_delivery::ActiveGitDeliveryGuard,
};

/// Maximum UTF-8 bytes returned inside diagnostic `output_excerpt` fields for UI display.
pub(super) const REMOTE_OUTPUT_EXCERPT_MAX_BYTES: usize = 32 * 1024;

/// Maximum time to drain stdout/stderr pipes after cancelling or timing out a remote child tree,
/// preventing detached hook descendants that hold pipe FDs open from stalling cancellation.
pub(super) const CANCELLED_STREAM_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Parameters for one controlled remote `git` subprocess using native credential environment.
pub(super) struct RemoteGitCommandParams<'a> {
    pub git_binary: &'a Path,
    pub repo_root: &'a Path,
    pub args: &'a [String],
    pub timeout: Duration,
    pub max_output_bytes: usize,
    pub is_push: bool,
}

/// Structured outcome produced by `run_interactive_remote_git_command`.
pub(super) enum RemoteCommandOutcome {
    Exited {
        exit_code: Option<i32>,
        stderr: String,
        output_excerpt: Option<String>,
        output_truncated: bool,
    },
    Cancelled {
        output_excerpt: Option<String>,
        output_truncated: bool,
    },
    TimedOut {
        output_excerpt: Option<String>,
        output_truncated: bool,
    },
}

/// Captured bounded stream result from one subprocess pipe.
pub(in crate::git) struct BoundedStreamResult {
    pub(in crate::git) text: String,
    pub(in crate::git) truncated: bool,
}

/// Wait outcome for one spawned remote `git` child process.
enum RemoteWaitState {
    Exited(std::io::Result<std::process::ExitStatus>),
    Cancelled,
    TimedOut,
}

/// Spawns and monitors a remote `git` command with cooperative cancellation, timeout,
/// bounded pipe draining, full process-tree reclamation, and credential-redacted excerpts.
pub(super) async fn run_interactive_remote_git_command(
    params: RemoteGitCommandParams<'_>,
    delivery_guard: &ActiveGitDeliveryGuard,
) -> Result<RemoteCommandOutcome, RuntimeError> {
    if delivery_guard.is_cancelled() {
        return Ok(RemoteCommandOutcome::Cancelled {
            output_excerpt: None,
            output_truncated: false,
        });
    }

    let command = build_remote_git_command(&params);
    let is_push = params.is_push;
    let mut child = ManagedChild::spawn(command).map_err(|error| {
        let msg = redact_url(&error, UrlRedactionPolicy::GitRemote);
        RuntimeError::Git(if is_push {
            GitError::PushFailed(msg)
        } else {
            GitError::CommandFailed(msg)
        })
    })?;

    let stdout_pipe = child.take_stdout();
    let stderr_pipe = child.take_stderr();
    let max_bytes = params.max_output_bytes;
    let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
        read_bounded_remote_stream(stdout_pipe, max_bytes).await
    }));
    let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
        read_bounded_remote_stream(stderr_pipe, max_bytes).await
    }));

    let wait_state = tokio::select! {
        biased;
        _ = delivery_guard.cancelled() => RemoteWaitState::Cancelled,
        _ = tokio::time::sleep(params.timeout) => RemoteWaitState::TimedOut,
        status = child.wait() => RemoteWaitState::Exited(status),
    };

    settle_remote_command(wait_state, &mut child, stdout_task, stderr_task, is_push).await
}

/// Reclaims any active child tree, drains bounded stdout/stderr pipes, and maps wait outcomes.
async fn settle_remote_command(
    wait_state: RemoteWaitState,
    child: &mut ManagedChild,
    stdout_task: AbortOnDropHandle<BoundedStreamResult>,
    stderr_task: AbortOnDropHandle<BoundedStreamResult>,
    is_push: bool,
) -> Result<RemoteCommandOutcome, RuntimeError> {
    match wait_state {
        RemoteWaitState::Cancelled => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            Ok(RemoteCommandOutcome::Cancelled {
                output_excerpt: format_redacted_output_excerpt(&stdout.text, &stderr.text),
                output_truncated: stdout.truncated || stderr.truncated,
            })
        }
        RemoteWaitState::TimedOut => {
            let _ = child.kill_tree().await;
            let (stdout, stderr) = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            Ok(RemoteCommandOutcome::TimedOut {
                output_excerpt: format_redacted_output_excerpt(&stdout.text, &stderr.text),
                output_truncated: stdout.truncated || stderr.truncated,
            })
        }
        RemoteWaitState::Exited(Ok(status)) => {
            let (stdout, stderr) =
                drain_remote_streams_bounded(stdout_task, stderr_task, DEFAULT_PIPE_DRAIN_TIMEOUT)
                    .await;
            Ok(RemoteCommandOutcome::Exited {
                exit_code: status.code(),
                output_excerpt: format_redacted_output_excerpt(&stdout.text, &stderr.text),
                stderr: stderr.text,
                output_truncated: stdout.truncated || stderr.truncated,
            })
        }
        RemoteWaitState::Exited(Err(error)) => {
            let _ = child.kill_tree().await;
            let _ = drain_remote_streams_bounded(
                stdout_task,
                stderr_task,
                CANCELLED_STREAM_DRAIN_TIMEOUT,
            )
            .await;
            let msg = redact_url(&error.to_string(), UrlRedactionPolicy::GitRemote);
            Err(RuntimeError::Git(if is_push {
                GitError::PushFailed(msg)
            } else {
                GitError::CommandFailed(msg)
            }))
        }
    }
}

/// Builds a remote `git` `Command` with deterministic config overrides and native credential env.
fn build_remote_git_command(params: &RemoteGitCommandParams<'_>) -> Command {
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
        .arg("-c")
        .arg("core.quotepath=false")
        .args(params.args);
    apply_interactive_remote_git_env_async(&mut command);
    command
}

/// Refreshes a full `GitStatusSnapshot` on Tokio's blocking pool after a remote delivery settles.
pub(super) async fn refresh_snapshot_blocking(
    cli: Arc<GitCli>,
    workspace_id: Uuid,
    repo: ResolvedRepository,
    worktree_path: Option<String>,
    execution_root_key: String,
    label: &'static str,
) -> Result<GitStatusSnapshot, RuntimeError> {
    run_git_blocking(label, move || {
        let mut snapshot = collect_status_for_resolved(&cli, workspace_id, &repo)?;
        snapshot.worktree_path = worktree_path;
        snapshot.execution_root_key = execution_root_key;
        Ok(snapshot)
    })
    .await
}

/// Reads an async pipe up to `max_bytes`, draining overflow without deadlocking the child process.
/// Retains a bounded diagnostic tail (up to `REMOTE_OUTPUT_EXCERPT_MAX_BYTES`) within `max_bytes`
/// so trailing Git rejection/error lines remain classifiable.
async fn read_bounded_remote_stream<R: AsyncRead + Unpin>(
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
    let tail_budget = max_bytes.min(REMOTE_OUTPUT_EXCERPT_MAX_BYTES);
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

/// Awaits stdout/stderr capture tasks independently up to `drain_timeout`, aborting hung readers via
/// `AbortOnDropHandle` while preserving any sibling stream that completed before expiry.
pub(in crate::git) async fn drain_remote_streams_bounded(
    stdout_task: AbortOnDropHandle<BoundedStreamResult>,
    stderr_task: AbortOnDropHandle<BoundedStreamResult>,
    drain_timeout: Duration,
) -> (BoundedStreamResult, BoundedStreamResult) {
    let empty = || BoundedStreamResult {
        text: String::new(),
        truncated: false,
    };
    let (out, err) = tokio::join!(
        pamu_platform::process::drain_pipe_task_within(stdout_task, drain_timeout),
        pamu_platform::process::drain_pipe_task_within(stderr_task, drain_timeout),
    );
    (out.unwrap_or_else(empty), err.unwrap_or_else(empty))
}

/// Combines stdout and stderr into a credential-redacted, UTF-8-safe diagnostic excerpt.
pub(in crate::git) fn format_redacted_output_excerpt(stdout: &str, stderr: &str) -> Option<String> {
    let combined = match (stderr.trim(), stdout.trim()) {
        ("", "") => return None,
        (err, "") => err.to_string(),
        ("", out) => out.to_string(),
        (err, out) => format!("{err}\n{out}"),
    };
    let redacted = redact_url(&combined, UrlRedactionPolicy::GitRemote);
    if redacted.len() <= REMOTE_OUTPUT_EXCERPT_MAX_BYTES {
        return Some(redacted);
    }
    // Keep the diagnostic tail where Git reports the final rejection/error summary.
    let start = redacted.ceil_char_boundary(redacted.len() - REMOTE_OUTPUT_EXCERPT_MAX_BYTES);
    Some(redacted[start..].to_string())
}
