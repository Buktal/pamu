//! Safe bulk cleanup workflow on `ManagedWorktreeService`.
//! Removes clean merged worktrees, clean unlinked (orphan) worktrees, and unlocked missing/prunable
//! records in one pass while acquiring `WorktreeRemovalGate` leases and executing lock-free staged
//! trash removal + brief `worktree_admin` metadata cleanup, never force-removing dirty, locked,
//! submodule-containing, or busy worktrees.

use std::{path::PathBuf, sync::Arc};

use crate::{RuntimeError, workspace::normalize_identity_key};

use super::{
    git_ops::SourceRepo,
    removal::inspect_linked_worktree_for_removal,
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
        let canonical_wt =
            pamu_platform::paths::canonicalize_normalized(&wt_path).unwrap_or(wt_path);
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
        let branch_if_delete = delete_merged_branches
            .then_some(worktree.branch.as_deref())
            .flatten();
        match self
            .execute_missing_worktree_cleanup(
                worktree.workspace_id,
                exec_key,
                source,
                canonical_wt,
                false,
                false,
                branch_if_delete,
            )
            .await
        {
            Ok((deleted_branch, _)) => BulkItemOutcome::Pruned { deleted_branch },
            Err(err) => BulkItemOutcome::Skipped(BulkCleanupSkippedItem {
                path: worktree.path.clone(),
                branch: worktree.branch.clone(),
                reason: BulkCleanupSkipReason::Failed,
                error_message: Some(err.summary().to_string()),
            }),
        }
    }

    /// Re-verifies safety under brief `read_common_dir` and safely removes one clean on-disk worktree
    /// through lock-free trash staging and brief `worktree_admin` metadata cleanup.
    async fn remove_on_disk_bulk_candidate(
        &self,
        workspace_path: &std::path::Path,
        source: &SourceRepo,
        worktree: &ManagedWorktreeInfo,
        canonical_wt: &std::path::Path,
        exec_key: &str,
        delete_merged_branches: bool,
    ) -> BulkItemOutcome {
        let safety_res = {
            let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
            self.run_blocking("bulk cleanup safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.to_path_buf();
                let wt_clone = canonical_wt.to_path_buf();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await
        };
        let safety = match safety_res {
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

        let branch_if_delete = delete_merged_branches
            .then_some(worktree.branch.as_deref())
            .flatten();
        match self
            .execute_staged_worktree_removal(
                worktree.workspace_id,
                exec_key,
                source,
                &safety.worktree_toplevel,
                false,
                false,
                branch_if_delete,
            )
            .await
        {
            Ok((deleted_branch, _)) => BulkItemOutcome::Removed { deleted_branch },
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
