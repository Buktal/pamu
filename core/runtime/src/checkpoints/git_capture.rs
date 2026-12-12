//! Lightweight zero-mutation Git checkpoint capture writing snapshots directly to shared
//! `.git/objects` with a disposable temp `GIT_INDEX_FILE` preheated from the user's `.git/index`.
//! Never mutates the user's real Git index, `HEAD`, branches, or reflog.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError},
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, GitOutput, GitRunOptions},
    git::types::GitUnavailableReason,
};

use super::types::{
    CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME, CHECKPOINT_NESTED_REPO_BUDGET_MS,
    CHECKPOINT_NESTED_REPO_MAX_CANDIDATES,
};

/// Maximum literal pathspec character budget per `git` invocation (safe below Windows 32,767 char limit).
pub(super) const MAX_PATHSPEC_CHARS: usize = 24_000;

/// Request parameters for capturing one isolated worktree snapshot into a hidden Git ref.
#[derive(Clone, Debug)]
pub struct CaptureSnapshotRequest {
    pub cwd: PathBuf,
    pub checkpoint_ref: String,
    pub timeout: Duration,
}

/// Published hidden-ref snapshot metadata produced by `capture_checkpoint_snapshot`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturedSnapshot {
    pub repo_root: PathBuf,
    pub git_common_dir: PathBuf,
    pub ref_name: String,
    pub commit_oid: String,
    pub tree_oid: String,
    pub head_oid: Option<String>,
}

/// Result of attempting a checkpoint snapshot capture on an execution root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureOutcome {
    Captured(CapturedSnapshot),
    NonGit,
}

/// RAII guard removing the disposable temp index file and its `.lock` sidecar on drop.
struct TempIndexGuard {
    index_path: PathBuf,
    lock_path: PathBuf,
}

impl Drop for TempIndexGuard {
    /// Best-effort cleanup of the disposable scratch `GIT_INDEX_FILE` outside `.git/`.
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.index_path);
        let _ = fs::remove_file(&self.lock_path);
    }
}

/// Executes one timed Git command via the shared `GitCli` process-tree runner, mapping timeouts to `CheckpointError::Timeout`.
pub(super) fn run_git_timed(
    cli: &GitCli,
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
    extra_env: &[(&str, &str)],
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<GitOutput, RuntimeError> {
    let out = cli.run_with_options(GitRunOptions {
        cwd,
        args,
        stdin,
        extra_env,
        timeout: Some(timeout),
        max_stdout_bytes,
        truncate_prefix_bytes: None,
    })?;
    if out.timed_out {
        return Err(RuntimeError::Checkpoint(CheckpointError::Timeout(
            "checkpoint git subprocess timed out".into(),
        )));
    }
    Ok(out)
}

/// Executes one timed Git command with owned `String` arguments via the shared `GitCli`.
pub(super) fn run_git_owned_timed(
    cli: &GitCli,
    cwd: &Path,
    args: &[String],
    stdin: Option<&[u8]>,
    extra_env: &[(&str, &str)],
    timeout: Duration,
    max_stdout_bytes: usize,
) -> Result<GitOutput, RuntimeError> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_git_timed(cli, cwd, &refs, stdin, extra_env, timeout, max_stdout_bytes)
}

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

