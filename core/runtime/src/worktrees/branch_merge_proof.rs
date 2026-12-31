//! Pure-Git 3-stage merged-branch proof executed before optional local branch deletion during
//! managed worktree removal. Never deletes any branch currently checked out in any worktree and
//! never trusts cached PR state; proves merge equivalence solely from local Git commit/tree objects.

use std::{collections::HashSet, path::Path};

use crate::git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli};

use super::{
    git_ops::{list_porcelain_worktrees, local_branch_exists},
    types::WorktreeBranchRetentionReason,
};

/// Outcome of attempting to prove and delete a removed worktree's local branch.
pub(super) enum BranchMergeProofOutcome {
    Deleted(String),
    Retained(WorktreeBranchRetentionReason),
}

/// Runs the 3-stage pure-Git merge proof in read-only mode without deleting or mutating any refs.
/// Returns `true` when `branch` exists locally and its changes are proven contained in a candidate target ref.
pub(super) fn is_branch_merged_read_only(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    if !local_branch_exists(cli, git_common_dir, trimmed).unwrap_or(false) {
        return false;
    }
    let target_oids = resolve_candidate_target_oids(cli, checkout_root, git_common_dir, trimmed);
    if target_oids.is_empty() {
        return false;
    }
    let branch_ref = format!("refs/heads/{trimmed}");
    target_oids.iter().any(|target_oid| {
        is_branch_merged_into_target(cli, git_common_dir, &branch_ref, target_oid)
    })
}

/// Resolves the preferred local target branch for merging `branch` back, checking
/// `branch.<branch>.pamu-merge-base`, main checkout HEAD, `origin/HEAD`, `main`, and `master`.
pub(super) fn resolve_default_merge_target_branch(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> Option<String> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let mut candidates = Vec::new();

    let merge_base_key = format!("branch.{branch}.pamu-merge-base");
    if let Some(base) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "config",
            "--get",
            merge_base_key.as_str(),
        ],
    ) {
        let normalized = base
            .strip_prefix("refs/heads/")
            .or_else(|| base.strip_prefix("refs/remotes/origin/"))
            .or_else(|| base.strip_prefix("origin/"))
            .unwrap_or(base.as_str())
            .trim()
            .to_string();
        if !normalized.is_empty() && !normalized.starts_with('-') && normalized != branch {
            candidates.push(normalized);
        }
    }

    if let Some(head_branch) = read_trimmed_git_stdout(
        cli,
        checkout_root,
        &["symbolic-ref", "--short", "-q", "HEAD"],
    ) && head_branch != branch
    {
        candidates.push(head_branch);
    }

    if let Some(origin_head) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "symbolic-ref",
            "--short",
            "-q",
            "refs/remotes/origin/HEAD",
        ],
    ) && let Some(local_name) = origin_head.strip_prefix("origin/")
        && !local_name.is_empty()
        && local_name != branch
    {
        candidates.push(local_name.to_string());
    }

    for fallback in ["main", "master"] {
        if fallback != branch {
            candidates.push(fallback.to_string());
        }
    }

    candidates
        .into_iter()
        .find(|candidate| local_branch_exists(cli, git_common_dir, candidate).unwrap_or(false))
}

