//! Cumulative read-only `Branch vs Base` (`merge-base(base, HEAD)..HEAD`) diff file listing
//! and bounded 8 MiB single-file unified diff inspection using `pamu-merge-base` or default branch.

use std::path::Path;

use crate::{
    GitError, RuntimeError,
    git::{
        cli::{
            DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, contains_nul_byte,
            decode_utf8_prefix_tolerant, literal_pathspec, map_git_command_error,
            normalize_git_posix_path, read_head_orientation, to_workspace_relative_path,
        },
        commit::resolve_head_oid,
        remote::count_commits_range,
        remote_status::{
            collect_ref_probe_patterns, query_ref_candidates, read_configured_remotes,
            resolve_default_branch_from_refs, resolve_primary_remote_from_config,
        },
        service::GitService,
        status::{
            GitConfigSnapshot, parse_numstat_z, read_git_config_snapshot, status_char_to_kind,
        },
        types::{
            GIT_DIFF_MAX_BYTES, GitBranchDiffFilesResult, GitBranchDiffUnavailableReason,
            GitChangeEntry, GitDiffResult, GitDiffScope, GitUnavailableReason,
        },
    },
    workspace::ExecutionRoot,
};

use super::{
    binary_diff_result, is_git_binary_patch, parse_patch_header_flags, read_git_blob_bounded,
    resolve_rename_source_from_name_status,
};

/// Resolved base-to-HEAD commit range backing `Branch vs Base` diffs.
struct ResolvedBranchDiffRange {
    current_branch: String,
    base_ref: String,
    merge_base_oid: String,
    head_oid: String,
}

/// Lists cumulative committed file changes for `merge-base(base, HEAD)..HEAD` on the active branch.
pub(crate) fn collect_branch_diff_files(
    cli: &GitCli,
    workspace_path: &Path,
) -> Result<GitBranchDiffFilesResult, RuntimeError> {
    let repo = match cli.resolve_repository(workspace_path) {
        Ok(repo) => repo,
        Err(reason) => {
            return Ok(GitBranchDiffFilesResult::unavailable(
                map_repo_unavailable_reason(reason),
                None,
            ));
        }
    };

    let (head_branch, _) = read_head_orientation(&repo.git_dir);
    let range = match resolve_branch_diff_range(cli, &repo) {
        Ok(range) => range,
        Err(reason) => {
            return Ok(GitBranchDiffFilesResult::unavailable(reason, head_branch));
        }
    };

    if range.merge_base_oid == range.head_oid {
        return Ok(GitBranchDiffFilesResult {
            available: true,
            reason: None,
            current_branch: Some(range.current_branch),
            base_ref: Some(range.base_ref),
            merge_base_oid: Some(range.merge_base_oid),
            head_oid: Some(range.head_oid),
            commit_count: 0,
            total_additions: 0,
            total_deletions: 0,
            files: Vec::new(),
        });
    }

    let commit_count =
        count_commits_range(cli, &repo.repo_root, &range.merge_base_oid, &range.head_oid)
            .unwrap_or(0);
    let files = read_range_changed_files(cli, &repo, &range.merge_base_oid, &range.head_oid)?;
    let total_additions = files.iter().map(|entry| entry.additions).sum();
    let total_deletions = files.iter().map(|entry| entry.deletions).sum();

    Ok(GitBranchDiffFilesResult {
        available: true,
        reason: None,
        current_branch: Some(range.current_branch),
        base_ref: Some(range.base_ref),
        merge_base_oid: Some(range.merge_base_oid),
        head_oid: Some(range.head_oid),
        commit_count,
        total_additions,
        total_deletions,
        files,
    })
}

