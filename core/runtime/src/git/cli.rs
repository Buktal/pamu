//! Local `git` CLI discovery, hardened async subprocess execution via `ManagedChild`,
//! streaming bounded output capture, shared blocking/pathspec helpers, and cached repo resolution.

use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_platform::process::{ManagedChild, command as build_tokio_process_command};
use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Notify,
};
use tokio_util::sync::CancellationToken;

use crate::RuntimeError;

use super::{
    repo_cache::{
        RepoResolutionCache, discover_git_binary, is_cached_repository_valid,
        parse_rev_parse_repository,
    },
    types::{GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitUnavailableReason},
};

pub(crate) use super::repo_cache::{
    contains_nul_byte, decode_utf8_prefix_tolerant, detect_operation_in_progress,
    normalize_git_posix_path, read_head_orientation, to_workspace_relative_path,
    validate_and_dedup_repo_paths, validate_and_resolve_repo_path,
};

/// Environment variables inherited from parent shells or hooks that must be stripped from every child `git` invocation.
pub(crate) const STRIPPED_GIT_ENV_VARS: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_QUARANTINE_PATH",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_SUPER_PREFIX",
];

/// Non-interactive deterministic environment variables applied to every child `git` invocation.
pub(crate) const HARDENED_GIT_ENV_OVERRIDES: &[(&str, &str)] = &[
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_PAGER", "cat"),
    ("PAGER", "cat"),
    ("TERM", "dumb"),
    ("LANGUAGE", "C"),
    ("LC_ALL", "C"),
    ("LANG", "C"),
    ("GIT_TERMINAL_PROMPT", "0"),
];

/// Deterministic locale and pager environment variables for user-initiated remote Git operations
/// (`git push`) that MUST preserve the user's native SSH agent and credential helper configuration.
pub(crate) const INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES: &[(&str, &str)] = &[
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_PAGER", "cat"),
    ("PAGER", "cat"),
    ("LANGUAGE", "C"),
    ("LC_ALL", "C"),
    ("LANG", "C"),
];

/// Default maximum stdout bytes buffered for non-diff metadata/status commands (16 MiB).
pub(crate) const DEFAULT_GIT_METADATA_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Maximum literal pathspec argument character budget per `git` invocation (safe below Windows 32K argv cap).
pub(crate) const MAX_GIT_PATHSPEC_BATCH_CHARS: usize = 16_384;

/// Maximum stderr bytes captured per `git` invocation (256 KiB).
const MAX_STDERR_BYTES: usize = 256 * 1024;

/// Chunk size used when streaming `git` stdout pipes.
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Default debounce duration for Git metadata filesystem notifications.
pub(crate) const GIT_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// Applies Pamu's stripped Git environment variables and non-interactive overrides to an async `Command`.
pub(crate) fn apply_hardened_git_env_async(command: &mut Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    for &(key, value) in HARDENED_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
}

/// Applies stripped repo-selector env vars and English locale overrides to an async remote `git` `Command`
/// while intentionally preserving user-native SSH and Git credential helper environment variables.
pub(crate) fn apply_interactive_remote_git_env_async(command: &mut Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    for &(key, value) in INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
}

/// Wraps one validated repo-relative path in Git's `:(top,literal)` pathspec so brackets/wildcards stay literal.
pub(crate) fn literal_pathspec(path: &str) -> String {
    format!(":(top,literal){path}")
}

/// Wraps each validated repo-relative path in `:(top,literal)` and splits into argv-safe batches.
pub(crate) fn batch_literal_pathspecs(paths: &[String]) -> Vec<Vec<String>> {
    batch_literal_pathspecs_with_limit(paths, MAX_GIT_PATHSPEC_BATCH_CHARS)
}

/// Wraps each validated repo-relative path in `:(top,literal)` and splits under `max_chars`.
pub(crate) fn batch_literal_pathspecs_with_limit(
    paths: &[String],
    max_chars: usize,
) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut current_chars = 0usize;
    for path in paths {
        let spec = literal_pathspec(path);
        let entry_chars = spec.len().saturating_add(1);
        if !current.is_empty() && current_chars.saturating_add(entry_chars) > max_chars {
            batches.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        current_chars = current_chars.saturating_add(entry_chars);
        current.push(spec);
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// Executes a blocking Git/filesystem closure on Tokio's blocking pool with unified join-error mapping.
pub(crate) async fn run_git_blocking<T, F>(
    task_label: &'static str,
    operation: F,
) -> Result<T, RuntimeError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, RuntimeError> + Send + 'static,
{
    tokio::task::spawn_blocking(operation).await.map_err(|_| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            task_label,
        )))
    })?
}

