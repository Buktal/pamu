//! Zero-mutation isolated Git checkpoint capture publishing worktree snapshots to hidden refs.
//! Captures isolated snapshots using a scratch `GIT_INDEX_FILE`,
//! private `GIT_OBJECT_DIRECTORY` + `GIT_QUARANTINE_PATH` + alternates, atomic object publication,
//! uncommitted nested-repository recovery, and bounded scratch index reuse.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError, StorageError},
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository},
    git::types::GitUnavailableReason,
};

use super::{
    capture_index::{
        CaptureIndexLocation, CaptureIndexPolicy, ClaimCaptureIndexInput, attributes_changed,
        claim_capture_index, compute_fingerprint, current_epoch_ms, git_bool, last_config_value,
        locate_capture_index, save_capture_index,
    },
    git_exec::{
        CheckpointGitCall, CheckpointGitRunner, checkpoint_identity_env, durable_write_args,
        index_isolation_args, quote_git_alternate_dir,
    },
    object_publish::{
        CommitTreeInput, commit_tree, publish_private_objects, update_hidden_ref, write_tree,
    },
    types::{
        CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT, CHECKPOINT_NESTED_REPO_BUDGET_MS,
        CHECKPOINT_NESTED_REPO_MAX_CANDIDATES,
    },
};

/// Request parameters for capturing one isolated worktree snapshot into a hidden Git ref.
#[derive(Clone, Debug)]
pub struct CaptureSnapshotRequest {
    pub cwd: PathBuf,
    pub checkpoint_ref: String,
    pub scope_key: String,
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
    pub captured_at_secs: i64,
}

/// Result of attempting a checkpoint snapshot capture on an execution root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureOutcome {
    Captured(CapturedSnapshot),
    NonGit,
}

/// Internal signal returned when a reused scratch capture index must be discarded and rebuilt.
enum CaptureAttemptError {
    StaleIndex,
    Fatal(RuntimeError),
}

/// RAII guard removing temporary scratch index and private object directories on drop.
struct CaptureCleanupGuard {
    paths: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
}

