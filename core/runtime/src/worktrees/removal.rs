//! Windows NTFS junction-safe `.git`-last linked worktree removal and POSIX safe removal.
//! Removal strategy: verify bidirectional `.git` <-> `<admin>/gitdir`
//! ownership, remove business entries without ever following symlinks or Windows NTFS junctions,
//! remove `.git` last (restoring `.git` on failure so partial deletes remain cleanly retryable),
//! and finally drop Git metadata from `git_common_dir` without ever deleting the local branch.

use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_platform::{
    fs_atomic::remove_dir_with_transient_retry, paths::is_symlink_or_name_surrogate,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::GitCli,
    host_contracts::CommandFailureCode,
    support::{
        clear_readonly_if_needed, remove_file_clearing_readonly, unlink_symlink_or_junction,
    },
    workspace::{extract_managed_worktree_parts, normalize_identity_key},
};

use super::{
    branch_merge_proof::{BranchMergeProofOutcome, try_delete_merged_branch},
    git_ops::{
        PorcelainWorktree, SourceRepo, detect_initialized_submodules_strict,
        list_porcelain_worktrees, probe_dirty_status, prune_worktrees, unlock_worktree_best_effort,
    },
    service::ManagedWorktreeService,
    types::{
        PAMU_CREATE_LOCK_REASON_PREFIX, PruneManagedWorktreesResult, RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus, WorktreeDirtySummary,
        WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
    },
};

/// Pre-removal safety inspection outcome for an on-disk managed linked worktree.
#[derive(Clone, Debug)]
pub(crate) struct WorktreeRemovalSafetyCheck {
    pub worktree_toplevel: PathBuf,
    pub git_common_dir: PathBuf,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub has_submodules: bool,
    pub dirty: WorktreeDirtySummary,
}

/// Inspects lock status, initialized submodules, and dirty state (`-c status.showUntrackedFiles=normal`)
/// for an existing linked worktree after verifying bidirectional ownership with `workspace_main_path`.
pub(crate) fn inspect_linked_worktree_for_removal(
    cli: &GitCli,
    workspace_main_path: &Path,
    worktree_path: &Path,
) -> Result<WorktreeRemovalSafetyCheck, RuntimeError> {
    let verified = crate::workspace::verify_linked_git_worktree_for_cleanup(
        workspace_main_path,
        worktree_path,
    )
    .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

    // Confirm `<git_dir>` resides directly inside `<git_common_dir>/worktrees/`.
    let expected_worktrees_parent = verified.git_common_dir.join("worktrees");
    let actual_parent = verified
        .git_dir
        .parent()
        .and_then(|p| dunce::canonicalize(p).ok())
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
    let canonical_expected_parent =
        dunce::canonicalize(&expected_worktrees_parent).unwrap_or(expected_worktrees_parent);
    if normalize_identity_key(&actual_parent.to_string_lossy())
        != normalize_identity_key(&canonical_expected_parent.to_string_lossy())
    {
        return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
    }

    let (locked, lock_reason) = inspect_lock_file(&verified.git_dir)?;
    let has_submodules =
        detect_initialized_submodules_strict(cli, &verified.worktree_toplevel, &verified.git_dir)?;
    let dirty = probe_dirty_status(cli, &verified.worktree_toplevel)?;

    Ok(WorktreeRemovalSafetyCheck {
        worktree_toplevel: verified.worktree_toplevel,
        git_common_dir: verified.git_common_dir,
        locked,
        lock_reason,
        has_submodules,
        dirty,
    })
}

/// Reads `<admin_dir>/locked` using Git's exact lock semantics (existence means locked; any unreadable
/// metadata error fails closed).
pub(crate) fn inspect_lock_file(admin_dir: &Path) -> Result<(bool, Option<String>), RuntimeError> {
    let lock_file = admin_dir.join("locked");
    match fs::metadata(&lock_file) {
        Ok(_) => {
            let reason = fs::read_to_string(&lock_file)
                .ok()
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty());
            Ok((true, reason))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok((false, None)),
        Err(err) => Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            err.to_string(),
        ))),
    }
}

/// Executes the junction-safe `.git`-last filesystem deletion, cleans up Git admin metadata from
/// `git_common_dir`, invalidates cached repo geometry, and removes the empty `<8-hex>` bucket directory.
/// Never deletes any local Git branch.
pub(crate) fn execute_safe_worktree_removal(
    cli: &GitCli,
    worktree_toplevel: &Path,
    git_common_dir: &Path,
    locked: bool,
    force: bool,
) -> Result<(), RuntimeError> {
    let canonical_wt =
        dunce::canonicalize(worktree_toplevel).unwrap_or_else(|_| worktree_toplevel.to_path_buf());
    remove_worktree_directory_git_last(&canonical_wt)?;
    cli.invalidate_repo_cache(&canonical_wt);

    if locked && force {
        unlock_worktree_best_effort(cli, git_common_dir, &canonical_wt);
    }
    prune_worktrees(cli, git_common_dir)?;

    // Best-effort cleanup of the empty `<8-hex>` bucket parent directory; never removes non-empty dirs.
    if let Some(bucket_dir) = canonical_wt.parent() {
        let _ = fs::remove_dir(bucket_dir);
    }
    Ok(())
}

