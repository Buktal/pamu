//! Local `git` CLI discovery, hardened subprocess execution, streaming bounded output capture,
//! repository/worktree resolution, and path boundary enforcement.

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    collections::HashSet,
    env,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::Duration,
};

use pamu_provider_api::util::{
    find_executable_in_path, is_within_canonical_root, strip_outer_quotes,
};

use crate::{
    RuntimeError,
    workspace::{GitHeadState, identity_key_for_stored_path, read_git_head_state},
    workspace_files::validate::{contains_git_metadata_relative, parse_safe_relative_path},
};

use super::{
    repo_cache::{RepoResolutionCache, is_cached_repository_valid},
    types::{
        GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitOperationInProgress,
        GitUnavailableReason,
    },
};

/// Environment variables inherited from parent shells or hooks that must be stripped from every child `git` invocation.
pub(crate) const STRIPPED_GIT_ENV_VARS: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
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

/// Applies Pamu's stripped Git environment variables and non-interactive overrides to an async `Command`.
pub(crate) fn apply_hardened_git_env_async(command: &mut tokio::process::Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    for &(key, value) in HARDENED_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
}

/// Applies stripped repo-selector env vars and English locale overrides to an async remote `git` `Command`
/// while intentionally preserving user-native SSH and Git credential helper environment variables.
pub(crate) fn apply_interactive_remote_git_env_async(command: &mut tokio::process::Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        command.env_remove(var);
    }
    for &(key, value) in INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }
}

/// Default maximum stdout bytes buffered for non-diff metadata/status commands (16 MiB).
pub(crate) const DEFAULT_GIT_METADATA_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Maximum stderr bytes captured per `git` invocation (256 KiB).
const MAX_STDERR_BYTES: usize = 256 * 1024;

/// Chunk size used when streaming `git` stdout pipes.
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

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
    cached_binary: OnceLock<Option<PathBuf>>,
    repo_cache: Mutex<RepoResolutionCache>,
    #[cfg(test)]
    rev_parse_count: AtomicU64,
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

/// Raw outcome of a single bounded `git` subprocess invocation.
#[derive(Clone, Debug)]
pub(crate) struct GitOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub truncated: bool,
    pub total_stdout_bytes: u64,
}

impl GitOutput {
    /// Returns whether the command exited cleanly with status code `0` and untruncated stdout.
    pub(crate) fn succeeded(&self) -> bool {
        self.exit_code == Some(0) && !self.truncated
    }

    /// Decodes `stdout` as UTF-8 lossily for metadata parsers.
    pub(crate) fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

impl GitCli {
    /// Creates a new `GitCli` using the supplied binary discovery policy.
    pub(crate) fn new(policy: GitBinaryPolicy) -> Self {
        Self {
            policy,
            cached_binary: OnceLock::new(),
            repo_cache: Mutex::new(RepoResolutionCache::default()),
            #[cfg(test)]
            rev_parse_count: AtomicU64::new(0),
        }
    }

    /// Returns the number of `git rev-parse` invocations executed by this runner in tests.
    #[cfg(test)]
    pub(super) fn rev_parse_count(&self) -> u64 {
        self.rev_parse_count.load(Ordering::Relaxed)
    }

    /// Resolves and caches the local `git` executable path, returning `None` when disabled or unavailable.
    pub(crate) fn resolve_binary(&self) -> Option<PathBuf> {
        if self.policy == GitBinaryPolicy::Disabled {
            return None;
        }
        self.cached_binary.get_or_init(discover_git_binary).clone()
    }

