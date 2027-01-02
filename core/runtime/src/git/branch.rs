//! Local Git branch listing, switching, creation, pre-flight conflict/operation checks,
//! and structured stderr diagnostics (extracting overwrite-conflict file paths).

use std::path::Path;

use uuid::Uuid;

use crate::RuntimeError;

use super::{
    cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, detect_operation_in_progress,
        map_git_command_error, normalize_git_posix_path, read_head_orientation,
    },
    diff::unavailable_reason_to_error,
    status::{collect_status_for_resolved, has_unresolved_conflicts},
    types::{
        GitBranchListResult, GitBranchMutationKind, GitBranchMutationResult, GitLocalBranch,
        GitStatusSummary,
    },
};

/// Lists all local Git branches sorted current-first, then newest committer timestamp, then name.
pub(crate) fn list_workspace_branches(
    cli: &GitCli,
    _workspace_id: Uuid,
    workspace_path: &Path,
) -> Result<GitBranchListResult, RuntimeError> {
    let repo = match cli.resolve_repository(workspace_path) {
        Ok(resolved) => resolved,
        Err(reason) => {
            return Ok(GitBranchListResult {
                available: false,
                reason: Some(reason),
                current_branch: None,
                detached_head: false,
                branches: Vec::new(),
            });
        }
    };

    let (head_branch, detached_head) = read_head_orientation(&repo.git_dir);
    let output = cli.run(
        &repo.repo_root,
        &[
            "for-each-ref",
            "refs/heads",
            "--format=%(refname:short)%00%(objectname)%00%(committerdate:unix)",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        return Err(map_git_command_error("git for-each-ref", &output));
    }

    let current_branch = if detached_head {
        None
    } else {
        head_branch.clone()
    };
    let branches = parse_local_branches(&output.stdout_lossy(), current_branch.as_deref());

    Ok(GitBranchListResult {
        available: true,
        reason: None,
        current_branch: head_branch,
        detached_head,
        branches,
    })
}

/// Switches HEAD to an existing local branch using `git switch --no-guess <branch_name>`.
pub(crate) fn switch_workspace_branch(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    branch_name: &str,
) -> Result<GitBranchMutationResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let trimmed = branch_name.trim();

    if trimmed.is_empty() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(mutation_failure(
            GitBranchMutationKind::InvalidBranchName,
            None,
            Vec::new(),
            "Branch name is invalid.",
            None,
            summary,
        ));
    }

    let (current_branch, detached_head) = read_head_orientation(&repo.git_dir);
    if !detached_head && current_branch.as_deref() == Some(trimmed) {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(GitBranchMutationResult {
            ok: true,
            kind: GitBranchMutationKind::Ok,
            branch_name: Some(trimmed.to_string()),
            created: false,
            did_change: false,
            affected_paths: Vec::new(),
            message: None,
            detail: None,
            summary,
        });
    }

    if let Some(blocked) = preflight_branch_mutation(cli, workspace_id, &repo, trimmed)? {
        return Ok(blocked);
    }

    let output = cli.run(
        &repo.repo_root,
        &["switch", "--no-guess", trimmed],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(parse_branch_mutation_error(
            &output.stderr,
            &output.stdout_lossy(),
            trimmed,
            summary,
        ));
    }

    let next_status = collect_status_for_resolved(cli, workspace_id, &repo)?;
    Ok(GitBranchMutationResult {
        ok: true,
        kind: GitBranchMutationKind::Ok,
        branch_name: Some(trimmed.to_string()),
        created: false,
        did_change: true,
        affected_paths: Vec::new(),
        message: None,
        detail: None,
        summary: next_status.summary,
    })
}

