//! File-level Git staging, unstaging (including unborn repositories), and local commits
//! supporting both `includeUnstaged` and exact temporary `GIT_INDEX_FILE` `stagedOnly` subset commits.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use tempfile::TempDir;
use uuid::Uuid;

use crate::RuntimeError;

use super::{
    cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, GitRunOptions, ResolvedRepository,
        batch_literal_pathspecs, detect_operation_in_progress, map_git_command_error,
        normalize_git_posix_path, validate_and_dedup_repo_paths,
    },
    diff::unavailable_reason_to_error,
    status::{
        collect_status_for_resolved, has_unresolved_conflicts, parse_status_porcelain_v2,
        read_git_config_snapshot,
    },
    types::{GitCommitResult, GitOperationInProgress, GitStatusSnapshot},
};

/// RAII temporary directory guard that deletes its isolated `GIT_INDEX_FILE` directory on drop.
struct TempIndexDir {
    dir: TempDir,
}

impl TempIndexDir {
    /// Creates a unique temporary directory via `tempfile` for an isolated Git index.
    fn create() -> Result<Self, RuntimeError> {
        let dir = tempfile::Builder::new()
            .prefix("pamu-git-index-")
            .tempdir()?;
        Ok(Self { dir })
    }

    /// Returns the `index` file path inside this temporary directory.
    fn index_path(&self) -> PathBuf {
        self.dir.path().join("index")
    }
}

/// One parsed entry from `git ls-files --stage -z`.
#[derive(Clone, Debug)]
struct StagedIndexEntry {
    mode: String,
    object_hash: String,
    stage: String,
    path: String,
}

/// Stages one or more validated workspace/repository paths via `git add -- <paths>` and returns fresh status.
pub(crate) fn stage_workspace_files(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    paths: &[String],
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_paths = validate_and_dedup_repo_paths(&repo, paths)?;
    if !repo_paths.is_empty() {
        for batch in batch_literal_pathspecs(&repo_paths) {
            let mut args = Vec::with_capacity(batch.len() + 2);
            args.push("add".to_string());
            args.push("--".to_string());
            args.extend(batch);
            let output = cli.run_owned(&repo.repo_root, &args, &[])?;
            if !output.succeeded() {
                return Err(map_git_command_error("git add", &output));
            }
        }
    }
    collect_status_for_resolved(cli, workspace_id, &repo)
}

/// Unstages one or more validated paths via `git restore --staged`, falling back to `git rm --cached` on unborn repos.
pub(crate) fn unstage_workspace_files(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    paths: &[String],
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_paths = validate_and_dedup_repo_paths(&repo, paths)?;
    if !repo_paths.is_empty() {
        let has_head = resolve_head_oid(cli, &repo.repo_root).is_some();
        for batch in batch_literal_pathspecs(&repo_paths) {
            let mut args = Vec::with_capacity(batch.len() + 4);
            if has_head {
                args.push("restore".to_string());
                args.push("--staged".to_string());
                args.push("--".to_string());
            } else {
                args.push("rm".to_string());
                args.push("--cached".to_string());
                args.push("--ignore-unmatch".to_string());
                args.push("--".to_string());
            }
            args.extend(batch);
            let output = cli.run_owned(&repo.repo_root, &args, &[])?;
            if !output.succeeded() {
                return Err(map_git_command_error("git unstage", &output));
            }
        }
    }
    collect_status_for_resolved(cli, workspace_id, &repo)
}

