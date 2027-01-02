//! Local `git` CLI discovery, hardened async subprocess execution via `ManagedChild`,
//! streaming bounded output capture, shared blocking/pathspec helpers, and cached repo resolution.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_platform::process::{ManagedChild, drain_pipe_task, read_bounded_utf8_lossy};
use tokio::{io::AsyncWriteExt, process::Command, sync::Notify};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

use crate::RuntimeError;

use super::{
    cli_process::{LOCK_RETRY_BACKOFF_MS, build_async_git_command, sleep_or_cancel},
    repo_cache::{
        RepoResolutionCache, discover_git_binary, is_cached_repository_valid,
        parse_rev_parse_repository,
    },
    types::{GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitUnavailableReason},
};

pub(super) use super::cli_process::{
    ManagedWaitOutcome, read_bounded_stdout_async, wait_managed_child,
};
pub(crate) use super::cli_process::{is_transient_lock_contention, map_git_command_error};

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
/// Forces English diagnostics via `LANGUAGE=C` and `LC_MESSAGES=C` without overriding `LC_CTYPE`
/// or `LANG`, preserving the user's UTF-8 locale for Git hooks (pre-commit, commit-msg, husky).
pub(crate) const HARDENED_GIT_ENV_OVERRIDES: &[(&str, &str)] = &[
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_PAGER", "cat"),
    ("PAGER", "cat"),
    ("TERM", "dumb"),
    ("LANGUAGE", "C"),
    ("LC_MESSAGES", "C"),
    ("GIT_TERMINAL_PROMPT", "0"),
];

/// Deterministic English message locale and pager overrides for user-initiated remote Git operations
/// (`git push`, `fetch`, `pull`) that preserve the user's UTF-8 `LC_CTYPE`/`LANG`, native SSH agent,
/// and credential helper configuration.
pub(crate) const INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES: &[(&str, &str)] = &[
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_PAGER", "cat"),
    ("PAGER", "cat"),
    ("LANGUAGE", "C"),
    ("LC_MESSAGES", "C"),
];

/// Default maximum stdout bytes buffered for non-diff metadata/status commands (16 MiB).
pub(crate) const DEFAULT_GIT_METADATA_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Maximum literal pathspec argument character budget per `git` invocation (safe below Windows 32K argv cap).
pub(crate) const MAX_GIT_PATHSPEC_BATCH_CHARS: usize = 16_384;

/// Maximum stderr bytes captured per `git` invocation (256 KiB).
const MAX_STDERR_BYTES: usize = 256 * 1024;

/// Chunk size used when streaming `git` stdout pipes.
pub(super) const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Default debounce duration for Git metadata filesystem notifications.
pub(crate) const GIT_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);

/// Removes `LC_ALL` so `LC_MESSAGES=C` takes precedence over inherited `LC_ALL`, forwarding a
/// non-C/POSIX `LC_ALL` into `LC_CTYPE` when neither `LC_CTYPE` nor `LANG` is already set.
pub(super) fn neutralize_lc_all_preserving_ctype<F>(command: &mut Command, get_env: F)
where
    F: Fn(&str) -> Option<String>,
{
    command.env_remove("LC_ALL");
    let has_ctype_or_lang = ["LC_CTYPE", "LANG"].iter().any(|key| {
        get_env(key)
            .as_deref()
            .map(str::trim)
            .is_some_and(|val| !val.is_empty())
    });
    if !has_ctype_or_lang
        && let Some(parent_lc_all) =
            get_env("LC_ALL")
                .map(|val| val.trim().to_string())
                .filter(|val| {
                    !val.is_empty()
                        && !val.eq_ignore_ascii_case("c")
                        && !val.eq_ignore_ascii_case("posix")
                })
    {
        command.env("LC_CTYPE", parent_lc_all);
    }
}

/// Applies Pamu's stripped Git environment variables and non-interactive overrides to an async `Command`.
pub(crate) fn apply_hardened_git_env_async(command: &mut Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    neutralize_lc_all_preserving_ctype(command, |key| std::env::var(key).ok());
    for &(key, value) in HARDENED_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
}