/// Removes a linked worktree directory without ever following symlinks or Windows NTFS junctions,
/// deleting all non-`.git` entries first and removing `.git` last. If removing the outer directory
/// fails after `.git` is unlinked, `.git` is immediately restored so the worktree stays retryable.
pub(crate) fn remove_worktree_directory_git_last(worktree_root: &Path) -> Result<(), RuntimeError> {
    remove_worktree_directory_git_last_with(worktree_root, remove_dir_with_transient_retry)
}

/// Core `.git`-last directory removal accepting a pluggable outer-directory remover.
pub(super) fn remove_worktree_directory_git_last_with(
    worktree_root: &Path,
    rmdir: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), RuntimeError> {
    let dot_git = worktree_root.join(".git");
    let git_file_contents = fs::read(&dot_git).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read .git file: {err}"
        )))
    })?;

    let entries = fs::read_dir(worktree_root).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read worktree directory: {err}"
        )))
    })?;

    for entry_result in entries {
        let entry = entry_result.map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "read_dir entry: {err}"
            )))
        })?;
        if entry.file_name() == ".git" {
            continue;
        }
        remove_entry_no_follow(&entry.path()).map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "remove entry {:?}: {err}",
                entry.file_name()
            )))
        })?;
    }

    remove_file_clearing_readonly(&dot_git, None).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!("remove .git: {err}")))
    })?;

    if let Err(err) = rmdir(worktree_root) {
        // Restore `.git` so the partially removed worktree remains visible to Git and cleanly retryable.
        let _ = fs::write(&dot_git, &git_file_contents);
        return Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            format!("remove root dir: {err}"),
        )));
    }
    Ok(())
}

/// Recursively deletes any file, symlink, Windows NTFS junction, or directory tree without ever
/// traversing across symlinks or NTFS reparse points.
pub(crate) fn remove_entry_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };

    if is_symlink_or_name_surrogate(path, &meta).unwrap_or(true) {
        return unlink_symlink_or_junction(path, &meta);
    }

    if meta.is_dir() {
        for child_result in fs::read_dir(path)? {
            let child = child_result?;
            remove_entry_no_follow(&child.path())?;
        }
        clear_readonly_if_needed(path, &meta);
        fs::remove_dir(path)
    } else {
        remove_file_clearing_readonly(path, Some(&meta))
    }
}

/// Checks whether an ephemeral managed worktree remains clean and still sits on `initial_head`.
pub(crate) fn is_ephemeral_worktree_untouched_blocking(
    cli: &GitCli,
    worktree_path: &Path,
    initial_head: &str,
) -> bool {
    let Ok(status_out) = cli.run(
        worktree_path,
        &[
            "-c",
            "status.showUntrackedFiles=normal",
            "status",
            "--porcelain",
        ],
        &[],
        64 * 1024,
        None,
    ) else {
        return false;
    };
    if !status_out.succeeded() || !status_out.stdout.is_empty() {
        return false;
    }
    let Ok(head_out) = cli.run(worktree_path, &["rev-parse", "HEAD"], &[], 1024, None) else {
        return false;
    };
    if !head_out.succeeded() {
        return false;
    }
    head_out.stdout_lossy().trim() == initial_head.trim()
}

/// Resolved target metadata validated at the entry of worktree removal or merge-back.
pub(super) struct RemovalTarget {
    pub(super) workspace_id: Uuid,
    pub(super) workspace_path: PathBuf,
    pub(super) source: SourceRepo,
    pub(super) porcelain: PorcelainWorktree,
    pub(super) canonical_wt: PathBuf,
    pub(super) wt_str: String,
    pub(super) execution_root_key: String,
}

impl ManagedWorktreeService {
    /// Removes a managed worktree through the synchronous removal gate, enforcing blockers
    /// (creating, turns, interactions), dirty/locked/submodule confirmation, automatic closing of
    /// bound terminal sessions before deleting files, and Windows NTFS junction-safe `.git`-last
    /// removal while always preserving the Git local branch.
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

        // Serialize shared repository metadata writes by `git_common_dir`.
        let _common_guard = self
            .write_common_dir(&target.source.git_common_dir_key)
            .await;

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

