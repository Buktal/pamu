//! Local worktree merge-back workflow on `ManagedWorktreeService`.
//! Validates main checkout cleanliness, active worktree removal blockers, and isolated
//! `git merge-tree --write-tree` conflict preflight before mutating the main checkout, then executes
//! fast-forward, merge commit, or squash merge with optional post-merge worktree and branch cleanup.

use std::{path::Path, sync::Arc};

use crate::{
    RuntimeError,
    git::cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, detect_operation_in_progress, read_head_orientation,
    },
    host_contracts::CommandFailureCode,
    workspace::normalize_identity_key,
};

use super::{
    branch_merge_proof::{
        BranchMergeProofOutcome, is_ancestor, is_target_checked_out_in_other_worktree,
        resolve_requested_target_branch, try_delete_merged_branch,
    },
    git_ops::probe_dirty_status,
    removal::{
        RemovalTarget, WorktreeRemovalSafetyCheck, execute_safe_worktree_removal,
        inspect_linked_worktree_for_removal,
    },
    service::ManagedWorktreeService,
    types::{
        MergeBackManagedWorktreeRequest, MergeBackManagedWorktreeResult, MergeBackWorktreeStatus,
        WorktreeDirtySummary, WorktreeMergeStrategy, WorktreeRemovalBlocker,
        WorktreeRemovalBlockerKind,
    },
};

/// Preflight validation outcome before mutating the main workspace checkout.
enum MergeBackPreflight {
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

impl ManagedWorktreeService {
    /// Merges a clean managed worktree branch back into its target local branch with preflight
    /// validation and optional post-merge worktree removal and merged branch deletion.
    pub async fn merge_back(
        &self,
        request: MergeBackManagedWorktreeRequest,
    ) -> Result<MergeBackManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let target = self
            .resolve_managed_target_by_path(request.workspace_id, &request.worktree_path)
            .await?;

        let source_branch = match validate_merge_target(&target, &request) {
            Ok(branch) => branch,
            Err(rejected) => return Ok(*rejected),
        };

        let Some(_lease_guard) = self.inner.removal_gate.try_acquire(&target.canonical_wt) else {
            return Ok(blocked_merge_result(
                &target.wt_str,
                Some(source_branch),
                request.target_branch,
                request.strategy,
                CommandFailureCode::WorktreeRemoving,
                vec![WorktreeRemovalBlocker {
                    kind: WorktreeRemovalBlockerKind::Removing,
                    count: 1,
                    labels: Vec::new(),
                }],
            ));
        };
        self.inner.removal_gate.settle(&target.canonical_wt).await;

        let mut blockers = self
            .collect_blockers(&target.canonical_wt, &target.execution_root_key, None)
            .await;
        let main_exec_key = normalize_identity_key(&target.source.checkout_root.to_string_lossy());
        blockers.extend(
            self.collect_blockers(&target.source.checkout_root, &main_exec_key, None)
                .await,
        );
        if !blockers.is_empty() {
            return Ok(blocked_merge_result(
                &target.wt_str,
                Some(source_branch),
                request.target_branch,
                request.strategy,
                CommandFailureCode::WorktreeBusy,
                blockers,
            ));
        }

        let _common_guard = self
            .write_common_dir(&target.source.git_common_dir_key)
            .await;
        let main_git_dir_key = normalize_identity_key(&target.source.git_dir.to_string_lossy());
        let _main_git_dir_guard = self.inner.git_locks.lock_git_dir(&main_git_dir_key).await;

        let preflight = self
            .run_merge_back_preflight(&target, &source_branch, &request)
            .await?;
        match preflight {
            MergeBackPreflight::Ready {
                target_branch,
                already_merged,
                safety,
            } => {
                self.finalize_merge_back(
                    &target,
                    source_branch,
                    target_branch,
                    already_merged,
                    safety,
                    request.strategy,
                    request.remove_after_merge,
                )
                .await
            }
            MergeBackPreflight::Rejected(result) => Ok(*result),
        }
    }

