//! Read-only linear commit history log pagination, per-commit file change listing,
//! and bounded 8 MiB single-file commit diff inspection.

use std::path::Path;

use crate::{GitError, RuntimeError, workspace::ExecutionRoot};

use super::{
    cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, contains_nul_byte,
        decode_utf8_prefix_tolerant, literal_pathspec, map_git_command_error,
        normalize_git_posix_path, to_workspace_relative_path,
    },
    commit::resolve_head_oid,
    diff::{
        is_git_binary_patch, parse_numstat_z, read_git_blob_bounded, unavailable_reason_to_error,
    },
    status::status_char_to_kind,
    types::{
        GIT_DIFF_MAX_BYTES, GitCommitDiffResult, GitCommitFileEntry, GitCommitFilesResult,
        GitCommitSummary, GitLogPage,
    },
};

/// Default number of commits returned per history page.
pub(crate) const DEFAULT_GIT_LOG_LIMIT: u32 = 50;

/// Hard upper bound on commits requested in a single history page.
pub(crate) const MAX_GIT_LOG_LIMIT: u32 = 200;

/// Validates that a user-supplied Git object ID is a safe hexadecimal SHA string.
fn validate_commit_oid(raw: &str) -> Result<String, RuntimeError> {
    let trimmed = raw.trim();
    if trimmed.len() < 4 || trimmed.len() > 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "Invalid Git commit object ID".into(),
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and normalizes a repository-relative POSIX path for read-only historical diffs.
fn validate_commit_repo_path(raw: &str) -> Result<String, RuntimeError> {
    let normalized = normalize_git_posix_path(raw.trim());
    if normalized.is_empty()
        || normalized.contains('\0')
        || normalized.starts_with('/')
        || normalized.split('/').any(|seg| seg == "..")
    {
        return Err(RuntimeError::Git(GitError::InvalidPath(
            "Invalid repository file path".into(),
        )));
    }
    Ok(normalized)
}

/// Reads a cursor-paginated page of linear commit history for `workspace_path`.
pub(crate) fn collect_commit_log(
    cli: &GitCli,
    workspace_path: &Path,
    cursor: Option<&str>,
    limit: Option<u32>,
) -> Result<GitLogPage, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;

    if resolve_head_oid(cli, &repo.repo_root).is_none() {
        return Ok(GitLogPage {
            commits: Vec::new(),
            has_more: false,
            next_cursor: None,
        });
    }

    let page_size = limit
        .unwrap_or(DEFAULT_GIT_LOG_LIMIT)
        .clamp(1, MAX_GIT_LOG_LIMIT) as usize;
    let validated_cursor = cursor
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(validate_commit_oid)
        .transpose()?;

    // Probe one extra commit (plus the cursor itself when paginating) to determine `has_more`.
    let probe_count = page_size + if validated_cursor.is_some() { 2 } else { 1 };
    let probe_str = probe_count.to_string();
    let rev = validated_cursor.as_deref().unwrap_or("HEAD");
    let args = [
        "log",
        "--first-parent",
        "-n",
        probe_str.as_str(),
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%P%x1e",
        rev,
    ];

    let output = cli.run(
        &repo.repo_root,
        &args,
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git log", &output));
    }

    let mut commits = parse_commit_log_records(&output.stdout_lossy());
    if let Some(cursor_oid) = validated_cursor.as_deref() {
        let lower_cursor = cursor_oid.to_ascii_lowercase();
        if commits
            .first()
            .is_some_and(|c| c.oid.to_ascii_lowercase().starts_with(&lower_cursor))
        {
            commits.remove(0);
        }
    }

    let has_more = commits.len() > page_size;
    commits.truncate(page_size);
    let next_cursor = if has_more {
        commits.last().map(|c| c.oid.clone())
    } else {
        None
    };

    Ok(GitLogPage {
        commits,
        has_more,
        next_cursor,
    })
}