    /// Resolves and validates that `request.worktree_path` is a registered Pamu-managed worktree.
    async fn resolve_removal_target(
        &self,
        request: &RemoveManagedWorktreeRequest,
    ) -> Result<RemovalTarget, RuntimeError> {
        self.resolve_managed_target_by_path(request.workspace_id, &request.worktree_path)
            .await
    }

    /// Resolves and validates that `worktree_path` is a registered Pamu-managed worktree in `workspace_id`.
    pub(super) async fn resolve_managed_target_by_path(
        &self,
        workspace_id: Uuid,
        worktree_path: &str,
    ) -> Result<RemovalTarget, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let raw_path = PathBuf::from(worktree_path.trim());
        let candidate_path = dunce::canonicalize(&raw_path).unwrap_or(raw_path);
        if extract_managed_worktree_parts(&candidate_path, &managed_roots).is_none() {
            return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
        }
        let porcelain = self
            .find_registered_porcelain(&source.checkout_root, &candidate_path)
            .await?
            .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

        let canonical_wt =
            dunce::canonicalize(&porcelain.path).unwrap_or_else(|_| porcelain.path.clone());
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

    /// Handles removal of a missing or prunable worktree: requires `force` when locked, then unlocks
    /// and prunes Git admin metadata plus the empty bucket directory.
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

        // Close any terminal sessions bound to this missing/prunable worktree before pruning metadata.
        self.inner
            .terminals
            .close_for_execution_root(target.workspace_id, &target.execution_root_key)
            .await;

        let locked = target.porcelain.locked;
        let branch_candidate = target.porcelain.branch.clone();
        let (deleted_branch, branch_retention_reason) = self
            .run_blocking("worktree prune missing failed", {
                let cli = Arc::clone(&self.inner.cli);
                let checkout_root = target.source.checkout_root.clone();
                let common_dir = target.source.git_common_dir.clone();
                let wt_clone = target.canonical_wt.clone();
                move || {
                    if locked && force {
                        unlock_worktree_best_effort(&cli, &common_dir, &wt_clone);
                    }
                    prune_worktrees(&cli, &common_dir)?;
                    if let Some(bucket_dir) = wt_clone.parent() {
                        let _ = fs::remove_dir(bucket_dir);
                    }
                    let outcome = if delete_merged_branch
                        && let Some(branch) = branch_candidate.as_deref()
                    {
                        match try_delete_merged_branch(&cli, &checkout_root, &common_dir, branch) {
                            BranchMergeProofOutcome::Deleted(name) => (Some(name), None),
                            BranchMergeProofOutcome::Retained(reason) => (None, Some(reason)),
                        }
                    } else {
                        (None, None)
                    };
                    Ok(outcome)
                }
            })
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

    /// Inspects dirty/locked/submodule safety for an on-disk worktree, tears down idle providers, and deletes safely.
    async fn remove_existing_target(
        &self,
        target: &RemovalTarget,
        force: bool,
        delete_merged_branch: bool,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        let safety = self
            .run_blocking("worktree removal safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = target.workspace_path.clone();
                let wt_clone = target.canonical_wt.clone();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await?;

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

        // Close all bound terminals first, then tear down idle provider subprocesses and active
        // watchers on this execution root so Windows releases directory handles before deletion.
        self.teardown_execution_root_handles(target.workspace_id, &target.execution_root_key)
            .await;

        let branch_candidate = target.porcelain.branch.clone();
        let (deleted_branch, branch_retention_reason) = self
            .run_blocking("worktree safe removal failed", {
                let cli = Arc::clone(&self.inner.cli);
                let checkout_root = target.source.checkout_root.clone();
                let wt_toplevel = safety.worktree_toplevel.clone();
                let common_dir = safety.git_common_dir.clone();
                let locked = safety.locked;
                move || {
                    execute_safe_worktree_removal(&cli, &wt_toplevel, &common_dir, locked, force)?;
                    let outcome = if delete_merged_branch
                        && let Some(branch) = branch_candidate.as_deref()
                    {
                        match try_delete_merged_branch(&cli, &checkout_root, &common_dir, branch) {
                            BranchMergeProofOutcome::Deleted(name) => (Some(name), None),
                            BranchMergeProofOutcome::Retained(reason) => (None, Some(reason)),
                        }
                    } else {
                        (None, None)
                    };
                    Ok(outcome)
                }
            })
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

    /// Prunes stale `prunable` worktree metadata entries for `workspace_id` under the `git_common_dir` lock.
    pub async fn prune(
        &self,
        workspace_id: Uuid,
    ) -> Result<PruneManagedWorktreesResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let _common_guard = self.write_common_dir(&source.git_common_dir_key).await;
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
        let candidate_path = dunce::canonicalize(&raw_path).unwrap_or(raw_path);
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
