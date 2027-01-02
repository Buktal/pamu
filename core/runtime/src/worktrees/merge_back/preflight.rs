//! Pure and blocking preflight helpers for local worktree merge-back:
//! target validation, isolated `git merge-tree --write-tree` conflict detection with clear
//! Git >= 2.38 version checks, gitignored/untracked overwrite diagnostics, and merge runners.

use std::path::Path;

use crate::{
    RuntimeError,
    git::{
        cli::{
            DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, GitOutput, GitRunOptions,
            detect_operation_in_progress,
        },
        extract_untracked_overwrite_paths,
    },
    host_contracts::CommandFailureCode,
    worktrees::{
        branch_merge_proof::{
            is_ancestor, is_target_checked_out_in_other_worktree, resolve_requested_target_branch,
        },
        git_ops::probe_dirty_status,
        removal::{RemovalTarget, WorktreeRemovalSafetyCheck, inspect_linked_worktree_for_removal},
        types::{
            MergeBackManagedWorktreeRequest, MergeBackManagedWorktreeResult,
            MergeBackWorktreeStatus, WorktreeDirtySummary, WorktreeMergeStrategy,
            WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
        },
    },
};

/// Minimum Git `(major, minor)` version supporting `git merge-tree --write-tree`.
const MIN_MERGE_TREE_GIT_VERSION: (u32, u32) = (2, 38);

/// Preflight validation outcome before mutating the main workspace checkout.
pub(super) enum MergeBackPreflight {
    Ready {
        target_branch: String,
        already_merged: bool,
        safety: WorktreeRemovalSafetyCheck,
    },
    Rejected(Box<MergeBackManagedWorktreeResult>),
}

/// Outcome of the isolated `git merge-tree --write-tree` conflict preflight check.
enum IsolatedMergeTreeCheck {
    Clean,
    Conflicts(Vec<String>),
    Failed(String),
}

/// Builds a `WorktreeRemoving` blocked result for merge-back.
pub(super) fn removing_blocked_merge_result(
    target: &RemovalTarget,
    source_branch: &str,
    request: &MergeBackManagedWorktreeRequest,
) -> MergeBackManagedWorktreeResult {
    blocked_merge_result(
        &target.wt_str,
        Some(source_branch.to_string()),
        request.target_branch.clone(),
        request.strategy,
        CommandFailureCode::WorktreeRemoving,
        vec![WorktreeRemovalBlocker {
            kind: WorktreeRemovalBlockerKind::Removing,
            count: 1,
            labels: Vec::new(),
        }],
    )
}

/// Validates that the target worktree is non-detached and present on disk.
pub(super) fn validate_merge_target(
    target: &RemovalTarget,
    request: &MergeBackManagedWorktreeRequest,
) -> Result<String, Box<MergeBackManagedWorktreeResult>> {
    let Some(source_branch) = target.porcelain.branch.clone() else {
        return Err(Box::new(simple_merge_result(
            MergeBackWorktreeStatus::InvalidTarget,
            &target.wt_str,
            None,
            request.target_branch.clone(),
            request.strategy,
            Some("Detached HEAD worktrees cannot be merged back.".into()),
        )));
    };
    if !target.canonical_wt.exists() || target.porcelain.prunable {
        return Err(Box::new(simple_merge_result(
            MergeBackWorktreeStatus::InvalidTarget,
            &target.wt_str,
            Some(source_branch),
            request.target_branch.clone(),
            request.strategy,
            Some("Missing worktree cannot be merged back.".into()),
        )));
    }
    Ok(source_branch)
}

/// Wraps a simple preflight error in `MergeBackPreflight::Rejected`.
fn reject_simple(
    status: MergeBackWorktreeStatus,
    wt_str: &str,
    source_branch: String,
    target_branch: Option<String>,
    strategy: WorktreeMergeStrategy,
    message: &str,
) -> MergeBackPreflight {
    MergeBackPreflight::Rejected(Box::new(simple_merge_result(
        status,
        wt_str,
        Some(source_branch),
        target_branch,
        strategy,
        Some(message.to_string()),
    )))
}

