//! `ManagedWorktreeService::merge_back` orchestration enforcing strict global lock order:
//! acquires `read_common_dir -> branch -> git_dir(main)` during preflight and local merge
//! (never `write_common_dir`), drops ALL merge locks before entering optional post-merge worktree
//! cleanup (`worktree_admin`), refreshes `repo_cache`, and emits `GitChangedEvent`.

use std::sync::Arc;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, detect_operation_in_progress, read_head_orientation,
    },
    host_contracts::CommandFailureCode,
    workspace::normalize_identity_key,
    worktrees::{
        branch_merge_proof::resolve_requested_target_branch,
        removal::{RemovalTarget, WorktreeRemovalSafetyCheck},
        removal_gate::{RemovalLeaseGuard, RemovalOperationGuard},
        service::ManagedWorktreeService,
        types::{
            MergeBackManagedWorktreeRequest, MergeBackManagedWorktreeResult,
            MergeBackWorktreeStatus, WorktreeMergeStrategy, WorktreeRemovalBlocker,
        },
    },
};

use super::preflight::{
    MergeBackPreflight, abort_merge_best_effort, blocked_merge_result,
    evaluate_merge_back_preflight, format_merge_checkout_error, removing_blocked_merge_result,
    run_merge_strategy, simple_merge_result, validate_merge_target,
};

/// Holds either an exclusive removal lease (when `remove_after_merge` is enabled) or a
/// non-blocking operation guard preventing concurrent deletion while keeping the worktree usable.
enum MergeBackGateGuard {
    Lease { _guard: RemovalLeaseGuard },
    Operation { _guard: RemovalOperationGuard },
}

/// Output of Phase 1 (locked preflight + local merge) passed into lock-free Phase 2 cleanup.
struct LockedMergePhaseSuccess {
    target_branch: String,
    already_merged: bool,
    safety: WorktreeRemovalSafetyCheck,
    merged_oid: Result<Option<String>, String>,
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

        let (_gate_guard, blockers) = match self
            .acquire_merge_back_gate_and_blockers(&target, &source_branch, &request)
            .await
        {
            Ok(ready) => ready,
            Err(blocked) => return Ok(*blocked),
        };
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

        // Phase 1 holds `read_common_dir -> branch -> git_dir(main)` and DROPS ALL GUARDS before returning.
        let phase1 = match self
            .run_locked_merge_phase(&target, &source_branch, &request)
            .await?
        {
            Ok(data) => data,
            Err(rejected) => return Ok(*rejected),
        };
        let merged_commit_oid = match phase1.merged_oid {
            Ok(oid) => oid,
            Err(message) => {
                return Ok(simple_merge_result(
                    MergeBackWorktreeStatus::Failed,
                    &target.wt_str,
                    Some(source_branch),
                    Some(phase1.target_branch),
                    request.strategy,
                    Some(message),
                ));
            }
        };

        if !phase1.already_merged {
            self.notify_main_checkout_mutated(&target, Some(phase1.target_branch.clone()));
        }

        // Phase 2 runs strictly after `main_git_dir`, `branch`, and `read_common_dir` are dropped.
        let (removed_worktree, deleted_branch, branch_retention_reason) =
            if request.remove_after_merge && !phase1.safety.locked && !phase1.safety.has_submodules
            {
                let (deleted, retention) = self
                    .execute_staged_worktree_removal(
                        target.workspace_id,
                        &target.execution_root_key,
                        &target.source,
                        &phase1.safety.worktree_toplevel,
                        false,
                        false,
                        Some(&source_branch),
                    )
                    .await?;
                if phase1.already_merged && deleted.is_some() {
                    self.notify_main_checkout_mutated(&target, Some(phase1.target_branch.clone()));
                }
                (true, deleted, retention)
            } else {
                (false, None, None)
            };

