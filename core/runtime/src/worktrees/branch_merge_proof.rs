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

/// Read-only merge proof outcome captured under `read_common_dir` before acquiring `worktree_admin`.
pub(super) enum BranchMergeProofCheck {
    ProvenMerged { branch: String, head_oid: String },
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
/// `branch.<branch>.pamu-merge-base`, main checkout HEAD, configured remotes' `<remote>/HEAD`,
/// `main`, and `master`.
pub(super) fn resolve_default_merge_target_branch(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> Option<String> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let remotes = list_ordered_remotes(cli, git_common_dir, &git_dir_arg);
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
        let normalized = normalize_merge_base_branch_name(&base, &remotes);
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

    for remote in &remotes {
        let remote_head_ref = format!("refs/remotes/{remote}/HEAD");
        if let Some(remote_head) = read_trimmed_git_stdout(
            cli,
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "symbolic-ref",
                "--short",
                "-q",
                remote_head_ref.as_str(),
            ],
        ) && let Some(local_name) = strip_named_remote_prefix(&remote_head, remote)
            && !local_name.is_empty()
            && local_name != branch
        {
            candidates.push(local_name.to_string());
        }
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

/// Runs the 3-stage pure-Git merge proof under `read_common_dir` without mutating any refs,
/// capturing the proved branch tip OID so the brief deletion critical section can re-verify against races.
pub(super) fn prove_branch_merged_for_deletion(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
) -> BranchMergeProofCheck {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return BranchMergeProofCheck::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }
    if !local_branch_exists(cli, git_common_dir, trimmed).unwrap_or(false) {
        return BranchMergeProofCheck::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }

    let Ok(entries) = list_porcelain_worktrees(cli, checkout_root) else {
        return BranchMergeProofCheck::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    };
    if entries
        .iter()
        .any(|entry| !entry.bare && !entry.prunable && entry.branch.as_deref() == Some(trimmed))
    {
        return BranchMergeProofCheck::Retained(WorktreeBranchRetentionReason::CheckedOutElsewhere);
    }

    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let branch_commit_spec = format!("refs/heads/{trimmed}^{{commit}}");
    let Some(head_oid) = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            branch_commit_spec.as_str(),
        ],
    ) else {
        return BranchMergeProofCheck::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    };

    let target_oids = resolve_candidate_target_oids(cli, checkout_root, git_common_dir, trimmed);
    if target_oids.is_empty() {
        return BranchMergeProofCheck::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    }

    let branch_ref = format!("refs/heads/{trimmed}");
    let proven_merged = target_oids.iter().any(|target_oid| {
        is_branch_merged_into_target(cli, git_common_dir, &branch_ref, target_oid)
    });
    if !proven_merged {
        return BranchMergeProofCheck::Retained(WorktreeBranchRetentionReason::UnmergedCommits);
    }

    BranchMergeProofCheck::ProvenMerged {
        branch: trimmed.to_string(),
        head_oid,
    }
}

