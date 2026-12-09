//! Hardened subprocess runner for workspace checkpoint Git operations with wall-clock timeouts,
//! environment isolation, durable fsync flags, Windows long-path support, and bounded stdout capture.

use std::{
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError, StorageError},
    git::cli::{GitCli, HARDENED_GIT_ENV_OVERRIDES, STRIPPED_GIT_ENV_VARS},
};

use super::types::{CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME};

/// Maximum stderr bytes retained from one checkpoint Git subprocess (256 KiB).
const MAX_STDERR_BYTES: usize = 256 * 1024;

/// Streaming read buffer size for checkpoint Git stdout pipes (64 KiB).
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Polling cadence when enforcing wall-clock timeouts on blocking `git` subprocesses.
const WAIT_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// Maximum literal pathspec character budget per `git` invocation (safe below Windows 32,767 char limit).
pub(super) const MAX_PATHSPEC_CHARS: usize = 24_000;

/// Batches literal paths under a per-invocation character ceiling.
pub(super) fn batch_literal_paths(paths: &[String], max_chars: usize) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut used = 0usize;
    for path in paths {
        let cost = path.len() + 16;
        if !current.is_empty() && used + cost > max_chars {
            batches.push(current);
            current = Vec::new();
            used = 0;
        }
        current.push(path.clone());
        used += cost;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// Raw outcome of one bounded checkpoint Git subprocess execution.
#[derive(Clone, Debug)]
pub(crate) struct CheckpointGitOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub truncated: bool,
    pub total_stdout_bytes: u64,
}

impl CheckpointGitOutput {
    /// Returns whether the subprocess exited with code `0` without overflowing stdout.
    pub(crate) fn succeeded(&self) -> bool {
        self.exit_code == Some(0) && !self.truncated
    }

    /// Decodes `stdout` lossily into UTF-8 for line and NUL-delimited parsers.
    pub(crate) fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

/// Execution parameters for a single hardened checkpoint Git subprocess call.
pub(crate) struct CheckpointGitCall<'a> {
    pub cwd: &'a Path,
    pub args: &'a [&'a str],
    pub stdin: Option<&'a [u8]>,
    pub extra_env: &'a [(&'a str, &'a str)],
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
}

/// Thin runner delegating `git` binary discovery to `GitCli` while adding timeout and stdin support.
#[derive(Debug)]
pub(crate) struct CheckpointGitRunner<'a> {
    cli: &'a GitCli,
}

impl<'a> CheckpointGitRunner<'a> {
    /// Wraps an existing `GitCli` so checkpoint operations share binary discovery and policy.
    pub(crate) fn new(cli: &'a GitCli) -> Self {
        Self { cli }
    }

    /// Resolves the local `git` executable path or returns `GitError::Unavailable`.
    pub(crate) fn binary(&self) -> Result<PathBuf, RuntimeError> {
        self.cli
            .resolve_binary()
            .ok_or(RuntimeError::Git(GitError::Unavailable))
    }

    /// Executes a hardened `git` command enforcing environment stripping, stdin delivery, byte cap, and timeout.
    pub(crate) fn run(
        &self,
        call: CheckpointGitCall<'_>,
    ) -> Result<CheckpointGitOutput, RuntimeError> {
        let binary = self.binary()?;
        let mut command = build_checkpoint_git_command(
            &binary,
            call.cwd,
            call.args,
            call.extra_env,
            call.stdin.is_some(),
        );
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                RuntimeError::Git(GitError::Unavailable)
            } else {
                RuntimeError::Storage(StorageError::Io(error))
            }
        })?;

        let stdin_handle = spawn_stdin_writer(&mut child, call.stdin);
        let stdout_pipe = child.stdout.take().ok_or_else(|| {
            RuntimeError::Git(GitError::CommandFailed("missing git stdout".into()))
        })?;
        let stderr_pipe = child.stderr.take().ok_or_else(|| {
            RuntimeError::Git(GitError::CommandFailed("missing git stderr".into()))
        })?;

        let (stdout_tx, stdout_rx) = mpsc::channel();
        let stdout_overflowed = Arc::new(AtomicBool::new(false));
        let overflow_flag = Arc::clone(&stdout_overflowed);
        let max_bytes = call.max_stdout_bytes;
        let stdout_handle = thread::spawn(move || {
            let result = read_bounded_stdout(stdout_pipe, max_bytes, &overflow_flag);
            let _ = stdout_tx.send(result);
        });
        let stderr_handle = thread::spawn(move || read_bounded_stderr(stderr_pipe));

        let wait_result = wait_child_with_timeout(&mut child, call.timeout, &stdout_overflowed);
        if wait_result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(handle) = stdin_handle {
            let _ = handle.join();
        }
        let _ = stdout_handle.join();
        let stderr = stderr_handle.join().unwrap_or_default();

        let (exit_code, timed_out) = wait_result?;
        if timed_out {
            return Err(RuntimeError::Checkpoint(CheckpointError::Timeout(
                "checkpoint git subprocess timed out".into(),
            )));
        }

        let (stdout, truncated, total_stdout_bytes) = stdout_rx
            .try_recv()
            .map_err(|_| {
                RuntimeError::Git(GitError::CommandFailed("missing stdout result".into()))
            })?
            .map_err(|err| RuntimeError::Storage(StorageError::Io(err)))?;

        Ok(CheckpointGitOutput {
            exit_code,
            stdout,
            stderr,
            truncated,
            total_stdout_bytes,
        })
    }

    /// Runs a `git` command with owned `String` arguments, optional stdin, extra env, and timeout.
    pub(crate) fn run_owned(
        &self,
        cwd: &Path,
        args: &[String],
        stdin: Option<&[u8]>,
        extra_env: &[(&str, &str)],
        timeout: Duration,
        max_stdout_bytes: usize,
    ) -> Result<CheckpointGitOutput, RuntimeError> {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run(CheckpointGitCall {
            cwd,
            args: &refs,
            stdin,
            extra_env,
            timeout,
            max_stdout_bytes,
        })
    }
}

