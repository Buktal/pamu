//! Safe bulk cleanup workflow on `ManagedWorktreeService`.
//! Removes clean merged worktrees, clean unlinked (orphan) worktrees, and unlocked missing/prunable
//! records in one pass while acquiring `WorktreeRemovalGate` leases and the `git_common_dir` write
//! lock for every touched entry, never force-removing dirty, locked, submodule-containing, or busy worktrees.

use std::{fs, path::PathBuf, sync::Arc};

use crate::{RuntimeError, workspace::normalize_identity_key};

use super::{
    branch_merge_proof::{BranchMergeProofOutcome, try_delete_merged_branch},
    git_ops::{SourceRepo, prune_worktrees},
    removal::{execute_safe_worktree_removal, inspect_linked_worktree_for_removal},
    service::ManagedWorktreeService,
    types::{
        BulkCleanupManagedWorktreesRequest, BulkCleanupManagedWorktreesResult,
        BulkCleanupSkipReason, BulkCleanupSkippedItem, ManagedWorktreeHealth, ManagedWorktreeInfo,
    },
};

/// Outcome of attempting to clean up one eligible candidate entry.
enum BulkItemOutcome {
    Removed { deleted_branch: Option<String> },
    Pruned { deleted_branch: Option<String> },
    Skipped(BulkCleanupSkippedItem),
}

impl ManagedWorktreeService {
    /// Cleans up all eligible clean merged, clean unlinked, and unlocked missing/prunable worktrees
    /// for `request.workspace_id`, safely skipping dirty, locked, submodule-containing, or busy entries.
    pub async fn bulk_cleanup(
        &self,
        request: BulkCleanupManagedWorktreesRequest,
    ) -> Result<BulkCleanupManagedWorktreesResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let list = self.list(request.workspace_id).await?;
        if !list.is_git_repo || list.worktrees.is_empty() {
            return Ok(BulkCleanupManagedWorktreesResult {
                workspace_id: request.workspace_id,
                removed_paths: Vec::new(),
                pruned_paths: Vec::new(),
                deleted_branches: Vec::new(),
                skipped: Vec::new(),
            });
        }
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let mut removed_paths = Vec::new();
        let mut pruned_paths = Vec::new();
        let mut deleted_branches = Vec::new();
        let mut skipped = Vec::new();

        for worktree in list.worktrees {
            if !is_bulk_cleanup_candidate(&worktree) {
                continue;
            }
            let outcome = self
                .cleanup_single_bulk_candidate(
                    &workspace_path,
                    &source,
                    &worktree,
                    request.delete_merged_branches,
                )
                .await;
            match outcome {
                BulkItemOutcome::Removed { deleted_branch } => {
                    removed_paths.push(worktree.path);
                    if let Some(branch) = deleted_branch {
                        deleted_branches.push(branch);
                    }
                }
                BulkItemOutcome::Pruned { deleted_branch } => {
                    pruned_paths.push(worktree.path);
                    if let Some(branch) = deleted_branch {
                        deleted_branches.push(branch);
                    }
                }
                BulkItemOutcome::Skipped(item) => skipped.push(item),
            }
        }

