//! Bounded Git diff, commit-log, and PR-template context collectors for stateless AI text generation.
//! Excludes noisy lockfiles from patch bodies while keeping them visible in `--stat` summaries.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use pamu_platform::fs_atomic::{ContainedFileReadError, read_bounded_regular_file_contained};
use tokio_util::sync::CancellationToken;

use crate::{
    RuntimeError,
    error::{GitError, PullRequestError, RuntimeCoreError},
    git::{
        cli::{GitCli, GitRunOptions},
        types::GitUnavailableReason,
    },
    workspace::{ExecutionRoot, WorkspaceRoots},
};

use super::{
    GIT_AI_COMMIT_LOG_MAX_BYTES, GIT_AI_DIFF_MAX_BYTES, GIT_AI_PR_TEMPLATE_MAX_BYTES,
    GIT_AI_RECENT_SUBJECTS_LIMIT, GIT_AI_STAT_MAX_BYTES, GenerateCommitMessageRequest,
    GeneratePullRequestDraftRequest,
};

/// Timeout applied to each local `git` metadata or diff query during context collection.
const GIT_CONTEXT_QUERY_TIMEOUT: Duration = Duration::from_secs(15);

/// Maximum number of untracked files sampled when `include_unstaged` is enabled.
const MAX_UNTRACKED_FILES_PREVIEW: usize = 8;

/// Maximum UTF-8 bytes read per untracked file preview.
const MAX_UNTRACKED_FILE_BYTES: usize = 2 * 1024;

/// Lockfile pathspecs excluded from verbose patch bodies while still summarized in `--stat`.
const LOCKFILE_EXCLUDE_PATHSPECS: &[&str] = &[
    ":!Cargo.lock",
    ":!bun.lock",
    ":!package-lock.json",
    ":!pnpm-lock.yaml",
    ":!yarn.lock",
    ":!*.lock",
];

/// Candidate relative paths searched in order for a repository PR template.
const PR_TEMPLATE_CANDIDATES: &[&str] = &[
    ".github/pull_request_template.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "docs/pull_request_template.md",
];

/// Collected bounded Git context for commit message generation.
#[derive(Clone, Debug)]
pub(super) struct CommitGenerationContext {
    pub branch: Option<String>,
    pub recent_subjects: Vec<String>,
    pub amend_previous_message: Option<String>,
    pub diff_stat: String,
    pub diff_patch: String,
}

/// Collected bounded Git context for PR title and body generation.
#[derive(Clone, Debug)]
pub(super) struct PullRequestGenerationContext {
    pub head_branch: String,
    pub base_branch: String,
    pub commit_log: String,
    pub diff_stat: String,
    pub diff_patch: String,
    pub pr_template: Option<String>,
}

/// Truncates `text` cleanly on a UTF-8 boundary at `max_bytes`, appending a truncation marker when cut.
pub(super) fn truncate_with_marker(text: &str, max_bytes: usize) -> String {
    const MARKER: &str = "\n[...truncated]";
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let budget = max_bytes.saturating_sub(MARKER.len());
    let end = text.floor_char_boundary(budget);
    format!("{}{MARKER}", &text[..end])
}

/// Maps `GitUnavailableReason` into a typed `RuntimeError::Git`.
fn map_unavailable(reason: GitUnavailableReason) -> RuntimeError {
    match reason {
        GitUnavailableReason::GitUnavailable => RuntimeError::Git(GitError::Unavailable),
        GitUnavailableReason::NotRepository | GitUnavailableReason::WorkspaceUnavailable => {
            RuntimeError::Git(GitError::NotRepository)
        }
    }
}

/// Runs one cancellable, bounded `git` subcommand in `repo_root` and returns trimmed lossy stdout.
async fn run_git_text(
    cli: &GitCli,
    repo_root: &Path,
    args: &[&str],
    max_bytes: usize,
    cancel: &CancellationToken,
) -> Result<Option<String>, RuntimeError> {
    let out = cli
        .run_with_options_cancellable_async(
            GitRunOptions {
                cwd: repo_root,
                args,
                stdin: None,
                extra_env: &[],
                timeout: Some(GIT_CONTEXT_QUERY_TIMEOUT),
                max_stdout_bytes: max_bytes.saturating_add(4096),
                truncate_prefix_bytes: Some(max_bytes),
            },
            Some(cancel),
        )
        .await?;
    if out.cancelled {
        return Err(RuntimeError::Core(
            RuntimeCoreError::TextGenerationCancelled,
        ));
    }
    if !out.succeeded() {
        return Ok(None);
    }
    Ok(Some(out.stdout_lossy()))
}