/// Controls how `GitCli` resolves the host `git` executable (used by tests to simulate missing `git`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GitBinaryPolicy {
    #[default]
    Auto,
    Disabled,
}

/// Host `git` CLI runner configured with binary discovery policy, process guardrails, and bounded repo geometry caching.
#[derive(Debug, Default)]
pub(crate) struct GitCli {
    policy: GitBinaryPolicy,
    cached_binary: Mutex<Option<PathBuf>>,
    pub(super) repo_cache: Mutex<RepoResolutionCache>,
}

/// Resolved repository geometry for a local workspace directory (including subdirectories and linked worktrees).
#[derive(Clone, Debug)]
pub(crate) struct ResolvedRepository {
    pub workspace_path: PathBuf,
    pub repo_root: PathBuf,
    pub repo_root_str: String,
    pub repo_lock_key: String,
    pub workspace_prefix: Option<String>,
    pub git_dir: PathBuf,
    pub git_common_dir: PathBuf,
}

/// Execution parameters for a single hardened `git` subprocess invocation.
pub(crate) struct GitRunOptions<'a> {
    pub cwd: &'a Path,
    pub args: &'a [&'a str],
    pub stdin: Option<&'a [u8]>,
    pub extra_env: &'a [(&'a str, &'a str)],
    pub timeout: Option<Duration>,
    pub max_stdout_bytes: usize,
    pub truncate_prefix_bytes: Option<usize>,
}

/// Raw outcome of a single bounded `git` subprocess invocation.
#[derive(Clone, Debug)]
pub(crate) struct GitOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub truncated: bool,
    pub timed_out: bool,
    pub cancelled: bool,
    pub total_stdout_bytes: u64,
}

impl GitOutput {
    /// Returns a cancelled empty output produced when an external `CancellationToken` aborts execution.
    fn cancelled() -> Self {
        Self {
            exit_code: None,
            stdout: Vec::new(),
            stderr: String::new(),
            truncated: false,
            timed_out: false,
            cancelled: true,
            total_stdout_bytes: 0,
        }
    }

    /// Returns whether the command exited cleanly with status code `0`, untruncated stdout, and no timeout or cancellation.
    pub(crate) fn succeeded(&self) -> bool {
        self.exit_code == Some(0) && !self.truncated && !self.timed_out && !self.cancelled
    }

    /// Decodes `stdout` as UTF-8 lossily for metadata parsers.
    pub(crate) fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

const REV_PARSE_REPO_ARGS: &[&str] = &[
    "rev-parse",
    "--show-toplevel",
    "--show-prefix",
    "--absolute-git-dir",
    "--git-common-dir",
];

impl GitCli {
    /// Creates a new `GitCli` using the supplied binary discovery policy.
    pub(crate) fn new(policy: GitBinaryPolicy) -> Self {
        Self {
            policy,
            cached_binary: Mutex::new(None),
            repo_cache: Mutex::new(RepoResolutionCache::default()),
        }
    }

    /// Resolves and caches an existing local `git` executable without permanently caching missing probes.
    pub(crate) fn resolve_binary(&self) -> Option<PathBuf> {
        if self.policy == GitBinaryPolicy::Disabled {
            return None;
        }
        {
            let mut cached = self.cached_binary.lock().expect("lock poisoned");
            if let Some(path) = cached.as_ref() {
                if path.is_file() {
                    return Some(path.clone());
                }
                *cached = None;
            }
        }
        let discovered = discover_git_binary()?;
        let mut cached = self.cached_binary.lock().expect("lock poisoned");
        *cached = Some(discovered.clone());
        Some(discovered)
    }