    /// Invalidates cached repository geometries matching `repo_root` so subsequent status checks refresh cleanly.
    pub(crate) fn invalidate_repo_cache(&self, repo_root: &Path) {
        let canonical = dunce::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let mut cache = self
            .repo_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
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

    /// Resolves repository root, subdirectory prefix, `gitDir`, and `gitCommonDir` for `workspace_path`.
    /// Validates cached geometries against the live enclosing `.git` directory without spawning `git`,
    /// falling back to `git rev-parse` on cache miss or structural change (and never caching negative results).
    pub(crate) fn resolve_repository(
        &self,
        workspace_path: &Path,
    ) -> Result<ResolvedRepository, GitUnavailableReason> {
        if !workspace_path.is_dir() {
            return Err(GitUnavailableReason::WorkspaceUnavailable);
        }
        if self.resolve_binary().is_none() {
            return Err(GitUnavailableReason::GitUnavailable);
        }

        let canonical_ws = dunce::canonicalize(workspace_path)
            .ok()
            .filter(|path| path.is_dir())
            .ok_or(GitUnavailableReason::WorkspaceUnavailable)?;

        let cached = self
            .repo_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&canonical_ws);
        if let Some(repo) = cached {
            if is_cached_repository_valid(&canonical_ws, &repo) {
                return Ok(repo);
            }
            self.repo_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&canonical_ws);
        }

        #[cfg(test)]
        self.rev_parse_count.fetch_add(1, Ordering::Relaxed);
        let output = self
            .run(
                &canonical_ws,
                &[
                    "rev-parse",
                    "--show-toplevel",
                    "--show-prefix",
                    "--absolute-git-dir",
                    "--git-common-dir",
                ],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )
            .map_err(|err| match err {
                RuntimeError::Git(crate::error::GitError::Unavailable) => {
                    GitUnavailableReason::GitUnavailable
                }
                _ => GitUnavailableReason::NotRepository,
            })?;

        if !output.succeeded() {
            return Err(GitUnavailableReason::NotRepository);
        }

        let resolved = parse_rev_parse_repository(canonical_ws.clone(), &output.stdout_lossy())?;
        self.repo_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(canonical_ws, resolved.clone());
        Ok(resolved)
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
        let binary = self
            .resolve_binary()
            .ok_or(RuntimeError::Git(crate::error::GitError::Unavailable))?;
        let mut command = build_git_command(&binary, cwd, args, extra_env);
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                RuntimeError::Git(crate::error::GitError::Unavailable)
            } else {
                RuntimeError::Storage(crate::error::StorageError::Io(error))
            }
        })?;

        let stdout_pipe = child.stdout.take().ok_or_else(|| {
            RuntimeError::Git(crate::error::GitError::CommandFailed(
                "failed to capture git stdout".into(),
            ))
        })?;
        let stderr_pipe = child.stderr.take().ok_or_else(|| {
            RuntimeError::Git(crate::error::GitError::CommandFailed(
                "failed to capture git stderr".into(),
            ))
        })?;

        // Drain stderr on a dedicated helper thread so pipes never deadlock even on large stdout/stderr writes.
        let stderr_handle = thread::spawn(move || read_bounded_stderr(stderr_pipe));
        let (stdout, truncated, total_stdout_bytes, stderr) = stream_bounded_stdout(
            &mut child,
            stdout_pipe,
            max_stdout_bytes,
            truncate_prefix_bytes,
            stderr_handle,
        )?;
        let status = child
            .wait()
            .map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?;

        Ok(GitOutput {
            exit_code: status.code(),
            stdout,
            stderr,
            truncated,
            total_stdout_bytes,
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

/// Discovers the host `git` binary via `PATH` and platform-standard installation directories.
fn discover_git_binary() -> Option<PathBuf> {
    if let Ok(override_path) = env::var("PAMU_GIT_BINARY") {
        let trimmed = strip_outer_quotes(&override_path);
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        return path.is_file().then_some(path);
    }

    let binary_name = if cfg!(windows) { "git.exe" } else { "git" };
    if let Some(found) = find_executable_in_path(binary_name) {
        return Some(found);
    }

    fallback_git_paths()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Returns platform-specific fallback locations where `git` is commonly installed outside minimal `PATH`s.
fn fallback_git_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut paths = vec![
            PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
            PathBuf::from(r"C:\Program Files\Git\bin\git.exe"),
            PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"),
        ];
        if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
            paths.push(PathBuf::from(local_app_data).join(r"Programs\Git\cmd\git.exe"));
        }
        paths
    }
    #[cfg(not(windows))]
    {
        vec![
            PathBuf::from("/usr/bin/git"),
            PathBuf::from("/usr/local/bin/git"),
            PathBuf::from("/opt/homebrew/bin/git"),
        ]
    }
}