/// Evaluates dirty status, target branch availability, main checkout cleanliness, and merge-tree preflight.
#[expect(
    clippy::too_many_arguments,
    reason = "blocking preflight helper receives resolved git paths and request options"
)]
pub(super) fn evaluate_merge_back_preflight(
    cli: &GitCli,
    ws_path: &Path,
    wt_path: &Path,
    wt_str: &str,
    checkout_root: &Path,
    git_dir: &Path,
    common_dir: &Path,
    source_branch: String,
    requested_target: Option<String>,
    locked_target: Option<String>,
    strategy: WorktreeMergeStrategy,
) -> Result<MergeBackPreflight, RuntimeError> {
    let safety = inspect_linked_worktree_for_removal(cli, ws_path, wt_path)?;
    if safety.dirty.is_dirty {
        return Ok(MergeBackPreflight::Rejected(Box::new(dirty_merge_result(
            MergeBackWorktreeStatus::WorktreeDirty,
            wt_str,
            &source_branch,
            requested_target,
            strategy,
            Some(safety.dirty),
            None,
            CommandFailureCode::WorktreeDirty,
        ))));
    }

    let Some(target_branch) = locked_target.and_then(|locked| {
        resolve_requested_target_branch(
            cli,
            checkout_root,
            common_dir,
            &source_branch,
            Some(locked.as_str()),
        )
    }) else {
        return Ok(reject_simple(
            MergeBackWorktreeStatus::InvalidTarget,
            wt_str,
            source_branch,
            requested_target,
            strategy,
            "Selected target branch is invalid or unavailable.",
        ));
    };

    if is_target_checked_out_in_other_worktree(cli, checkout_root, &target_branch) {
        return Ok(reject_simple(
            MergeBackWorktreeStatus::InvalidTarget,
            wt_str,
            source_branch,
            Some(target_branch),
            strategy,
            "Target branch is currently checked out in another worktree.",
        ));
    }

    if detect_operation_in_progress(git_dir).is_some() {
        return Ok(reject_simple(
            MergeBackWorktreeStatus::MainCheckoutDirty,
            wt_str,
            source_branch,
            Some(target_branch),
            strategy,
            "Main workspace checkout has an unfinished Git operation.",
        ));
    }

    let main_dirty = probe_dirty_status(cli, checkout_root)?;
    if main_dirty.is_dirty {
        return Ok(MergeBackPreflight::Rejected(Box::new(dirty_merge_result(
            MergeBackWorktreeStatus::MainCheckoutDirty,
            wt_str,
            &source_branch,
            Some(target_branch),
            strategy,
            Some(safety.dirty),
            Some(main_dirty),
            CommandFailureCode::WorktreeDirty,
        ))));
    }

    Ok(check_merge_applicability(
        cli,
        checkout_root,
        common_dir,
        wt_str,
        source_branch,
        target_branch,
        strategy,
        safety,
    ))
}

/// Checks ancestor status, fast-forward eligibility, isolated `git merge-tree` conflicts,
/// and local gitignored/untracked files in `checkout_root` that would be overwritten.
#[expect(
    clippy::too_many_arguments,
    reason = "preflight step evaluates ancestor, merge-tree, and checkout overwrite safety together"
)]
fn check_merge_applicability(
    cli: &GitCli,
    checkout_root: &Path,
    common_dir: &Path,
    wt_str: &str,
    source_branch: String,
    target_branch: String,
    strategy: WorktreeMergeStrategy,
    safety: WorktreeRemovalSafetyCheck,
) -> MergeBackPreflight {
    let source_ref = format!("refs/heads/{source_branch}");
    let target_ref = format!("refs/heads/{target_branch}");
    if is_ancestor(cli, common_dir, &source_ref, &target_ref) {
        return MergeBackPreflight::Ready {
            target_branch,
            already_merged: true,
            safety,
        };
    }

    if strategy == WorktreeMergeStrategy::FastForward
        && !is_ancestor(cli, common_dir, &target_ref, &source_ref)
    {
        return reject_simple(
            MergeBackWorktreeStatus::FastForwardNotPossible,
            wt_str,
            source_branch,
            Some(target_branch),
            strategy,
            "Target branch has diverged; fast-forward is not possible.",
        );
    }

    match check_isolated_merge_tree(cli, common_dir, &target_ref, &source_ref) {
        IsolatedMergeTreeCheck::Clean => {
            if let Some(overwrite_msg) = detect_checkout_overwrite_conflicts(
                cli,
                checkout_root,
                &target_branch,
                &target_ref,
                &source_ref,
            ) {
                return reject_simple(
                    MergeBackWorktreeStatus::Failed,
                    wt_str,
                    source_branch,
                    Some(target_branch),
                    strategy,
                    &overwrite_msg,
                );
            }
            MergeBackPreflight::Ready {
                target_branch,
                already_merged: false,
                safety,
            }
        }
        IsolatedMergeTreeCheck::Conflicts(conflict_files) => {
            MergeBackPreflight::Rejected(Box::new(MergeBackManagedWorktreeResult {
                conflict_files,
                dirty: Some(safety.dirty),
                ..simple_merge_result(
                    MergeBackWorktreeStatus::Conflicts,
                    wt_str,
                    Some(source_branch),
                    Some(target_branch),
                    strategy,
                    Some("Merge conflicts detected during preflight.".into()),
                )
            }))
        }
        IsolatedMergeTreeCheck::Failed(message) => reject_simple(
            MergeBackWorktreeStatus::Failed,
            wt_str,
            source_branch,
            Some(target_branch),
            strategy,
            &message,
        ),
    }
}