/// Creates a local Git commit (or amends `HEAD` when `amend` is true) with explicit `include_unstaged`
/// vs `stagedOnly` semantics and optional path scoping.
pub(crate) fn commit_workspace_changes(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    message: &str,
    include_unstaged: bool,
    paths: Option<&[String]>,
    amend: bool,
) -> Result<GitCommitResult, RuntimeError> {
    let trimmed_message = message.trim();
    if trimmed_message.is_empty() {
        return Err(RuntimeError::Git(
            crate::error::GitError::EmptyCommitMessage,
        ));
    }

    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;

    let active_completion_op = preflight_commit(cli, &repo, paths, amend)?;

    let repo_paths = match paths {
        Some([]) => {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "No file paths selected for commit".into(),
            )));
        }
        Some(raw) => validate_and_dedup_repo_paths(&repo, raw)?,
        None => Vec::new(),
    };

    let commit_oid = if amend {
        commit_amend(cli, &repo, trimmed_message, include_unstaged)?
    } else if include_unstaged {
        commit_including_unstaged(
            cli,
            &repo,
            trimmed_message,
            &repo_paths,
            active_completion_op,
        )?
    } else if repo_paths.is_empty() {
        commit_all_staged(cli, &repo, trimmed_message, active_completion_op)?
    } else {
        commit_staged_subset_via_temp_index(cli, &repo, trimmed_message, &repo_paths)?
    };

    let post_status = collect_status_for_resolved(cli, workspace_id, &repo)?;
    Ok(GitCommitResult {
        commit_oid,
        branch: post_status.summary.current_branch.clone(),
        summary: post_status.summary,
    })
}

/// Validates active Git operations, unresolved index conflicts, amend preconditions, and author identity.
fn preflight_commit(
    cli: &GitCli,
    repo: &ResolvedRepository,
    paths: Option<&[String]>,
    amend: bool,
) -> Result<Option<GitOperationInProgress>, RuntimeError> {
    let operation_in_progress = detect_operation_in_progress(&repo.git_dir);
    if matches!(
        operation_in_progress,
        Some(GitOperationInProgress::Rebase | GitOperationInProgress::Bisect)
    ) {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "Finish or abort the active rebase/bisect before creating a normal commit".into(),
        )));
    }
    if has_unresolved_conflicts(cli, &repo.repo_root)? {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "仓库存在未解决的合并冲突，请先解决冲突后再提交".into(),
        )));
    }
    let active_completion_op = operation_in_progress.filter(|op| {
        matches!(
            op,
            GitOperationInProgress::Merge
                | GitOperationInProgress::CherryPick
                | GitOperationInProgress::Revert
        )
    });
    if amend {
        if active_completion_op.is_some() {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "Cannot amend a commit while completing a merge, cherry-pick, or revert".into(),
            )));
        }
        if paths.is_some() {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "Partial commits are not supported when amending the last commit".into(),
            )));
        }
        if resolve_head_oid(cli, &repo.repo_root).is_none() {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "Cannot amend because the repository has no commits yet".into(),
            )));
        }
    }
    if active_completion_op.is_some() && paths.is_some() {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "Partial commits are not supported while completing a merge, cherry-pick, or revert"
                .into(),
        )));
    }

    let config = read_git_config_snapshot(cli, &repo.repo_root);
    if config.get_non_empty("user.name").is_none() || config.get_non_empty("user.email").is_none() {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "缺少 Git 提交身份配置（请先设置 user.name 与 user.email）".into(),
        )));
    }
    Ok(active_completion_op)
}