    /// Invalidates cached repository geometries matching `repo_root` so subsequent status checks refresh cleanly.
    pub(crate) fn invalidate_repo_cache(&self, repo_root: &Path) {
        let canonical = dunce::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let mut cache = self.repo_cache.lock().expect("lock poisoned");
        let matching_keys: Vec<PathBuf> = cache
            .entries
            .iter()
            .filter(|(ws, repo)| *ws == &canonical || repo.repo_root == canonical)
            .map(|(ws, _)| ws.clone())
            .collect();
        for key in matching_keys {
            cache.remove(&key);
        }
    }

    /// Resolves repository geometry asynchronously using `ManagedChild` on cache miss.
    pub(crate) async fn resolve_repository_async(
        &self,
        workspace_path: &Path,
    ) -> Result<ResolvedRepository, GitUnavailableReason> {
        let canonical_ws = self.prepare_repo_resolution(workspace_path)?;
        if let Some(repo) = self.lookup_valid_cached_repo(&canonical_ws) {
            return Ok(repo);
        }
        let output = self
            .run_with_options_async(GitRunOptions {
                cwd: &canonical_ws,
                args: REV_PARSE_REPO_ARGS,
                stdin: None,
                extra_env: &[],
                timeout: None,
                max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
                truncate_prefix_bytes: None,
            })
            .await
            .map_err(map_rev_parse_error)?;
        self.finish_repo_resolution(canonical_ws, output)
    }

    /// Resolves repository geometry for `workspace_path` without cancellation.
    pub(crate) fn resolve_repository(
        &self,
        workspace_path: &Path,
    ) -> Result<ResolvedRepository, GitUnavailableReason> {
        self.resolve_repository_cancellable(workspace_path, None)
    }

