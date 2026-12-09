//! Bounded 8 MiB checkpoint unified diff queries (`turn` and `restore_preview` modes),
//! literal pathspec batching, and atomic hidden Git reference cleanup via `git update-ref --stdin`.

use std::{collections::HashSet, fs, path::Path, time::Duration};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, decode_utf8_prefix_tolerant},
};

use super::{
    git_exec::{
        CheckpointGitCall, CheckpointGitRunner, MAX_PATHSPEC_CHARS, batch_literal_paths,
        durable_write_args,
    },
    types::{CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS},
};

/// Bounded unified diff output produced by `compute_turn_diff` or `compute_restore_preview_diff`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundedDiffOutput {
    pub diff: String,
    pub truncated: bool,
    pub total_bytes: u64,
}

/// Mutable byte buffer tracking cumulative diff payload and truncation state against `max_bytes`.
struct BoundedDiffAccumulator {
    bytes: Vec<u8>,
    total_bytes: u64,
    truncated: bool,
    max_bytes: usize,
}

impl BoundedDiffAccumulator {
    /// Creates an empty diff accumulator capped at `max_bytes`.
    fn new(max_bytes: usize) -> Self {
        Self {
            bytes: Vec::new(),
            total_bytes: 0,
            truncated: false,
            max_bytes,
        }
    }

    /// Returns the remaining byte capacity before reaching `max_bytes`.
    fn remaining(&self) -> usize {
        self.max_bytes.saturating_sub(self.bytes.len())
    }

    /// Appends one chunk of diff output and marks truncation if the ceiling was exceeded.
    fn push(&mut self, chunk: &[u8], observed_bytes: u64, chunk_truncated: bool) -> bool {
        self.total_bytes = self.total_bytes.saturating_add(observed_bytes);
        self.bytes.extend_from_slice(chunk);
        if chunk_truncated || self.bytes.len() > self.max_bytes {
            self.truncated = true;
        }
        self.truncated
    }

    /// Finalizes accumulated diff bytes into a UTF-8-safe `BoundedDiffOutput`.
    fn finish(self) -> BoundedDiffOutput {
        finalize_bounded_diff(self.bytes, self.truncated, self.total_bytes, self.max_bytes)
    }
}

/// Computes a bounded unified diff between `before_commit` and `after_commit` (optionally scoped to `paths`),
/// truncating cleanly on UTF-8 boundaries and appending `\n\n[truncated]` when output exceeds `max_bytes`.
pub(crate) fn compute_turn_diff(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    after_commit: &str,
    paths: Option<&[String]>,
    max_bytes: usize,
) -> Result<BoundedDiffOutput, RuntimeError> {
    if let Some(selected) = paths
        && selected.is_empty()
    {
        return Ok(BoundedDiffOutput {
            diff: String::new(),
            truncated: false,
            total_bytes: 0,
        });
    }

    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let batches: Vec<Option<Vec<String>>> = match paths {
        Some(list) => batch_literal_paths(list, MAX_PATHSPEC_CHARS)
            .into_iter()
            .map(Some)
            .collect(),
        None => vec![None],
    };

    let mut acc = BoundedDiffAccumulator::new(max_bytes);

    for batch in batches {
        let remaining = acc.remaining();
        let mut args = vec![
            "-c".to_string(),
            "diff.relative=false".to_string(),
            "-c".to_string(),
            "diff.suppressBlankEmpty=false".to_string(),
            "diff".to_string(),
            "--patch".to_string(),
            "--find-renames".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--submodule=short".to_string(),
            format!("{before_commit}^{{commit}}"),
            format!("{after_commit}^{{commit}}"),
        ];
        if let Some(batch_paths) = batch {
            args.push("--".to_string());
            for path in batch_paths {
                args.push(format!(":(top,literal){path}"));
            }
        }

        // Request `remaining + 1` bytes so an exact `max_bytes` diff never trips truncation.
        let out = runner.run_owned(cwd, &args, None, &[], timeout, remaining.saturating_add(1))?;
        if out.exit_code != Some(0) && !out.truncated {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
        }

        if acc.push(&out.stdout, out.total_stdout_bytes, out.truncated) {
            break;
        }
    }

    Ok(acc.finish())
}

