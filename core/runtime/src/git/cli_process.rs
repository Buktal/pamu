//! Low-level async `git` subprocess construction, bounded stdout capture, timeout/cancel
//! waiting with full process-tree reclamation, transient `.lock` contention retry detection,
//! and credential-redacted command error classification.

use std::{io::ErrorKind, path::Path, process::Stdio, sync::Arc, time::Duration};

use pamu_platform::process::{ManagedChild, command as build_tokio_process_command};
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::Notify,
};
use tokio_util::sync::CancellationToken;

use crate::RuntimeError;

use super::cli::{GitOutput, STREAM_CHUNK_BYTES, apply_hardened_git_env_async};

/// Backoff schedule for bounded transient `.lock` contention retries (3 retries max).
pub(super) const LOCK_RETRY_BACKOFF_MS: [u64; 3] = [50, 100, 200];

/// Returns whether stderr reports transient `.lock` creation contention prior to any Git mutation.
pub(crate) fn is_transient_lock_contention(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    let lock_phrase = (lower.contains("unable to create") && lower.contains(".lock"))
        || lower.contains("could not lock config file");
    lock_phrase
        && (lower.contains("file exists")
            || lower.contains("another git process seems to be running"))
}

/// Sleeps for `delay` unless `cancel` fires first, returning `true` when cancelled.
pub(super) async fn sleep_or_cancel(delay: Duration, cancel: Option<&CancellationToken>) -> bool {
    match cancel {
        Some(token) => tokio::select! {
            _ = token.cancelled() => true,
            _ = tokio::time::sleep(delay) => false,
        },
        None => {
            tokio::time::sleep(delay).await;
            false
        }
    }
}

/// Outcome reported by `wait_managed_child` after child exit, overflow, timeout, or cancellation.
pub(super) enum ManagedWaitOutcome {
    Exited(Option<i32>),
    Overflowed,
    Cancelled,
    TimedOut,
}

/// Awaits `child` exit, stdout overflow notification, cancellation, or optional wall-clock timeout,
/// reclaiming the entire process tree via `child.kill_tree().await` on timeout, overflow, or cancellation.
pub(super) async fn wait_managed_child(
    child: &mut ManagedChild,
    timeout: Option<Duration>,
    overflow_notify: &Notify,
    cancel: Option<&CancellationToken>,
) -> Result<ManagedWaitOutcome, RuntimeError> {
    let overflow_fut = overflow_notify.notified();
    tokio::pin!(overflow_fut);
    overflow_fut.as_mut().enable();
    let cancel_fut = async {
        match cancel {
            Some(token) => token.cancelled().await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(cancel_fut);
    let sleep_fut = async {
        match timeout {
            Some(limit) => tokio::time::sleep(limit).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(sleep_fut);

    tokio::select! {
        biased;
        status = child.wait() => {
            let status = status.map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?;
            Ok(ManagedWaitOutcome::Exited(status.code()))
        }
        _ = &mut cancel_fut => {
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::Cancelled)
        }
        _ = &mut overflow_fut => {
            if let Ok(Some(status)) = child.try_wait() {
                return Ok(ManagedWaitOutcome::Exited(status.code()));
            }
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::Overflowed)
        }
        _ = &mut sleep_fut => {
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::TimedOut)
        }
    }
}

/// Builds a hardened async `git` `Command` with stripped repo env overrides, non-interactive flags, and Windows no-window flag.
pub(super) fn build_async_git_command(
    binary: &Path,
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
    has_stdin: bool,
) -> Command {
    let mut command = build_tokio_process_command(binary);
    command
        .current_dir(cwd)
        .stdin(if has_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .arg("-c")
        .arg("safe.bareRepository=explicit")
        .arg("-c")
        .arg("core.longpaths=true")
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args);

    apply_hardened_git_env_async(&mut command);
    for &(key, value) in extra_env {
        command.env(key, value);
    }

    command
}

/// Bounded stdout capture tuple `(bytes, truncated, total_bytes)`.
pub(super) type BoundedStdout = (Vec<u8>, bool, u64);

/// Reads child `stdout` asynchronously up to `max_stdout_bytes`, retaining an optional prefix and waking overflow waiters.
pub(super) async fn read_bounded_stdout_async<R: AsyncRead + Unpin>(
    mut pipe: R,
    max_stdout_bytes: usize,
    truncate_prefix_bytes: Option<usize>,
    overflow_notify: Arc<Notify>,
) -> Result<BoundedStdout, std::io::Error> {
    let mut out = Vec::new();
    let mut chunk = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total: u64 = 0;
    let mut truncated = false;

    loop {
        match pipe.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                total = total.saturating_add(n as u64);
                if total as usize > max_stdout_bytes {
                    if let Some(prefix_limit) = truncate_prefix_bytes {
                        let remaining = prefix_limit.saturating_sub(out.len());
                        if remaining > 0 {
                            out.extend_from_slice(&chunk[..remaining.min(n)]);
                        } else {
                            out.truncate(prefix_limit);
                        }
                    } else {
                        let remaining = max_stdout_bytes.saturating_sub(out.len());
                        if remaining > 0 {
                            out.extend_from_slice(&chunk[..remaining.min(n)]);
                        }
                    }
                    truncated = true;
                    // Use `notify_one()` so a stored permit is never lost if `stdout_task`
                    // hits the cap before `wait_managed_child` calls `notified().enable()`.
                    overflow_notify.notify_one();
                    break;
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok((out, truncated, total))
}

/// Maps a non-zero `git` command result into a controlled `RuntimeError`, classifying `index.lock`
/// contention cleanly and redacting any embedded remote URL credentials from stderr.
pub(crate) fn map_git_command_error(label: &str, output: &GitOutput) -> RuntimeError {
    let redacted = redact_url(output.stderr.trim(), UrlRedactionPolicy::GitRemote);
    let detail = redacted.trim();
    if output.timed_out {
        let summary = if detail.is_empty() {
            format!("{label} timed out")
        } else {
            format!("{label} timed out: {detail}")
        };
        return RuntimeError::Git(crate::error::GitError::CommandFailed(summary));
    }
    if output.truncated && matches!(output.exit_code, None | Some(0)) {
        return RuntimeError::Git(crate::error::GitError::CommandFailed(format!(
            "{label} output exceeded the allowed byte limit"
        )));
    }
    let lower = detail.to_lowercase();
    if lower.contains("index.lock") || lower.contains("unable to create") && lower.contains(".lock")
    {
        return RuntimeError::Git(crate::error::GitError::IndexLocked);
    }
    let summary = if detail.is_empty() {
        format!("{label} exited with {:?}", output.exit_code)
    } else {
        detail.to_string()
    };
    RuntimeError::Git(crate::error::GitError::CommandFailed(summary))
}