    /// Resolves repository geometry for `workspace_path`, validating cache hits and honoring `cancel`.
    pub(crate) fn resolve_repository_cancellable(
        &self,
        workspace_path: &Path,
        cancel: Option<&CancellationToken>,
    ) -> Result<ResolvedRepository, GitUnavailableReason> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(GitUnavailableReason::GitUnavailable);
        }
        let canonical_ws = self.prepare_repo_resolution(workspace_path)?;
        if let Some(repo) = self.lookup_valid_cached_repo(&canonical_ws) {
            return Ok(repo);
        }
        let opts = GitRunOptions {
            cwd: &canonical_ws,
            args: REV_PARSE_REPO_ARGS,
            stdin: None,
            extra_env: &[],
            timeout: None,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            truncate_prefix_bytes: None,
        };
        let output = self
            .run_with_options_cancellable(opts, cancel)
            .map_err(map_rev_parse_error)?;
        if output.cancelled {
            return Err(GitUnavailableReason::GitUnavailable);
        }
        self.finish_repo_resolution(canonical_ws, output)
    }

    /// Validates workspace directory existence and `git` availability prior to cache/subprocess resolution.
    fn prepare_repo_resolution(
        &self,
        workspace_path: &Path,
    ) -> Result<PathBuf, GitUnavailableReason> {
        if !workspace_path.is_dir() {
            return Err(GitUnavailableReason::WorkspaceUnavailable);
        }
        if self.resolve_binary().is_none() {
            return Err(GitUnavailableReason::GitUnavailable);
        }
        dunce::canonicalize(workspace_path)
            .ok()
            .filter(|path| path.is_dir())
            .ok_or(GitUnavailableReason::WorkspaceUnavailable)
    }

    /// Checks and validates a cached repository entry, evicting stale entries automatically.
    fn lookup_valid_cached_repo(&self, canonical_ws: &Path) -> Option<ResolvedRepository> {
        let cached = self
            .repo_cache
            .lock()
            .expect("lock poisoned")
            .get(canonical_ws);
        if let Some(repo) = cached {
            if is_cached_repository_valid(canonical_ws, &repo) {
                return Some(repo);
            }
            self.repo_cache
                .lock()
                .expect("lock poisoned")
                .remove(canonical_ws);
        }
        None
    }

    /// Parses `git rev-parse` output and inserts a validated `ResolvedRepository` into `repo_cache`.
    fn finish_repo_resolution(
        &self,
        canonical_ws: PathBuf,
        output: GitOutput,
    ) -> Result<ResolvedRepository, GitUnavailableReason> {
        if !output.succeeded() {
            return Err(GitUnavailableReason::NotRepository);
        }
        let resolved = parse_rev_parse_repository(canonical_ws.clone(), &output.stdout_lossy())?;
        self.repo_cache
            .lock()
            .expect("lock poisoned")
            .insert(canonical_ws, resolved.clone());
        Ok(resolved)
    }

    /// Executes one `git` subprocess asynchronously via `ManagedChild` with env isolation,
    /// optional stdin, timeout, and bounded streaming stdout/stderr capture.
    pub(crate) async fn run_with_options_async(
        &self,
        opts: GitRunOptions<'_>,
    ) -> Result<GitOutput, RuntimeError> {
        self.run_with_options_cancellable_async(opts, None).await
    }

    /// Executes one `git` subprocess asynchronously with optional external cancellation that
    /// immediately reclaims the managed subprocess tree.
    pub(crate) async fn run_with_options_cancellable_async(
        &self,
        opts: GitRunOptions<'_>,
        cancel: Option<&CancellationToken>,
    ) -> Result<GitOutput, RuntimeError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Ok(GitOutput::cancelled());
        }
        let binary = self
            .resolve_binary()
            .ok_or(RuntimeError::Git(crate::error::GitError::Unavailable))?;
        let command = build_async_git_command(
            &binary,
            opts.cwd,
            opts.args,
            opts.extra_env,
            opts.stdin.is_some(),
        );
        let mut child = ManagedChild::spawn(command).map_err(map_managed_spawn_error)?;

        let stdin_pipe = if opts.stdin.is_some() {
            child.take_stdin()
        } else {
            None
        };
        let stdout_pipe = child.take_stdout().ok_or_else(|| {
            RuntimeError::Git(crate::error::GitError::CommandFailed(
                "failed to capture git stdout".into(),
            ))
        })?;
        let stderr_pipe = child.take_stderr().ok_or_else(|| {
            RuntimeError::Git(crate::error::GitError::CommandFailed(
                "failed to capture git stderr".into(),
            ))
        })?;

        let overflow_notify = Arc::new(Notify::new());
        let overflow_signal = Arc::clone(&overflow_notify);
        let max_bytes = opts.max_stdout_bytes;
        let truncate_prefix = opts.truncate_prefix_bytes;

        let stdin_bytes = opts.stdin.map(<[u8]>::to_vec);
        let stdin_task = stdin_pipe.map(|mut pipe| {
            let bytes = stdin_bytes.unwrap_or_default();
            tokio::spawn(async move {
                let _ = pipe.write_all(&bytes).await;
                let _ = pipe.shutdown().await;
            })
        });
        let stdout_task = tokio::spawn(async move {
            read_bounded_stdout_async(stdout_pipe, max_bytes, truncate_prefix, overflow_signal)
                .await
        });
        let stderr_task = tokio::spawn(async move { read_bounded_stderr_async(stderr_pipe).await });

        let wait_outcome =
            wait_managed_child(&mut child, opts.timeout, &overflow_notify, cancel).await?;
        if let Some(task) = stdin_task {
            let _ = task.await;
        }
        let timed_out = matches!(wait_outcome, ManagedWaitOutcome::TimedOut);
        let cancelled = matches!(wait_outcome, ManagedWaitOutcome::Cancelled);
        let overflowed = matches!(wait_outcome, ManagedWaitOutcome::Overflowed);
        let aborted = timed_out || cancelled;
        let (stdout, truncated, total_stdout_bytes) = if aborted {
            stdout_task.abort();
            (Vec::new(), false, 0)
        } else {
            stdout_task
                .await
                .map_err(|_| {
                    RuntimeError::Git(crate::error::GitError::CommandFailed(
                        "git stdout capture task failed".into(),
                    ))
                })?
                .map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?
        };
        let stderr = if aborted {
            stderr_task.abort();
            String::new()
        } else {
            stderr_task.await.unwrap_or_default()
        };
        let exit_code = match wait_outcome {
            ManagedWaitOutcome::Exited(code) if !truncated => code,
            _ => None,
        };
        Ok(GitOutput {
            exit_code,
            stdout,
            stderr,
            truncated: truncated || overflowed,
            timed_out,
            cancelled,
            total_stdout_bytes,
        })
    }

    /// Executes one `git` subprocess synchronously with optional external cancellation.
    pub(crate) fn run_with_options_cancellable(
        &self,
        opts: GitRunOptions<'_>,
        cancel: Option<&CancellationToken>,
    ) -> Result<GitOutput, RuntimeError> {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => handle.block_on(self.run_with_options_cancellable_async(opts, cancel)),
            Err(_) => {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?;
                rt.block_on(self.run_with_options_cancellable_async(opts, cancel))
            }
        }
    }

    /// Executes one `git` subprocess synchronously by driving `run_with_options_async` on the
    /// active Tokio runtime handle (when called from `spawn_blocking`) or a lightweight current-thread runtime.
    pub(crate) fn run_with_options(
        &self,
        opts: GitRunOptions<'_>,
    ) -> Result<GitOutput, RuntimeError> {
        self.run_with_options_cancellable(opts, None)
    }

    /// Executes one `git` subprocess with standardized env isolation, config guardrails, and bounded streaming capture.
    pub(crate) fn run(
        &self,
        cwd: &Path,
        args: &[&str],
        extra_env: &[(&str, &str)],
        max_stdout_bytes: usize,
        truncate_prefix_bytes: Option<usize>,
    ) -> Result<GitOutput, RuntimeError> {
        self.run_with_options(GitRunOptions {
            cwd,
            args,
            stdin: None,
            extra_env,
            timeout: None,
            max_stdout_bytes,
            truncate_prefix_bytes,
        })
    }

    /// Runs a `git` command with owned `String` arguments using the standard metadata byte cap.
    pub(crate) fn run_owned(
        &self,
        cwd: &Path,
        args: &[String],
        extra_env: &[(&str, &str)],
    ) -> Result<GitOutput, RuntimeError> {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run(cwd, &refs, extra_env, DEFAULT_GIT_METADATA_MAX_BYTES, None)
    }

    /// Runs a `git` diff command enforcing the 8 MiB hard cap and 256 KiB truncated prefix retention.
    pub(crate) fn run_diff(&self, cwd: &Path, args: &[String]) -> Result<GitOutput, RuntimeError> {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.run(
            cwd,
            &refs,
            &[],
            GIT_DIFF_MAX_BYTES as usize,
            Some(GIT_DIFF_TRUNCATED_PREFIX_BYTES),
        )
    }
}