/// Runs `git merge-tree --write-tree --name-only -z` inside a temporary object directory so neither
/// the main checkout nor `.git/objects` is mutated when detecting conflicts.
fn check_isolated_merge_tree(
    cli: &GitCli,
    git_common_dir: &Path,
    target_ref: &str,
    source_ref: &str,
) -> IsolatedMergeTreeCheck {
    let Ok(isolated_objects) = tempfile::tempdir() else {
        return IsolatedMergeTreeCheck::Failed(
            "Failed to create isolated merge-tree directory.".into(),
        );
    };
    let common_objects = git_common_dir.join("objects");
    let isolated_str = isolated_objects.path().to_string_lossy().into_owned();
    let alternate_str = common_objects.to_string_lossy().into_owned();
    let extra_env = [
        ("GIT_OBJECT_DIRECTORY", isolated_str.as_str()),
        ("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternate_str.as_str()),
    ];
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let out = match cli.run(
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "merge-tree",
            "--write-tree",
            "--name-only",
            "-z",
            target_ref,
            source_ref,
        ],
        &extra_env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) {
        Ok(out) => out,
        Err(err) => return IsolatedMergeTreeCheck::Failed(err.to_string()),
    };

    if out.succeeded() {
        return IsolatedMergeTreeCheck::Clean;
    }

    if out.exit_code == Some(1) {
        return IsolatedMergeTreeCheck::Conflicts(parse_merge_tree_conflict_files(&out.stdout));
    }

    let git_version = detect_git_version(cli, git_common_dir);
    IsolatedMergeTreeCheck::Failed(classify_merge_tree_preflight_failure(
        out.exit_code,
        &out.stderr,
        git_version,
    ))
}

/// Probes `git --version` and parses its `(major, minor)` version tuple when available.
fn detect_git_version(cli: &GitCli, cwd: &Path) -> Option<(u32, u32)> {
    let out = cli
        .run(cwd, &["--version"], &[], 1024, None)
        .ok()
        .filter(GitOutput::succeeded)?;
    parse_git_version(&out.stdout_lossy())
}

/// Parses `(major, minor)` from `git --version` output (e.g. `git version 2.37.1.windows.1`).
pub(crate) fn parse_git_version(stdout: &str) -> Option<(u32, u32)> {
    let version_token = stdout
        .split_whitespace()
        .find(|token| token.chars().next().is_some_and(|ch| ch.is_ascii_digit()))?;
    let mut parts = version_token.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor_raw = parts.next()?;
    let minor_digits: String = minor_raw.chars().take_while(char::is_ascii_digit).collect();
    let minor = minor_digits.parse::<u32>().ok()?;
    Some((major, minor))
}