        Ok(MergeBackManagedWorktreeResult {
            merged_commit_oid,
            removed_worktree,
            deleted_branch,
            branch_retention_reason,
            dirty: Some(phase1.safety.dirty),
            ..simple_merge_result(
                if phase1.already_merged {
                    MergeBackWorktreeStatus::AlreadyMerged
                } else {
                    MergeBackWorktreeStatus::Merged
                },
                &target.wt_str,
                Some(source_branch),
                Some(phase1.target_branch),
                request.strategy,
                None,
            )
        })
    }

    /// Executes Phase 1 (preflight + main-checkout merge) under
    /// `read_common_dir -> branch(source & target in lex order) -> git_dir(main)`,
    /// releasing every lock guard before returning so Phase 2 can safely acquire `worktree_admin`.
    async fn run_locked_merge_phase(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        request: &MergeBackManagedWorktreeRequest,
    ) -> Result<Result<LockedMergePhaseSuccess, Box<MergeBackManagedWorktreeResult>>, RuntimeError>
    {
        let common_read = self
            .read_common_dir(&target.source.git_common_dir_key)
            .await;
        let locked_target = self
            .resolve_target_branch_for_locking(target, source_branch, request.target_branch.clone())
            .await?;
        let branch_guards = self
            .lock_merge_branches(
                &target.source.git_common_dir_key,
                source_branch,
                locked_target.as_deref(),
            )
            .await;
        let main_git_dir_key = normalize_identity_key(&target.source.git_dir.to_string_lossy());
        let main_git_dir_guard = self.inner.git_locks.lock_git_dir(&main_git_dir_key).await;

        let preflight = self
            .run_merge_back_preflight(target, source_branch, request, locked_target)
            .await?;
        let outcome = match preflight {
            MergeBackPreflight::Ready {
                target_branch,
                already_merged,
                safety,
            } => {
                let merged_oid = if already_merged {
                    Ok(None)
                } else {
                    self.execute_local_merge(
                        target,
                        source_branch,
                        &target_branch,
                        request.strategy,
                    )
                    .await?
                    .map(Some)
                };
                Ok(LockedMergePhaseSuccess {
                    target_branch,
                    already_merged,
                    safety,
                    merged_oid,
                })
            }
            MergeBackPreflight::Rejected(result) => Err(result),
        };
        drop(main_git_dir_guard);
        drop(branch_guards);
        drop(common_read);
        Ok(outcome)
    }

    /// Resolves the target local branch under `read_common_dir` so both `source_branch` and
    /// `target_branch` can be locked in deterministic order before mutating `refs/heads/<target>`.
    async fn resolve_target_branch_for_locking(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        requested_target: Option<String>,
    ) -> Result<Option<String>, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = target.source.checkout_root.clone();
        let common_dir = target.source.git_common_dir.clone();
        let source_branch = source_branch.to_string();
        self.run_blocking("worktree resolve merge target branch failed", move || {
            Ok(resolve_requested_target_branch(
                &cli,
                &checkout_root,
                &common_dir,
                &source_branch,
                requested_target.as_deref(),
            ))
        })
        .await
    }

    /// Locks `source_branch` and optional `target_branch` in deterministic lexicographical order
    /// (case-folded on Windows/macOS matching `GitLockCoordinator::lock_branch`), deduplicating equal keys.
    async fn lock_merge_branches(
        &self,
        common_dir_key: &str,
        source_branch: &str,
        target_branch: Option<&str>,
    ) -> Vec<tokio::sync::OwnedMutexGuard<()>> {
        let normalize_key = |name: &str| {
            if cfg!(any(windows, target_os = "macos")) {
                name.to_lowercase()
            } else {
                name.to_string()
            }
        };
        let mut ordered: Vec<(&str, String)> = vec![(source_branch, normalize_key(source_branch))];
        if let Some(target) = target_branch {
            let key = normalize_key(target);
            if key != ordered[0].1 {
                ordered.push((target, key));
            }
        }
        ordered.sort_by(|left, right| left.1.cmp(&right.1));
        let mut guards = Vec::with_capacity(ordered.len());
        for (branch, _) in ordered {
            guards.push(self.lock_branch(common_dir_key, branch).await);
        }
        guards
    }

    /// Acquires the appropriate removal-gate guard and collects occupancy blockers.
    /// When `remove_after_merge == false`, skips the worktree deletion lease and worktree
    /// active-turn blocking while still protecting the main workspace checkout (`workspace_path`).
    async fn acquire_merge_back_gate_and_blockers(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        request: &MergeBackManagedWorktreeRequest,
    ) -> Result<
        (MergeBackGateGuard, Vec<WorktreeRemovalBlocker>),
        Box<MergeBackManagedWorktreeResult>,
    > {
        let canonical_ws = pamu_platform::paths::canonicalize_normalized(&target.workspace_path)
            .unwrap_or_else(|_| target.workspace_path.clone());
        let main_exec_key = normalize_identity_key(&canonical_ws.to_string_lossy());

        if request.remove_after_merge {
            let Some(lease) = self.inner.removal_gate.try_acquire(&target.canonical_wt) else {
                return Err(Box::new(removing_blocked_merge_result(
                    target,
                    source_branch,
                    request,
                )));
            };
            self.inner.removal_gate.settle(&target.canonical_wt).await;
            let mut blockers = self
                .collect_blockers(&target.canonical_wt, &target.execution_root_key, None)
                .await;
            blockers.extend(
                self.collect_blockers(&canonical_ws, &main_exec_key, None)
                    .await,
            );
            Ok((MergeBackGateGuard::Lease { _guard: lease }, blockers))
        } else {
            let op_guard = match self
                .inner
                .removal_gate
                .enter_operation(&target.canonical_wt)
            {
                Ok(guard) => guard,
                Err(RuntimeError::Worktree(WorktreeError::Removing)) | Err(_) => {
                    return Err(Box::new(removing_blocked_merge_result(
                        target,
                        source_branch,
                        request,
                    )));
                }
            };
            let blockers = self
                .collect_blockers(&canonical_ws, &main_exec_key, None)
                .await;
            Ok((MergeBackGateGuard::Operation { _guard: op_guard }, blockers))
        }
    }

    /// Invalidates `repo_cache` for both checkout root and workspace path and emits `GitChangedEvent`.
    fn notify_main_checkout_mutated(&self, target: &RemovalTarget, current_branch: Option<String>) {
        self.inner
            .cli
            .invalidate_repo_cache(&target.source.checkout_root);
        self.inner.cli.invalidate_repo_cache(&target.workspace_path);
        self.inner.watcher_control.notify_main_checkout_git_changed(
            target.workspace_id,
            &target.workspace_path,
            &target.source.checkout_root,
            current_branch,
            false,
        );
    }

    /// Runs read-only preflight checks on the worktree, main checkout, target branch, and isolated merge-tree.
    async fn run_merge_back_preflight(
        &self,
        target: &RemovalTarget,
        source_branch: &str,
        request: &MergeBackManagedWorktreeRequest,
        locked_target: Option<String>,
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
                locked_target,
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
        let ws_path = target.workspace_path.clone();
        let git_dir = target.source.git_dir.clone();
        let source_branch = source_branch.to_string();
        let target_branch = target_branch.to_string();

        self.run_blocking("worktree local merge execution failed", move || {
            let (current_branch, detached) = read_head_orientation(&git_dir);
            if detached || current_branch.as_deref() != Some(target_branch.as_str()) {
                let switch_out = cli.run(
                    &checkout_root,
                    &[
                        "switch",
                        "--no-guess",
                        "--no-overwrite-ignore",
                        target_branch.as_str(),
                    ],
                    &[],
                    DEFAULT_GIT_METADATA_MAX_BYTES,
                    None,
                )?;
                if !switch_out.succeeded() {
                    return Ok(Err(format_merge_checkout_error(
                        &cli,
                        &checkout_root,
                        &target_branch,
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
                if detect_operation_in_progress(&git_dir).is_some()
                    || strategy == WorktreeMergeStrategy::Squash
                {
                    abort_merge_best_effort(&cli, &checkout_root);
                }
                return Ok(Err(err_msg));
            }

            cli.invalidate_repo_cache(&checkout_root);
            cli.invalidate_repo_cache(&ws_path);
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
}