/// Computes a bounded unified diff depicting restore impact (`current disk -> before_commit`)
/// for `paths`, including untracked files created after `before_commit`.
pub(crate) fn compute_restore_preview_diff(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    paths: &[String],
    max_bytes: usize,
) -> Result<BoundedDiffOutput, RuntimeError> {
    if paths.is_empty() {
        return Ok(BoundedDiffOutput {
            diff: String::new(),
            truncated: false,
            total_bytes: 0,
        });
    }

    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let before_present = list_tree_paths(&runner, cwd, before_commit, timeout)?;

    let mut tracked_in_before = Vec::new();
    let mut created_after_before = Vec::new();
    for path in paths {
        if before_present.contains(path) {
            tracked_in_before.push(path.clone());
        } else {
            created_after_before.push(path.clone());
        }
    }

    let mut acc = BoundedDiffAccumulator::new(max_bytes);

    for batch in batch_literal_paths(&tracked_in_before, MAX_PATHSPEC_CHARS) {
        let remaining = acc.remaining();
        let mut args = vec![
            "-c".to_string(),
            "diff.relative=false".to_string(),
            "diff".to_string(),
            "-R".to_string(),
            "--patch".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            format!("{before_commit}^{{commit}}"),
            "--".to_string(),
        ];
        for path in batch {
            args.push(format!(":(top,literal){path}"));
        }
        let out = runner.run_owned(cwd, &args, None, &[], timeout, remaining.saturating_add(1))?;
        if out.exit_code != Some(0) && !out.truncated {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
        }
        if acc.push(&out.stdout, out.total_stdout_bytes, out.truncated) {
            break;
        }
    }

    if !acc.truncated && !created_after_before.is_empty() {
        append_deleted_untracked_diffs(
            cli,
            &runner,
            cwd,
            &created_after_before,
            timeout,
            &mut acc,
        )?;
    }

    Ok(acc.finish())
}

/// Deletes every existing hidden ref in `refs` atomically via `git update-ref --no-deref -z --stdin`.
/// Returns the number of refs actually deleted.
pub(crate) fn delete_checkpoint_refs(
    cli: &GitCli,
    cwd: &Path,
    refs: &[String],
) -> Result<usize, RuntimeError> {
    if refs.is_empty() {
        return Ok(0);
    }
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);

    let mut existing = Vec::new();
    let mut seen = HashSet::new();
    for chunk in refs.chunks(256) {
        let mut args = vec![
            "for-each-ref".to_string(),
            "--format=%(refname)".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().cloned());
        let out = runner.run_owned(
            cwd,
            &args,
            None,
            &[],
            timeout,
            DEFAULT_GIT_METADATA_MAX_BYTES,
        )?;
        if !out.succeeded() {
            continue;
        }
        for line in out.stdout_lossy().lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                existing.push(trimmed.to_string());
            }
        }
    }

    if existing.is_empty() {
        return Ok(0);
    }

    // Format for `git update-ref --no-deref -z --stdin`: `delete <ref>\0\0` deletes unconditionally.
    let mut stdin_buf = Vec::new();
    for ref_name in &existing {
        stdin_buf.extend_from_slice(b"delete ");
        stdin_buf.extend_from_slice(ref_name.as_bytes());
        stdin_buf.push(0);
        stdin_buf.push(0);
    }

    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.extend(["update-ref", "--no-deref", "-z", "--stdin"]);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &args,
        stdin: Some(&stdin_buf),
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(existing.len())
}