/// Applies stripped repo-selector env vars and English message locale overrides to an async remote `git` `Command`
/// while intentionally preserving user-native UTF-8 `LC_CTYPE`/`LANG`, SSH, and credential helper variables.
pub(crate) fn apply_interactive_remote_git_env_async(command: &mut Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    neutralize_lc_all_preserving_ctype(command, |key| std::env::var(key).ok());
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
        let canonical = pamu_platform::paths::canonicalize_normalized(repo_root)
            .unwrap_or_else(|_| repo_root.to_path_buf());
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
        pamu_platform::paths::canonicalize_normalized(workspace_path)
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

    /// Executes one `git` subprocess asynchronously with optional external cancellation and bounded
    /// retry for transient `.lock` creation contention.
    pub(crate) async fn run_with_options_cancellable_async(
        &self,
        opts: GitRunOptions<'_>,
        cancel: Option<&CancellationToken>,
    ) -> Result<GitOutput, RuntimeError> {
        let deadline = opts
            .timeout
            .map(|limit| tokio::time::Instant::now() + limit);
        let mut backoffs = LOCK_RETRY_BACKOFF_MS.iter().copied();
        loop {
            let remaining = match deadline {
                Some(end) => {
                    let left = end.saturating_duration_since(tokio::time::Instant::now());
                    if left.is_zero() {
                        return Ok(GitOutput {
                            exit_code: None,
                            stdout: Vec::new(),
                            stderr: String::new(),
                            truncated: false,
                            timed_out: true,
                            cancelled: false,
                            total_stdout_bytes: 0,
                        });
                    }
                    Some(left)
                }
                None => None,
            };
            let output = self
                .run_git_once_async(
                    GitRunOptions {
                        timeout: remaining,
                        ..opts
                    },
                    cancel,
                )
                .await?;
            let can_retry = output.exit_code != Some(0)
                && !output.timed_out
                && !output.cancelled
                && !output.truncated
                && is_transient_lock_contention(&output.stderr);
            if !can_retry {
                return Ok(output);
            }
            let Some(backoff_ms) = backoffs.next() else {
                return Ok(output);
            };
            let backoff = Duration::from_millis(backoff_ms);
            if let Some(end) = deadline
                && end.saturating_duration_since(tokio::time::Instant::now()) <= backoff
            {
                return Ok(output);
            }
            if sleep_or_cancel(backoff, cancel).await {
                return Ok(GitOutput::cancelled());
            }
        }
    }

    /// Spawns and collects one `git` subprocess attempt without retry.
    async fn run_git_once_async(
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
            AbortOnDropHandle::new(tokio::spawn(async move {
                let _ = pipe.write_all(&bytes).await;
                let _ = pipe.shutdown().await;
            }))
        });
        // Hold `stdout_pipe` inside the task result until `wait_managed_child` completes so
        // overflowing children are terminated via `kill_tree()` rather than hitting Windows EPIPE (141).
        let stdout_task = AbortOnDropHandle::new(tokio::spawn(async move {
            let mut pipe = stdout_pipe;
            let res =
                read_bounded_stdout_async(&mut pipe, max_bytes, truncate_prefix, overflow_signal)
                    .await;
            (res, pipe)
        }));
        let stderr_task = AbortOnDropHandle::new(tokio::spawn(async move {
            read_bounded_utf8_lossy(Some(stderr_pipe), MAX_STDERR_BYTES).await
        }));

        let wait_outcome =
            wait_managed_child(&mut child, opts.timeout, &overflow_notify, cancel).await?;
        if let Some(task) = stdin_task {
            let _ = drain_pipe_task(task).await;
        }
        let timed_out = matches!(wait_outcome, ManagedWaitOutcome::TimedOut);
        let cancelled = matches!(wait_outcome, ManagedWaitOutcome::Cancelled);
        let overflowed = matches!(wait_outcome, ManagedWaitOutcome::Overflowed);
        let aborted = timed_out || cancelled;
        let (stdout, truncated, total_stdout_bytes) = if aborted {
            drop(stdout_task);
            (Vec::new(), false, 0)
        } else {
            match drain_pipe_task(stdout_task).await {
                Some((res, _stdout_pipe)) => {
                    res.map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?
                }
                None => {
                    return Err(RuntimeError::Storage(crate::error::StorageError::Io(
                        std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "git stdout pipe did not close cleanly after process exit",
                        ),
                    )));
                }
            }
        };
        let stderr = if aborted {
            drop(stderr_task);
            String::new()
        } else {
            drain_pipe_task(stderr_task).await.unwrap_or_default()
        };
        let exit_code = resolve_git_exit_code(&wait_outcome);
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

/// Maps `ManagedWaitOutcome` to an optional exit code, preserving real exit statuses even when
/// stdout was truncated so failing commands are never mistaken for truncated successes.
pub(super) fn resolve_git_exit_code(wait_outcome: &ManagedWaitOutcome) -> Option<i32> {
    match wait_outcome {
        ManagedWaitOutcome::Exited(code) => *code,
        ManagedWaitOutcome::Overflowed
        | ManagedWaitOutcome::TimedOut
        | ManagedWaitOutcome::Cancelled => None,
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