/// Builds a bounded unified diff snippet covering up to `MAX_UNTRACKED_FILES_PREVIEW` untracked files.
async fn collect_untracked_previews(
    cli: &GitCli,
    repo_root: &Path,
    cancel: &CancellationToken,
) -> Result<String, RuntimeError> {
    let Some(raw) = run_git_text(
        cli,
        repo_root,
        &["ls-files", "--others", "--exclude-standard", "-z"],
        64 * 1024,
        cancel,
    )
    .await?
    else {
        return Ok(String::new());
    };
    let rels: Vec<String> = raw
        .split('\0')
        .filter(|s| !s.is_empty())
        .take(MAX_UNTRACKED_FILES_PREVIEW)
        .map(ToOwned::to_owned)
        .collect();
    if rels.is_empty() {
        return Ok(String::new());
    }
    let root_owned = repo_root.to_path_buf();
    let previews = tokio::task::spawn_blocking(move || {
        let canonical_root = dunce::canonicalize(&root_owned).unwrap_or(root_owned);
        let mut out = String::new();
        for rel in rels {
            match read_bounded_regular_file_contained(&canonical_root, Path::new(&rel), 64 * 1024) {
                Ok(bytes) => {
                    if bytes.iter().take(512).any(|b| *b == 0) {
                        out.push_str(&format!("\n--- /dev/null\n+++ b/{rel}\n[binary file]\n"));
                        continue;
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    let snippet = truncate_with_marker(&text, MAX_UNTRACKED_FILE_BYTES);
                    out.push_str(&format!("\n--- /dev/null\n+++ b/{rel}\n{snippet}\n"));
                }
                Err(ContainedFileReadError::TooLarge) => {
                    out.push_str(&format!(
                        "\n--- /dev/null\n+++ b/{rel}\n[file exceeds preview limit]\n"
                    ));
                }
                Err(_) => {}
            }
        }
        out
    })
    .await
    .map_err(|err| {
        RuntimeError::Git(GitError::CommandFailed(format!(
            "Failed to read untracked file previews: {err}"
        )))
    })?;
    Ok(previews)
}

/// Builds `git` patch arguments by appending `LOCKFILE_EXCLUDE_PATHSPECS` to `prefix`.
fn build_patch_args<'a>(prefix: &[&'a str]) -> Vec<&'a str> {
    let mut args = Vec::with_capacity(prefix.len() + LOCKFILE_EXCLUDE_PATHSPECS.len());
    args.extend_from_slice(prefix);
    args.extend_from_slice(LOCKFILE_EXCLUDE_PATHSPECS);
    args
}

/// Collects bounded working-tree/staged/amend diff context for commit message generation.
pub(super) async fn collect_commit_context(
    roots: &WorkspaceRoots,
    cli: &GitCli,
    request: &GenerateCommitMessageRequest,
    cancel: &CancellationToken,
) -> Result<CommitGenerationContext, RuntimeError> {
    let resolved_root = roots
        .resolve_execution_root(ExecutionRoot::new(
            request.workspace_id,
            request.worktree_path.clone(),
        ))
        .await?;
    let repo = cli
        .resolve_repository_async(&resolved_root.execution_path)
        .await
        .map_err(map_unavailable)?;
    let root = &repo.repo_root;

    let limit_arg = GIT_AI_RECENT_SUBJECTS_LIMIT.to_string();
    let branch_fut = async {
        Ok::<_, RuntimeError>(
            run_git_text(cli, root, &["symbolic-ref", "--short", "HEAD"], 512, cancel)
                .await?
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        )
    };
    let subjects_fut = async {
        Ok::<_, RuntimeError>(
            run_git_text(
                cli,
                root,
                &["log", "-n", &limit_arg, "--format=%s"],
                4096,
                cancel,
            )
            .await?
            .map(|raw| {
                raw.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default(),
        )
    };
    let amend_msg_fut = async {
        if request.amend {
            Ok::<_, RuntimeError>(
                run_git_text(cli, root, &["log", "-1", "--format=%B"], 4096, cancel)
                    .await?
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            )
        } else {
            Ok(None)
        }
    };
    let diffs_fut = collect_commit_diffs(cli, root, request, cancel);
    let untracked_fut = async {
        if request.include_unstaged {
            collect_untracked_previews(cli, root, cancel).await
        } else {
            Ok(String::new())
        }
    };

    let (branch, recent_subjects, amend_previous_message, (stat_raw, mut patch_raw), untracked) = tokio::try_join!(
        branch_fut,
        subjects_fut,
        amend_msg_fut,
        diffs_fut,
        untracked_fut,
    )?;
    if !untracked.is_empty() {
        patch_raw.push_str(&untracked);
    }
    if stat_raw.trim().is_empty() && patch_raw.trim().is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "No changes available to generate a commit message".into(),
        )));
    }
    Ok(CommitGenerationContext {
        branch,
        recent_subjects,
        amend_previous_message,
        diff_stat: truncate_with_marker(stat_raw.trim(), GIT_AI_STAT_MAX_BYTES),
        diff_patch: truncate_with_marker(patch_raw.trim(), GIT_AI_DIFF_MAX_BYTES),
    })
}