/// Executes brief branch deletion under `worktree_admin -> read_common_dir -> lock_branch` after
/// re-verifying the branch is still unchecked-out everywhere and still points at `proved_head_oid`.
pub(super) fn delete_proven_merged_branch(
    cli: &GitCli,
    checkout_root: &Path,
    git_common_dir: &Path,
    branch: &str,
    proved_head_oid: &str,
) -> BranchMergeProofOutcome {
    let Ok(entries) = list_porcelain_worktrees(cli, checkout_root) else {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::TargetRefUnavailable,
        );
    };
    if entries
        .iter()
        .any(|entry| !entry.bare && !entry.prunable && entry.branch.as_deref() == Some(branch))
    {
        return BranchMergeProofOutcome::Retained(
            WorktreeBranchRetentionReason::CheckedOutElsewhere,
        );
    }

    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let branch_commit_spec = format!("refs/heads/{branch}^{{commit}}");
    let current_oid = read_trimmed_git_stdout(
        cli,
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            branch_commit_spec.as_str(),
        ],
    );
    if current_oid.as_deref() != Some(proved_head_oid) {
        return BranchMergeProofOutcome::Retained(WorktreeBranchRetentionReason::UnmergedCommits);
    }

    if cli
        .run(
            git_common_dir,
            &[git_dir_arg.as_str(), "branch", "-D", "--", branch],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded())
    {
        BranchMergeProofOutcome::Deleted(branch.to_string())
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
    let remotes = list_ordered_remotes(cli, git_common_dir, &git_dir_arg);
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

    for remote in &remotes {
        let remote_head_ref = format!("refs/remotes/{remote}/HEAD");
        if let Some(remote_head) = read_trimmed_git_stdout(
            cli,
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "symbolic-ref",
                "--short",
                "-q",
                remote_head_ref.as_str(),
            ],
        ) {
            let local_name = strip_named_remote_prefix(&remote_head, remote);
            if local_name != Some(branch) {
                candidates.push(format!("refs/remotes/{remote_head}"));
                if let Some(name) = local_name
                    && !name.is_empty()
                {
                    candidates.push(format!("refs/heads/{name}"));
                }
            }
        }
        for fallback in ["main", "master"] {
            if fallback != branch {
                candidates.push(format!("refs/remotes/{remote}/{fallback}"));
            }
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

/// Lists configured local remotes prioritized as `origin`, `upstream`, then remaining remotes in order.
fn list_ordered_remotes(cli: &GitCli, git_common_dir: &Path, git_dir_arg: &str) -> Vec<String> {
    let Ok(output) = cli.run(
        git_common_dir,
        &[git_dir_arg, "remote"],
        &[],
        64 * 1024,
        None,
    ) else {
        return Vec::new();
    };
    if !output.succeeded() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    for line in output.stdout_lossy().lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !raw.iter().any(|existing| existing == trimmed) {
            raw.push(trimmed.to_string());
        }
    }
    let mut ordered = Vec::with_capacity(raw.len());
    for preferred in ["origin", "upstream"] {
        if let Some(idx) = raw.iter().position(|remote| remote == preferred) {
            ordered.push(raw.remove(idx));
        }
    }
    ordered.extend(raw);
    ordered
}

/// Strips `<remote>/` from a short remote-tracking ref name when it belongs to `remote`.
fn strip_named_remote_prefix<'a>(short_ref: &'a str, remote: &str) -> Option<&'a str> {
    short_ref
        .strip_prefix(remote)
        .and_then(|rest| rest.strip_prefix('/'))
}

/// Normalizes a stored `pamu-merge-base` ref (`refs/heads/x`, `refs/remotes/<r>/x`, `<r>/x`) to a branch name.
fn normalize_merge_base_branch_name(raw: &str, remotes: &[String]) -> String {
    let trimmed = raw.trim();
    if let Some(local) = trimmed.strip_prefix("refs/heads/") {
        return local.trim().to_string();
    }
    if let Some(remote_tail) = trimmed.strip_prefix("refs/remotes/") {
        if let Some(branch) = strip_longest_remote_prefix(remote_tail, remotes) {
            return branch.trim().to_string();
        }
        if let Some((_, branch)) = remote_tail.split_once('/') {
            return branch.trim().to_string();
        }
    }
    if let Some(branch) = strip_longest_remote_prefix(trimmed, remotes) {
        return branch.trim().to_string();
    }
    trimmed.to_string()
}

/// Strips the longest matching `<remote>/` prefix from `value` using configured remote names.
fn strip_longest_remote_prefix<'a>(value: &'a str, remotes: &[String]) -> Option<&'a str> {
    let mut best_remote: Option<&str> = None;
    for remote in remotes {
        if strip_named_remote_prefix(value, remote).is_some()
            && best_remote.is_none_or(|existing| remote.len() > existing.len())
        {
            best_remote = Some(remote.as_str());
        }
    }
    best_remote.and_then(|remote| strip_named_remote_prefix(value, remote))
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
        &pamu_platform::paths::canonicalize_normalized(checkout_root)
            .unwrap_or_else(|_| checkout_root.to_path_buf())
            .to_string_lossy(),
    );
    entries.iter().any(|entry| {
        if entry.bare || entry.prunable || entry.branch.as_deref() != Some(target_branch) {
            return false;
        }
        let entry_key = crate::workspace::normalize_identity_key(
            &pamu_platform::paths::canonicalize_normalized(&entry.path)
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