impl Drop for CaptureCleanupGuard {
    /// Best-effort cleanup of disposable scratch index files and private object directories.
    fn drop(&mut self) {
        for file in &self.paths {
            let _ = fs::remove_file(file);
        }
        for dir in &self.dirs {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

/// Captures the live working tree at `request.cwd` into `request.checkpoint_ref` without mutating
/// the user's real Git index, `HEAD`, branches, or reflog.
pub(crate) fn capture_checkpoint_snapshot(
    cli: &GitCli,
    request: &CaptureSnapshotRequest,
    index_policy: CaptureIndexPolicy,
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

    let runner = CheckpointGitRunner::new(cli);
    let deadline = Instant::now() + request.timeout;
    match capture_once(&runner, &repo, request, index_policy, false, deadline) {
        Ok(snapshot) => Ok(CaptureOutcome::Captured(snapshot)),
        Err(CaptureAttemptError::StaleIndex) => {
            capture_once(&runner, &repo, request, index_policy, true, deadline)
                .map_err(|err| match err {
                    CaptureAttemptError::Fatal(inner) => inner,
                    CaptureAttemptError::StaleIndex => RuntimeError::Checkpoint(
                        CheckpointError::RestoreFailed("rebuilt capture index still stale".into()),
                    ),
                })
                .map(CaptureOutcome::Captured)
        }
        Err(CaptureAttemptError::Fatal(err)) => Err(err),
    }
}

/// Disposable scratch paths, private object store, and RAII cleanup guard for one capture attempt.
struct CaptureScratchSpace {
    shared_objects: PathBuf,
    private_objects: PathBuf,
    temp_index: PathBuf,
    kept_index: PathBuf,
    temp_index_str: String,
    private_objects_str: String,
    alternate_objects: String,
    _cleanup: CaptureCleanupGuard,
}

impl CaptureScratchSpace {
    /// Allocates isolated temporary index and private object store paths under `repo.git_common_dir`.
    fn prepare(repo: &ResolvedRepository) -> Result<Self, CaptureAttemptError> {
        let capture_id = Uuid::new_v4();
        let shared_objects = repo.git_common_dir.join("objects");
        let private_objects =
            shared_objects.join(format!("tmp_objdir-pamu-checkpoint-{capture_id}"));
        fs::create_dir_all(&private_objects).map_err(|err| {
            CaptureAttemptError::Fatal(RuntimeError::Storage(StorageError::Io(err)))
        })?;
        let temp_index = repo
            .git_common_dir
            .join(format!("pamu-checkpoint-index-{capture_id}"));
        let temp_index_lock = repo
            .git_common_dir
            .join(format!("pamu-checkpoint-index-{capture_id}.lock"));
        let kept_index = repo
            .git_common_dir
            .join(format!("pamu-checkpoint-index-{capture_id}.keep"));
        let temp_index_str = temp_index.to_string_lossy().into_owned();
        let private_objects_str = private_objects.to_string_lossy().into_owned();
        let alternate_objects = quote_git_alternate_dir(&shared_objects);
        let cleanup = CaptureCleanupGuard {
            paths: vec![temp_index.clone(), temp_index_lock, kept_index.clone()],
            dirs: vec![private_objects.clone()],
        };
        Ok(Self {
            shared_objects,
            private_objects,
            temp_index,
            kept_index,
            temp_index_str,
            private_objects_str,
            alternate_objects,
            _cleanup: cleanup,
        })
    }

    /// Returns the isolated Git environment variables pinning scratch index, private objects, and identity.
    fn commit_env(&self) -> Vec<(&str, &str)> {
        let identity = checkpoint_identity_env();
        vec![
            ("GIT_INDEX_FILE", &self.temp_index_str),
            ("GIT_OBJECT_DIRECTORY", &self.private_objects_str),
            ("GIT_QUARANTINE_PATH", &self.private_objects_str),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", &self.alternate_objects),
            identity[0],
            identity[1],
            identity[2],
            identity[3],
        ]
    }
}

/// Executes one isolated capture attempt, optionally forcing a fresh scratch index rebuild.
fn capture_once(
    runner: &CheckpointGitRunner<'_>,
    repo: &ResolvedRepository,
    request: &CaptureSnapshotRequest,
    index_policy: CaptureIndexPolicy,
    rebuild_index: bool,
    deadline: Instant,
) -> Result<CapturedSnapshot, CaptureAttemptError> {
    let (head_oid, head_mark) =
        resolve_head_and_mark(runner, &request.cwd, remaining_budget(deadline)?)
            .map_err(CaptureAttemptError::Fatal)?;
    let scratch = CaptureScratchSpace::prepare(repo)?;
    let commit_env = scratch.commit_env();

    let config_out = read_conversion_config(runner, &request.cwd, remaining_budget(deadline)?)
        .map_err(CaptureAttemptError::Fatal)?;
    let sparse_checkout =
        last_config_value(&config_out, "core.sparsecheckout").is_some_and(git_bool);
    let prefix_with_slash = repo
        .workspace_prefix
        .as_deref()
        .map(|p| format!("{p}/"))
        .unwrap_or_default();

    let cache_slot = prepare_capture_index_slot(
        runner,
        repo,
        request,
        &CaptureIndexContext {
            head_oid: head_oid.as_deref(),
            sparse_checkout,
            config_out: &config_out,
            prefix: &prefix_with_slash,
        },
        remaining_budget(deadline)?,
    );
    let previous_tree = seed_scratch_index(
        runner,
        repo,
        &SeedIndexInput {
            cwd: &request.cwd,
            head_oid: head_oid.as_deref(),
            temp_index: &scratch.temp_index,
            commit_env: &commit_env,
            cache_slot: cache_slot.as_ref(),
            prefix: &prefix_with_slash,
            rebuild_index,
            deadline,
        },
    )?;

    stage_worktree_with_recovery(
        runner,
        &request.cwd,
        &commit_env,
        sparse_checkout,
        previous_tree.is_some(),
        deadline,
    )?;
    let tree_oid = write_tree(
        runner,
        &request.cwd,
        &commit_env,
        remaining_budget(deadline)?,
    )
    .map_err(CaptureAttemptError::Fatal)?;

    if let Some(prev_tree) = previous_tree.as_deref()
        && prev_tree != tree_oid
        && attributes_changed(
            runner,
            &request.cwd,
            prev_tree,
            &tree_oid,
            &commit_env,
            remaining_budget(deadline)?,
        )
    {
        return Err(CaptureAttemptError::StaleIndex);
    }

    let kept_linked =
        cache_slot.is_some() && fs::hard_link(&scratch.temp_index, &scratch.kept_index).is_ok();
    publish_committed_snapshot(
        runner,
        repo,
        request,
        PublishSnapshotInput {
            scratch: &scratch,
            commit_env: &commit_env,
            tree_oid: &tree_oid,
            head_oid,
            head_mark: head_mark.as_deref(),
            cache_slot: kept_linked.then_some(cache_slot).flatten(),
            index_policy,
            deadline,
        },
    )
}

/// Inputs bundled for committing a staged tree, publishing private objects, and updating the hidden ref.
struct PublishSnapshotInput<'a> {
    scratch: &'a CaptureScratchSpace,
    commit_env: &'a [(&'a str, &'a str)],
    tree_oid: &'a str,
    head_oid: Option<String>,
    head_mark: Option<&'a str>,
    cache_slot: Option<(CaptureIndexLocation, String)>,
    index_policy: CaptureIndexPolicy,
    deadline: Instant,
}

/// Commits `tree_oid`, publishes private objects into shared `.git/objects`, updates the hidden ref,
/// and persists the reusable capture index slot when linked.
fn publish_committed_snapshot(
    runner: &CheckpointGitRunner<'_>,
    repo: &ResolvedRepository,
    request: &CaptureSnapshotRequest,
    input: PublishSnapshotInput<'_>,
) -> Result<CapturedSnapshot, CaptureAttemptError> {
    let commit_oid = commit_tree(
        runner,
        &CommitTreeInput {
            cwd: &request.cwd,
            tree_oid: input.tree_oid,
            head_oid: input.head_oid.as_deref(),
            checkpoint_ref: &request.checkpoint_ref,
            head_mark: input.head_mark,
            commit_env: input.commit_env,
            timeout: remaining_budget(input.deadline)?,
        },
    )
    .map_err(CaptureAttemptError::Fatal)?;

    publish_private_objects(
        &input.scratch.private_objects,
        &input.scratch.shared_objects,
    )
    .map_err(CaptureAttemptError::Fatal)?;
    update_hidden_ref(
        runner,
        &request.cwd,
        &request.checkpoint_ref,
        &commit_oid,
        remaining_budget(input.deadline)?,
    )
    .map_err(CaptureAttemptError::Fatal)?;

    if let Some((location, fingerprint)) = input.cache_slot {
        save_capture_index(
            &location,
            &input.scratch.kept_index,
            input.tree_oid,
            &fingerprint,
            current_epoch_ms(),
            input.index_policy,
        );
    }

    Ok(CapturedSnapshot {
        repo_root: repo.repo_root.clone(),
        git_common_dir: repo.git_common_dir.clone(),
        ref_name: request.checkpoint_ref.clone(),
        commit_oid,
        tree_oid: input.tree_oid.to_string(),
        head_oid: input.head_oid,
        captured_at_secs: (current_epoch_ms() / 1_000) as i64,
    })
}

/// Computes remaining time before `deadline`, returning a timeout error when exhausted.
fn remaining_budget(deadline: Instant) -> Result<Duration, CaptureAttemptError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(CaptureAttemptError::Fatal(RuntimeError::Checkpoint(
            CheckpointError::Timeout("checkpoint capture timed out".into()),
        )));
    }
    Ok(deadline.saturating_duration_since(now))
}