/// Reads up to `MAX_STDERR_BYTES` from a child stderr pipe and drains any excess to prevent blocking.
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

/// Builds a hardened `git` `Command` with stripped repo env overrides, non-interactive flags, and Windows no-window flag.
fn build_git_command(
    binary: &Path,
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> Command {
    let mut command = Command::new(binary);
    command
        .current_dir(cwd)
        .stdin(Stdio::null())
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
    for &(key, value) in HARDENED_GIT_ENV_OVERRIDES {
        command.env(key, value);
    }

    for (key, value) in extra_env {
        command.env(key, value);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(pamu_provider_api::util::WINDOWS_CREATE_NO_WINDOW);
    }

    command
}

/// Streams child `stdout` up to `max_stdout_bytes`, terminating the child early and retaining a safe prefix on overflow.
fn stream_bounded_stdout(
    child: &mut std::process::Child,
    mut stdout_pipe: std::process::ChildStdout,
    max_stdout_bytes: usize,
    truncate_prefix_bytes: Option<usize>,
    stderr_handle: thread::JoinHandle<String>,
) -> Result<(Vec<u8>, bool, u64, String), RuntimeError> {
    let mut stdout_buf = Vec::new();
    let mut chunk = vec![0u8; STREAM_CHUNK_BYTES];
    let mut total_stdout_bytes: u64 = 0;
    let mut truncated = false;

    loop {
        match stdout_pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(bytes_read) => {
                total_stdout_bytes = total_stdout_bytes.saturating_add(bytes_read as u64);
                if !truncated {
                    if total_stdout_bytes as usize > max_stdout_bytes {
                        truncated = true;
                        if let Some(prefix_limit) = truncate_prefix_bytes {
                            if stdout_buf.len() < prefix_limit {
                                let remaining = prefix_limit - stdout_buf.len();
                                let take = remaining.min(bytes_read);
                                stdout_buf.extend_from_slice(&chunk[..take]);
                            } else {
                                stdout_buf.truncate(prefix_limit);
                            }
                        } else {
                            stdout_buf.truncate(max_stdout_bytes);
                        }
                        // Stop reading immediately once the cap is exceeded and terminate the child cleanly.
                        drop(stdout_pipe);
                        let _ = child.kill();
                        break;
                    }
                    stdout_buf.extend_from_slice(&chunk[..bytes_read]);
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_handle.join();
                return Err(RuntimeError::Storage(crate::error::StorageError::Io(err)));
            }
        }
    }

    let stderr = stderr_handle.join().unwrap_or_default();
    Ok((stdout_buf, truncated, total_stdout_bytes, stderr))
}

/// Maps a non-zero `git` command result into a controlled `RuntimeError`, classifying `index.lock` contention cleanly.
pub(crate) fn map_git_command_error(label: &str, output: &GitOutput) -> RuntimeError {
    let detail = output.stderr.trim();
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

/// Normalizes `--show-prefix` into `None` (at repo root) or a slash-separated relative prefix without trailing `/`.
fn normalize_workspace_prefix(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Normalizes a Git repository-relative path to forward slashes without leading `./`.
pub(crate) fn normalize_git_posix_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    replaced
        .strip_prefix("./")
        .unwrap_or(&replaced)
        .trim_end_matches('/')
        .to_string()
}

/// Computes the workspace-relative path for a repo-relative path when the workspace is a subdirectory.
pub(crate) fn to_workspace_relative_path(
    repo_relative_path: &str,
    workspace_prefix: Option<&str>,
) -> Option<String> {
    let normalized = normalize_git_posix_path(repo_relative_path);
    match workspace_prefix {
        None => Some(normalized),
        Some(prefix) => {
            let prefix_with_slash = format!("{prefix}/");
            normalized
                .strip_prefix(&prefix_with_slash)
                .map(ToOwned::to_owned)
        }
    }
}

/// Validates a user-supplied relative path against workspace/repository boundaries and `.git` guards,
/// returning a deduplicated repo-relative POSIX path suitable for `git -- <path>` arguments.
pub(crate) fn validate_and_resolve_repo_path(
    repo: &ResolvedRepository,
    raw_path: &str,
) -> Result<String, RuntimeError> {
    let Some(clean_rel) = parse_safe_relative_path(raw_path) else {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    };
    let clean_posix = normalize_git_posix_path(&clean_rel.to_string_lossy());

    let repo_relative = if let Some(prefix) = repo.workspace_prefix.as_deref() {
        let prefix_with_slash = format!("{prefix}/");
        if clean_posix == prefix || clean_posix.starts_with(&prefix_with_slash) {
            clean_posix
        } else {
            let ws_candidate = repo.workspace_path.join(&clean_rel);
            let root_candidate = repo.repo_root.join(&clean_rel);
            if ws_candidate.exists() || !root_candidate.exists() {
                format!("{prefix}/{clean_posix}")
            } else {
                clean_posix
            }
        }
    } else {
        clean_posix
    };

    // Re-validate the resolved repo-relative path and check realpath containment for existing targets/ancestors.
    let Some(final_rel) = parse_safe_relative_path(&repo_relative) else {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    };
    let target = repo.repo_root.join(&final_rel);
    if let Ok(resolved) = dunce::canonicalize(&target) {
        if !is_within_canonical_root(&repo.repo_root, &resolved)
            || contains_git_metadata_relative(&repo.repo_root, &resolved)
        {
            return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
                raw_path.to_string(),
            )));
        }
    } else if let Some(existing_ancestor) = nearest_existing_ancestor(&target, &repo.repo_root)
        && let Ok(resolved) = dunce::canonicalize(&existing_ancestor)
        && (!is_within_canonical_root(&repo.repo_root, &resolved)
            || contains_git_metadata_relative(&repo.repo_root, &resolved))
    {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    }

    Ok(normalize_git_posix_path(&final_rel.to_string_lossy()))
}