/// Creates a new local branch and switches to it via `git switch --no-guess -c <branch_name> [-- <start_point>]`,
/// falling back to `git checkout -b <branch_name>` on unborn (0-commit) repositories so staged files are preserved.
pub(crate) fn create_workspace_branch(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    branch_name: &str,
    start_point: Option<&str>,
) -> Result<GitBranchMutationResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let trimmed = branch_name.trim();

    if trimmed.is_empty() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(mutation_failure(
            GitBranchMutationKind::InvalidBranchName,
            None,
            Vec::new(),
            "Branch name is invalid.",
            None,
            summary,
        ));
    }

    if let Some(blocked) = preflight_branch_mutation(cli, workspace_id, &repo, trimmed)? {
        return Ok(blocked);
    }

    let normalized_start = start_point.map(str::trim).filter(|s| !s.is_empty());
    let unborn_head = normalized_start.is_none()
        && super::commit::resolve_head_oid(cli, &repo.repo_root).is_none();
    let mut args = if unborn_head {
        vec![
            "checkout".to_string(),
            "-b".to_string(),
            trimmed.to_string(),
        ]
    } else {
        vec![
            "switch".to_string(),
            "--no-guess".to_string(),
            "-c".to_string(),
            trimmed.to_string(),
        ]
    };
    if let Some(sp) = normalized_start {
        // Terminate option parsing before `start_point` to prevent flag injection.
        args.push("--".to_string());
        args.push(sp.to_string());
    }

    let output = cli.run_owned(&repo.repo_root, &args, &[])?;
    if !output.succeeded() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(parse_branch_mutation_error(
            &output.stderr,
            &output.stdout_lossy(),
            trimmed,
            summary,
        ));
    }

    let next_status = collect_status_for_resolved(cli, workspace_id, &repo)?;
    Ok(GitBranchMutationResult {
        ok: true,
        kind: GitBranchMutationKind::Ok,
        branch_name: Some(trimmed.to_string()),
        created: true,
        did_change: true,
        affected_paths: Vec::new(),
        message: None,
        detail: None,
        summary: next_status.summary,
    })
}

/// Runs lightweight pre-flight conflict, in-progress operation, and `git check-ref-format --branch` validations,
/// collecting full status lazily only when a check blocks the mutation.
fn preflight_branch_mutation(
    cli: &GitCli,
    workspace_id: Uuid,
    repo: &ResolvedRepository,
    branch_name: &str,
) -> Result<Option<GitBranchMutationResult>, RuntimeError> {
    if has_unresolved_conflicts(cli, &repo.repo_root)? {
        let summary = collect_status_for_resolved(cli, workspace_id, repo)?.summary;
        return Ok(Some(mutation_failure(
            GitBranchMutationKind::ConflictsPresent,
            Some(branch_name.to_string()),
            Vec::new(),
            "Repository still has unresolved conflicts.",
            None,
            summary,
        )));
    }

    if detect_operation_in_progress(&repo.git_dir).is_some() {
        let summary = collect_status_for_resolved(cli, workspace_id, repo)?.summary;
        return Ok(Some(mutation_failure(
            GitBranchMutationKind::OperationInProgress,
            Some(branch_name.to_string()),
            Vec::new(),
            "Another Git operation is still in progress.",
            None,
            summary,
        )));
    }

    let check_out = cli.run(
        &repo.repo_root,
        &["check-ref-format", "--branch", branch_name],
        &[],
        64 * 1024,
        None,
    )?;
    if check_out.exit_code != Some(0) {
        let detail = check_out.stderr.trim();
        let summary = collect_status_for_resolved(cli, workspace_id, repo)?.summary;
        return Ok(Some(mutation_failure(
            GitBranchMutationKind::InvalidBranchName,
            Some(branch_name.to_string()),
            Vec::new(),
            "Branch name is invalid.",
            (!detail.is_empty()).then(|| detail.to_string()),
            summary,
        )));
    }

    Ok(None)
}

/// Parses `git switch` failure output into a structured `GitBranchMutationResult` with affected file paths.
fn parse_branch_mutation_error(
    stderr: &str,
    stdout: &str,
    branch_name: &str,
    summary: GitStatusSummary,
) -> GitBranchMutationResult {
    let raw_detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    let detail = (!raw_detail.is_empty()).then(|| raw_detail.to_string());
    let lines: Vec<&str> = raw_detail.lines().collect();

    if let Some((kind, affected_paths, message)) = classify_overwrite_conflict(&lines) {
        return mutation_failure(
            kind,
            Some(branch_name.to_string()),
            affected_paths,
            message,
            detail,
            summary,
        );
    }

    let (kind, message) = classify_branch_stderr_kind(&raw_detail.to_lowercase());
    mutation_failure(
        kind,
        Some(branch_name.to_string()),
        Vec::new(),
        message,
        detail,
        summary,
    )
}