/// Collects raw `--stat` and lockfile-filtered unified patch for normal or amend commit scopes.
async fn collect_commit_diffs(
    cli: &GitCli,
    root: &Path,
    request: &GenerateCommitMessageRequest,
    cancel: &CancellationToken,
) -> Result<(String, String), RuntimeError> {
    let head_stat_fut = async {
        if request.amend {
            run_git_text(
                cli,
                root,
                &["show", "--stat", "--format=", "HEAD"],
                GIT_AI_STAT_MAX_BYTES,
                cancel,
            )
            .await
        } else {
            Ok(None)
        }
    };
    let head_patch_fut = async {
        if request.amend {
            let show_args = build_patch_args(&[
                "show",
                "--format=",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "HEAD",
                "--",
                ".",
            ]);
            run_git_text(cli, root, &show_args, GIT_AI_DIFF_MAX_BYTES, cancel).await
        } else {
            Ok(None)
        }
    };
    let staged_patch_args = build_patch_args(&[
        "diff",
        "--cached",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        ".",
    ]);
    let staged_stat_fut = run_git_text(
        cli,
        root,
        &["diff", "--cached", "--stat"],
        GIT_AI_STAT_MAX_BYTES,
        cancel,
    );
    let staged_patch_fut =
        run_git_text(cli, root, &staged_patch_args, GIT_AI_DIFF_MAX_BYTES, cancel);
    let unstaged_stat_fut = async {
        if request.include_unstaged {
            run_git_text(
                cli,
                root,
                &["diff", "--stat"],
                GIT_AI_STAT_MAX_BYTES,
                cancel,
            )
            .await
        } else {
            Ok(None)
        }
    };
    let unstaged_patch_fut = async {
        if request.include_unstaged {
            let unstaged_args = build_patch_args(&[
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                ".",
            ]);
            run_git_text(cli, root, &unstaged_args, GIT_AI_DIFF_MAX_BYTES, cancel).await
        } else {
            Ok(None)
        }
    };

    let (head_stat, head_patch, staged_stat, staged_patch, unstaged_stat, unstaged_patch) = tokio::try_join!(
        head_stat_fut,
        head_patch_fut,
        staged_stat_fut,
        staged_patch_fut,
        unstaged_stat_fut,
        unstaged_patch_fut,
    )?;

    // Preserve exact HEAD -> staged -> unstaged ordering in joined output.
    let stat_parts: Vec<String> = [head_stat, staged_stat, unstaged_stat]
        .into_iter()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .collect();
    let patch_parts: Vec<String> = [head_patch, staged_patch, unstaged_patch]
        .into_iter()
        .flatten()
        .filter(|p| !p.trim().is_empty())
        .collect();
    Ok((stat_parts.join("\n"), patch_parts.join("\n")))
}

/// Rejects empty, leading-dash, whitespace, or control-character ref/remote names before invoking `git`.
pub(super) fn validate_git_ref_arg(label: &str, value: &str) -> Result<(), RuntimeError> {
    if value.is_empty()
        || value.starts_with('-')
        || value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid pull-request {label} '{value}'"),
        )));
    }
    Ok(())
}

/// Resolves the best local or remote-tracking base reference for PR comparison.
async fn resolve_pr_base_ref(
    cli: &GitCli,
    root: &Path,
    base_branch: &str,
    target_remote: Option<&str>,
    cancel: &CancellationToken,
) -> Result<String, RuntimeError> {
    let remote = match target_remote.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => {
            validate_git_ref_arg("target remote", r)?;
            r
        }
        None => "origin",
    };
    let remote_ref = format!("{remote}/{base_branch}");
    if run_git_text(
        cli,
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &remote_ref,
        ],
        256,
        cancel,
    )
    .await?
    .is_some()
    {
        return Ok(remote_ref);
    }
    Ok(base_branch.to_string())
}