/// Validates and deduplicates a list of relative paths while preserving caller order.
pub(crate) fn validate_and_dedup_repo_paths(
    repo: &ResolvedRepository,
    paths: &[String],
) -> Result<Vec<String>, RuntimeError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        let resolved = validate_and_resolve_repo_path(repo, raw)?;
        if seen.insert(resolved.clone()) {
            out.push(resolved);
        }
    }
    Ok(out)
}

/// Walks upward from `target` to find the nearest existing ancestor inside `stop_at`.
fn nearest_existing_ancestor(target: &Path, stop_at: &Path) -> Option<PathBuf> {
    let mut current = target.parent()?;
    loop {
        if current.exists() {
            return Some(current.to_path_buf());
        }
        if current == stop_at {
            return None;
        }
        current = current.parent()?;
    }
}

/// Detects whether the repository currently has an in-progress merge, rebase, cherry-pick, revert, or bisect.
pub(crate) fn detect_operation_in_progress(git_dir: &Path) -> Option<GitOperationInProgress> {
    if git_dir.join("MERGE_HEAD").exists() {
        return Some(GitOperationInProgress::Merge);
    }
    if git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
        || git_dir.join("REBASE_HEAD").exists()
    {
        return Some(GitOperationInProgress::Rebase);
    }
    if git_dir.join("CHERRY_PICK_HEAD").exists() {
        return Some(GitOperationInProgress::CherryPick);
    }
    if git_dir.join("REVERT_HEAD").exists() {
        return Some(GitOperationInProgress::Revert);
    }
    if git_dir.join("BISECT_LOG").exists() {
        return Some(GitOperationInProgress::Bisect);
    }
    None
}