/// Detects tracked or untracked overwrite conflict blocks and extracts their affected file paths.
fn classify_overwrite_conflict(
    lines: &[&str],
) -> Option<(GitBranchMutationKind, Vec<String>, &'static str)> {
    let tracked_paths = extract_indented_paths(
        lines,
        "your local changes to the following files would be overwritten by ",
    );
    if !tracked_paths.is_empty() {
        return Some((
            GitBranchMutationKind::TrackedChangesWouldBeOverwritten,
            tracked_paths,
            "Tracked changes would be overwritten by switching branches.",
        ));
    }

    let untracked_paths = extract_indented_paths(
        lines,
        "the following untracked working tree files would be overwritten by ",
    );
    if !untracked_paths.is_empty() {
        return Some((
            GitBranchMutationKind::UntrackedChangesWouldBeOverwritten,
            untracked_paths,
            "Untracked files would be overwritten by switching branches.",
        ));
    }
    None
}

/// Classifies non-overwrite `git switch` stderr text into a typed `GitBranchMutationKind` and summary.
fn classify_branch_stderr_kind(lower: &str) -> (GitBranchMutationKind, &'static str) {
    if lower.contains("already exists") {
        return (
            GitBranchMutationKind::BranchAlreadyExists,
            "Branch already exists.",
        );
    }
    if lower.contains("invalid reference:") {
        return (
            GitBranchMutationKind::TargetBranchNotFound,
            "Target branch was not found.",
        );
    }
    if lower.contains("is already used by worktree at") {
        return (
            GitBranchMutationKind::BranchInOtherWorktree,
            "Branch is already checked out in another worktree.",
        );
    }
    if lower.contains("resolve your current index first") || lower.contains("needs merge") {
        return (
            GitBranchMutationKind::ConflictsPresent,
            "Repository still has unresolved conflicts.",
        );
    }
    if lower.contains("cannot switch branch while")
        || lower.contains("you have not concluded your merge")
        || lower.contains("rebase in progress")
    {
        return (
            GitBranchMutationKind::OperationInProgress,
            "Another Git operation is still in progress.",
        );
    }
    (
        GitBranchMutationKind::Error,
        "Git could not complete the branch operation.",
    )
}

/// Decodes a Git C-quoted path token (`"..."` with escapes and octal UTF-8 byte sequences).
pub(crate) fn unescape_git_c_quoted_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return trimmed.to_string();
    };
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'\\' && idx + 1 < bytes.len() {
            idx += 1;
            match bytes[idx] {
                b'a' => out.push(0x07),
                b'b' => out.push(0x08),
                b'f' => out.push(0x0c),
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'v' => out.push(0x0b),
                b'\\' => out.push(b'\\'),
                b'"' => out.push(b'"'),
                b'0'..=b'7' => {
                    let mut val = u32::from(bytes[idx] - b'0');
                    let mut digits = 1usize;
                    while digits < 3
                        && idx + 1 < bytes.len()
                        && (b'0'..=b'7').contains(&bytes[idx + 1])
                    {
                        idx += 1;
                        val = (val << 3) | u32::from(bytes[idx] - b'0');
                        digits += 1;
                    }
                    out.push((val & 0xff) as u8);
                }
                other => out.push(other),
            }
        } else {
            out.push(bytes[idx]);
        }
        idx += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extracts normalized POSIX paths from Git's "untracked working tree files would be overwritten"
/// stderr block (shared by branch switching and worktree merge-back diagnostics).
pub(crate) fn extract_untracked_overwrite_paths(stderr: &str) -> Vec<String> {
    let lines: Vec<&str> = stderr.lines().collect();
    extract_indented_paths(
        &lines,
        "the following untracked working tree files would be overwritten by ",
    )
}