/// Formats a `git merge-tree --write-tree` failure, returning a clear Git >= 2.38 upgrade notice
/// when local Git predates 2.38 or rejects `--write-tree` instead of mutating the main checkout.
pub(crate) fn classify_merge_tree_preflight_failure(
    exit_code: Option<i32>,
    stderr: &str,
    git_version: Option<(u32, u32)>,
) -> String {
    let lower = stderr.to_lowercase();
    let version_too_old = git_version.is_some_and(|v| v < MIN_MERGE_TREE_GIT_VERSION);
    let unsupported_flag = (lower.contains("unknown option")
        && (lower.contains("write-tree") || lower.contains("name-only")))
        || (lower.contains("usage: git merge-tree") && lower.contains("<base-tree>"))
        || (exit_code == Some(129)
            && (lower.contains("write-tree") || lower.contains("merge-tree")));
    if version_too_old || unsupported_flag {
        return match git_version {
            Some((major, minor)) => format!(
                "Local Git {major}.{minor} does not support conflict-free merge-back preflight (`git merge-tree --write-tree`). Please upgrade Git to 2.38 or later."
            ),
            None => "Local Git does not support conflict-free merge-back preflight (`git merge-tree --write-tree`). Please upgrade Git to 2.38 or later.".to_string(),
        };
    }
    stderr_or_fallback(stderr, "git merge-tree preflight failed.")
}

