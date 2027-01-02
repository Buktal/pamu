//! Bounded async pipe reading, circular tail buffering, pipe-drain timeouts, and supervised
//! version/output probing under `ManagedChild` process-tree ownership.

use std::{env, process::Stdio, time::Duration};

use tokio::{io::AsyncReadExt, process::Command, time::timeout};

use crate::{
    process::{ProcessProbeError, ProcessProbeErrorKind},
    process_tree::{ManagedChild, ManagedSpawnError},
};

/// Upper bound in seconds for any env-overridable background probe or handshake timeout.
pub const MAX_PROBE_TIMEOUT_SECS: u64 = 180;

/// Bounded post-exit pipe drain timeout preventing orphaned grandchildren from hanging callers.
pub const DEFAULT_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Resolves a background probe/handshake timeout from `var_name` (positive integer seconds),
/// clamped to `1s..=max` and falling back to `default` when unset or invalid.
pub fn bounded_timeout_from_env(var_name: &str, default: Duration, max: Duration) -> Duration {
    let max_secs = max.as_secs().max(1);
    let parsed = env::var(var_name)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|&secs| secs > 0);
    match parsed {
        Some(secs) => Duration::from_secs(secs.clamp(1, max_secs)),
        None => default.clamp(Duration::from_secs(1), Duration::from_secs(max_secs)),
    }
}

/// Runs `--version` against a CLI command with an env-overridable 15-second default probe timeout.
pub async fn read_version(command: Command, name: &str) -> Result<String, ProcessProbeError> {
    let timeout = bounded_timeout_from_env(
        "PAMU_PROBE_VERSION_TIMEOUT_SECS",
        Duration::from_secs(15),
        Duration::from_secs(MAX_PROBE_TIMEOUT_SECS),
    );
    read_version_within(command, name, timeout).await
}

/// Awaits an `AbortOnDropHandle` pipe task within `drain_timeout`, returning `None`
/// (and aborting the task on drop) if an inherited descriptor stays open past child exit.
pub async fn drain_pipe_task_within<T>(
    task: tokio_util::task::AbortOnDropHandle<T>,
    drain_timeout: Duration,
) -> Option<T> {
    timeout(drain_timeout, task).await.ok().and_then(Result::ok)
}

/// Awaits an `AbortOnDropHandle` pipe task within `DEFAULT_PIPE_DRAIN_TIMEOUT`, returning `None`
/// (and aborting the task on drop) if an inherited descriptor stays open past child exit.
pub async fn drain_pipe_task<T>(task: tokio_util::task::AbortOnDropHandle<T>) -> Option<T> {
    drain_pipe_task_within(task, DEFAULT_PIPE_DRAIN_TIMEOUT).await
}