/// Extracts indented file paths immediately following a Git overwrite-conflict header line.
fn extract_indented_paths(lines: &[&str], header_needle: &str) -> Vec<String> {
    let Some(header_idx) = lines
        .iter()
        .position(|line| line.to_lowercase().contains(header_needle))
    else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for line in lines.iter().skip(header_idx + 1) {
        if line.trim().is_empty() {
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            break;
        }
        let unescaped = unescape_git_c_quoted_path(line);
        if !unescaped.is_empty() {
            paths.push(normalize_git_posix_path(&unescaped));
        }
    }
    paths
}

/// Parses `git for-each-ref` NUL-delimited branch records and sorts current-first, then committer time descending.
fn parse_local_branches(stdout: &str, current_branch: Option<&str>) -> Vec<GitLocalBranch> {
    let mut branches: Vec<GitLocalBranch> = stdout
        .lines()
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let mut parts = line.split('\0');
            let name = parts.next()?.trim();
            if name.is_empty() {
                return None;
            }
            let head_oid = parts
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let last_commit_timestamp = parts
                .next()
                .and_then(|s| s.trim().parse::<i64>().ok())
                .map(|secs| secs * 1000);
            Some(GitLocalBranch {
                name: name.to_string(),
                is_current: current_branch.is_some_and(|cur| cur == name),
                head_oid,
                last_commit_timestamp,
            })
        })
        .collect();

    branches.sort_by(|left, right| {
        right
            .is_current
            .cmp(&left.is_current)
            .then_with(|| right.last_commit_timestamp.cmp(&left.last_commit_timestamp))
            .then_with(|| left.name.cmp(&right.name))
    });
    branches
}

/// Builds a failed `GitBranchMutationResult` carrying structured diagnostics and current summary.
fn mutation_failure(
    kind: GitBranchMutationKind,
    branch_name: Option<String>,
    affected_paths: Vec<String>,
    message: &str,
    detail: Option<String>,
    summary: GitStatusSummary,
) -> GitBranchMutationResult {
    GitBranchMutationResult {
        ok: false,
        kind,
        branch_name,
        created: false,
        did_change: false,
        affected_paths,
        message: Some(message.to_string()),
        detail,
        summary,
    }
}

impl super::service::GitService {
    /// Executes a branch mutation under strict `read_common_dir -> branch -> git_dir` ordering
    /// and syncs worktree branch state on change.
    async fn run_branch_write<F>(
        &self,
        target: crate::workspace::ExecutionRoot,
        branch_name: &str,
        task_label: &'static str,
        operation: F,
    ) -> Result<GitBranchMutationResult, RuntimeError>
    where
        F: FnOnce(&GitCli, Uuid, &Path) -> Result<GitBranchMutationResult, RuntimeError>
            + Send
            + 'static,
    {
        let wt_path = target.worktree_path.clone();
        let result = self
            .run_branch_scoped_dir_write(target, branch_name, task_label, move |cli, root| {
                operation(&cli, root.workspace_id, &root.execution_path)
            })
            .await?;
        if result.ok
            && result.did_change
            && let Some(wt) = wt_path
            && result.branch_name.is_some()
        {
            self.notify_worktree_branch_sync(
                std::path::PathBuf::from(wt),
                result.branch_name.clone(),
            )
            .await;
        }
        Ok(result)
    }

    /// Switches branches in `target`, serialized under `read_common_dir -> branch -> git_dir`.
    pub async fn switch_branch(
        &self,
        target: crate::workspace::ExecutionRoot,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let name_for_op = branch_name.clone();
        self.run_branch_write(
            target,
            &branch_name,
            "git switch branch task failed",
            move |cli, id, root| switch_workspace_branch(cli, id, root, &name_for_op),
        )
        .await
    }

    /// Creates and switches to a local branch in `target`, serialized under `read_common_dir -> branch -> git_dir`.
    pub async fn create_branch(
        &self,
        target: crate::workspace::ExecutionRoot,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let name_for_op = branch_name.clone();
        self.run_branch_write(
            target,
            &branch_name,
            "git create branch task failed",
            move |cli, id, root| {
                create_workspace_branch(cli, id, root, &name_for_op, start_point.as_deref())
            },
        )
        .await
    }