/// Parses `\x1e`-delimited, `\x1f`-separated `git log` records into `GitCommitSummary` items.
fn parse_commit_log_records(stdout: &str) -> Vec<GitCommitSummary> {
    let mut out = Vec::new();
    for record in stdout.split('\x1e') {
        let trimmed = record.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut fields = trimmed.split('\x1f');
        let Some(oid) = fields.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let short_oid = fields
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| &oid[..oid.len().min(7)]);
        let subject = fields.next().unwrap_or("").trim();
        let author_name = fields.next().unwrap_or("").trim();
        let authored_at = fields
            .next()
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .unwrap_or(0);
        let parent_oids = fields
            .next()
            .unwrap_or("")
            .split_whitespace()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        out.push(GitCommitSummary {
            oid: oid.to_string(),
            short_oid: short_oid.to_string(),
            subject: subject.to_string(),
            author_name: author_name.to_string(),
            authored_at,
            parent_oids,
        });
    }
    out
}

/// Lists all files changed in `commit_oid` with status kinds and line statistics.
pub(crate) fn collect_commit_files(
    cli: &GitCli,
    workspace_path: &Path,
    raw_commit_oid: &str,
) -> Result<GitCommitFilesResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let commit_oid = validate_commit_oid(raw_commit_oid)?;

    let status_out = cli.run(
        &repo.repo_root,
        &[
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-r",
            "-z",
            "-M",
            "--root",
            "-m",
            "--first-parent",
            &commit_oid,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !status_out.succeeded() {
        return Err(map_git_command_error(
            "git diff-tree --name-status",
            &status_out,
        ));
    }

    let numstat_out = cli.run(
        &repo.repo_root,
        &[
            "diff-tree",
            "--no-commit-id",
            "--numstat",
            "-r",
            "-z",
            "-M",
            "--root",
            "-m",
            "--first-parent",
            &commit_oid,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !numstat_out.succeeded() {
        return Err(map_git_command_error(
            "git diff-tree --numstat",
            &numstat_out,
        ));
    }

    let stats = parse_numstat_z(&numstat_out.stdout_lossy());
    let raw_status = status_out.stdout_lossy();
    let mut parts = raw_status.split('\0').filter(|item| !item.is_empty());
    let mut files = Vec::new();

    while let Some(code) = parts.next() {
        let first_char = code.chars().next().unwrap_or('M');
        let (path, original_path) = if first_char == 'R' || first_char == 'C' {
            let Some(old_p) = parts.next() else { break };
            let Some(new_p) = parts.next() else { break };
            (
                normalize_git_posix_path(new_p),
                Some(normalize_git_posix_path(old_p)),
            )
        } else {
            let Some(p) = parts.next() else { break };
            (normalize_git_posix_path(p), None)
        };
        let stat = stats.get(&path).copied().unwrap_or_default();
        let workspace_relative_path =
            to_workspace_relative_path(&path, repo.workspace_prefix.as_deref());
        files.push(GitCommitFileEntry {
            path,
            workspace_relative_path,
            original_path,
            kind: status_char_to_kind(first_char),
            additions: stat.additions,
            deletions: stat.deletions,
            is_binary: stat.is_binary,
        });
    }

    Ok(GitCommitFilesResult { commit_oid, files })
}

/// Reads the bounded 8 MiB single-file unified diff for `raw_path` in `raw_commit_oid`.
pub(crate) fn collect_commit_file_diff(
    cli: &GitCli,
    workspace_path: &Path,
    raw_commit_oid: &str,
    raw_path: &str,
) -> Result<GitCommitDiffResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let commit_oid = validate_commit_oid(raw_commit_oid)?;
    let repo_rel_path = validate_commit_repo_path(raw_path)?;

    let args = vec![
        "-c".to_string(),
        "diff.relative=false".to_string(),
        "-c".to_string(),
        "diff.suppressBlankEmpty=false".to_string(),
        "diff-tree".to_string(),
        "-p".to_string(),
        "--no-commit-id".to_string(),
        "--root".to_string(),
        "-m".to_string(),
        "--first-parent".to_string(),
        "-M".to_string(),
        "--no-color".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
        "--src-prefix=a/".to_string(),
        "--dst-prefix=b/".to_string(),
        commit_oid.clone(),
        "--".to_string(),
        literal_pathspec(&repo_rel_path),
    ];

    let output = cli.run_diff(&repo.repo_root, &args)?;
    if output.truncated {
        if contains_nul_byte(&output.stdout) {
            return Ok(binary_commit_diff_result(commit_oid, repo_rel_path));
        }
        return Ok(GitCommitDiffResult {
            commit_oid,
            path: repo_rel_path,
            patch: decode_utf8_prefix_tolerant(&output.stdout),
            old_content: None,
            new_content: None,
            is_binary: false,
            truncated: true,
            byte_length: output.total_stdout_bytes,
            limit_bytes: GIT_DIFF_MAX_BYTES,
        });
    }

    if output.exit_code != Some(0) {
        return Err(map_git_command_error("git diff-tree -p", &output));
    }
    if contains_nul_byte(&output.stdout) {
        return Ok(binary_commit_diff_result(commit_oid, repo_rel_path));
    }

    let patch = decode_utf8_prefix_tolerant(&output.stdout);
    if is_git_binary_patch(&patch) {
        return Ok(binary_commit_diff_result(commit_oid, repo_rel_path));
    }

    let (old_content, new_content) = if patch.is_empty() {
        (None, None)
    } else {
        load_commit_diff_contents(cli, &repo, &commit_oid, &repo_rel_path, &patch)
    };

    Ok(GitCommitDiffResult {
        commit_oid,
        path: repo_rel_path,
        patch,
        old_content,
        new_content,
        is_binary: false,
        truncated: false,
        byte_length: output.total_stdout_bytes,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    })
}

/// Loads bounded `old_content` and `new_content` blobs for a historical commit file diff.
fn load_commit_diff_contents(
    cli: &GitCli,
    repo: &ResolvedRepository,
    commit_oid: &str,
    repo_rel_path: &str,
    patch: &str,
) -> (Option<String>, Option<String>) {
    let header = patch.split("\n@@ ").next().unwrap_or(patch);
    let rename_from = header
        .lines()
        .find_map(|line| line.strip_prefix("rename from "))
        .map(normalize_git_posix_path);
    let is_rename = rename_from.is_some();
    let is_new_file =
        !is_rename && (header.contains("\nnew file mode ") || header.contains("\n--- /dev/null\n"));
    let is_deleted_file = !is_rename
        && (header.contains("\ndeleted file mode ") || header.contains("\n+++ /dev/null\n"));

    let parent_ref = format!("{commit_oid}^");
    let old = if is_new_file {
        Some(String::new())
    } else {
        let old_path = rename_from.as_deref().unwrap_or(repo_rel_path);
        read_git_blob_bounded(cli, &repo.repo_root, &parent_ref, old_path)
    };
    let new = if is_deleted_file {
        Some(String::new())
    } else {
        read_git_blob_bounded(cli, &repo.repo_root, commit_oid, repo_rel_path)
    };

    match (old, new) {
        (Some(before), Some(after)) => (Some(before), Some(after)),
        _ => (None, None),
    }
}

/// Builds a standardized binary `GitCommitDiffResult` with an empty patch.
fn binary_commit_diff_result(commit_oid: String, path: String) -> GitCommitDiffResult {
    GitCommitDiffResult {
        commit_oid,
        path,
        patch: String::new(),
        old_content: None,
        new_content: None,
        is_binary: true,
        truncated: false,
        byte_length: 0,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    }
}

impl super::service::GitService {
    /// Reads a cursor-paginated page of linear commit history for `target`.
    pub async fn log(
        &self,
        target: ExecutionRoot,
        cursor: Option<String>,
        limit: Option<u32>,
    ) -> Result<GitLogPage, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path;
        self.run_blocking("git log task failed", move |cli| {
            collect_commit_log(&cli, &execution_path, cursor.as_deref(), limit)
        })
        .await
    }

    /// Lists all files changed in `commit_oid` for `target`.
    pub async fn commit_files(
        &self,
        target: ExecutionRoot,
        commit_oid: String,
    ) -> Result<GitCommitFilesResult, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path;
        self.run_blocking("git commit files task failed", move |cli| {
            collect_commit_files(&cli, &execution_path, &commit_oid)
        })
        .await
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` in `commit_oid`.
    pub async fn commit_diff(
        &self,
        target: ExecutionRoot,
        commit_oid: String,
        path: String,
    ) -> Result<GitCommitDiffResult, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path;
        self.run_blocking("git commit diff task failed", move |cli| {
            collect_commit_file_diff(&cli, &execution_path, &commit_oid, &path)
        })
        .await
    }
}