/// Resolves current `HEAD` commit OID, or `None` when the repository has an unborn `HEAD`.
pub(crate) fn resolve_head_commit(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    timeout: Duration,
) -> Result<Option<String>, RuntimeError> {
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let trimmed = out.stdout_lossy().trim().to_string();
    Ok((!trimmed.is_empty()).then_some(trimmed))
}

/// Resolves `HEAD` commit OID and its newest reflog mark (`<unixSec> <countAtSec>`) in a single
/// `git log --walk-reflogs` call when reflog is available, falling back to `rev-parse` otherwise.
fn resolve_head_and_mark(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    timeout: Duration,
) -> Result<(Option<String>, Option<String>), RuntimeError> {
    if let Some((head_oid, mark)) = read_head_and_mark_from_reflog(runner, cwd, timeout) {
        return Ok((Some(head_oid), Some(mark)));
    }
    let head_oid = resolve_head_commit(runner, cwd, timeout)?;
    Ok((head_oid, None))
}

/// Reads the newest `HEAD` OID and reflog mark (`<unixSec> <countAtSec>`) in one reflog scan.
fn read_head_and_mark_from_reflog(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    timeout: Duration,
) -> Option<(String, String)> {
    let limit = CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT.to_string();
    let args = vec![
        "-c".to_string(),
        "log.showSignature=false".to_string(),
        "log".to_string(),
        "--walk-reflogs".to_string(),
        "-n".to_string(),
        limit,
        "--date=unix".to_string(),
        "--format=%H %gd %gs".to_string(),
        "HEAD".to_string(),
        "--".to_string(),
    ];
    let out = runner
        .run_owned(
            cwd,
            &args,
            None,
            &[],
            timeout,
            DEFAULT_GIT_METADATA_MAX_BYTES,
        )
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let stdout = out.stdout_lossy();
    let mut moves: Vec<(&str, &str)> = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(3, ' ');
        let to = parts.next().unwrap_or("");
        let gd = parts.next().unwrap_or("");
        let ts = gd
            .strip_prefix("HEAD@{")
            .and_then(|s| s.strip_suffix('}'))
            .unwrap_or("");
        if !to.is_empty() && !ts.is_empty() {
            moves.push((to, ts));
        }
    }
    let (latest_to, latest_ts) = *moves.first()?;
    let count_at_ts = moves.iter().filter(|(_, ts)| *ts == latest_ts).count();
    Some((latest_to.to_string(), format!("{latest_ts} {count_at_ts}")))
}