    /// Deletes a local branch in `target` (`git branch -d`, or `-D` when `force` is true),
    /// serialized under `read_common_dir -> branch -> git_dir`, and broadcasts `GitChangedEvent` on success.
    pub async fn delete_branch(
        &self,
        target: crate::workspace::ExecutionRoot,
        branch_name: String,
        force: bool,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let lock_branch = branch_name.clone();
        let (result, resolved_root) = self
            .run_branch_scoped_dir_write(
                target,
                &lock_branch,
                "git delete branch task failed",
                move |cli, root| {
                    let result = delete_workspace_branch(
                        &cli,
                        root.workspace_id,
                        &root.execution_path,
                        &branch_name,
                        force,
                    )?;
                    Ok((result, root))
                },
            )
            .await?;
        if result.ok && result.did_change {
            let repo_root = result.summary.repo_root.clone().unwrap_or_default();
            self.emit_git_changed(&resolved_root, repo_root, &result.summary);
        }
        Ok(result)
    }
}

/// Deletes a local branch via `git branch -d -- <branch_name>` (or `-D` when `force` is true).
pub(crate) fn delete_workspace_branch(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    branch_name: &str,
    force: bool,
) -> Result<GitBranchMutationResult, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let trimmed = branch_name.trim();

    if trimmed.is_empty() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(mutation_failure(
            GitBranchMutationKind::InvalidBranchName,
            None,
            Vec::new(),
            "Branch name is invalid.",
            None,
            summary,
        ));
    }

    let check_out = cli.run(
        &repo.repo_root,
        &["check-ref-format", "--branch", trimmed],
        &[],
        64 * 1024,
        None,
    )?;
    if check_out.exit_code != Some(0) {
        let detail = check_out.stderr.trim();
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(mutation_failure(
            GitBranchMutationKind::InvalidBranchName,
            Some(trimmed.to_string()),
            Vec::new(),
            "Branch name is invalid.",
            (!detail.is_empty()).then(|| detail.to_string()),
            summary,
        ));
    }

    let (current_branch, detached_head) = read_head_orientation(&repo.git_dir);
    if !detached_head && current_branch.as_deref() == Some(trimmed) {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(mutation_failure(
            GitBranchMutationKind::CannotDeleteCurrentBranch,
            Some(trimmed.to_string()),
            Vec::new(),
            "Cannot delete the currently checked-out branch.",
            None,
            summary,
        ));
    }

    let flag = if force { "-D" } else { "-d" };
    let output = cli.run(
        &repo.repo_root,
        &["branch", flag, "--", trimmed],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() {
        let summary = collect_status_for_resolved(cli, workspace_id, &repo)?.summary;
        return Ok(parse_branch_delete_error(
            &output.stderr,
            &output.stdout_lossy(),
            trimmed,
            summary,
        ));
    }

    let next_status = collect_status_for_resolved(cli, workspace_id, &repo)?;
    Ok(GitBranchMutationResult {
        ok: true,
        kind: GitBranchMutationKind::Ok,
        branch_name: Some(trimmed.to_string()),
        created: false,
        did_change: true,
        affected_paths: Vec::new(),
        message: None,
        detail: None,
        summary: next_status.summary,
    })
}

/// Classifies `git branch -d/-D` stderr into a structured `GitBranchMutationResult`.
fn parse_branch_delete_error(
    stderr: &str,
    stdout: &str,
    branch_name: &str,
    summary: GitStatusSummary,
) -> GitBranchMutationResult {
    let raw_detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    let detail = (!raw_detail.is_empty()).then(|| raw_detail.to_string());
    let lower = raw_detail.to_lowercase();

    let (kind, message) = if lower.contains("is not fully merged") {
        (
            GitBranchMutationKind::BranchNotMerged,
            "Branch is not fully merged.",
        )
    } else if lower.contains("used by worktree at") || lower.contains("checked out at") {
        (
            GitBranchMutationKind::BranchInOtherWorktree,
            "Branch is currently checked out in another worktree.",
        )
    } else if lower.contains("not found") {
        (
            GitBranchMutationKind::TargetBranchNotFound,
            "Target branch was not found.",
        )
    } else {
        (
            GitBranchMutationKind::Error,
            "Git could not delete the branch.",
        )
    };

    mutation_failure(
        kind,
        Some(branch_name.to_string()),
        Vec::new(),
        message,
        detail,
        summary,
    )
}