/// Amends `HEAD` with `message`, optionally staging all unstaged/untracked changes first.
/// Allows message-only amends when no changes are staged.
fn commit_amend(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    include_unstaged: bool,
) -> Result<String, RuntimeError> {
    if include_unstaged {
        let add_out = cli.run(
            &repo.repo_root,
            &["add", "-A"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !add_out.succeeded() {
            return Err(map_git_command_error("git add -A", &add_out));
        }
    }
    let commit_out = cli.run(
        &repo.repo_root,
        &["commit", "--amend", "-m", message],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !commit_out.succeeded() {
        return Err(map_git_command_error("git commit --amend", &commit_out));
    }
    resolve_head_oid(cli, &repo.repo_root).ok_or_else(|| {
        RuntimeError::Git(crate::error::GitError::CommandFailed(
            "提交后未能读取 HEAD 哈希".into(),
        ))
    })
}

/// Stages either the selected paths or all repository changes and commits them cleanly.
fn commit_including_unstaged(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    repo_paths: &[String],
    active_completion_op: Option<GitOperationInProgress>,
) -> Result<String, RuntimeError> {
    if repo_paths.is_empty() {
        let add_out = cli.run(
            &repo.repo_root,
            &["add", "-A"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !add_out.succeeded() {
            return Err(map_git_command_error("git add -A", &add_out));
        }
        return commit_all_staged(cli, repo, message, active_completion_op);
    }

    // Stage the selected paths first, then commit only those paths via the temporary index
    // so unrelated staged files stay staged and unborn repositories work identically.
    for batch in batch_literal_pathspecs(repo_paths) {
        let mut add_args = Vec::with_capacity(batch.len() + 3);
        add_args.push("add".to_string());
        add_args.push("-A".to_string());
        add_args.push("--".to_string());
        add_args.extend(batch);
        let add_out = cli.run_owned(&repo.repo_root, &add_args, &[])?;
        if !add_out.succeeded() {
            return Err(map_git_command_error("git add -A selected paths", &add_out));
        }
    }

    commit_staged_subset_via_temp_index(cli, repo, message, repo_paths)
}

/// Commits all currently staged index changes directly via `git commit -m`.
fn commit_all_staged(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    active_completion_op: Option<GitOperationInProgress>,
) -> Result<String, RuntimeError> {
    let has_staged = has_staged_changes(cli, &repo.repo_root, &[])?;
    if active_completion_op.is_none() && !has_staged {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "没有已暂存的变更可供提交".into(),
        )));
    }
    let needs_allow_empty = !has_staged
        && matches!(
            active_completion_op,
            Some(GitOperationInProgress::CherryPick | GitOperationInProgress::Revert)
        );
    let commit_args: Vec<&str> = if needs_allow_empty {
        vec!["commit", "--allow-empty", "-m", message]
    } else {
        vec!["commit", "-m", message]
    };

    let commit_out = cli.run(
        &repo.repo_root,
        &commit_args,
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !commit_out.succeeded() {
        return Err(map_git_command_error("git commit", &commit_out));
    }
    resolve_head_oid(cli, &repo.repo_root).ok_or_else(|| {
        RuntimeError::Git(crate::error::GitError::CommandFailed(
            "提交后未能读取 HEAD 哈希".into(),
        ))
    })
}

/// Expanded path lists needed to commit a staged subset including paired rename source/destination paths.
struct StagedSubsetPaths {
    ls_paths: Vec<String>,
    cleanup_paths: Vec<String>,
}

/// Commits only the staged state of `repo_paths` using an isolated temporary `GIT_INDEX_FILE`
/// so working-tree edits and other unrelated staged files remain completely untouched.
fn commit_staged_subset_via_temp_index(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    repo_paths: &[String],
) -> Result<String, RuntimeError> {
    let subset = collect_staged_subset_paths(cli, &repo.repo_root, repo_paths)?;
    if !has_staged_changes(cli, &repo.repo_root, &subset.cleanup_paths)? {
        return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
            "所选路径没有已暂存的变更可供提交".into(),
        )));
    }

    let staged_entries = read_staged_index_entries(cli, &repo.repo_root, &subset.ls_paths)?;
    let commit_oid = commit_with_temp_index(
        cli,
        &repo.repo_root,
        message,
        &subset.cleanup_paths,
        &staged_entries,
    )?;
    reset_real_index_paths(cli, &repo.repo_root, &subset.cleanup_paths)?;
    Ok(commit_oid)
}

