//! Direct `before -> after` turn file change summaries, bounded 8 MiB checkpoint unified diffs
//! (`turn` and `restore_preview` modes), literal pathspec batching, and atomic hidden Git ref cleanup.

use std::{collections::HashSet, fs, path::Path, time::Duration};

use tokio_util::sync::CancellationToken;

use crate::{
    RuntimeError,
    error::GitError,
    git::{
        cli::{
            DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, batch_literal_pathspecs,
            decode_utf8_prefix_tolerant,
        },
        status::parse_numstat_z,
    },
};

use super::{
    git_capture::{TimedGitSpec, durable_ref_write_args, run_git_owned_timed, run_git_timed},
    types::{
        CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS, CheckpointFileChangeKind,
        CheckpointFileSummary, MAX_CHECKPOINT_FILES_SUMMARY,
    },
};

/// Zero OID emitted by `git diff --raw` when a path is absent on one side of the comparison.
const ZERO_OID_PREFIX: &str = "0000000000000000000000000000000000000000";

/// Computed direct `before -> after` summary for one turn checkpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComputedTurnChanges {
    pub files: Vec<CheckpointFileSummary>,
    pub file_count: u32,
    pub addition_count: u32,
    pub deletion_count: u32,
    pub files_truncated: bool,
}

/// Intermediate file entry parsed from `git diff --raw -z --find-renames`.
struct RawDiffEntry {
    path: String,
    old_path: Option<String>,
    kind: CheckpointFileChangeKind,
    before_blob: Option<String>,
    after_blob: Option<String>,
}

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

/// Computes the complete unbounded list of changed files directly between `before_commit` and `after_commit`.
pub(crate) fn compute_unbounded_turn_files(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    after_commit: &str,
) -> Result<Vec<CheckpointFileSummary>, RuntimeError> {
    compute_unbounded_turn_files_cancellable(cli, cwd, before_commit, after_commit, None)
}

/// Computes the complete unbounded list of changed files with optional subprocess cancellation.
pub(crate) fn compute_unbounded_turn_files_cancellable(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    after_commit: &str,
    cancel: Option<&CancellationToken>,
) -> Result<Vec<CheckpointFileSummary>, RuntimeError> {
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let raw_text = run_turn_diff_summary(
        cli,
        cwd,
        &["--raw", "--no-abbrev"],
        before_commit,
        after_commit,
        timeout,
        cancel,
    )?;
    let numstat_text = run_turn_diff_summary(
        cli,
        cwd,
        &["--numstat"],
        before_commit,
        after_commit,
        timeout,
        cancel,
    )?;

    let raw_entries = parse_raw_diff_entries(&raw_text);
    let numstats = parse_numstat_z(&numstat_text);

    Ok(raw_entries
        .into_iter()
        .map(|entry| {
            let stat = numstats.get(&entry.path).copied().unwrap_or_default();
            CheckpointFileSummary {
                path: entry.path,
                old_path: entry.old_path,
                kind: entry.kind,
                additions: stat.additions.min(u32::MAX as u64) as u32,
                deletions: stat.deletions.min(u32::MAX as u64) as u32,
                is_binary: stat.is_binary,
                before_blob: entry.before_blob,
                after_blob: entry.after_blob,
            }
        })
        .collect())
}

/// Computes per-file changes (capped at `MAX_CHECKPOINT_FILES_SUMMARY` for DB persistence)
/// alongside complete totals directly between `before_commit` and `after_commit` with optional cancellation.
pub(crate) fn compute_turn_changes_cancellable(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    after_commit: &str,
    cancel: Option<&CancellationToken>,
) -> Result<ComputedTurnChanges, RuntimeError> {
    let mut all_files =
        compute_unbounded_turn_files_cancellable(cli, cwd, before_commit, after_commit, cancel)?;
    let file_count = all_files.len() as u32;
    let addition_count = all_files
        .iter()
        .fold(0u32, |acc, f| acc.saturating_add(f.additions));
    let deletion_count = all_files
        .iter()
        .fold(0u32, |acc, f| acc.saturating_add(f.deletions));
    let files_truncated = all_files.len() > MAX_CHECKPOINT_FILES_SUMMARY;
    if files_truncated {
        all_files.truncate(MAX_CHECKPOINT_FILES_SUMMARY);
    }

    Ok(ComputedTurnChanges {
        files: all_files,
        file_count,
        addition_count,
        deletion_count,
        files_truncated,
    })
}