/// Reads the bounded 8 MiB single-file unified diff for `repo_rel_path` in `merge-base(base, HEAD)..HEAD`.
pub(super) fn collect_branch_file_diff(
    cli: &GitCli,
    repo: &ResolvedRepository,
    repo_rel_path: &str,
) -> Result<GitDiffResult, RuntimeError> {
    let range = resolve_branch_diff_range(cli, repo).map_err(|reason| {
        RuntimeError::Git(GitError::CommandFailed(reason_error_detail(reason)))
    })?;

    if range.merge_base_oid == range.head_oid {
        return Ok(empty_branch_diff_result(repo_rel_path.to_string()));
    }

    let args = vec![
        "-c".to_string(),
        "diff.relative=false".to_string(),
        "-c".to_string(),
        "diff.suppressBlankEmpty=false".to_string(),
        "diff".to_string(),
        "--no-color".to_string(),
        "--no-ext-diff".to_string(),
        "--no-textconv".to_string(),
        "-M".to_string(),
        "--src-prefix=a/".to_string(),
        "--dst-prefix=b/".to_string(),
        range.merge_base_oid.clone(),
        range.head_oid.clone(),
        "--".to_string(),
        literal_pathspec(repo_rel_path),
    ];

    let output = cli.run_diff(&repo.repo_root, &args)?;
    if output.truncated {
        if contains_nul_byte(&output.stdout) {
            return Ok(binary_diff_result(
                repo_rel_path.to_string(),
                GitDiffScope::BranchVsBase,
            ));
        }
        return Ok(GitDiffResult {
            path: repo_rel_path.to_string(),
            scope: GitDiffScope::BranchVsBase,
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
        return Err(map_git_command_error("git diff", &output));
    }
    if contains_nul_byte(&output.stdout) {
        return Ok(binary_diff_result(
            repo_rel_path.to_string(),
            GitDiffScope::BranchVsBase,
        ));
    }

    let patch = decode_utf8_prefix_tolerant(&output.stdout);
    if is_git_binary_patch(&patch) {
        return Ok(binary_diff_result(
            repo_rel_path.to_string(),
            GitDiffScope::BranchVsBase,
        ));
    }

    let (old_content, new_content) = if patch.is_empty() {
        (None, None)
    } else {
        load_branch_diff_contents(
            cli,
            repo,
            &range.merge_base_oid,
            &range.head_oid,
            repo_rel_path,
            &patch,
        )
    };

    Ok(GitDiffResult {
        path: repo_rel_path.to_string(),
        scope: GitDiffScope::BranchVsBase,
        patch,
        old_content,
        new_content,
        is_binary: false,
        truncated: false,
        byte_length: output.total_stdout_bytes,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    })
}

/// Resolves current branch, preferred base ref (`pamu-merge-base` or default branch), and `merge-base(base, HEAD)`.
fn resolve_branch_diff_range(
    cli: &GitCli,
    repo: &ResolvedRepository,
) -> Result<ResolvedBranchDiffRange, GitBranchDiffUnavailableReason> {
    let Some(head_oid) = resolve_head_oid(cli, &repo.repo_root) else {
        return Err(GitBranchDiffUnavailableReason::NoCommits);
    };
    let (current_branch, detached_head) = read_head_orientation(&repo.git_dir);
    let Some(branch) = current_branch.filter(|_| !detached_head) else {
        return Err(GitBranchDiffUnavailableReason::DetachedHead);
    };

    let config = read_git_config_snapshot(cli, &repo.repo_root);
    let remotes = read_configured_remotes(cli, &repo.repo_root, &repo.git_common_dir, &config);
    let primary_remote = resolve_primary_remote_from_config(&config, Some(&branch), &remotes);

    let Some((base_ref, base_oid)) = resolve_branch_base_ref(
        cli,
        &repo.repo_root,
        &branch,
        primary_remote.as_deref(),
        &config,
    ) else {
        return Err(GitBranchDiffUnavailableReason::NoBaseRef);
    };

    let Some(merge_base_oid) = resolve_merge_base_oid(cli, &repo.repo_root, &base_oid, &head_oid)
    else {
        return Err(GitBranchDiffUnavailableReason::NoMergeBase);
    };

    Ok(ResolvedBranchDiffRange {
        current_branch: branch,
        base_ref,
        merge_base_oid,
        head_oid,
    })
}

/// Resolves `(display_base_ref, commit_oid)` preferring `branch.<name>.pamu-merge-base`, then default branch.
fn resolve_branch_base_ref(
    cli: &GitCli,
    repo_root: &Path,
    branch: &str,
    primary_remote: Option<&str>,
    config: &GitConfigSnapshot,
) -> Option<(String, String)> {
    if let Some(raw_merge_base) = config.get_non_empty(&format!("branch.{branch}.pamu-merge-base"))
    {
        if let Some(oid) = resolve_commit_oid(cli, repo_root, &raw_merge_base) {
            return Some((format_display_base_ref(&raw_merge_base), oid));
        }
        if !raw_merge_base.starts_with("refs/")
            && let Some(remote) = primary_remote
        {
            let remote_candidate = format!("refs/remotes/{remote}/{raw_merge_base}");
            if let Some(oid) = resolve_commit_oid(cli, repo_root, &remote_candidate) {
                return Some((format!("{remote}/{raw_merge_base}"), oid));
            }
        }
    }

    let patterns = collect_ref_probe_patterns(primary_remote, None);
    let refs = query_ref_candidates(cli, repo_root, &patterns);
    let default_branch = resolve_default_branch_from_refs(&refs, primary_remote)?;

    if let Some(remote) = primary_remote {
        let remote_ref = format!("refs/remotes/{remote}/{default_branch}");
        if let Some(oid) = resolve_commit_oid(cli, repo_root, &remote_ref) {
            return Some((format!("{remote}/{default_branch}"), oid));
        }
    }
    let local_ref = format!("refs/heads/{default_branch}");
    resolve_commit_oid(cli, repo_root, &local_ref).map(|oid| (default_branch, oid))
}

/// Verifies `git_ref` resolves to a commit object and returns its full hex OID.
fn resolve_commit_oid(cli: &GitCli, repo_root: &Path, git_ref: &str) -> Option<String> {
    let spec = format!("{git_ref}^{{commit}}");
    let out = cli
        .run(
            repo_root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &spec,
            ],
            &[],
            4096,
            None,
        )
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let oid = out.stdout_lossy().trim().to_string();
    (!oid.is_empty()).then_some(oid)
}

/// Computes `git merge-base <base_oid> <head_oid>`, returning `None` when histories are unrelated.
fn resolve_merge_base_oid(
    cli: &GitCli,
    repo_root: &Path,
    base_oid: &str,
    head_oid: &str,
) -> Option<String> {
    let out = cli
        .run(
            repo_root,
            &["merge-base", base_oid, head_oid],
            &[],
            4096,
            None,
        )
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let oid = out.stdout_lossy().trim().to_string();
    (!oid.is_empty()).then_some(oid)
}

/// Reads `--name-status` and `--numstat` for `merge_base_oid..head_oid` into typed `GitChangeEntry` rows.
fn read_range_changed_files(
    cli: &GitCli,
    repo: &ResolvedRepository,
    merge_base_oid: &str,
    head_oid: &str,
) -> Result<Vec<GitChangeEntry>, RuntimeError> {
    let status_out = cli.run(
        &repo.repo_root,
        &[
            "diff",
            "--name-status",
            "-z",
            "-M",
            merge_base_oid,
            head_oid,
            "--",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !status_out.succeeded() {
        return Err(map_git_command_error("git diff --name-status", &status_out));
    }

    let numstat_out = cli.run(
        &repo.repo_root,
        &[
            "diff",
            "--numstat",
            "-z",
            "-M",
            merge_base_oid,
            head_oid,
            "--",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !numstat_out.succeeded() {
        return Err(map_git_command_error("git diff --numstat", &numstat_out));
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
        files.push(GitChangeEntry {
            path,
            workspace_relative_path,
            original_path,
            kind: status_char_to_kind(first_char),
            additions: stat.additions,
            deletions: stat.deletions,
            is_binary: stat.is_binary,
            staged: false,
            conflicted: false,
            untracked: false,
        });
    }

    Ok(files)
}

/// Loads bounded before/after blobs (`merge_base_oid` vs `head_oid`) for `<CodeView>` context expansion.
fn load_branch_diff_contents(
    cli: &GitCli,
    repo: &ResolvedRepository,
    merge_base_oid: &str,
    head_oid: &str,
    repo_rel_path: &str,
    patch: &str,
) -> (Option<String>, Option<String>) {
    let (is_rename, is_new_file, is_deleted_file) = parse_patch_header_flags(patch);
    let rename_src = if is_rename || is_new_file {
        resolve_rename_source_from_name_status(
            cli,
            &repo.repo_root,
            &[
                "diff",
                "--name-status",
                "-z",
                "-M",
                merge_base_oid,
                head_oid,
                "--",
            ],
            repo_rel_path,
        )
    } else {
        None
    };

    let old = if let Some(src_path) = rename_src.as_deref() {
        read_git_blob_bounded(cli, &repo.repo_root, merge_base_oid, src_path)
    } else if is_new_file {
        Some(String::new())
    } else {
        read_git_blob_bounded(cli, &repo.repo_root, merge_base_oid, repo_rel_path)
    };
    let new = if is_deleted_file {
        Some(String::new())
    } else {
        read_git_blob_bounded(cli, &repo.repo_root, head_oid, repo_rel_path)
    };

    match (old, new) {
        (Some(before), Some(after)) => (Some(before), Some(after)),
        _ => (None, None),
    }
}

/// Strips verbose `refs/heads/` or `refs/remotes/` prefixes from a stored base ref for display.
fn format_display_base_ref(raw: &str) -> String {
    raw.strip_prefix("refs/heads/")
        .or_else(|| raw.strip_prefix("refs/remotes/"))
        .unwrap_or(raw)
        .to_string()
}

/// Maps repository resolution failures to `GitBranchDiffUnavailableReason`.
fn map_repo_unavailable_reason(reason: GitUnavailableReason) -> GitBranchDiffUnavailableReason {
    match reason {
        GitUnavailableReason::GitUnavailable => GitBranchDiffUnavailableReason::GitUnavailable,
        GitUnavailableReason::NotRepository => GitBranchDiffUnavailableReason::NotRepository,
        GitUnavailableReason::WorkspaceUnavailable => {
            GitBranchDiffUnavailableReason::WorkspaceUnavailable
        }
    }
}

/// Produces a concise diagnostic message when a single-file branch diff cannot resolve its range.
fn reason_error_detail(reason: GitBranchDiffUnavailableReason) -> String {
    match reason {
        GitBranchDiffUnavailableReason::NoCommits => "Repository has no commits yet".into(),
        GitBranchDiffUnavailableReason::DetachedHead => {
            "Detached HEAD has no branch base reference".into()
        }
        GitBranchDiffUnavailableReason::NoBaseRef => {
            "No base branch reference found for branch diff".into()
        }
        GitBranchDiffUnavailableReason::NoMergeBase => {
            "No common merge-base exists between HEAD and base reference".into()
        }
        GitBranchDiffUnavailableReason::GitUnavailable => "Git binary is unavailable".into(),
        GitBranchDiffUnavailableReason::NotRepository => "Directory is not a Git repository".into(),
        GitBranchDiffUnavailableReason::WorkspaceUnavailable => "Workspace is unavailable".into(),
    }
}

/// Builds an empty `GitDiffResult` for `BranchVsBase` when `merge_base == HEAD`.
fn empty_branch_diff_result(path: String) -> GitDiffResult {
    GitDiffResult {
        path,
        scope: GitDiffScope::BranchVsBase,
        patch: String::new(),
        old_content: None,
        new_content: None,
        is_binary: false,
        truncated: false,
        byte_length: 0,
        limit_bytes: GIT_DIFF_MAX_BYTES,
    }
}

impl GitService {
    /// Lists cumulative committed file changes (`merge-base(base, HEAD)..HEAD`) for `target`.
    pub async fn branch_diff_files(
        &self,
        target: ExecutionRoot,
    ) -> Result<GitBranchDiffFilesResult, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path;
        self.run_blocking("git branch diff files task failed", move |cli| {
            collect_branch_diff_files(&cli, &execution_path)
        })
        .await
    }
}