/// Queries unscoped porcelain v2 status so staged renames (`2 R.`) resolve both source and destination
/// paths even when the caller selected only one side of the rename pair.
fn collect_staged_subset_paths(
    cli: &GitCli,
    repo_root: &Path,
    repo_paths: &[String],
) -> Result<StagedSubsetPaths, RuntimeError> {
    let status_out = cli.run(
        repo_root,
        &["status", "--porcelain=v2", "-z", "--untracked-files=no"],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !status_out.succeeded() {
        return Err(map_git_command_error(
            "git status staged subset",
            &status_out,
        ));
    }

    let selected_set: HashSet<&str> = repo_paths.iter().map(String::as_str).collect();
    let mut ls_paths = repo_paths.to_vec();
    let mut ls_seen: HashSet<String> = ls_paths.iter().cloned().collect();
    let mut cleanup_paths = repo_paths.to_vec();
    let mut cleanup_seen: HashSet<String> = cleanup_paths.iter().cloned().collect();

    for entry in parse_status_porcelain_v2(&status_out.stdout_lossy()).entries {
        if entry.x != 'R' {
            continue;
        }
        let Some(orig) = entry.original_path else {
            continue;
        };
        let matches_dest = selected_set.contains(entry.path.as_str());
        let matches_src = selected_set.contains(orig.as_str());
        if matches_dest || matches_src {
            if ls_seen.insert(entry.path.clone()) {
                ls_paths.push(entry.path.clone());
            }
            if cleanup_seen.insert(entry.path.clone()) {
                cleanup_paths.push(entry.path);
            }
            if cleanup_seen.insert(orig.clone()) {
                cleanup_paths.push(orig);
            }
        }
    }

    Ok(StagedSubsetPaths {
        ls_paths,
        cleanup_paths,
    })
}

/// Reads stage-0 index entries for `ls_paths` and rejects any unresolved merge conflict stages.
fn read_staged_index_entries(
    cli: &GitCli,
    repo_root: &Path,
    ls_paths: &[String],
) -> Result<Vec<StagedIndexEntry>, RuntimeError> {
    let mut staged_entries = Vec::new();
    for batch in batch_literal_pathspecs(ls_paths) {
        let mut ls_args = Vec::with_capacity(batch.len() + 4);
        ls_args.push("ls-files".to_string());
        ls_args.push("--stage".to_string());
        ls_args.push("-z".to_string());
        ls_args.push("--".to_string());
        ls_args.extend(batch);
        let ls_out = cli.run_owned(repo_root, &ls_args, &[])?;
        if !ls_out.succeeded() {
            return Err(map_git_command_error("git ls-files --stage", &ls_out));
        }
        let batch_entries = parse_staged_index_entries(&ls_out.stdout_lossy())?;
        if batch_entries.iter().any(|entry| entry.stage != "0") {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "所选路径包含未解决的索引冲突，无法提交".into(),
            )));
        }
        staged_entries.extend(batch_entries);
    }
    Ok(staged_entries)
}

/// Populates an isolated RAII temporary `GIT_INDEX_FILE` from `HEAD` plus selected staged blobs and commits it.
fn commit_with_temp_index(
    cli: &GitCli,
    repo_root: &Path,
    message: &str,
    cleanup_paths: &[String],
    staged_entries: &[StagedIndexEntry],
) -> Result<String, RuntimeError> {
    let parent_oid = resolve_head_oid(cli, repo_root);
    // RAII temporary directory guarantees the temporary index file is always cleaned up on exit or error.
    let temp_dir = TempIndexDir::create()?;
    let temp_index_path = temp_dir.index_path();
    let temp_index_str = temp_index_path
        .to_str()
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ))?
        .to_string();
    let temp_env = [("GIT_INDEX_FILE", temp_index_str.as_str())];

    let read_tree_args: Vec<String> = match &parent_oid {
        Some(oid) => vec!["read-tree".to_string(), oid.clone()],
        None => vec!["read-tree".to_string(), "--empty".to_string()],
    };
    let read_tree_out = cli.run_owned(repo_root, &read_tree_args, &temp_env)?;
    if !read_tree_out.succeeded() {
        return Err(map_git_command_error("git read-tree", &read_tree_out));
    }

    if !cleanup_paths.is_empty() {
        let mut remove_stdin = Vec::new();
        for path in cleanup_paths {
            remove_stdin.extend_from_slice(path.as_bytes());
            remove_stdin.push(0);
        }
        let remove_out = cli.run_with_options(GitRunOptions {
            cwd: repo_root,
            args: &["update-index", "--force-remove", "-z", "--stdin"],
            stdin: Some(&remove_stdin),
            extra_env: &temp_env,
            timeout: None,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            truncate_prefix_bytes: None,
        })?;
        if !remove_out.succeeded() {
            return Err(map_git_command_error(
                "git update-index --force-remove",
                &remove_out,
            ));
        }
    }

    if !staged_entries.is_empty() {
        let mut index_info_stdin = Vec::new();
        for entry in staged_entries {
            index_info_stdin.extend_from_slice(
                format!("{} {}\t{}\0", entry.mode, entry.object_hash, entry.path).as_bytes(),
            );
        }
        let add_out = cli.run_with_options(GitRunOptions {
            cwd: repo_root,
            args: &["update-index", "-z", "--index-info"],
            stdin: Some(&index_info_stdin),
            extra_env: &temp_env,
            timeout: None,
            max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
            truncate_prefix_bytes: None,
        })?;
        if !add_out.succeeded() {
            return Err(map_git_command_error(
                "git update-index --index-info",
                &add_out,
            ));
        }
    }

    let commit_args = vec!["commit".to_string(), "-m".to_string(), message.to_string()];
    let commit_out = cli.run_owned(repo_root, &commit_args, &temp_env)?;
    if !commit_out.succeeded() {
        return Err(map_git_command_error(
            "git commit selected staged paths",
            &commit_out,
        ));
    }

    resolve_head_oid(cli, repo_root).ok_or_else(|| {
        RuntimeError::Git(crate::error::GitError::CommandFailed(
            "提交后未能读取 HEAD 哈希".into(),
        ))
    })
}