/// Reads conversion and filter Git config entries that determine blob hashing for unchanged files.
fn read_conversion_config(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    timeout: Duration,
) -> Result<String, RuntimeError> {
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &[
            "config",
            "--null",
            "--get-regexp",
            "^(core\\.(sparsecheckout|autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|checkstat|trustctime|ignorestat|attributesfile|checkroundtripencoding)|filter\\..*)$",
        ],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 256 * 1024,
    })?;
    Ok(format!(
        "{}\0{}",
        out.exit_code.unwrap_or(-1),
        out.stdout_lossy()
    ))
}

/// Conversion and repository context used to determine scratch capture index cache eligibility.
struct CaptureIndexContext<'a> {
    head_oid: Option<&'a str>,
    sparse_checkout: bool,
    config_out: &'a str,
    prefix: &'a str,
}

/// Prepares the cache slot location and conversion fingerprint when capture index reuse is eligible.
fn prepare_capture_index_slot(
    runner: &CheckpointGitRunner<'_>,
    repo: &ResolvedRepository,
    request: &CaptureSnapshotRequest,
    ctx: &CaptureIndexContext<'_>,
    timeout: Duration,
) -> Option<(CaptureIndexLocation, String)> {
    if ctx.head_oid.is_none() || ctx.sparse_checkout {
        return None;
    }
    let location = locate_capture_index(&repo.git_common_dir, &request.scope_key, &request.cwd);
    let fingerprint = compute_fingerprint(
        runner,
        &request.cwd,
        ctx.config_out,
        &repo.git_common_dir,
        &repo.repo_root,
        ctx.prefix,
        timeout,
    );
    Some((location, fingerprint))
}

/// Input parameters for seeding the temporary scratch index from cache or `HEAD`.
struct SeedIndexInput<'a> {
    cwd: &'a Path,
    head_oid: Option<&'a str>,
    temp_index: &'a Path,
    commit_env: &'a [(&'a str, &'a str)],
    cache_slot: Option<&'a (CaptureIndexLocation, String)>,
    prefix: &'a str,
    rebuild_index: bool,
    deadline: Instant,
}