/// Reads the first existing repository PR template strictly inside `repo_root` off the async runtime.
async fn read_repo_pr_template(repo_root: PathBuf) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        let canonical_root = dunce::canonicalize(&repo_root).unwrap_or(repo_root);
        for rel in PR_TEMPLATE_CANDIDATES {
            if let Ok(bytes) = read_bounded_regular_file_contained(
                &canonical_root,
                Path::new(rel),
                GIT_AI_PR_TEMPLATE_MAX_BYTES as u64,
            ) {
                let text = String::from_utf8_lossy(&bytes);
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(truncate_with_marker(trimmed, GIT_AI_PR_TEMPLATE_MAX_BYTES));
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

/// Collects bounded commit log, diff stat, lockfile-filtered diff patch, and PR template for PR generation.
pub(super) async fn collect_pr_context(
    roots: &WorkspaceRoots,
    cli: &GitCli,
    request: &GeneratePullRequestDraftRequest,
    cancel: &CancellationToken,
) -> Result<PullRequestGenerationContext, RuntimeError> {
    let base_branch = request.base_branch.trim();
    validate_git_ref_arg("base branch", base_branch)?;
    let resolved_root = roots
        .resolve_execution_root(ExecutionRoot::new(
            request.workspace_id,
            request.worktree_path.clone(),
        ))
        .await?;
    let repo = cli
        .resolve_repository_async(&resolved_root.execution_path)
        .await
        .map_err(map_unavailable)?;
    let root = &repo.repo_root;

    // Stage 1: resolve HEAD branch and base ref concurrently so detached HEAD aborts before diffs/template I/O.
    let head_branch_fut = async {
        run_git_text(cli, root, &["symbolic-ref", "--short", "HEAD"], 512, cancel)
            .await?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or(RuntimeError::Git(GitError::DetachedHead))
    };
    let base_ref_fut = resolve_pr_base_ref(
        cli,
        root,
        base_branch,
        request.target_remote.as_deref(),
        cancel,
    );
    let (head_branch, base_ref) = tokio::try_join!(head_branch_fut, base_ref_fut)?;

    // Stage 2: overlap commit log, diff stat, lockfile-filtered diff patch, and PR template read.
    let log_range = format!("{base_ref}..HEAD");
    let diff_range = format!("{base_ref}...HEAD");
    let diff_args = build_patch_args(&[
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--end-of-options",
        &diff_range,
        "--",
        ".",
    ]);
    let commit_log_fut = async {
        Ok::<_, RuntimeError>(
            run_git_text(
                cli,
                root,
                &["log", "--format=%h %s%n%b", "--end-of-options", &log_range],
                GIT_AI_COMMIT_LOG_MAX_BYTES,
                cancel,
            )
            .await?
            .unwrap_or_default(),
        )
    };
    let diff_stat_fut = async {
        Ok::<_, RuntimeError>(
            run_git_text(
                cli,
                root,
                &["diff", "--stat", "--end-of-options", &diff_range],
                GIT_AI_STAT_MAX_BYTES,
                cancel,
            )
            .await?
            .unwrap_or_default(),
        )
    };
    let diff_patch_fut = async {
        Ok::<_, RuntimeError>(
            run_git_text(cli, root, &diff_args, GIT_AI_DIFF_MAX_BYTES, cancel)
                .await?
                .unwrap_or_default(),
        )
    };
    let pr_template_fut =
        async { Ok::<_, RuntimeError>(read_repo_pr_template(root.to_path_buf()).await) };

    let (commit_log, diff_stat, diff_patch, pr_template) = tokio::try_join!(
        commit_log_fut,
        diff_stat_fut,
        diff_patch_fut,
        pr_template_fut
    )?;

    if commit_log.trim().is_empty() && diff_stat.trim().is_empty() && diff_patch.trim().is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "No commits or changes found between base branch and HEAD".into(),
        )));
    }

    Ok(PullRequestGenerationContext {
        head_branch,
        base_branch: base_branch.to_string(),
        commit_log: truncate_with_marker(commit_log.trim(), GIT_AI_COMMIT_LOG_MAX_BYTES),
        diff_stat: truncate_with_marker(diff_stat.trim(), GIT_AI_STAT_MAX_BYTES),
        diff_patch: truncate_with_marker(diff_patch.trim(), GIT_AI_DIFF_MAX_BYTES),
        pr_template,
    })
}
