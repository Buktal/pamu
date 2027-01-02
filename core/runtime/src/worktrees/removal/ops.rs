//! `ManagedWorktreeService` removal, staged trash cleanup, ephemeral reclamation,
//! stale-trash sweeping, and `prune` orchestration enforcing strict global lock order
//! `worktree_admin -> common_dir -> branch -> git_dir`.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_platform::fs_atomic::rename_with_retry;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    host_contracts::CommandFailureCode,
    workspace::{extract_managed_worktree_parts, normalize_identity_key},
    worktrees::{
        branch_merge_proof::{
            BranchMergeProofCheck, BranchMergeProofOutcome, delete_proven_merged_branch,
            prove_branch_merged_for_deletion,
        },
        git_ops::{
            PorcelainWorktree, SourceRepo, list_porcelain_worktrees, prune_worktrees,
            unlock_worktree_best_effort,
        },
        service::ManagedWorktreeService,
        types::{
            PAMU_CREATE_LOCK_REASON_PREFIX, PruneManagedWorktreesResult,
            RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus,
            WorktreeBranchRetentionReason, WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
        },
    },
};

use super::fs_cleanup::{
    StagedWorktreeDeletion, inspect_linked_worktree_for_removal,
    is_ephemeral_worktree_untouched_blocking, spawn_background_trash_cleanup,
    stage_worktree_for_deletion, sweep_stale_worktree_trash_dirs_blocking,
};

/// Resolved target metadata validated at the entry of worktree removal or merge-back.
pub(crate) struct RemovalTarget {
    pub(crate) workspace_id: Uuid,
    pub(crate) workspace_path: PathBuf,
    pub(crate) source: SourceRepo,
    pub(crate) porcelain: PorcelainWorktree,
    pub(crate) canonical_wt: PathBuf,
    pub(crate) wt_str: String,
    pub(crate) execution_root_key: String,
}

impl ManagedWorktreeService {
    /// Removes a managed worktree through the synchronous removal gate, enforcing blockers
    /// (creating, turns, interactions), dirty/locked/submodule confirmation, lock-free handle
    /// teardown and same-volume trash staging, brief `worktree_admin` metadata cleanup, and
    /// completely lock-free background recursive deletion.
    pub async fn remove(
        &self,
        request: RemoveManagedWorktreeRequest,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let target = match self.resolve_removal_target(&request).await {
            Ok(target) => target,
            Err(RuntimeError::Worktree(WorktreeError::NotManaged)) => {
                if let Some(blocked) = self.blocked_in_flight_creation_result(&request) {
                    return Ok(blocked);
                }
                return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
            }
            Err(err) => return Err(err),
        };

        // Synchronously acquire the removal lease BEFORE awaiting anything else.
        let Some(_lease_guard) = self.inner.removal_gate.try_acquire(&target.canonical_wt) else {
            return Ok(blocked_removal_result(
                &target,
                CommandFailureCode::WorktreeRemoving,
                vec![WorktreeRemovalBlocker {
                    kind: WorktreeRemovalBlockerKind::Removing,
                    count: 1,
                    labels: Vec::new(),
                }],
            ));
        };

        // Wait for any turn/thread/terminal startup overlapping this worktree to finish registering.
        self.inner.removal_gate.settle(&target.canonical_wt).await;

        let blockers = self
            .collect_blockers(&target.canonical_wt, &target.execution_root_key, None)
            .await;
        if !blockers.is_empty() {
            return Ok(blocked_removal_result(
                &target,
                CommandFailureCode::WorktreeBusy,
                blockers,
            ));
        }

        if !target.canonical_wt.exists() || target.porcelain.prunable {
            return self
                .remove_missing_or_prunable_target(
                    &target,
                    request.force,
                    request.delete_merged_branch,
                )
                .await;
        }
        self.remove_existing_target(&target, request.force, request.delete_merged_branch)
            .await
    }

    /// Asynchronously sweeps leftover `.pamu-trash-*` directories across all configured managed
    /// worktree roots (invoked on startup and completely lock-free).
    pub async fn sweep_stale_trash_dirs(&self) -> usize {
        let roots = self.inner.runtime.managed_worktree_roots();
        tokio::task::spawn_blocking(move || sweep_stale_worktree_trash_dirs_blocking(&roots))
            .await
            .unwrap_or(0)
    }