/// Lists all hidden Git references under `prefix` (for example `refs/pamu/checkpoints/<threadId>/`).
pub(crate) fn list_checkpoint_refs(
    cli: &GitCli,
    cwd: &Path,
    prefix: &str,
) -> Result<Vec<String>, RuntimeError> {
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["for-each-ref", "--format=%(refname)", prefix],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(out
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

/// Resolves a hidden checkpoint ref name to its commit OID, or `None` when the ref is absent.
pub(crate) fn resolve_checkpoint_ref(
    cli: &GitCli,
    cwd: &Path,
    ref_name: &str,
) -> Result<Option<String>, RuntimeError> {
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let target = format!("{ref_name}^{{commit}}");
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["rev-parse", "--verify", "--quiet", &target],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let oid = out.stdout_lossy().trim().to_string();
    Ok((!oid.is_empty()).then_some(oid))
}

/// Appends deletion diffs (`disk -> /dev/null`) for files newly created after `before_commit`.
fn append_deleted_untracked_diffs(
    cli: &GitCli,
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    paths: &[String],
    timeout: Duration,
    acc: &mut BoundedDiffAccumulator,
) -> Result<(), RuntimeError> {
    let empty_file = std::env::temp_dir().join(format!("pamu-empty-{}.tmp", Uuid::new_v4()));
    let _ = fs::write(&empty_file, b"");
    let empty_str = empty_file.to_string_lossy().into_owned();
    let repo_root = cli
        .resolve_repository(cwd)
        .map(|r| r.repo_root)
        .unwrap_or_else(|_| cwd.to_path_buf());

    for rel_path in paths {
        let disk_path = repo_root.join(rel_path);
        if !disk_path.is_file() {
            continue;
        }
        let remaining = acc.remaining();
        let args = vec![
            "diff".to_string(),
            "--no-index".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--".to_string(),
            disk_path.to_string_lossy().into_owned(),
            empty_str.clone(),
        ];
        let out = runner.run_owned(
            &repo_root,
            &args,
            None,
            &[],
            timeout,
            remaining.saturating_add(1),
        )?;
        let normalized = rewrite_deleted_no_index_header(&out.stdout_lossy(), rel_path);
        if acc.push(
            normalized.as_bytes(),
            normalized.len() as u64,
            out.truncated,
        ) {
            break;
        }
    }
    let _ = fs::remove_file(&empty_file);
    Ok(())
}

/// Applies UTF-8-safe truncation reserving space for `\n\n[truncated]` when `truncated` is true.
fn finalize_bounded_diff(
    mut bytes: Vec<u8>,
    truncated: bool,
    total_bytes: u64,
    max_bytes: usize,
) -> BoundedDiffOutput {
    if !truncated && bytes.len() <= max_bytes {
        let diff = String::from_utf8_lossy(&bytes).into_owned();
        let len = total_bytes.max(diff.len() as u64);
        return BoundedDiffOutput {
            diff,
            truncated: false,
            total_bytes: len,
        };
    }
    let marker = CHECKPOINT_DIFF_TRUNCATED_MARKER;
    let body_budget = max_bytes.saturating_sub(marker.len());
    bytes.truncate(body_budget);
    let mut diff = decode_utf8_prefix_tolerant(&bytes);
    diff.push_str(marker);
    BoundedDiffOutput {
        diff,
        truncated: true,
        total_bytes: total_bytes.max(max_bytes as u64),
    }
}

/// Rewrites `git diff --no-index <abs_path> <empty_temp>` headers into clean `a/<rel>` -> `/dev/null` form.
fn rewrite_deleted_no_index_header(raw: &str, rel_path: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len());
    for line in raw.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            out.push_str(&format!("diff --git a/{rel_path} b/{rel_path}\n"));
        } else if line.starts_with("--- ") {
            out.push_str(&format!("--- a/{rel_path}\n"));
        } else if line.starts_with("+++ ") {
            out.push_str("+++ /dev/null\n");
        } else {
            out.push_str(line);
        }
    }
    out
}

/// Lists all repo-relative paths present in `commit_oid`'s tree.
fn list_tree_paths(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_oid: &str,
    timeout: Duration,
) -> Result<HashSet<String>, RuntimeError> {
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["ls-tree", "-r", "-z", "--name-only", commit_oid],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(out
        .stdout_lossy()
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}