/// Safely deletes `branch` only after confirming it is unused by every live worktree and proving
/// via ancestor reachability, patch-ID equivalence, or isolated squash-merge tree equivalence that
/// its changes are fully contained in a non-detached target branch.
pub(super) fn try_delete_merged_branch(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> BranchMergeProofOutcome {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }
    if !local_branch_exists(cli, git_common_dir, trimmed).unwrap_or(false) {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }

    let Ok(entries) = list_porcelain_worktrees(cli, checkout_root) else {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    };
    if entries
        .iter()
        .any(|entry| !entry.bare && !entry.prunable && entry.branch.as_deref() == Some(trimmed))
    {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::CheckedOutElsewhere,
        );
    }

    let target_oids = resolve_candidate_target_oids(cli, checkout_root, git_common_dir, trimmed);
    if target_oids.is_empty() {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }

    let branch_ref = format!("refs/heads/{trimmed}");
    let proven_merged = target_oids.iter().any(|target_oid| {
        is_branch_merged_into_target(cli, git_common_dir, &branch_ref, target_oid)
    });
    if !proven_merged {
        return BranchMergeProofOutcome::Retained(WorktreeBranchRetentionReason::UnmergedCommits);
    }

    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    if cli
        .run(
            git_common_dir,
            &[git_dir_arg.as_str(), "branch", "-D", "--", trimmed],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded())
    {
        BranchMergeProofOutcome::Deleted(trimmed.to_string())
    } else {
        BranchMergeProofOutcome::Retained(WorktreeBranchRetentionReason::DeleteFailed)
    }
}

/// Collects and deduplicates commit OIDs for candidate non-detached target refs excluding `branch`.
fn resolve_candidate_target_oids(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> Vec<String> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let branch_full_ref = format!("refs/heads/{branch}");
    let mut candidates = Vec::new();

    let merge_base_key = format!("branch.{branch}.pamu-merge-base");
    if let Some(base) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "config",
            "--get",
            merge_base_key.as_str(),
        ],
    ) && !base.starts_with('-')
        && base != branch
        && base != branch_full_ref
    {
        candidates.push(base);
    }

    if let Some(head_branch) = read_trimmed_git_stdout(
        cli,
        checkout_root,
        &["symbolic-ref", "--short", "-q", "HEAD"],
    ) && head_branch != branch
    {
        candidates.push(format!("refs/heads/{head_branch}"));
    }

    if let Some(origin_head) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "symbolic-ref",
            "--short",
            "-q",
            "refs/remotes/origin/HEAD",
        ],
    ) {
        candidates.push(format!("refs/remotes/{origin_head}"));
        if let Some(local_name) = origin_head.strip_prefix("origin/")
            && !local_name.is_empty()
            && local_name != branch
        {
            candidates.push(format!("refs/heads/{local_name}"));
        }
    }

    for fallback in ["refs/heads/main", "refs/heads/master"] {
        if fallback != branch_full_ref {
            candidates.push(fallback.to_string());
        }
    }

    let mut seen_oids = HashSet::new();
    let mut resolved = Vec::new();
    for candidate in candidates {
        let commit_spec = format!("{candidate}^{{commit}}");
        if let Some(oid) = read_trimmed_git_stdout(
            cli,
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                commit_spec.as_str(),
            ],
        ) && seen_oids.insert(oid.clone())
        {
            resolved.push(oid);
        }
    }
    resolved
}

/// Runs the 3-stage merge proof (ancestor -> `git cherry` -> isolated `merge-tree --write-tree`).
fn is_branch_merged_into_target(
    cli: &GitCli,
    git_common_dir: &Path,
    branch_ref: &str,
    target_oid: &str,
) -> bool {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());

    // Stage 1: direct commit ancestor reachability (fast-forward or merge commit).
    if cli
        .run(
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "merge-base",
                "--is-ancestor",
                branch_ref,
                target_oid,
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded())
    {
        return true;
    }

    // Stage 2: patch-ID equivalence (rebased or cherry-picked commits).
    if let Ok(cherry) = cli.run(
        git_common_dir,
        &[git_dir_arg.as_str(), "cherry", target_oid, branch_ref],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) && cherry.succeeded()
    {
        let stdout = cherry.stdout_lossy();
        let non_empty: Vec<&str> = stdout
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect();
        if !non_empty.is_empty() && non_empty.iter().all(|line| line.starts_with('-')) {
            return true;
        }
    }

    // Stage 3: squash-merge tree equivalence inside an isolated object directory so `.git/objects` stays clean.
    is_squash_merged_in_isolated_objects(cli, git_common_dir, branch_ref, target_oid)
}