        Ok(BulkCleanupManagedWorktreesResult {
            workspace_id: request.workspace_id,
            removed_paths,
            pruned_paths,
            deleted_branches,
            skipped,
        })
    }

    /// Evaluates safety guards, acquires the removal lease and `git_common_dir` write lock,
    /// and removes or prunes one candidate worktree without ever force-deleting protected state.
    async fn cleanup_single_bulk_candidate(
        &self,
        workspace_path: &std::path::Path,
        source: &SourceRepo,
        worktree: &ManagedWorktreeInfo,
        delete_merged_branches: bool,
    ) -> BulkItemOutcome {
        if worktree.locked {
            return BulkItemOutcome::Skipped(skipped_item(worktree, BulkCleanupSkipReason::Locked));
        }
        let is_missing = worktree.health == ManagedWorktreeHealth::Missing || worktree.prunable;
        if !is_missing {
            if worktree.has_submodules {
                return BulkItemOutcome::Skipped(skipped_item(
                    worktree,
                    BulkCleanupSkipReason::HasSubmodules,
                ));
            }
            if worktree.dirty.as_ref().is_none_or(|dirty| dirty.is_dirty) {
                return BulkItemOutcome::Skipped(skipped_item(
                    worktree,
                    BulkCleanupSkipReason::Dirty,
                ));
            }
        }

        let wt_path = PathBuf::from(&worktree.path);
        let canonical_wt = dunce::canonicalize(&wt_path).unwrap_or(wt_path);
        let Some(_lease_guard) = self.inner.removal_gate.try_acquire(&canonical_wt) else {
            return BulkItemOutcome::Skipped(skipped_item(
                worktree,
                BulkCleanupSkipReason::Removing,
            ));
        };
        self.inner.removal_gate.settle(&canonical_wt).await;

        let exec_key = normalize_identity_key(&worktree.execution_path);
        let blockers = self.collect_blockers(&canonical_wt, &exec_key, None).await;
        if !blockers.is_empty() {
            return BulkItemOutcome::Skipped(skipped_item(worktree, BulkCleanupSkipReason::Busy));
        }

        let _common_guard = self.write_common_dir(&source.git_common_dir_key).await;

        if is_missing || !canonical_wt.exists() {
            return self
                .prune_missing_bulk_candidate(
                    source,
                    worktree,
                    &canonical_wt,
                    &exec_key,
                    delete_merged_branches,
                )
                .await;
        }

        self.remove_on_disk_bulk_candidate(
            workspace_path,
            source,
            worktree,
            &canonical_wt,
            &exec_key,
            delete_merged_branches,
        )
        .await
    }

    /// Prunes one unlocked missing/prunable worktree candidate and optionally deletes its merged branch.
    async fn prune_missing_bulk_candidate(
        &self,
        source: &SourceRepo,
        worktree: &ManagedWorktreeInfo,
        canonical_wt: &std::path::Path,
        exec_key: &str,
        delete_merged_branches: bool,
    ) -> BulkItemOutcome {
        self.inner
            .terminals
            .close_for_execution_root(worktree.workspace_id, exec_key)
            .await;

        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = source.checkout_root.clone();
        let common_dir = source.git_common_dir.clone();
        let wt_clone = canonical_wt.to_path_buf();
        let branch_candidate = worktree.branch.clone();
        match self
            .run_blocking("bulk cleanup prune missing failed", move || {
                prune_worktrees(&cli, &common_dir)?;
                if let Some(bucket_dir) = wt_clone.parent() {
                    let _ = fs::remove_dir(bucket_dir);
                }
                let deleted = maybe_delete_merged_branch(
                    &cli,
                    &checkout_root,
                    &common_dir,
                    branch_candidate.as_deref(),
                    delete_merged_branches,
                );
                Ok(deleted)
            })
            .await
        {
            Ok(deleted_branch) => BulkItemOutcome::Pruned { deleted_branch },
            Err(err) => BulkItemOutcome::Skipped(BulkCleanupSkippedItem {
                path: worktree.path.clone(),
                branch: worktree.branch.clone(),
                reason: BulkCleanupSkipReason::Failed,
                error_message: Some(err.summary().to_string()),
            }),
        }
    }

    /// Re-verifies safety under the write lock, tears down handles, and safely removes one clean on-disk worktree.
    async fn remove_on_disk_bulk_candidate(
        &self,
        workspace_path: &std::path::Path,
        source: &SourceRepo,
        worktree: &ManagedWorktreeInfo,
        canonical_wt: &std::path::Path,
        exec_key: &str,
        delete_merged_branches: bool,
    ) -> BulkItemOutcome {
        let safety = match self
            .run_blocking("bulk cleanup safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.to_path_buf();
                let wt_clone = canonical_wt.to_path_buf();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await
        {
            Ok(safety) => safety,
            Err(err) => {
                return BulkItemOutcome::Skipped(BulkCleanupSkippedItem {
                    path: worktree.path.clone(),
                    branch: worktree.branch.clone(),
                    reason: BulkCleanupSkipReason::Failed,
                    error_message: Some(err.summary().to_string()),
                });
            }
        };

        if safety.locked {
            return BulkItemOutcome::Skipped(skipped_item(worktree, BulkCleanupSkipReason::Locked));
        }
        if safety.has_submodules {
            return BulkItemOutcome::Skipped(skipped_item(
                worktree,
                BulkCleanupSkipReason::HasSubmodules,
            ));
        }
        if safety.dirty.is_dirty {
            return BulkItemOutcome::Skipped(skipped_item(worktree, BulkCleanupSkipReason::Dirty));
        }

        self.inner
            .terminals
            .close_for_execution_root(worktree.workspace_id, exec_key)
            .await;
        self.inner
            .runtime
            .teardown_idle_connections_for_execution_root(exec_key)
            .await;
        self.inner
            .watcher_control
            .stop_watchers_for_execution_root(exec_key)
            .await;

        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = source.checkout_root.clone();
        let wt_toplevel = safety.worktree_toplevel.clone();
        let common_dir = safety.git_common_dir.clone();
        let branch_candidate = worktree.branch.clone();
        match self
            .run_blocking("bulk cleanup safe removal failed", move || {
                execute_safe_worktree_removal(&cli, &wt_toplevel, &common_dir, false, false)?;
                let deleted = maybe_delete_merged_branch(
                    &cli,
                    &checkout_root,
                    &common_dir,
                    branch_candidate.as_deref(),
                    delete_merged_branches,
                );
                Ok(deleted)
            })
            .await
        {
            Ok(deleted_branch) => BulkItemOutcome::Removed { deleted_branch },
            Err(err) => BulkItemOutcome::Skipped(BulkCleanupSkippedItem {
                path: worktree.path.clone(),
                branch: worktree.branch.clone(),
                reason: BulkCleanupSkipReason::Failed,
                error_message: Some(err.summary().to_string()),
            }),
        }
    }
}