/// Parses the four-line `git rev-parse` output into a canonical `ResolvedRepository`.
fn parse_rev_parse_repository(
    canonical_ws: PathBuf,
    stdout: &str,
) -> Result<ResolvedRepository, GitUnavailableReason> {
    let lines: Vec<&str> = stdout.lines().collect();
    let raw_root = lines.first().map(|line| line.trim()).unwrap_or("");
    if raw_root.is_empty() {
        return Err(GitUnavailableReason::NotRepository);
    }

    let repo_root =
        dunce::canonicalize(Path::new(raw_root)).unwrap_or_else(|_| PathBuf::from(raw_root));
    let repo_root_str = repo_root.to_string_lossy().into_owned();
    let (_, repo_lock_key, _) = identity_key_for_stored_path(&repo_root_str);

    let raw_prefix = lines.get(1).copied().unwrap_or("").trim();
    let workspace_prefix = normalize_workspace_prefix(raw_prefix);

    let raw_git_dir = lines.get(2).map(|line| line.trim()).unwrap_or("");
    let git_dir_path = if raw_git_dir.is_empty() {
        repo_root.join(".git")
    } else {
        PathBuf::from(raw_git_dir)
    };
    let git_dir = dunce::canonicalize(&git_dir_path).unwrap_or(git_dir_path);

    // `git rev-parse --git-common-dir` returns a path relative to the command's cwd (`canonical_ws`), NOT `repo_root`.
    let raw_common_dir = lines.get(3).map(|line| line.trim()).unwrap_or("");
    let common_dir_path = if raw_common_dir.is_empty() {
        git_dir.clone()
    } else {
        let candidate = Path::new(raw_common_dir);
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            canonical_ws.join(candidate)
        }
    };
    let git_common_dir = dunce::canonicalize(&common_dir_path).unwrap_or(common_dir_path);

    Ok(ResolvedRepository {
        workspace_path: canonical_ws,
        repo_root,
        repo_root_str,
        repo_lock_key,
        workspace_prefix,
        git_dir,
        git_common_dir,
    })
}

/// Reads current branch name and detached-HEAD state directly from `git_dir/HEAD` without spawning a subprocess.
pub(crate) fn read_head_orientation(git_dir: &Path) -> (Option<String>, bool) {
    match read_git_head_state(git_dir) {
        GitHeadState::Branch(branch) => (Some(branch), false),
        GitHeadState::Detached { .. } => (None, true),
        GitHeadState::Unknown => (None, false),
    }
}

/// Decodes a potentially mid-codepoint-truncated byte slice as valid UTF-8, dropping any trailing incomplete sequence.
pub(crate) fn decode_utf8_prefix_tolerant(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(valid) => valid.to_string(),
        Err(err) => {
            if err.error_len().is_none() {
                // Truncated mid-character at the slice boundary; keep the exact valid UTF-8 prefix.
                std::str::from_utf8(&bytes[..err.valid_up_to()])
                    .unwrap_or_default()
                    .to_string()
            } else {
                // Non-UTF-8 text (e.g. Latin-1 diff); trim any trailing incomplete sequence then decode lossily.
                let safe_end = trim_trailing_incomplete_utf8(bytes);
                String::from_utf8_lossy(&bytes[..safe_end]).into_owned()
            }
        }
    }
}

/// Returns the byte length excluding any trailing incomplete multi-byte UTF-8 sequence at the end of `bytes`.
fn trim_trailing_incomplete_utf8(bytes: &[u8]) -> usize {
    let len = bytes.len();
    let max_back = len.min(4);
    for back in 1..=max_back {
        let start = len - back;
        let first = bytes[start];
        if first & 0b1100_0000 != 0b1000_0000 {
            let expected_len = if first < 0x80 {
                1
            } else if first & 0b1110_0000 == 0b1100_0000 {
                2
            } else if first & 0b1111_0000 == 0b1110_0000 {
                3
            } else if first & 0b1111_1000 == 0b1111_0000 {
                4
            } else {
                return len;
            };
            if back < expected_len {
                return start;
            }
            return len;
        }
    }
    len
}

/// Returns whether a byte buffer contains NUL bytes indicating binary content.
pub(crate) fn contains_nul_byte(bytes: &[u8]) -> bool {
    bytes.contains(&0)
}

/// Default debounce duration for Git metadata filesystem notifications.
pub(crate) const GIT_WATCH_DEBOUNCE: Duration = Duration::from_millis(300);