/// Returns Git config flags ensuring scratch index isolation without mutating user index state.
pub(super) fn index_isolation_args() -> &'static [&'static str] {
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
pub(super) fn durable_write_args() -> &'static [&'static str] {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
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
fn checkpoint_identity_env() -> [(&'static str, &'static str); 4] {
    [
        ("GIT_AUTHOR_NAME", CHECKPOINT_AUTHOR_NAME),
        ("GIT_AUTHOR_EMAIL", CHECKPOINT_AUTHOR_EMAIL),
        ("GIT_COMMITTER_NAME", CHECKPOINT_AUTHOR_NAME),
        ("GIT_COMMITTER_EMAIL", CHECKPOINT_AUTHOR_EMAIL),
    ]
}

/// Captures the live working tree at `request.cwd` into `request.checkpoint_ref` by writing
/// directly to shared `.git/objects` via a disposable temp `GIT_INDEX_FILE`.
pub(crate) fn capture_checkpoint_snapshot(
    cli: &GitCli,
    request: &CaptureSnapshotRequest,
) -> Result<CaptureOutcome, RuntimeError> {
    let repo = match cli.resolve_repository(&request.cwd) {
        Ok(repo) => repo,
        Err(GitUnavailableReason::NotRepository) => return Ok(CaptureOutcome::NonGit),
        Err(GitUnavailableReason::GitUnavailable) => {
            return Err(RuntimeError::Git(GitError::Unavailable));
        }
        Err(GitUnavailableReason::WorkspaceUnavailable) => {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorktreeRootUnavailable,
            ));
        }
    };

    let deadline = Instant::now() + request.timeout;
    let head_oid = resolve_head_commit(cli, &request.cwd, remaining_budget(deadline)?)?;

    let capture_id = Uuid::new_v4();
    let temp_index = std::env::temp_dir().join(format!("pamu-cp-idx-{capture_id}"));
    let temp_index_lock = std::env::temp_dir().join(format!("pamu-cp-idx-{capture_id}.lock"));
    let _guard = TempIndexGuard {
        index_path: temp_index.clone(),
        lock_path: temp_index_lock,
    };

    let temp_index_str = temp_index.to_string_lossy().into_owned();
    let identity = checkpoint_identity_env();
    let commit_env = [
        ("GIT_INDEX_FILE", temp_index_str.as_str()),
        identity[0],
        identity[1],
        identity[2],
        identity[3],
    ];

    let sparse_checkout = is_sparse_checkout(
        cli,
        &request.cwd,
        &repo.git_dir,
        &repo.git_common_dir,
        remaining_budget(deadline)?,
    )?;

    // Preheat scratch index by copying user's live `.git/index` for stat-match speed,
    // falling back cleanly to `git read-tree HEAD` when absent.
    let user_index = repo.git_dir.join("index");
    let preheated = user_index.is_file() && fs::copy(&user_index, &temp_index).is_ok();
    if !preheated {
        seed_index_from_head(
            cli,
            &request.cwd,
            head_oid.as_deref(),
            &temp_index,
            &commit_env,
            remaining_budget(deadline)?,
        )?;
    }

    stage_worktree_with_recovery(
        cli,
        &request.cwd,
        head_oid.as_deref(),
        &temp_index,
        &commit_env,
        sparse_checkout,
        preheated,
        deadline,
    )?;

    let tree_oid = write_tree(cli, &request.cwd, &commit_env, remaining_budget(deadline)?)?;
    let commit_oid = commit_tree(
        cli,
        &request.cwd,
        &tree_oid,
        head_oid.as_deref(),
        &request.checkpoint_ref,
        &commit_env,
        remaining_budget(deadline)?,
    )?;
    update_hidden_ref(
        cli,
        &request.cwd,
        &request.checkpoint_ref,
        &commit_oid,
        remaining_budget(deadline)?,
    )?;

    Ok(CaptureOutcome::Captured(CapturedSnapshot {
        repo_root: repo.repo_root,
        git_common_dir: repo.git_common_dir,
        ref_name: request.checkpoint_ref.clone(),
        commit_oid,
        tree_oid,
        head_oid,
    }))
}

/// Computes remaining time before `deadline`, returning `CheckpointError::Timeout` when exhausted.
fn remaining_budget(deadline: Instant) -> Result<Duration, RuntimeError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(RuntimeError::Checkpoint(CheckpointError::Timeout(
            "checkpoint capture timed out".into(),
        )));
    }
    Ok(deadline.saturating_duration_since(now))
}

/// Resolves current `HEAD` commit OID, or `None` when the repository has an unborn `HEAD`.
fn resolve_head_commit(
    cli: &GitCli,
    cwd: &Path,
    timeout: Duration,
) -> Result<Option<String>, RuntimeError> {
    let out = run_git_timed(
        cli,
        cwd,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        None,
        &[],
        timeout,
        4_096,
    )?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let trimmed = out.stdout_lossy().trim().to_string();
    Ok((!trimmed.is_empty()).then_some(trimmed))
}