/// Returns whether a worktree belongs to the merged, unlinked, or missing/prunable cleanup scope.
fn is_bulk_cleanup_candidate(worktree: &ManagedWorktreeInfo) -> bool {
    if worktree.health == ManagedWorktreeHealth::Creating
        || worktree.health == ManagedWorktreeHealth::CrashLeftover
    {
        return false;
    }
    worktree.merged_into_target
        || worktree.health == ManagedWorktreeHealth::Orphan
        || worktree.health == ManagedWorktreeHealth::Missing
        || worktree.prunable
}

/// Optionally proves and deletes `branch` after worktree removal when `delete_merged_branches` is enabled.
fn maybe_delete_merged_branch(
    cli: &crate::git::cli::GitCli,
    checkout_root: &std::path::Path,
    common_dir: &std::path::Path,
    branch: Option<&str>,
    delete_merged_branches: bool,
) -> Option<String> {
    if !delete_merged_branches {
        return None;
    }
    let branch_name = branch?;
    match try_delete_merged_branch(cli, checkout_root, common_dir, branch_name) {
        BranchMergeProofOutcome::Deleted(name) => Some(name),
        BranchMergeProofOutcome::Retained(_) => None,
    }
}

/// Builds a `BulkCleanupSkippedItem` with no error message.
fn skipped_item(
    worktree: &ManagedWorktreeInfo,
    reason: BulkCleanupSkipReason,
) -> BulkCleanupSkippedItem {
    BulkCleanupSkippedItem {
        path: worktree.path.clone(),
        branch: worktree.branch.clone(),
        reason,
        error_message: None,
    }
}