/// Executes `git diff` with `--raw -z` or `--numstat -z` and returns its decoded stdout.
fn run_turn_diff_summary(
    cli: &GitCli,
    cwd: &Path,
    mode_args: &[&str],
    before_commit: &str,
    after_commit: &str,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> Result<String, RuntimeError> {
    let mut args = vec![
        "-c",
        "diff.relative=false",
        "diff",
        "-z",
        "--find-renames",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
    ];
    args.extend_from_slice(mode_args);
    args.push(before_commit);
    args.push(after_commit);
    let out = run_git_timed(
        cli,
        &args,
        TimedGitSpec {
            cwd,
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            cancel,
        },
    )?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    if out.truncated {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git diff summary output exceeded metadata byte budget".into(),
        )));
    }
    Ok(out.stdout_lossy())
}

/// Parses NUL-delimited `git diff --raw -z --find-renames --no-abbrev` records.
fn parse_raw_diff_entries(raw: &str) -> Vec<RawDiffEntry> {
    let fields: Vec<&str> = raw.split('\0').collect();
    let mut entries = Vec::new();
    let mut idx = 0;

    while idx < fields.len() {
        let header = fields[idx];
        idx += 1;
        let Some(rest) = header.strip_prefix(':') else {
            continue;
        };
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let status_code = parts[4].chars().next().unwrap_or('M');
        let before_blob = non_zero_oid(parts[2]);
        let after_blob = non_zero_oid(parts[3]);

        if matches!(status_code, 'R' | 'C') {
            if idx + 1 >= fields.len() {
                break;
            }
            let old_path = fields[idx].to_string();
            let new_path = fields[idx + 1].to_string();
            idx += 2;
            entries.push(RawDiffEntry {
                path: new_path,
                old_path: Some(old_path),
                kind: if status_code == 'R' {
                    CheckpointFileChangeKind::Renamed
                } else {
                    CheckpointFileChangeKind::Added
                },
                before_blob,
                after_blob,
            });
        } else {
            if idx >= fields.len() {
                break;
            }
            let path = fields[idx].to_string();
            idx += 1;
            let kind = match status_code {
                'A' => CheckpointFileChangeKind::Added,
                'D' => CheckpointFileChangeKind::Deleted,
                _ => CheckpointFileChangeKind::Modified,
            };
            entries.push(RawDiffEntry {
                path,
                old_path: None,
                kind,
                before_blob,
                after_blob,
            });
        }
    }
    entries
}

/// Converts a non-zero Git OID string into `Some(oid)`, mapping all-zero OIDs to `None`.
fn non_zero_oid(oid: &str) -> Option<String> {
    if oid.is_empty() || oid.starts_with(ZERO_OID_PREFIX) || oid.bytes().all(|b| b == b'0') {
        None
    } else {
        Some(oid.to_string())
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

    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let batches: Vec<Option<Vec<String>>> = match paths {
        Some(list) => batch_literal_pathspecs(list)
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
        if let Some(batch_specs) = batch {
            args.push("--".to_string());
            args.extend(batch_specs);
        }

        // Request `remaining + 1` bytes so an exact `max_bytes` diff never trips truncation.
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: remaining.saturating_add(1),
                cancel: None,
            },
        )?;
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

    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let before_present = list_tree_paths(cli, cwd, before_commit, timeout)?;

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

    for batch in batch_literal_pathspecs(&tracked_in_before) {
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
        args.extend(batch);
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: remaining.saturating_add(1),
                cancel: None,
            },
        )?;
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
        append_deleted_untracked_diffs(cli, cwd, &created_after_before, timeout, &mut acc)?;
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
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
                cancel: None,
            },
        )?;
        if !out.succeeded() {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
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

    let mut stdin_buf = Vec::new();
    for ref_name in &existing {
        stdin_buf.extend_from_slice(b"delete ");
        stdin_buf.extend_from_slice(ref_name.as_bytes());
        stdin_buf.push(0);
        stdin_buf.push(0);
    }

    let mut args: Vec<&str> = durable_ref_write_args().to_vec();
    args.extend(["update-ref", "--no-deref", "-z", "--stdin"]);
    let out = run_git_timed(
        cli,
        &args,
        TimedGitSpec {
            cwd,
            stdin: Some(&stdin_buf),
            extra_env: &[],
            timeout,
            max_stdout_bytes: 4_096,
            cancel: None,
        },
    )?;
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
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let out = run_git_timed(
        cli,
        &["for-each-ref", "--format=%(refname)", prefix],
        TimedGitSpec {
            cwd,
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            cancel: None,
        },
    )?;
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
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let target = format!("{ref_name}^{{commit}}");
    let out = run_git_timed(
        cli,
        &["rev-parse", "--verify", "--quiet", &target],
        TimedGitSpec {
            cwd,
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: 4_096,
            cancel: None,
        },
    )?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let oid = out.stdout_lossy().trim().to_string();
    Ok((!oid.is_empty()).then_some(oid))
}