/// Returns whether sparse checkout is enabled, avoiding any subprocess when no sparse-checkout file exists.
fn is_sparse_checkout(
    cli: &GitCli,
    cwd: &Path,
    git_dir: &Path,
    git_common_dir: &Path,
    timeout: Duration,
) -> Result<bool, RuntimeError> {
    if !git_dir.join("info/sparse-checkout").exists()
        && !git_common_dir.join("info/sparse-checkout").exists()
    {
        return Ok(false);
    }
    let out = run_git_timed(
        cli,
        cwd,
        &["config", "--bool", "--get", "core.sparseCheckout"],
        None,
        &[],
        timeout,
        256,
    )?;
    Ok(out.succeeded() && out.stdout_lossy().trim().eq_ignore_ascii_case("true"))
}

/// Seeds `temp_index` from `HEAD` via `git read-tree` when no live `.git/index` could be copied.
fn seed_index_from_head(
    cli: &GitCli,
    cwd: &Path,
    head_oid: Option<&str>,
    temp_index: &Path,
    commit_env: &[(&str, &str)],
    timeout: Duration,
) -> Result<(), RuntimeError> {
    let _ = fs::remove_file(temp_index);
    let Some(head) = head_oid else {
        return Ok(());
    };
    let mut args: Vec<&str> = index_isolation_args().to_vec();
    args.extend(["read-tree", head]);
    let out = run_git_timed(
        cli,
        cwd,
        &args,
        None,
        commit_env,
        timeout,
        DEFAULT_GIT_METADATA_MAX_BYTES,
    )?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(())
}

/// Stages all working-tree files into the scratch index, rebuilding once if a preheated index
/// failed (e.g., split-index) and recovering from uncommitted nested Git repositories.
#[allow(clippy::too_many_arguments)]
fn stage_worktree_with_recovery(
    cli: &GitCli,
    cwd: &Path,
    head_oid: Option<&str>,
    temp_index: &Path,
    commit_env: &[(&str, &str)],
    sparse_checkout: bool,
    preheated: bool,
    deadline: Instant,
) -> Result<(), RuntimeError> {
    let first = run_git_add(
        cli,
        cwd,
        commit_env,
        sparse_checkout,
        &[],
        false,
        remaining_budget(deadline)?,
    )?;
    if first.succeeded() {
        return Ok(());
    }

    if preheated {
        seed_index_from_head(
            cli,
            cwd,
            head_oid,
            temp_index,
            commit_env,
            remaining_budget(deadline)?,
        )?;
        let rebuilt = run_git_add(
            cli,
            cwd,
            commit_env,
            sparse_checkout,
            &[],
            false,
            remaining_budget(deadline)?,
        )?;
        if rebuilt.succeeded() {
            return Ok(());
        }
    }

    let recovery_deadline =
        deadline.min(Instant::now() + Duration::from_millis(CHECKPOINT_NESTED_REPO_BUDGET_MS));
    let exclusions =
        find_uncommitted_nested_repo_exclusions(cli, cwd, commit_env, recovery_deadline)?;

    let retry = run_git_add(
        cli,
        cwd,
        commit_env,
        sparse_checkout,
        &exclusions,
        true,
        remaining_budget(deadline)?,
    )?;
    if matches!(retry.exit_code, Some(0) | Some(1)) && !retry.truncated {
        return Ok(());
    }
    Err(RuntimeError::Git(GitError::CommandFailed(
        retry.stderr.trim().to_string(),
    )))
}