/// Seeds `input.temp_index` either by claiming a valid cached capture index or reading `HEAD` directly.
fn seed_scratch_index(
    runner: &CheckpointGitRunner<'_>,
    repo: &ResolvedRepository,
    input: &SeedIndexInput<'_>,
) -> Result<Option<String>, CaptureAttemptError> {
    let Some(head) = input.head_oid else {
        return Ok(None);
    };
    if !input.rebuild_index
        && let Some((location, fingerprint)) = input.cache_slot
        && let Some(prev_tree) = claim_capture_index(
            runner,
            &ClaimCaptureIndexInput {
                location,
                fingerprint,
                repo_root: &repo.repo_root,
                prefix: input.prefix,
                head_oid: head,
                index_file: input.temp_index,
                commit_env: input.commit_env,
                timeout: remaining_budget(input.deadline)?,
            },
        )
    {
        return Ok(Some(prev_tree));
    }

    let _ = fs::remove_file(input.temp_index);
    let mut args: Vec<&str> = index_isolation_args().to_vec();
    args.extend(["read-tree", head]);
    let out = runner
        .run(CheckpointGitCall {
            cwd: input.cwd,
            args: &args,
            stdin: None,
            extra_env: input.commit_env,
            timeout: remaining_budget(input.deadline)?,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
        })
        .map_err(CaptureAttemptError::Fatal)?;
    if !out.succeeded() {
        return Err(CaptureAttemptError::Fatal(RuntimeError::Git(
            GitError::CommandFailed(out.stderr.trim().to_string()),
        )));
    }
    Ok(None)
}

/// Stages all working-tree edits into the scratch index, recovering from uncommitted nested repos.
fn stage_worktree_with_recovery(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    sparse_checkout: bool,
    used_cached_index: bool,
    deadline: Instant,
) -> Result<(), CaptureAttemptError> {
    let first = run_git_add(
        runner,
        cwd,
        commit_env,
        sparse_checkout,
        &[],
        false,
        remaining_budget(deadline)?,
    )
    .map_err(CaptureAttemptError::Fatal)?;
    if first.succeeded() {
        return Ok(());
    }
    if used_cached_index {
        return Err(CaptureAttemptError::StaleIndex);
    }

    let recovery_deadline =
        deadline.min(Instant::now() + Duration::from_millis(CHECKPOINT_NESTED_REPO_BUDGET_MS));
    let exclusions =
        find_uncommitted_nested_repo_exclusions(runner, cwd, commit_env, recovery_deadline)?;

    let retry = run_git_add(
        runner,
        cwd,
        commit_env,
        sparse_checkout,
        &exclusions,
        true,
        remaining_budget(deadline)?,
    )
    .map_err(CaptureAttemptError::Fatal)?;
    // With `--ignore-errors`, exit code 1 indicates individual unreadable files were skipped cleanly.
    if matches!(retry.exit_code, Some(0) | Some(1)) && !retry.truncated {
        return Ok(());
    }
    Err(CaptureAttemptError::Fatal(RuntimeError::Git(
        GitError::CommandFailed(retry.stderr.trim().to_string()),
    )))
}

/// Invokes `git add -A` against the isolated scratch index with optional literal pathspec exclusions.
fn run_git_add(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    sparse_checkout: bool,
    exclusions: &[String],
    ignore_errors: bool,
    timeout: Duration,
) -> Result<super::git_exec::CheckpointGitOutput, RuntimeError> {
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

    runner.run_owned(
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
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    recovery_deadline: Instant,
) -> Result<Vec<String>, CaptureAttemptError> {
    let out = runner
        .run(CheckpointGitCall {
            cwd,
            args: &[
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                ".",
            ],
            stdin: None,
            extra_env: commit_env,
            timeout: remaining_budget(recovery_deadline)?,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
        })
        .map_err(CaptureAttemptError::Fatal)?;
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
        return Err(CaptureAttemptError::Fatal(RuntimeError::Git(
            GitError::CommandFailed(
                "too many untracked directories for nested repo recovery".into(),
            ),
        )));
    }

    let mut exclusions = Vec::new();
    for entry in candidates {
        let budget = remaining_budget(recovery_deadline)?;
        let nested_cwd = cwd.join(&entry);
        if nested_cwd.join(".git").exists()
            && resolve_head_commit(runner, &nested_cwd, budget)
                .map_err(CaptureAttemptError::Fatal)?
                .is_none()
        {
            exclusions.push(format!(":(exclude,literal){entry}"));
        }
    }
    Ok(exclusions)
}