/// Maps `git rev-parse` transport failures into `GitUnavailableReason`.
fn map_rev_parse_error(err: RuntimeError) -> GitUnavailableReason {
    match err {
        RuntimeError::Git(crate::error::GitError::Unavailable) => {
            GitUnavailableReason::GitUnavailable
        }
        _ => GitUnavailableReason::NotRepository,
    }
}

/// Maps a `ManagedChild::spawn` error string into `GitError::Unavailable` or `StorageError::Io`.
fn map_managed_spawn_error(detail: String) -> RuntimeError {
    if detail.to_ascii_lowercase().contains("not found")
        || detail.contains("os error 2")
        || detail.contains("os error 3")
    {
        RuntimeError::Git(crate::error::GitError::Unavailable)
    } else {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            detail,
        )))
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
        status = child.wait() => {
            let status = status.map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?;
            Ok(ManagedWaitOutcome::Exited(status.code()))
        }
        _ = &mut overflow_fut => {
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::Overflowed)
        }
        _ = &mut cancel_fut => {
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::Cancelled)
        }
        _ = &mut sleep_fut => {
            let _ = child.kill_tree().await;
            Ok(ManagedWaitOutcome::TimedOut)
        }
    }
}

/// Builds a hardened async `git` `Command` with stripped repo env overrides, non-interactive flags, and Windows no-window flag.
fn build_async_git_command(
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
        .args(args);

    apply_hardened_git_env_async(&mut command);
    for &(key, value) in extra_env {
        command.env(key, value);
    }

    command
}

/// Reads up to `MAX_STDERR_BYTES` asynchronously from a child stderr pipe and drains any excess.
async fn read_bounded_stderr_async<R: AsyncRead + Unpin>(mut pipe: R) -> String {
    let mut collected = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk).await {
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

/// Bounded stdout capture tuple `(bytes, truncated, total_bytes)`.
type BoundedStdout = (Vec<u8>, bool, u64);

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
    if output.truncated {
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