/// Syncs only the committed paths in the real index to the new HEAD, preserving all other staged entries.
fn reset_real_index_paths(
    cli: &GitCli,
    repo_root: &Path,
    cleanup_paths: &[String],
) -> Result<(), RuntimeError> {
    for batch in batch_literal_pathspecs(cleanup_paths) {
        let mut reset_args = Vec::with_capacity(batch.len() + 4);
        reset_args.push("reset".to_string());
        reset_args.push("--quiet".to_string());
        reset_args.push("HEAD".to_string());
        reset_args.push("--".to_string());
        reset_args.extend(batch);
        let reset_out = cli.run_owned(repo_root, &reset_args, &[])?;
        if !reset_out.succeeded() {
            return Err(map_git_command_error(
                "git reset committed paths",
                &reset_out,
            ));
        }
    }
    Ok(())
}

/// Checks whether the index has at least one staged change (globally or within `paths`).
fn has_staged_changes(
    cli: &GitCli,
    repo_root: &Path,
    paths: &[String],
) -> Result<bool, RuntimeError> {
    if paths.is_empty() {
        let output = cli.run(
            repo_root,
            &["diff", "--cached", "--name-only", "-z"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !output.succeeded() {
            return Err(map_git_command_error(
                "git diff --cached --name-only",
                &output,
            ));
        }
        return Ok(!output.stdout.is_empty());
    }
    for batch in batch_literal_pathspecs(paths) {
        let mut args = vec![
            "diff".to_string(),
            "--cached".to_string(),
            "--name-only".to_string(),
            "-z".to_string(),
            "--".to_string(),
        ];
        args.extend(batch);
        let output = cli.run_owned(repo_root, &args, &[])?;
        if !output.succeeded() {
            return Err(map_git_command_error(
                "git diff --cached --name-only",
                &output,
            ));
        }
        if !output.stdout.is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Resolves the full object ID of `HEAD`, returning `None` on an unborn repository.
pub(crate) fn resolve_head_oid(cli: &GitCli, repo_root: &Path) -> Option<String> {
    let output = cli
        .run(
            repo_root,
            &["rev-parse", "--verify", "HEAD"],
            &[],
            4096,
            None,
        )
        .ok()?;
    if output.exit_code != Some(0) {
        return None;
    }
    let trimmed = output.stdout_lossy().trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Parses `git ls-files --stage -z` output into structured index entries.
fn parse_staged_index_entries(stdout: &str) -> Result<Vec<StagedIndexEntry>, RuntimeError> {
    let mut entries = Vec::new();
    for record in stdout.split('\0').filter(|r| !r.is_empty()) {
        let Some((meta, raw_path)) = record.split_once('\t') else {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "无法解析 Git 索引条目".into(),
            )));
        };
        let parts: Vec<&str> = meta.split_whitespace().collect();
        if parts.len() < 3 {
            return Err(RuntimeError::Git(crate::error::GitError::CommandFailed(
                "无法解析 Git 索引元数据".into(),
            )));
        }
        entries.push(StagedIndexEntry {
            mode: parts[0].to_string(),
            object_hash: parts[1].to_string(),
            stage: parts[2].to_string(),
            path: normalize_git_posix_path(raw_path),
        });
    }
    Ok(entries)
}

/// Discards working-tree edits for tracked paths (`git checkout --`) and removes untracked paths (`git clean -f -d --`).
pub(crate) fn discard_workspace_files(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    paths: &[String],
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_paths = validate_and_dedup_repo_paths(&repo, paths)?;
    if !repo_paths.is_empty() {
        let mut untracked_set = HashSet::new();
        for batch in batch_literal_pathspecs(&repo_paths) {
            let mut untracked_args = vec![
                "ls-files".to_string(),
                "--others".to_string(),
                "--exclude-standard".to_string(),
                "-z".to_string(),
                "--".to_string(),
            ];
            untracked_args.extend(batch);
            let untracked_out = cli.run_owned(&repo.repo_root, &untracked_args, &[])?;
            if !untracked_out.succeeded() {
                return Err(map_git_command_error(
                    "git ls-files --others",
                    &untracked_out,
                ));
            }
            for entry in untracked_out
                .stdout_lossy()
                .split('\0')
                .filter(|entry| !entry.is_empty())
            {
                untracked_set.insert(normalize_git_posix_path(entry));
            }
        }

        let mut tracked = Vec::new();
        let mut untracked = Vec::new();
        for path in repo_paths {
            if untracked_set.contains(&path) {
                untracked.push(path);
            } else {
                tracked.push(path);
            }
        }

        for batch in batch_literal_pathspecs(&tracked) {
            let mut checkout_args = Vec::with_capacity(batch.len() + 2);
            checkout_args.push("checkout".to_string());
            checkout_args.push("--".to_string());
            checkout_args.extend(batch);
            let out = cli.run_owned(&repo.repo_root, &checkout_args, &[])?;
            if !out.succeeded() {
                return Err(map_git_command_error("git checkout --", &out));
            }
        }

        for batch in batch_literal_pathspecs(&untracked) {
            let mut clean_args = Vec::with_capacity(batch.len() + 4);
            clean_args.push("clean".to_string());
            clean_args.push("-f".to_string());
            clean_args.push("-d".to_string());
            clean_args.push("--".to_string());
            clean_args.extend(batch);
            let out = cli.run_owned(&repo.repo_root, &clean_args, &[])?;
            if !out.succeeded() {
                return Err(map_git_command_error("git clean", &out));
            }
        }
    }
    collect_status_for_resolved(cli, workspace_id, &repo)
}

/// Saves local working-tree modifications onto the Git stash stack and returns fresh repository status.
pub(crate) fn stash_push_workspace_changes(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let mut args = vec!["stash".to_string(), "push".to_string()];
    if include_untracked {
        args.push("--include-untracked".to_string());
    }
    if let Some(trimmed) = message.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-m".to_string());
        args.push(trimmed.to_string());
    }
    let out = cli.run_owned(&repo.repo_root, &args, &[])?;
    if !out.succeeded() {
        return Err(map_git_command_error("git stash push", &out));
    }
    collect_status_for_resolved(cli, workspace_id, &repo)
}

/// Restores and drops the latest Git stash entry onto the working tree and returns fresh repository status.
pub(crate) fn stash_pop_workspace_changes(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let out = cli.run_owned(
        &repo.repo_root,
        &["stash".to_string(), "pop".to_string()],
        &[],
    )?;
    if !out.succeeded() {
        return Err(map_git_command_error("git stash pop", &out));
    }
    collect_status_for_resolved(cli, workspace_id, &repo)
}