/// Appends deletion diffs (`disk -> /dev/null`) for files newly created after `before_commit`.
fn append_deleted_untracked_diffs(
    cli: &GitCli,
    cwd: &Path,
    paths: &[String],
    timeout: Duration,
    acc: &mut BoundedDiffAccumulator,
) -> Result<(), RuntimeError> {
    let empty_file = tempfile::Builder::new()
        .prefix("pamu-empty-")
        .suffix(".tmp")
        .tempfile()
        .map_err(|err| RuntimeError::Git(GitError::CommandFailed(err.to_string())))?;
    let empty_str = empty_file.path().to_string_lossy().into_owned();
    let repo_root = cli
        .resolve_repository(cwd)
        .map(|r| r.repo_root)
        .unwrap_or_else(|_| cwd.to_path_buf());

    for rel_path in paths {
        if let Some(parent) = Path::new(rel_path).parent()
            && !parent.as_os_str().is_empty()
            && pamu_platform::fs_atomic::has_symlink_or_reparse_ancestor(&repo_root, parent)
        {
            continue;
        }
        let disk_path = repo_root.join(rel_path);
        // Use `symlink_metadata` so symlinks and NTFS junctions never leak files outside the repository.
        let Ok(meta) = fs::symlink_metadata(&disk_path) else {
            continue;
        };
        if pamu_platform::paths::is_symlink_or_name_surrogate(&disk_path, &meta).unwrap_or(true)
            || !meta.file_type().is_file()
        {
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
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd: &repo_root,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: remaining.saturating_add(1),
                cancel: None,
            },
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

/// Rewrites `git diff --no-index <abs_path> <empty_temp>` header lines into clean `a/<rel>` -> `/dev/null`
/// form without touching hunk body lines that happen to start with `--- ` or `+++ `.
pub(super) fn rewrite_deleted_no_index_header(raw: &str, rel_path: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len());
    let mut in_header = true;
    for line in raw.split_inclusive('\n') {
        if in_header {
            if line.starts_with("@@ ")
                || line.starts_with("Binary files ")
                || line.starts_with("GIT binary patch")
            {
                in_header = false;
                out.push_str(line);
            } else if line.starts_with("diff --git ") {
                out.push_str(&format!("diff --git a/{rel_path} b/{rel_path}\n"));
            } else if line.starts_with("--- ") {
                out.push_str(&format!("--- a/{rel_path}\n"));
            } else if line.starts_with("+++ ") {
                out.push_str("+++ /dev/null\n");
            } else {
                out.push_str(line);
            }
        } else {
            out.push_str(line);
        }
    }
    out
}

/// Lists all repo-relative paths present in `commit_oid`'s tree.
fn list_tree_paths(
    cli: &GitCli,
    cwd: &Path,
    commit_oid: &str,
    timeout: Duration,
) -> Result<HashSet<String>, RuntimeError> {
    let out = run_git_timed(
        cli,
        &["ls-tree", "-r", "-z", "--name-only", commit_oid],
        TimedGitSpec {
            cwd,
            stdin: None,
            extra_env: &[],
            timeout,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            cancel: None,
        },
    )?;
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