/// Detects local gitignored or untracked files in `checkout_root` that would be silently
/// overwritten when switching to `target_ref` or merging `source_ref` (since `git merge`
/// overwrites ignored files by default even when `git status` reports a clean working tree).
/// Excludes paths tracked in `HEAD` so valid tracked file<->directory replacements succeed.
fn detect_checkout_overwrite_conflicts(
    cli: &GitCli,
    checkout_root: &Path,
    target_branch: &str,
    target_ref: &str,
    source_ref: &str,
) -> Option<String> {
    let mut disk_candidates = Vec::new();
    for compare_ref in [target_ref, source_ref] {
        let Ok(out) = cli.run(
            checkout_root,
            &[
                "diff",
                "--no-renames",
                "--name-only",
                "--diff-filter=A",
                "-z",
                "HEAD",
                compare_ref,
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        ) else {
            continue;
        };
        if !out.succeeded() {
            continue;
        }
        for raw in out.stdout.split(|&b| b == 0).filter(|s| !s.is_empty()) {
            let rel = String::from_utf8_lossy(raw).into_owned();
            if let Some(conflict_path) = find_existing_disk_collision(checkout_root, &rel)
                && !disk_candidates.contains(&conflict_path)
            {
                disk_candidates.push(conflict_path);
            }
        }
    }
    if disk_candidates.is_empty() {
        return None;
    }
    let colliding = filter_untracked_or_ignored_disk_paths(cli, checkout_root, &disk_candidates);
    if colliding.is_empty() {
        return None;
    }
    Some(build_overwrite_conflict_notice(
        cli,
        checkout_root,
        target_branch,
        &colliding,
    ))
}

/// Filters on-disk colliding candidate paths via `git --literal-pathspecs ls-files --others -z`
/// so files/directories tracked in `HEAD` (e.g. tracked file<->directory swaps) are excluded while
/// untracked and gitignored files colliding directly or inside a replaced directory are preserved.
fn filter_untracked_or_ignored_disk_paths(
    cli: &GitCli,
    checkout_root: &Path,
    candidates: &[String],
) -> Vec<String> {
    const PATHSPEC_CHUNK_SIZE: usize = 64;
    let mut untracked = Vec::new();
    for chunk in candidates.chunks(PATHSPEC_CHUNK_SIZE) {
        let mut args = Vec::with_capacity(5 + chunk.len());
        args.extend(["--literal-pathspecs", "ls-files", "--others", "-z", "--"]);
        args.extend(chunk.iter().map(String::as_str));
        let Ok(out) = cli.run(
            checkout_root,
            &args,
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        ) else {
            continue;
        };
        if !out.succeeded() {
            continue;
        }
        for raw in out.stdout.split(|&b| b == 0).filter(|s| !s.is_empty()) {
            let path = String::from_utf8_lossy(raw).into_owned();
            if !untracked.contains(&path) {
                untracked.push(path);
            }
        }
    }
    untracked
}

/// Returns the colliding repo-relative path when `rel` (or a non-directory ancestor of `rel`)
/// already exists on disk in `checkout_root`.
fn find_existing_disk_collision(checkout_root: &Path, rel: &str) -> Option<String> {
    let full = checkout_root.join(rel);
    if std::fs::symlink_metadata(&full).is_ok() {
        return Some(rel.to_string());
    }
    let mut prefix = std::path::PathBuf::new();
    let mut components = Path::new(rel).components().peekable();
    while let Some(comp) = components.next() {
        if components.peek().is_none() {
            break;
        }
        prefix.push(comp);
        if let Ok(meta) = std::fs::symlink_metadata(checkout_root.join(&prefix))
            && !meta.is_dir()
        {
            return Some(prefix.to_string_lossy().replace('\\', "/"));
        }
    }
    None
}

/// Formats a concise user-facing overwrite conflict notice distinguishing gitignored vs untracked files.
fn build_overwrite_conflict_notice(
    cli: &GitCli,
    checkout_root: &Path,
    target_branch: &str,
    overwrite_paths: &[String],
) -> String {
    const MAX_LISTED_PATHS: usize = 10;
    let ignored_paths = filter_gitignored_paths(cli, checkout_root, overwrite_paths);
    let (label, chosen) = if !ignored_paths.is_empty() {
        ("gitignored", ignored_paths.as_slice())
    } else {
        ("untracked", overwrite_paths)
    };
    let listed = if chosen.len() > MAX_LISTED_PATHS {
        format!(
            "{} (and {} more)",
            chosen[..MAX_LISTED_PATHS].join(", "),
            chosen.len() - MAX_LISTED_PATHS
        )
    } else {
        chosen.join(", ")
    };
    format!(
        "Cannot merge into '{target_branch}' because {label} local file(s) in the main checkout would be overwritten: {listed}. Move or remove them before retrying."
    )
}

/// Formats a `git switch` or `git merge` failure in the main checkout, surfacing a clear notice
/// when gitignored or untracked local files would be overwritten.
pub(super) fn format_merge_checkout_error(
    cli: &GitCli,
    checkout_root: &Path,
    target_branch: &str,
    stderr: &str,
    fallback: &str,
) -> String {
    let overwrite_paths = extract_untracked_overwrite_paths(stderr);
    if overwrite_paths.is_empty() {
        return stderr_or_fallback(stderr, fallback);
    }
    build_overwrite_conflict_notice(cli, checkout_root, target_branch, &overwrite_paths)
}

/// Returns the subset of `paths` currently matched by Git ignore rules in `checkout_root`.
fn filter_gitignored_paths(cli: &GitCli, checkout_root: &Path, paths: &[String]) -> Vec<String> {
    let mut stdin_buf = Vec::new();
    for path in paths {
        stdin_buf.extend_from_slice(path.as_bytes());
        stdin_buf.push(0);
    }
    let Ok(out) = cli.run_with_options(GitRunOptions {
        cwd: checkout_root,
        args: &["check-ignore", "-z", "--stdin"],
        stdin: Some(&stdin_buf),
        extra_env: &[],
        timeout: None,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
        truncate_prefix_bytes: None,
    }) else {
        return Vec::new();
    };
    if out.exit_code != Some(0) {
        return Vec::new();
    }
    out.stdout
        .split(|&b| b == 0)
        .filter(|entry| !entry.is_empty())
        .map(|entry| String::from_utf8_lossy(entry).into_owned())
        .collect()
}

/// Parses NUL-delimited conflicted file paths from `git merge-tree --write-tree --name-only -z` stdout.
pub(crate) fn parse_merge_tree_conflict_files(stdout: &[u8]) -> Vec<String> {
    let mut parts = stdout.split(|&byte| byte == 0);
    // First NUL token is the merged tree OID.
    let _tree_oid = parts.next();
    let mut files = Vec::new();
    for raw in parts {
        if raw.is_empty() {
            break;
        }
        let path = String::from_utf8_lossy(raw).trim().to_string();
        if !path.is_empty() && !files.contains(&path) {
            files.push(path);
        }
    }
    files
}

/// Runs the requested Git merge command (`--ff-only`, `--no-ff`, or `--squash` + `commit`) in `checkout_root`.
pub(super) fn run_merge_strategy(
    cli: &GitCli,
    checkout_root: &Path,
    source_branch: &str,
    target_branch: &str,
    strategy: WorktreeMergeStrategy,
) -> Result<Result<(), String>, RuntimeError> {
    let args: Vec<&str> = match strategy {
        WorktreeMergeStrategy::FastForward => vec!["merge", "--ff-only", "--", source_branch],
        WorktreeMergeStrategy::MergeCommit => {
            vec!["merge", "--no-ff", "--no-edit", "--", source_branch]
        }
        WorktreeMergeStrategy::Squash => vec!["merge", "--squash", "--", source_branch],
    };
    let merge_out = cli.run(
        checkout_root,
        &args,
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !merge_out.succeeded() {
        return Ok(Err(format_merge_checkout_error(
            cli,
            checkout_root,
            target_branch,
            &merge_out.stderr,
            "Git merge failed.",
        )));
    }

    if strategy == WorktreeMergeStrategy::Squash {
        let message = format!("Squash merge branch '{source_branch}' into '{target_branch}'");
        let commit_out = cli.run(
            checkout_root,
            &["commit", "-m", message.as_str()],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !commit_out.succeeded() {
            return Ok(Err(stderr_or_fallback(
                &commit_out.stderr,
                "Git squash commit failed.",
            )));
        }
    }
    Ok(Ok(()))
}

/// Best-effort rollback of an unexpectedly aborted local merge in `checkout_root`.
pub(super) fn abort_merge_best_effort(cli: &GitCli, checkout_root: &Path) {
    for args in [&["merge", "--abort"][..], &["reset", "--hard", "HEAD"][..]] {
        let _ = cli.run(
            checkout_root,
            args,
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        );
    }
}

/// Extracts a trimmed stderr message or falls back to `fallback`.
fn stderr_or_fallback(stderr: &str, fallback: &str) -> String {
    match stderr.trim() {
        "" => fallback.to_string(),
        text => text.to_string(),
    }
}

/// Constructs a simple rejection or failure `MergeBackManagedWorktreeResult`.
pub(super) fn simple_merge_result(
    status: MergeBackWorktreeStatus,
    worktree_path: &str,
    source_branch: Option<String>,
    target_branch: Option<String>,
    strategy: WorktreeMergeStrategy,
    error_message: Option<String>,
) -> MergeBackManagedWorktreeResult {
    MergeBackManagedWorktreeResult {
        status,
        worktree_path: worktree_path.to_string(),
        source_branch,
        target_branch,
        strategy,
        merged_commit_oid: None,
        removed_worktree: false,
        deleted_branch: None,
        branch_retention_reason: None,
        conflict_files: Vec::new(),
        blockers: Vec::new(),
        dirty: None,
        main_dirty: None,
        failure_code: None,
        error_message,
    }
}

/// Constructs a blocked `MergeBackManagedWorktreeResult` carrying structured removal blockers.
pub(super) fn blocked_merge_result(
    worktree_path: &str,
    source_branch: Option<String>,
    target_branch: Option<String>,
    strategy: WorktreeMergeStrategy,
    failure_code: CommandFailureCode,
    blockers: Vec<WorktreeRemovalBlocker>,
) -> MergeBackManagedWorktreeResult {
    MergeBackManagedWorktreeResult {
        blockers,
        failure_code: Some(failure_code),
        ..simple_merge_result(
            MergeBackWorktreeStatus::Blocked,
            worktree_path,
            source_branch,
            target_branch,
            strategy,
            None,
        )
    }
}

/// Constructs a dirty-checkout or dirty-worktree preflight rejection result.
#[expect(
    clippy::too_many_arguments,
    reason = "structured preflight rejection DTO mirrors exact result fields"
)]
fn dirty_merge_result(
    status: MergeBackWorktreeStatus,
    worktree_path: &str,
    source_branch: &str,
    target_branch: Option<String>,
    strategy: WorktreeMergeStrategy,
    dirty: Option<WorktreeDirtySummary>,
    main_dirty: Option<WorktreeDirtySummary>,
    failure_code: CommandFailureCode,
) -> MergeBackManagedWorktreeResult {
    MergeBackManagedWorktreeResult {
        dirty,
        main_dirty,
        failure_code: Some(failure_code),
        ..simple_merge_result(
            status,
            worktree_path,
            Some(source_branch.to_string()),
            target_branch,
            strategy,
            None,
        )
    }
}