/// Invokes `git add -A` against the isolated scratch index with optional literal pathspec exclusions.
fn run_git_add(
    cli: &GitCli,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    sparse_checkout: bool,
    exclusions: &[String],
    ignore_errors: bool,
    timeout: Duration,
) -> Result<GitOutput, RuntimeError> {
    let mut args: Vec<String> = index_isolation_args()
        .iter()
        .chain(durable_write_args().iter())
        .map(|s| (*s).to_string())
        .collect();
    args.push("add".to_string());
    if ignore_errors {
        args.push("--ignore-errors".to_string());
    }
    if sparse_checkout {
        args.push("--sparse".to_string());
    }
    args.push("-A".to_string());
    args.push("--".to_string());
    args.push(".".to_string());
    args.extend(exclusions.iter().cloned());

    run_git_owned_timed(
        cli,
        cwd,
        &args,
        None,
        commit_env,
        timeout,
        DEFAULT_GIT_METADATA_MAX_BYTES,
    )
}

/// Scans untracked directory candidates (max 64 within 5s) to exclude uncommitted nested Git repos.
fn find_uncommitted_nested_repo_exclusions(
    cli: &GitCli,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    recovery_deadline: Instant,
) -> Result<Vec<String>, RuntimeError> {
    let out = run_git_timed(
        cli,
        cwd,
        &[
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ],
        None,
        commit_env,
        remaining_budget(recovery_deadline)?,
        DEFAULT_GIT_METADATA_MAX_BYTES,
    )?;
    if !out.succeeded() {
        return Ok(Vec::new());
    }

    let candidates: Vec<String> = out
        .stdout_lossy()
        .split('\0')
        .filter(|entry| entry.ends_with('/'))
        .map(ToOwned::to_owned)
        .collect();
    if candidates.len() > CHECKPOINT_NESTED_REPO_MAX_CANDIDATES {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "too many untracked directories for nested repo recovery".into(),
        )));
    }

    let mut exclusions = Vec::new();
    for entry in candidates {
        let budget = remaining_budget(recovery_deadline)?;
        let nested_cwd = cwd.join(&entry);
        if nested_cwd.join(".git").exists()
            && resolve_head_commit(cli, &nested_cwd, budget)?.is_none()
        {
            exclusions.push(format!(":(exclude,literal){entry}"));
        }
    }
    Ok(exclusions)
}

/// Writes the isolated scratch index out as a Git tree object in shared `.git/objects`.
fn write_tree(
    cli: &GitCli,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, RuntimeError> {
    let mut args: Vec<&str> = index_isolation_args().to_vec();
    args.extend(durable_write_args());
    args.push("write-tree");
    let out = run_git_timed(cli, cwd, &args, None, commit_env, timeout, 4_096)?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    let tree_oid = out.stdout_lossy().trim().to_string();
    if tree_oid.is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git write-tree returned empty tree oid".into(),
        )));
    }
    Ok(tree_oid)
}

/// Creates a dangling checkpoint commit pointing to `tree_oid` in shared `.git/objects`.
fn commit_tree(
    cli: &GitCli,
    cwd: &Path,
    tree_oid: &str,
    head_oid: Option<&str>,
    checkpoint_ref: &str,
    commit_env: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, RuntimeError> {
    let message = format!("pamu checkpoint ref={checkpoint_ref}");
    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.push("commit-tree");
    args.push(tree_oid);
    if let Some(head) = head_oid {
        args.push("-p");
        args.push(head);
    }
    args.push("-m");
    args.push(&message);

    let out = run_git_timed(cli, cwd, &args, None, commit_env, timeout, 4_096)?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    let commit_oid = out.stdout_lossy().trim().to_string();
    if commit_oid.is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git commit-tree returned empty commit oid".into(),
        )));
    }
    Ok(commit_oid)
}

/// Atomically publishes `commit_oid` to hidden `checkpoint_ref` with durable fsync flags.
fn update_hidden_ref(
    cli: &GitCli,
    cwd: &Path,
    checkpoint_ref: &str,
    commit_oid: &str,
    timeout: Duration,
) -> Result<(), RuntimeError> {
    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.extend(["update-ref", checkpoint_ref, commit_oid]);
    let out = run_git_timed(cli, cwd, &args, None, &[], timeout, 4_096)?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(())
}