    /// Executes the validated merge (unless already merged) and optional post-merge cleanup.
    #[expect(
        clippy::too_many_arguments,
        reason = "coordinates preflight outputs with merge execution and optional cleanup"
    )]
    async fn finalize_merge_back(
        &self,
        target: &RemovalTarget,
        source_branch: String,
        target_branch: String,
        already_merged: bool,
        safety: WorktreeRemovalSafetyCheck,
        strategy: WorktreeMergeStrategy,
        remove_after_merge: bool,
    ) -> Result<MergeBackManagedWorktreeResult, RuntimeError> {
        let merged_commit_oid = if already_merged {
            None
        } else {
            match self
                .execute_local_merge(target, &source_branch, &target_branch, strategy)
                .await?
            {
                Ok(oid) => Some(oid),
                Err(message) => {
                    return Ok(simple_merge_result(
                        MergeBackWorktreeStatus::Failed,
                        &target.wt_str,
                        Some(source_branch),
                        Some(target_branch),
                        strategy,
                        Some(message),
                    ));
                }
            }
        };

        let (removed_worktree, deleted_branch, branch_retention_reason) =
            if remove_after_merge && !safety.locked && !safety.has_submodules {
                self.cleanup_merged_worktree(target, &safety, &source_branch)
                    .await?
            } else {
                (false, None, None)
            };

        Ok(MergeBackManagedWorktreeResult {
            merged_commit_oid,
            removed_worktree,
            deleted_branch,
            branch_retention_reason,
            dirty: Some(safety.dirty),
            ..simple_merge_result(
                if already_merged {
                    MergeBackWorktreeStatus::AlreadyMerged
                } else {
                    MergeBackWorktreeStatus::Merged
                },
                &target.wt_str,
                Some(source_branch),
                Some(target_branch),
                strategy,
                None,
            )
        })
    }

    /// Runs read-only preflight checks on the worktree, main checkout, target branch, and isolated merge-tree.
    async fn run_merge_back_preflight(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        request: &MergeBackManagedWorktreeRequest,
    ) -> Result<MergeBackPreflight, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let ws_path = target.workspace_path.clone();
        let wt_path = target.canonical_wt.clone();
        let wt_str = target.wt_str.clone();
        let checkout_root = target.source.checkout_root.clone();
        let git_dir = target.source.git_dir.clone();
        let common_dir = target.source.git_common_dir.clone();
        let source_branch = source_branch.to_string();
        let requested_target = request.target_branch.clone();
        let strategy = request.strategy;

        self.run_blocking("worktree merge-back preflight failed", move || {
            evaluate_merge_back_preflight(
                &cli,
                &ws_path,
                &wt_path,
                &wt_str,
                &checkout_root,
                &git_dir,
                &common_dir,
                source_branch,
                requested_target,
                strategy,
            )
        })
        .await
    }

    /// Executes the validated local merge in the main workspace checkout using `strategy`.
    async fn execute_local_merge(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        target_branch: &str,
        strategy: WorktreeMergeStrategy,
    ) -> Result<Result<String, String>, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = target.source.checkout_root.clone();
        let git_dir = target.source.git_dir.clone();
        let source_branch = source_branch.to_string();
        let target_branch = target_branch.to_string();

        self.run_blocking("worktree local merge execution failed", move || {
            let (current_branch, detached) = read_head_orientation(&git_dir);
            if detached || current_branch.as_deref() != Some(target_branch.as_str()) {
                let switch_out = cli.run(
                    &checkout_root,
                    &["switch", "--no-guess", target_branch.as_str()],
                    &[],
                    DEFAULT_GIT_METADATA_MAX_BYTES,
                    None,
                )?;
                if !switch_out.succeeded() {
                    return Ok(Err(stderr_or_fallback(
                        &switch_out.stderr,
                        "Failed to switch main checkout to target branch.",
                    )));
                }
            }

            let merge_res = run_merge_strategy(
                &cli,
                &checkout_root,
                &source_branch,
                &target_branch,
                strategy,
            )?;
            if let Err(err_msg) = merge_res {
                abort_merge_best_effort(&cli, &checkout_root);
                return Ok(Err(err_msg));
            }

            let head_out = cli.run(
                &checkout_root,
                &["rev-parse", "HEAD"],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )?;
            let oid = head_out.stdout_lossy().trim().to_string();
            Ok(Ok(oid))
        })
        .await
    }

    /// Closes worktree handles, deletes the clean worktree directory, and deletes its proven-merged branch.
    async fn cleanup_merged_worktree(
        &self,
        target: &RemovalTarget,
        safety: &WorktreeRemovalSafetyCheck,
        source_branch: &str,
    ) -> Result<
        (
            bool,
            Option<String>,
            Option<super::types::WorktreeBranchRetentionReason>,
        ),
        RuntimeError,
    > {
        self.teardown_execution_root_handles(target.workspace_id, &target.execution_root_key)
            .await;

        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = target.source.checkout_root.clone();
        let wt_toplevel = safety.worktree_toplevel.clone();
        let common_dir = safety.git_common_dir.clone();
        let branch = source_branch.to_string();
        self.run_blocking("worktree post-merge cleanup failed", move || {
            execute_safe_worktree_removal(&cli, &wt_toplevel, &common_dir, false, false)?;
            let (deleted_branch, retention) =
                match try_delete_merged_branch(&cli, &checkout_root, &common_dir, &branch) {
                    BranchMergeProofOutcome::Deleted(name) => (Some(name), None),
                    BranchMergeProofOutcome::Retained(reason) => (None, Some(reason)),
                };
            Ok((true, deleted_branch, retention))
        })
        .await
    }
}

/// Validates that the target worktree is non-detached and present on disk.
fn validate_merge_target(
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
fn evaluate_merge_back_preflight(
    cli: &GitCli,
    ws_path: &Path,
    wt_path: &Path,
    wt_str: &str,
    checkout_root: &Path,
    git_dir: &Path,
    common_dir: &Path,
    source_branch: String,
    requested_target: Option<String>,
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

    let Some(target_branch) = resolve_requested_target_branch(
        cli,
        checkout_root,
        common_dir,
        &source_branch,
        requested_target.as_deref(),
    ) else {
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
        common_dir,
        wt_str,
        source_branch,
        target_branch,
        strategy,
        safety,
    ))
}

/// Checks ancestor status, fast-forward eligibility, and isolated `git merge-tree` conflicts.
fn check_merge_applicability(
    cli: &GitCli,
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
        IsolatedMergeTreeCheck::Clean => MergeBackPreflight::Ready {
            target_branch,
            already_merged: false,
            safety,
        },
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

    IsolatedMergeTreeCheck::Failed(stderr_or_fallback(
        &out.stderr,
        "git merge-tree preflight failed.",
    ))
}

/// Parses NUL-delimited conflicted file paths from `git merge-tree --write-tree --name-only -z` stdout.
pub(super) fn parse_merge_tree_conflict_files(stdout: &[u8]) -> Vec<String> {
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
fn run_merge_strategy(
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
        return Ok(Err(stderr_or_fallback(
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
fn abort_merge_best_effort(cli: &GitCli, checkout_root: &Path) {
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
fn simple_merge_result(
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
fn blocked_merge_result(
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