    /// Runs the 5-stage lock-safe removal for an existing on-disk worktree:
    /// (a) lock-free handle teardown -> (b) lock-free same-volume trash rename (with fallback) ->
    /// (c) `read_common_dir` merge proof -> (d) brief `worktree_admin -> read_common_dir -> branch`
    /// unlock + prune + OID-verified branch delete -> (e) lock-free background trash delete.
    #[expect(
        clippy::too_many_arguments,
        reason = "coordinates execution-root handle teardown, lock tiers, and optional branch cleanup"
    )]
    pub(crate) async fn execute_staged_worktree_removal(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
        source: &SourceRepo,
        worktree_toplevel: &Path,
        locked: bool,
        force: bool,
        branch_to_delete_if_merged: Option<&str>,
    ) -> Result<(Option<String>, Option<WorktreeBranchRetentionReason>), RuntimeError> {
        let canonical_wt = pamu_platform::paths::canonicalize_normalized(worktree_toplevel)
            .unwrap_or_else(|_| worktree_toplevel.to_path_buf());

        // (a) Lock-free teardown of terminals, idle providers, and watchers.
        self.teardown_execution_root_handles(workspace_id, execution_root_key)
            .await;

        // (b) Lock-free same-volume atomic rename `<wt>` -> `<bucket>/.pamu-trash-<uuid>`
        // with Windows transient-lock retries (falling back to lock-free `.git`-last removal).
        let cli_stage = Arc::clone(&self.inner.cli);
        let wt_stage = canonical_wt.clone();
        let staged = self
            .run_blocking("worktree stage deletion failed", move || {
                let staged = stage_worktree_for_deletion(&wt_stage)?;
                cli_stage.invalidate_repo_cache(&wt_stage);
                Ok(staged)
            })
            .await?;

        // (c) Shared `read_common_dir` merge proof (without holding `worktree_admin`).
        let proof = self
            .prove_branch_if_requested(source, branch_to_delete_if_merged)
            .await?;

        // (d) Brief `worktree_admin -> read_common_dir -> branch` metadata unlock + prune + branch -D.
        let metadata_res = self
            .prune_and_delete_proven_branch(source, &canonical_wt, locked, force, proof)
            .await;

        // (e) Completely lock-free background recursive delete of `.pamu-trash-*` (or bucket rmdir).
        match metadata_res {
            Ok(outcome) => {
                match staged {
                    StagedWorktreeDeletion::Trashed(trash_path) => {
                        spawn_background_trash_cleanup(trash_path);
                    }
                    StagedWorktreeDeletion::RemovedDirectly => {
                        remove_empty_parent_bucket_async(&canonical_wt).await;
                    }
                }
                Ok(outcome)
            }
            Err(err) => {
                if let StagedWorktreeDeletion::Trashed(trash_path) = staged {
                    let restore_target = canonical_wt.clone();
                    let rollback = tokio::task::spawn_blocking(move || {
                        rename_with_retry(&trash_path, &restore_target).map_err(|_| trash_path)
                    })
                    .await;
                    if let Ok(Err(trash_path)) = rollback {
                        spawn_background_trash_cleanup(trash_path);
                    }
                }
                Err(err)
            }
        }
    }

    /// Runs lock-safe cleanup for a missing/prunable worktree: lock-free terminal close,
    /// `read_common_dir` merge proof, brief `worktree_admin -> read_common_dir -> branch`
    /// unlock + prune + branch delete, and lock-free empty bucket cleanup.
    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors staged removal inputs for missing/prunable worktree metadata cleanup"
    )]
    pub(crate) async fn execute_missing_worktree_cleanup(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
        source: &SourceRepo,
        canonical_wt: &Path,
        locked: bool,
        force: bool,
        branch_to_delete_if_merged: Option<&str>,
    ) -> Result<(Option<String>, Option<WorktreeBranchRetentionReason>), RuntimeError> {
        self.inner
            .terminals
            .close_for_execution_root(workspace_id, execution_root_key)
            .await;

        let proof = self
            .prove_branch_if_requested(source, branch_to_delete_if_merged)
            .await?;
        let outcome = self
            .prune_and_delete_proven_branch(source, canonical_wt, locked, force, proof)
            .await?;

        remove_empty_parent_bucket_async(canonical_wt).await;
        Ok(outcome)
    }

    /// Executes Step (c): shared `read_common_dir` 3-stage merge proof when branch deletion is requested.
    async fn prove_branch_if_requested(
        &self,
        source: &SourceRepo,
        branch: Option<&str>,
    ) -> Result<Option<BranchMergeProofCheck>, RuntimeError> {
        let Some(branch_name) = branch.map(str::to_string) else {
            return Ok(None);
        };
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = source.checkout_root.clone();
        let common_dir = source.git_common_dir.clone();
        let check = self
            .run_blocking("worktree merge proof failed", move || {
                Ok(prove_branch_merged_for_deletion(
                    &cli,
                    &checkout_root,
                    &common_dir,
                    &branch_name,
                ))
            })
            .await?;
        Ok(Some(check))
    }

    /// Executes Step (d): brief `worktree_admin -> read_common_dir -> [branch]` unlock, prune, and
    /// OID-reverified branch deletion.
    async fn prune_and_delete_proven_branch(
        &self,
        source: &SourceRepo,
        canonical_wt: &Path,
        locked: bool,
        force: bool,
        proof: Option<BranchMergeProofCheck>,
    ) -> Result<(Option<String>, Option<WorktreeBranchRetentionReason>), RuntimeError> {
        let _worktree_admin = self.lock_worktree_admin(&source.git_common_dir_key).await;
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let _branch_guard = match proof.as_ref() {
            Some(BranchMergeProofCheck::ProvenMerged { branch, .. }) => {
                Some(self.lock_branch(&source.git_common_dir_key, branch).await)
            }
            _ => None,
        };

        let cli = Arc::clone(&self.inner.cli);
        let checkout_root = source.checkout_root.clone();
        let common_dir = source.git_common_dir.clone();
        let wt_clone = canonical_wt.to_path_buf();
        self.run_blocking("worktree metadata cleanup failed", move || {
            if locked && force {
                unlock_worktree_best_effort(&cli, &common_dir, &wt_clone);
            }
            prune_worktrees(&cli, &common_dir)?;
            let outcome = match proof {
                Some(BranchMergeProofCheck::ProvenMerged { branch, head_oid }) => {
                    match delete_proven_merged_branch(
                        &cli,
                        &checkout_root,
                        &common_dir,
                        &branch,
                        &head_oid,
                    ) {
                        BranchMergeProofOutcome::Deleted(name) => (Some(name), None),
                        BranchMergeProofOutcome::Retained(reason) => (None, Some(reason)),
                    }
                }
                Some(BranchMergeProofCheck::Retained(reason)) => (None, Some(reason)),
                None => (None, None),
            };
            Ok(outcome)
        })
        .await
    }

    /// Resolves and validates that `request.worktree_path` is a registered Pamu-managed worktree.
    async fn resolve_removal_target(
        &self,
        request: &RemoveManagedWorktreeRequest,
    ) -> Result<RemovalTarget, RuntimeError> {
        self.resolve_managed_target_by_path(request.workspace_id, &request.worktree_path)
            .await
    }

    /// Resolves and validates that `worktree_path` is a registered Pamu-managed worktree in `workspace_id`.
    pub(crate) async fn resolve_managed_target_by_path(
        &self,
        workspace_id: Uuid,
        worktree_path: &str,
    ) -> Result<RemovalTarget, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let raw_path = PathBuf::from(worktree_path.trim());
        let candidate_path =
            pamu_platform::paths::canonicalize_normalized(&raw_path).unwrap_or(raw_path);
        if extract_managed_worktree_parts(&candidate_path, &managed_roots).is_none() {
            return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
        }
        let porcelain = self
            .find_registered_porcelain(&source.checkout_root, &candidate_path)
            .await?
            .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

        let canonical_wt = pamu_platform::paths::canonicalize_normalized(&porcelain.path)
            .unwrap_or_else(|_| porcelain.path.clone());
        let wt_str = canonical_wt.to_string_lossy().into_owned();
        let execution_path = match source.relative_subdir.as_deref() {
            Some(subdir) => canonical_wt.join(subdir),
            None => canonical_wt.clone(),
        };
        let execution_root_key = normalize_identity_key(&execution_path.to_string_lossy());

        Ok(RemovalTarget {
            workspace_id,
            workspace_path,
            source,
            porcelain,
            canonical_wt,
            wt_str,
            execution_root_key,
        })
    }

    /// Handles removal of a missing or prunable worktree: requires `force` when locked, then runs
    /// lock-safe terminal teardown, merge proof, and brief `worktree_admin` metadata cleanup.
    async fn remove_missing_or_prunable_target(
        &self,
        target: &RemovalTarget,
        force: bool,
        delete_merged_branch: bool,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        if target.porcelain.locked && !force {
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::RequiresForce,
                worktree_path: target.wt_str.clone(),
                branch_preserved: target.porcelain.branch.clone(),
                deleted_branch: None,
                branch_retention_reason: None,
                failure_code: Some(CommandFailureCode::WorktreeLocked),
                error_message: None,
                blockers: Vec::new(),
                dirty: None,
                locked: true,
                lock_reason: target.porcelain.lock_reason.clone(),
                has_submodules: false,
            });
        }

        let branch_if_delete = delete_merged_branch
            .then_some(target.porcelain.branch.as_deref())
            .flatten();
        let (deleted_branch, branch_retention_reason) = self
            .execute_missing_worktree_cleanup(
                target.workspace_id,
                &target.execution_root_key,
                &target.source,
                &target.canonical_wt,
                target.porcelain.locked,
                force,
                branch_if_delete,
            )
            .await?;

        Ok(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Removed,
            worktree_path: target.wt_str.clone(),
            branch_preserved: if deleted_branch.is_some() {
                None
            } else {
                target.porcelain.branch.clone()
            },
            deleted_branch,
            branch_retention_reason,
            failure_code: None,
            error_message: None,
            blockers: Vec::new(),
            dirty: None,
            locked: false,
            lock_reason: None,
            has_submodules: false,
        })
    }

    /// Inspects dirty/locked/submodule safety under brief `read_common_dir`, then runs the 5-stage
    /// lock-safe staged removal without holding `write_common_dir` or locking during deletion.
    async fn remove_existing_target(
        &self,
        target: &RemovalTarget,
        force: bool,
        delete_merged_branch: bool,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        let safety = {
            let _common_read = self
                .read_common_dir(&target.source.git_common_dir_key)
                .await;
            self.run_blocking("worktree removal safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = target.workspace_path.clone();
                let wt_clone = target.canonical_wt.clone();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await?
        };

        if !force && (safety.dirty.is_dirty || safety.locked || safety.has_submodules) {
            let code = if safety.locked {
                CommandFailureCode::WorktreeLocked
            } else if safety.has_submodules {
                CommandFailureCode::WorktreeHasSubmodules
            } else {
                CommandFailureCode::WorktreeDirty
            };
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::RequiresForce,
                worktree_path: target.wt_str.clone(),
                branch_preserved: target.porcelain.branch.clone(),
                deleted_branch: None,
                branch_retention_reason: None,
                failure_code: Some(code),
                error_message: None,
                blockers: Vec::new(),
                dirty: Some(safety.dirty),
                locked: safety.locked,
                lock_reason: safety.lock_reason,
                has_submodules: safety.has_submodules,
            });
        }

        let branch_if_delete = delete_merged_branch
            .then_some(target.porcelain.branch.as_deref())
            .flatten();
        let (deleted_branch, branch_retention_reason) = self
            .execute_staged_worktree_removal(
                target.workspace_id,
                &target.execution_root_key,
                &target.source,
                &safety.worktree_toplevel,
                safety.locked,
                force,
                branch_if_delete,
            )
            .await?;

        Ok(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Removed,
            worktree_path: target.wt_str.clone(),
            branch_preserved: if deleted_branch.is_some() {
                None
            } else {
                target.porcelain.branch.clone()
            },
            deleted_branch,
            branch_retention_reason,
            failure_code: None,
            error_message: None,
            blockers: Vec::new(),
            dirty: Some(safety.dirty),
            locked: false,
            lock_reason: None,
            has_submodules: safety.has_submodules,
        })
    }

    /// Checks asynchronously whether an ephemeral managed worktree has zero dirty files and zero
    /// new commits relative to `initial_head`.
    pub async fn is_ephemeral_worktree_untouched(
        &self,
        worktree_path: &Path,
        initial_head: &str,
    ) -> bool {
        let cli = Arc::clone(&self.inner.cli);
        let wt_path = worktree_path.to_path_buf();
        let initial = initial_head.to_string();
        tokio::task::spawn_blocking(move || {
            is_ephemeral_worktree_untouched_blocking(&cli, &wt_path, &initial)
        })
        .await
        .unwrap_or(false)
    }

    /// Reclaims an untouched ephemeral managed worktree (zero dirty changes and zero new commits
    /// relative to `initial_head`), optionally detaching an idle thread back to `workspace_root`
    /// beforehand. Returns `true` only when the worktree was removed.
    pub async fn maybe_reclaim_ephemeral_worktree(
        &self,
        workspace_id: Uuid,
        worktree_path: &Path,
        initial_head: &str,
        detach_thread: Option<(Uuid, &Path)>,
    ) -> bool {
        if !self
            .is_ephemeral_worktree_untouched(worktree_path, initial_head)
            .await
        {
            return false;
        }
        if let Some((thread_id, workspace_root)) = detach_thread {
            let _ = self
                .inner
                .runtime
                .detach_idle_thread_worktree(thread_id, workspace_root)
                .await;
        }
        matches!(
            self.remove(RemoveManagedWorktreeRequest {
                workspace_id,
                worktree_path: worktree_path.to_string_lossy().into_owned(),
                force: false,
                delete_merged_branch: true,
            })
            .await,
            Ok(outcome) if outcome.status == RemoveManagedWorktreeStatus::Removed
        )
    }

    /// Prunes stale `prunable` worktree metadata entries for `workspace_id` under strict
    /// `worktree_admin -> read_common_dir` lock ordering (zero `write_common_dir`).
    pub async fn prune(
        &self,
        workspace_id: Uuid,
    ) -> Result<PruneManagedWorktreesResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let _worktree_admin = self.lock_worktree_admin(&source.git_common_dir_key).await;
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let pruned_count = self
            .run_blocking("worktree prune failed", {
                let cli = Arc::clone(&self.inner.cli);
                let source_root = source.checkout_root.clone();
                let common_dir = source.git_common_dir.clone();
                move || {
                    let before: Vec<PathBuf> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .filter(|entry| {
                            !entry.bare
                                && (entry.prunable || !entry.path.is_dir())
                                && extract_managed_worktree_parts(&entry.path, &managed_roots)
                                    .is_some()
                        })
                        .map(|entry| entry.path)
                        .collect();
                    prune_worktrees(&cli, &common_dir)?;
                    let after: HashSet<String> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .map(|entry| normalize_identity_key(&entry.path.to_string_lossy()))
                        .collect();
                    let mut pruned = 0usize;
                    for old_path in before {
                        let key = normalize_identity_key(&old_path.to_string_lossy());
                        if !after.contains(&key) {
                            pruned += 1;
                            if let Some(bucket_dir) = old_path.parent() {
                                let _ = fs::remove_dir(bucket_dir);
                            }
                        }
                    }
                    Ok(pruned)
                }
            })
            .await?;

        Ok(PruneManagedWorktreesResult {
            workspace_id,
            pruned_count,
        })
    }

    /// Returns a `Blocked` removal outcome when `request.worktree_path` targets an in-flight
    /// creation that has been allocated and exposed by `list()` before Git registers its entry.
    fn blocked_in_flight_creation_result(
        &self,
        request: &RemoveManagedWorktreeRequest,
    ) -> Option<RemoveManagedWorktreeResult> {
        let raw_path = PathBuf::from(request.worktree_path.trim());
        let candidate_path =
            pamu_platform::paths::canonicalize_normalized(&raw_path).unwrap_or(raw_path);
        let creating: Vec<_> = self
            .inner
            .creations
            .active_for_path(&candidate_path)
            .into_iter()
            .filter(|rec| rec.workspace_id == request.workspace_id)
            .collect();
        let first = creating.first()?;
        let worktree_path = first
            .worktree_path
            .clone()
            .unwrap_or_else(|| candidate_path.to_string_lossy().into_owned());
        let branch_preserved = first.branch_name.clone();
        let lock_reason = Some(format!(
            "{PAMU_CREATE_LOCK_REASON_PREFIX}{}",
            first.operation_id
        ));
        let labels = creating
            .iter()
            .filter_map(|rec| rec.branch_name.clone())
            .collect();
        Some(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Blocked,
            worktree_path,
            branch_preserved,
            deleted_branch: None,
            branch_retention_reason: None,
            failure_code: Some(CommandFailureCode::WorktreeBusy),
            error_message: None,
            blockers: vec![WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::Creating,
                count: creating.len(),
                labels,
            }],
            dirty: None,
            locked: true,
            lock_reason,
            has_submodules: false,
        })
    }
}

/// Attempts best-effort removal of an empty `<8-hex>` bucket directory off the async executor.
async fn remove_empty_parent_bucket_async(worktree_path: &Path) {
    if let Some(bucket_dir) = worktree_path.parent().map(Path::to_path_buf) {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = fs::remove_dir(&bucket_dir);
        })
        .await;
    }
}

/// Builds a `Blocked` removal outcome sharing metadata from `target`.
fn blocked_removal_result(
    target: &RemovalTarget,
    failure_code: CommandFailureCode,
    blockers: Vec<WorktreeRemovalBlocker>,
) -> RemoveManagedWorktreeResult {
    RemoveManagedWorktreeResult {
        status: RemoveManagedWorktreeStatus::Blocked,
        worktree_path: target.wt_str.clone(),
        branch_preserved: target.porcelain.branch.clone(),
        deleted_branch: None,
        branch_retention_reason: None,
        failure_code: Some(failure_code),
        error_message: None,
        blockers,
        dirty: None,
        locked: target.porcelain.locked,
        lock_reason: target.porcelain.lock_reason.clone(),
        has_submodules: false,
    }
}