/// Returns Git config flags ensuring scratch index isolation without mutating user index state.
pub(crate) fn index_isolation_args() -> &'static [&'static str] {
    &[
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "sparse.expectFilesOutsideOfPatterns=false",
        "-c",
        "core.splitIndex=false",
        "-c",
        "splitIndex.sharedIndexExpire=never",
        "-c",
        "core.ignorestat=false",
        "-c",
        "core.safecrlf=false",
    ]
}

/// Returns Git durability flags flushing newly written checkpoint objects and refs before publication.
pub(crate) fn durable_write_args() -> &'static [&'static str] {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        // Set `fsync` before `batch` so older Git falls back safely while modern Windows/macOS batch-flushes.
        &[
            "-c",
            "core.fsync=objects,reference",
            "-c",
            "core.fsyncMethod=fsync",
            "-c",
            "core.fsyncMethod=batch",
        ]
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        &[
            "-c",
            "core.fsync=objects,reference",
            "-c",
            "core.fsyncMethod=fsync",
        ]
    }
}

/// Returns the fixed author and committer environment pairs stamped on every checkpoint commit.
pub(crate) fn checkpoint_identity_env() -> [(&'static str, &'static str); 4] {
    [
        ("GIT_AUTHOR_NAME", CHECKPOINT_AUTHOR_NAME),
        ("GIT_AUTHOR_EMAIL", CHECKPOINT_AUTHOR_EMAIL),
        ("GIT_COMMITTER_NAME", CHECKPOINT_AUTHOR_NAME),
        ("GIT_COMMITTER_EMAIL", CHECKPOINT_AUTHOR_EMAIL),
    ]
}

/// C-quotes a filesystem path for `GIT_ALTERNATE_OBJECT_DIRECTORIES` so Windows drive colons,
/// spaces, quotes, and backslashes parse unambiguously as a single alternate entry.
pub(crate) fn quote_git_alternate_dir(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut quoted = String::with_capacity(raw.len() + 4);
    quoted.push('"');
    for ch in raw.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            _ => quoted.push(ch),
        }
    }
    quoted.push('"');
    quoted
}

/// Builds a hardened `git` subprocess with stripped repo/quarantine env vars and Windows longpaths.
fn build_checkpoint_git_command(
    binary: &Path,
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
    has_stdin: bool,
) -> Command {
    let mut command = Command::new(binary);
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
        .args(args);

    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    command.env_remove("GIT_QUARANTINE_PATH");

    for &(key, value) in HARDENED_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
    for &(key, value) in extra_env {
        command.env(key, value);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(pamu_provider_api::util::WINDOWS_CREATE_NO_WINDOW);
    }

    command
}

/// Spawns a helper thread to write optional `stdin` bytes and close the pipe without deadlocking.
fn spawn_stdin_writer(child: &mut Child, stdin: Option<&[u8]>) -> Option<thread::JoinHandle<()>> {
    let bytes = stdin?.to_vec();
    let mut pipe = child.stdin.take()?;
    Some(thread::spawn(move || {
        let _ = pipe.write_all(&bytes);
        let _ = pipe.flush();
    }))
}

/// Reads child `stdout` up to `max_bytes`, signaling truncation and closing the pipe immediately on overflow.
fn read_bounded_stdout(
    mut pipe: impl Read,
    max_bytes: usize,
    overflow_flag: &AtomicBool,
) -> Result<(Vec<u8>, bool, u64), std::io::Error> {
    let mut out = Vec::new();
    let mut chunk = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total: u64 = 0;
    let mut truncated = false;

    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                total = total.saturating_add(n as u64);
                if total as usize > max_bytes {
                    let remaining = max_bytes.saturating_sub(out.len());
                    if remaining > 0 {
                        out.extend_from_slice(&chunk[..remaining.min(n)]);
                    }
                    truncated = true;
                    overflow_flag.store(true, Ordering::Release);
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

/// Reads up to `MAX_STDERR_BYTES` from child `stderr` while draining any remainder to prevent pipe blocking.
fn read_bounded_stderr(mut pipe: impl Read) -> String {
    let mut collected = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if collected.len() < MAX_STDERR_BYTES {
                    let take = (MAX_STDERR_BYTES - collected.len()).min(n);
                    collected.extend_from_slice(&chunk[..take]);
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

/// Waits for `child` to finish within `timeout`, terminating early if stdout overflowed or the deadline expired.
fn wait_child_with_timeout(
    child: &mut Child,
    timeout: Duration,
    stdout_overflowed: &AtomicBool,
) -> Result<(Option<i32>, bool), RuntimeError> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|err| RuntimeError::Storage(StorageError::Io(err)))?
        {
            return Ok((status.code(), false));
        }
        if stdout_overflowed.load(Ordering::Acquire) {
            let _ = child.kill();
            let status = child
                .wait()
                .map_err(|err| RuntimeError::Storage(StorageError::Io(err)))?;
            return Ok((status.code(), false));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Ok((None, true));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(WAIT_POLL_INTERVAL.min(remaining));
    }
}