/// Verifies whether merging `branch_ref` into `target_oid` yields the exact tree of `target_oid`
/// without writing any temporary tree or blob objects into `<git_common_dir>/objects`.
fn is_squash_merged_in_isolated_objects(
    cli: &GitCli,
    git_common_dir: &Path,
    branch_ref: &str,
    target_oid: &str,
) -> bool {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    if !cli
        .run(
            git_common_dir,
            &[git_dir_arg.as_str(), "merge-base", target_oid, branch_ref],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded())
    {
        return false;
    }

    let tree_spec = format!("{target_oid}^{{tree}}");
    let Some(target_tree) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "rev-parse",
            "--verify",
            "--quiet",
            tree_spec.as_str(),
        ],
    ) else {
        return false;
    };

    let Ok(isolated_objects) = tempfile::tempdir() else {
        return false;
    };
    let common_objects = git_common_dir.join("objects");
    let isolated_str = isolated_objects.path().to_string_lossy().into_owned();
    let alternate_str = common_objects.to_string_lossy().into_owned();
    let extra_env = [
        ("GIT_OBJECT_DIRECTORY", isolated_str.as_str()),
        ("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternate_str.as_str()),
    ];

    let Ok(merge_out) = cli.run(
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "merge-tree",
            "--write-tree",
            target_oid,
            branch_ref,
        ],
        &extra_env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        return false;
    };
    if !merge_out.succeeded() {
        return false;
    }
    merge_out
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .is_some_and(|merged_tree| merged_tree == target_tree)
}

/// Runs a metadata `git` command and returns its trimmed non-empty stdout on success.
fn read_trimmed_git_stdout(cli: &GitCli, cwd: &Path, args: &[&str]) -> Option<String> {
    let out = cli
        .run(cwd, args, &[], DEFAULT_GIT_METADATA_MAX_BYTES, None)
        .ok()?;
    if !out.succeeded() {
        return None;
    }
    let trimmed = out.stdout_lossy().trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Resolves the target local branch from an explicit request override or default merge target fallback.
pub(super) fn resolve_requested_target_branch(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    source_branch: &str,
    requested_target: Option<&str>,
) -> Option<String> {
    if let Some(raw) = requested_target
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if raw.starts_with('-') || raw == source_branch {
            return None;
        }
        return local_branch_exists(cli, git_common_dir, raw)
            .unwrap_or(false)
            .then(|| raw.to_string());
    }
    resolve_default_merge_target_branch(cli, checkout_root, git_common_dir, source_branch)
}

/// Returns `true` when `target_branch` is currently checked out in a linked worktree other than `checkout_root`.
pub(super) fn is_target_checked_out_in_other_worktree(
    cli: &GitCli,
    checkout_root: &Path,
    target_branch: &str,
) -> bool {
    let Ok(entries) = list_porcelain_worktrees(cli, checkout_root) else {
        return false;
    };
    let main_key = crate::workspace::normalize_identity_key(
        &dunce::canonicalize(checkout_root)
            .unwrap_or_else(|_| checkout_root.to_path_buf())
            .to_string_lossy(),
    );
    entries.iter().any(|entry| {
        if entry.bare || entry.prunable || entry.branch.as_deref() != Some(target_branch) {
            return false;
        }
        let entry_key = crate::workspace::normalize_identity_key(
            &dunce::canonicalize(&entry.path)
                .unwrap_or_else(|_| entry.path.clone())
                .to_string_lossy(),
        );
        entry_key != main_key
    })
}

/// Checks whether `ancestor_ref` is an ancestor of `descendant_ref`.
pub(super) fn is_ancestor(
    cli: &GitCli,
    git_common_dir: &Path,
    ancestor_ref: &str,
    descendant_ref: &str,
) -> bool {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    cli.run(
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "merge-base",
            "--is-ancestor",
            ancestor_ref,
            descendant_ref,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )
    .is_ok_and(|out| out.succeeded())
}