/// Reads up to `limit` bytes from `reader`, draining any remainder to EOF to avoid EPIPE or pipe stalls.
pub async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    limit: u64,
) -> std::io::Result<Vec<u8>> {
    const CHUNK_SIZE: usize = 8 * 1024;
    let cap = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut buf = Vec::with_capacity(cap.min(CHUNK_SIZE));
    let mut chunk = [0u8; CHUNK_SIZE];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < cap {
                    let take = (cap - buf.len()).min(n);
                    buf.extend_from_slice(&chunk[..take]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(buf)
}

/// Reads up to the last `limit` bytes from `reader`, returning `(tail_bytes, truncated)`.
pub async fn read_bounded_stream_tail<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
    limit: u64,
) -> std::io::Result<(Vec<u8>, bool)> {
    const CHUNK_SIZE: usize = 8 * 1024;
    let cap = usize::try_from(limit).unwrap_or(usize::MAX);
    let mut ring: Vec<u8> = Vec::with_capacity(cap.min(CHUNK_SIZE));
    let mut write_pos = 0usize;
    let mut filled = false;
    let mut chunk = [0u8; CHUNK_SIZE];
    let mut truncated = false;
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if cap == 0 {
                    truncated = true;
                    continue;
                }
                if n >= cap {
                    if n > cap || !ring.is_empty() {
                        truncated = true;
                    }
                    ring.clear();
                    ring.extend_from_slice(&chunk[n - cap..n]);
                    write_pos = 0;
                    filled = true;
                } else if !filled && ring.len().saturating_add(n) <= cap {
                    ring.extend_from_slice(&chunk[..n]);
                    if ring.len() == cap {
                        filled = true;
                        write_pos = 0;
                    }
                } else {
                    truncated = true;
                    if !filled {
                        // Transition into fixed-capacity circular buffer on the first overflow chunk.
                        let overflow = ring.len().saturating_add(n) - cap;
                        ring.drain(..overflow);
                        ring.extend_from_slice(&chunk[..n]);
                        filled = true;
                        write_pos = 0;
                    } else {
                        let first = (cap - write_pos).min(n);
                        ring[write_pos..write_pos + first].copy_from_slice(&chunk[..first]);
                        let rem = n - first;
                        if rem > 0 {
                            ring[..rem].copy_from_slice(&chunk[first..n]);
                        }
                        write_pos = (write_pos + n) % cap;
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    if filled && write_pos > 0 {
        ring.rotate_left(write_pos);
    }
    Ok((ring, truncated))
}

/// Reads the last `limit` bytes from an optional async pipe into a UTF-8 string, trimming any
/// partial leading UTF-8 code unit when truncated.
pub async fn read_bounded_tail_utf8_lossy<R: tokio::io::AsyncRead + Unpin>(
    mut pipe: Option<R>,
    limit: usize,
) -> std::io::Result<(String, bool)> {
    let Some(ref mut reader) = pipe else {
        return Ok((String::new(), false));
    };
    let (mut bytes, truncated) = read_bounded_stream_tail(reader, limit as u64).await?;
    if truncated {
        let mut start = 0usize;
        // Skip UTF-8 continuation bytes (10xxxxxx) at the head of a byte-truncated tail.
        while start < bytes.len() && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
        if start > 0 {
            bytes.drain(..start);
        }
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

/// Reads up to `limit` bytes from an optional async pipe into a lossy UTF-8 string, draining excess bytes.
pub async fn read_bounded_utf8_lossy<R: tokio::io::AsyncRead + Unpin>(
    mut pipe: Option<R>,
    limit: usize,
) -> String {
    let Some(ref mut reader) = pipe else {
        return String::new();
    };
    let bytes = read_bounded_stream(reader, limit as u64)
        .await
        .unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Runs `command` under `ManagedChild` tree ownership with caller-supplied failure labels.
async fn read_bounded_output_labeled(
    mut command: Command,
    name: &str,
    deadline: Duration,
    max_bytes: u64,
    capture_stderr: bool,
    failure_label: &str,
    timeout_label: &str,
) -> Result<(Vec<u8>, Vec<u8>, std::process::ExitStatus), ProcessProbeError> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = ManagedChild::spawn_classified(command).map_err(|err| match err {
        ManagedSpawnError::Io(error) => ProcessProbeError {
            kind: ProcessProbeErrorKind::LaunchFailed,
            message: format!("Failed to launch {name}: {error}"),
        },
        ManagedSpawnError::CapReached(msg) => ProcessProbeError::other(msg),
    })?;

    let mut stdout_pipe = child
        .take_stdout()
        .ok_or_else(|| ProcessProbeError::other(format!("{name} is missing stdout")))?;
    let mut stderr_pipe = child
        .take_stderr()
        .ok_or_else(|| ProcessProbeError::other(format!("{name} is missing stderr")))?;
    let stderr_limit = if capture_stderr { max_bytes } else { 0 };

    let wait_outcome = timeout(deadline, async {
        let read_stdout = read_bounded_stream(&mut stdout_pipe, max_bytes);
        let read_stderr = read_bounded_stream(&mut stderr_pipe, stderr_limit);
        tokio::try_join!(read_stdout, read_stderr, child.wait())
    })
    .await;
    drop(stdout_pipe);
    drop(stderr_pipe);

    match wait_outcome {
        Ok(Ok(parts)) => Ok(parts),
        Ok(Err(error)) => {
            let _ = child.kill_tree().await;
            Err(ProcessProbeError::other(format!(
                "{name} {failure_label}: {error}"
            )))
        }
        Err(_) => {
            let _ = child.kill_tree().await;
            Err(ProcessProbeError::other(format!("{name} {timeout_label}")))
        }
    }
}

/// Runs `command` under `ManagedChild` tree ownership with bounded stdout/stderr capture and timeout,
/// returning the raw exit status so callers (such as auth probes) can inspect non-zero output.
pub async fn read_bounded_output_within(
    command: Command,
    name: &str,
    deadline: Duration,
    max_bytes: u64,
    capture_stderr: bool,
) -> Result<(Vec<u8>, Vec<u8>, std::process::ExitStatus), ProcessProbeError> {
    read_bounded_output_labeled(
        command,
        name,
        deadline,
        max_bytes,
        capture_stderr,
        "execution failed",
        "execution timed out",
    )
    .await
}

/// Runs `--version` under `ManagedChild` tree ownership with 64 KiB bounded stream capture.
async fn run_bounded_version_probe(
    mut command: Command,
    name: &str,
    deadline: Duration,
    capture_stderr: bool,
) -> Result<(Vec<u8>, Vec<u8>), ProcessProbeError> {
    const MAX_VERSION_STREAM_BYTES: u64 = 64 * 1024;
    command.arg("--version");
    let (stdout_bytes, stderr_bytes, status) = read_bounded_output_labeled(
        command,
        name,
        deadline,
        MAX_VERSION_STREAM_BYTES,
        capture_stderr,
        "version check failed",
        "version check timed out",
    )
    .await?;
    if !status.success() {
        return Err(ProcessProbeError::other(format!(
            "{name} version check failed ({status})"
        )));
    }
    Ok((stdout_bytes, stderr_bytes))
}

/// Runs `--version` against a CLI command with a caller-specified timeout budget under
/// `ManagedChild` process-tree ownership, reaping children/descendants on timeout and classifying
/// spawn failures as `LaunchFailed`.
pub async fn read_version_within(
    command: Command,
    name: &str,
    deadline: Duration,
) -> Result<String, ProcessProbeError> {
    let (stdout_bytes, _) = run_bounded_version_probe(command, name, deadline, false).await?;
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().into())
        .ok_or_else(|| ProcessProbeError::other(format!("{name} did not return a version")))
}

/// Runs `--version` under `ManagedChild` tree ownership, returning combined stdout/stderr capped at 64 KiB each.
pub async fn read_version_combined_within(
    command: Command,
    name: &str,
    deadline: Duration,
) -> Result<String, ProcessProbeError> {
    let (stdout_bytes, stderr_bytes) =
        run_bounded_version_probe(command, name, deadline, true).await?;
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&stdout_bytes),
        String::from_utf8_lossy(&stderr_bytes)
    ))
}
