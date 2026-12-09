//! Transactional selective worktree-only checkpoint restore, TOCTOU conflict re-verification,
//! `pre-restore` hidden snapshot capture, automatic rollback on mid-way failure,
//! and crash-reconciled interrupted transaction rollback or dismissal.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError},
    git::ExternalWriteLeaseGuard,
    storage::StoredCheckpointRestoreTx,
    support::now_epoch_millis,
    workspace::{identity_key_for_stored_path, normalize_identity_key},
};

use super::{
    classify::{PlannedRestoreEntry, TreeEntry, normalize_rel_path},
    diff_ops::{delete_checkpoint_refs, resolve_checkpoint_ref},
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
    preview::ComputedRestorePlan,
    service::{ActiveRestoreEntry, ActiveRestoreGuard, CheckpointService},
    types::{
        CheckpointRestoreFileClassification, CheckpointRestoreTxStatus, CheckpointStatus,
        InterruptedCheckpointRestore, RestoreCheckpointRequest, RestoreCheckpointResult,
        RollbackInterruptedRestoreResult, pre_restore_ref_name,
    },
    worktree_apply::{
        rollback_paths_to_commit, run_git_restore_worktree, safe_delete_worktree_file,
        verify_restored_worktree,
    },
};

/// Concrete filesystem restore plan derived from user-selected preview entries.
struct ConcreteRestoreOps {
    restored_logical_paths: Vec<String>,
    skipped_logical_paths: Vec<String>,
    all_concrete_paths: Vec<String>,
    restore_by_commit: Vec<(String, Vec<(String, TreeEntry)>)>,
    delete_paths: Vec<String>,
}

impl CheckpointService {
    /// Executes a transactional worktree-only checkpoint restore for `request.selected_paths`,
    /// preserving untouched files and the user's real Git staging area (`--worktree` only).
    pub async fn restore_checkpoint(
        &self,
        request: RestoreCheckpointRequest,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;

        let thread = self.inner.runtime.thread_record(request.thread_id).await?;
        let execution_root = thread.execution_root().to_path_buf();
        if !execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let exec_str = execution_root.to_string_lossy().into_owned();
        let tx_id = Uuid::new_v4();
        let (_active_guard, lease_guard) = self
            .acquire_restore_guards(
                &execution_root,
                ActiveRestoreEntry {
                    tx_id,
                    thread_id: request.thread_id,
                    target_turn_id: request.turn_id,
                    execution_root: exec_str.clone(),
                    execution_root_key: normalize_identity_key(&exec_str),
                    selected_file_count: selected_normalized.len() as u32,
                },
            )
            .await?;

        let result = self
            .execute_restore_under_lease(tx_id, &request, &selected_normalized, &execution_root)
            .await;
        lease_guard.release().await;
        result
    }

    /// Rolls back a crash-reconciled `interrupted` restore transaction to its `pre-restore` snapshot.
    pub async fn rollback_interrupted_restore(
        &self,
        thread_id: Uuid,
        tx_id: Uuid,
    ) -> Result<RollbackInterruptedRestoreResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let tx = self.load_interrupted_tx(thread_id, tx_id).await?;
        let repo_root = PathBuf::from(&tx.repo_root);
        let execution_root = PathBuf::from(&tx.execution_root);
        if !repo_root.is_dir() || !execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(
                CheckpointError::InterruptedRestoreMissing,
            ));
        }

        let cli = Arc::clone(&self.inner.cli);
        let repo_check = repo_root.clone();
        let ref_check = tx.pre_restore_ref.clone();
        let ref_present = self
            .run_blocking("checkpoint verify pre-restore ref", move || {
                Ok(resolve_checkpoint_ref(&cli, &repo_check, &ref_check)?.is_some())
            })
            .await?;
        if !ref_present {
            return Err(RuntimeError::Checkpoint(
                CheckpointError::InterruptedRestoreMissing,
            ));
        }

        let (_active_guard, lease_guard) = self
            .acquire_restore_guards(
                &execution_root,
                ActiveRestoreEntry {
                    tx_id,
                    thread_id,
                    target_turn_id: tx.target_turn_id,
                    execution_root: tx.execution_root.clone(),
                    execution_root_key: normalize_identity_key(&tx.execution_root),
                    selected_file_count: tx.selected_paths.len() as u32,
                },
            )
            .await?;

        let result = self
            .execute_interrupted_rollback_under_lease(&tx, &repo_root, &execution_root)
            .await;
        lease_guard.release().await;
        result
    }

    /// Dismisses a crash-reconciled `interrupted` restore transaction, preserving current disk files
    /// and cleaning up its `pre-restore` hidden Git reference.
    pub async fn dismiss_interrupted_restore(
        &self,
        thread_id: Uuid,
        tx_id: Uuid,
    ) -> Result<(), RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let tx = self.load_interrupted_tx(thread_id, tx_id).await?;
        let repo_root = PathBuf::from(&tx.repo_root);
        let pre_ref = tx.pre_restore_ref.clone();
        if repo_root.is_dir() {
            let cli = Arc::clone(&self.inner.cli);
            let _ = self
                .run_blocking("checkpoint dismiss pre-restore ref", move || {
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &[pre_ref]);
                    Ok(())
                })
                .await;
        }

        self.settle_interrupted_tx_and_broadcast(
            thread_id,
            tx_id,
            CheckpointRestoreTxStatus::Dismissed,
            now_epoch_millis(),
        )
        .await
    }

    /// Acquires `WorktreeRemovalGate` transiently, registers the active restore barrier, and
    /// acquires the exclusive external write lease on `execution_root` in canonical lock order.
    async fn acquire_restore_guards(
        &self,
        execution_root: &Path,
        entry: ActiveRestoreEntry,
    ) -> Result<(ActiveRestoreGuard, ExternalWriteLeaseGuard), RuntimeError> {
        let (_, lease_key, _) = identity_key_for_stored_path(&entry.execution_root);
        // Enter synchronous WorktreeRemovalGate BEFORE registering active restore and write lease.
        let removal_guard = self.inner.removal_gate.enter_operation(execution_root)?;
        let active_guard = self.inner.active_restores.try_begin(entry)?;
        let lease_guard = self
            .inner
            .write_lease_gate
            .try_acquire(lease_key)
            .await
            .map_err(map_write_lease_error)?;
        drop(removal_guard);
        Ok((active_guard, lease_guard))
    }

    /// Marks an interrupted restore transaction terminal and broadcasts the next pending summary (if any).
    async fn settle_interrupted_tx_and_broadcast(
        &self,
        thread_id: Uuid,
        tx_id: Uuid,
        status: CheckpointRestoreTxStatus,
        finished_at: i64,
    ) -> Result<(), RuntimeError> {
        self.inner
            .runtime
            .update_checkpoint_restore_tx_status(
                thread_id,
                tx_id,
                status,
                None,
                None,
                Some(finished_at),
                None,
            )
            .await?;
        let next = self.load_next_interrupted_summary(thread_id).await?;
        self.inner
            .runtime
            .update_checkpoint_restore_tx_status(
                thread_id,
                tx_id,
                status,
                None,
                None,
                Some(finished_at),
                Some(next),
            )
            .await?;
        Ok(())
    }

    /// Runs TOCTOU verification, `pre-restore` capture, file writes, verification, and commit/rollback
    /// while holding the execution root's exclusive external write lease.
    async fn execute_restore_under_lease(
        &self,
        tx_id: Uuid,
        request: &RestoreCheckpointRequest,
        selected_normalized: &[String],
        execution_root: &Path,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let guards = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(request.thread_id)
            .await?;
        if guards.has_active_turn
            || guards.has_queued_turn
            || guards.has_pending_interaction
            || guards.has_interrupted_restore
        {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }

        let plan = self
            .build_restore_plan(
                request.thread_id,
                request.turn_id,
                request.scope,
                &request.unsaved_paths,
            )
            .await?;
        let ops = validate_and_build_ops(
            &plan,
            selected_normalized,
            request.allow_overwrite_conflicts,
        )?;

        let pre_restore_ref = pre_restore_ref_name(request.thread_id, tx_id);
        let pre_snap = self
            .capture_pre_restore_snapshot(execution_root, request.thread_id, &pre_restore_ref)
            .await?;

        let started_at = now_epoch_millis();
        let tx_record = StoredCheckpointRestoreTx {
            id: tx_id,
            thread_id: request.thread_id,
            target_turn_id: request.turn_id,
            scope: request.scope,
            execution_root: plan.execution_root.clone(),
            repo_root: plan.repo_root.to_string_lossy().into_owned(),
            pre_restore_ref: pre_restore_ref.clone(),
            pre_restore_commit: pre_snap.commit_oid.clone(),
            selected_paths: ops.all_concrete_paths.clone(),
            status: CheckpointRestoreTxStatus::Applying,
            error_code: None,
            error_message: None,
            started_at,
            finished_at: None,
        };
        self.inner
            .runtime
            .insert_checkpoint_restore_tx(&tx_record)
            .await?;

        let apply_result = self
            .apply_and_verify_ops(&plan.repo_root, execution_root, &ops)
            .await;

        match apply_result {
            Ok(()) => {
                self.commit_successful_restore(tx_id, request, &plan, &ops, &pre_restore_ref)
                    .await
            }
            Err(apply_err) => {
                self.rollback_failed_restore(
                    &tx_record,
                    &plan.repo_root,
                    execution_root,
                    &ops.all_concrete_paths,
                    apply_err,
                )
                .await
            }
        }
    }

    /// Executes an interrupted-transaction rollback while holding the execution root's write lease.
    async fn execute_interrupted_rollback_under_lease(
        &self,
        tx: &StoredCheckpointRestoreTx,
        repo_root: &Path,
        execution_root: &Path,
    ) -> Result<RollbackInterruptedRestoreResult, RuntimeError> {
        let guards = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(tx.thread_id)
            .await?;
        if guards.has_active_turn || guards.has_queued_turn || guards.has_pending_interaction {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }

        let cli = Arc::clone(&self.inner.cli);
        let repo = repo_root.to_path_buf();
        let exec = execution_root.to_path_buf();
        let pre_commit = tx.pre_restore_commit.clone();
        let pre_ref = tx.pre_restore_ref.clone();
        let paths = tx.selected_paths.clone();
        let timeout = self.inner.policy.git_op_timeout;

        self.run_blocking("checkpoint interrupted rollback failed", move || {
            rollback_paths_to_commit(&cli, &repo, &exec, &pre_commit, &paths, timeout)?;
            let _ = delete_checkpoint_refs(&cli, &repo, &[pre_ref]);
            Ok(())
        })
        .await?;

        let finished_at = now_epoch_millis();
        self.settle_interrupted_tx_and_broadcast(
            tx.thread_id,
            tx.id,
            CheckpointRestoreTxStatus::RolledBack,
            finished_at,
        )
        .await?;

        Ok(RollbackInterruptedRestoreResult {
            tx_id: tx.id,
            thread_id: tx.thread_id,
            restored_paths: tx.selected_paths.clone(),
            finished_at,
        })
    }

    /// Captures the hidden `pre-restore` safety snapshot prior to mutating any worktree files.
    async fn capture_pre_restore_snapshot(
        &self,
        execution_root: &Path,
        thread_id: Uuid,
        pre_restore_ref: &str,
    ) -> Result<CapturedSnapshot, RuntimeError> {
        let request = CaptureSnapshotRequest {
            cwd: execution_root.to_path_buf(),
            checkpoint_ref: pre_restore_ref.to_string(),
            scope_key: thread_id.to_string(),
            timeout: self.inner.policy.git_op_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let index_policy = self.inner.policy.capture_index_policy();
        let outcome = self
            .run_blocking("checkpoint pre-restore capture failed", move || {
                capture_checkpoint_snapshot(&cli, &request, index_policy)
            })
            .await?;
        match outcome {
            CaptureOutcome::Captured(snap) => Ok(snap),
            CaptureOutcome::NonGit => Err(RuntimeError::Checkpoint(CheckpointError::Unavailable)),
        }
    }

    /// Applies worktree-only `git restore`, safe deletions, optional test fault hook, and post-write verification.
    async fn apply_and_verify_ops(
        &self,
        repo_root: &Path,
        execution_root: &Path,
        ops: &ConcreteRestoreOps,
    ) -> Result<(), RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let repo = repo_root.to_path_buf();
        let exec = execution_root.to_path_buf();
        let restore_groups = ops.restore_by_commit.clone();
        let delete_paths = ops.delete_paths.clone();
        let timeout = self.inner.policy.git_op_timeout;
        #[cfg(test)]
        let fault_hook = self
            .inner
            .restore_fault_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();

        self.run_blocking("checkpoint restore apply failed", move || {
            for (before_commit, entries) in &restore_groups {
                let paths: Vec<String> = entries.iter().map(|(p, _)| p.clone()).collect();
                run_git_restore_worktree(&cli, &repo, before_commit, &paths, timeout)?;
            }
            for rel_path in &delete_paths {
                safe_delete_worktree_file(&repo, &exec, rel_path)?;
            }
            #[cfg(test)]
            if let Some(hook) = fault_hook {
                hook(&repo)?;
            }
            verify_restored_worktree(&cli, &repo, &restore_groups, &delete_paths, timeout)
        })
        .await
    }

    /// Marks the transaction `completed`, removes `pre-restore`, updates checkpoint statuses, and broadcasts.
    async fn commit_successful_restore(
        &self,
        tx_id: Uuid,
        request: &RestoreCheckpointRequest,
        plan: &ComputedRestorePlan,
        ops: &ConcreteRestoreOps,
        pre_restore_ref: &str,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let now_ms = now_epoch_millis();
        self.inner
            .runtime
            .update_checkpoint_restore_tx_status(
                request.thread_id,
                tx_id,
                CheckpointRestoreTxStatus::Completed,
                None,
                None,
                Some(now_ms),
                None,
            )
            .await?;

        let cli = Arc::clone(&self.inner.cli);
        let repo = plan.repo_root.clone();
        let pre_ref = pre_restore_ref.to_string();
        let _ = self
            .run_blocking("checkpoint delete pre-restore ref", move || {
                let _ = delete_checkpoint_refs(&cli, &repo, &[pre_ref]);
                Ok(())
            })
            .await;

        let selected_set: HashSet<&str> = ops
            .restored_logical_paths
            .iter()
            .map(String::as_str)
            .collect();
        for cp in &plan.included_checkpoints {
            let fallback_paths: Vec<String>;
            let turn_paths: &[String] = match plan.turn_file_paths.get(&cp.turn_id) {
                Some(paths) => paths.as_slice(),
                None => {
                    fallback_paths = cp
                        .files
                        .iter()
                        .map(|f| normalize_rel_path(&f.path))
                        .collect();
                    fallback_paths.as_slice()
                }
            };
            let touched_any = turn_paths.iter().any(|p| selected_set.contains(p.as_str()));
            if !touched_any {
                continue;
            }
            // Compute each turn's status strictly from its own complete file set coverage,
            // so skipping a file in a later turn never downgrades a 100%-restored earlier turn.
            let all_covered = !turn_paths.is_empty()
                && turn_paths.iter().all(|p| selected_set.contains(p.as_str()));
            let next_status = if all_covered {
                CheckpointStatus::Restored
            } else {
                CheckpointStatus::PartiallyRestored
            };
            let _ = self
                .inner
                .runtime
                .update_turn_checkpoint_status_and_broadcast(
                    request.thread_id,
                    cp.turn_id,
                    next_status,
                    Some(now_ms),
                    None,
                    None,
                    now_ms,
                )
                .await;
        }

        let overall_status = if ops.skipped_logical_paths.is_empty() {
            CheckpointStatus::Restored
        } else {
            CheckpointStatus::PartiallyRestored
        };
        Ok(RestoreCheckpointResult {
            tx_id,
            thread_id: request.thread_id,
            turn_id: request.turn_id,
            scope: request.scope,
            status: overall_status,
            restored_paths: ops.restored_logical_paths.clone(),
            skipped_paths: ops.skipped_logical_paths.clone(),
            restored_at: now_ms,
        })
    }

    /// Reverses a failed mid-way restore using `pre-restore`, marking `rolled_back` on clean recovery
    /// or `interrupted` (keeping `pre-restore` alive and broadcasting) if reverse rollback fails.
    async fn rollback_failed_restore(
        &self,
        tx: &StoredCheckpointRestoreTx,
        repo_root: &Path,
        execution_root: &Path,
        concrete_paths: &[String],
        apply_err: RuntimeError,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let repo = repo_root.to_path_buf();
        let exec = execution_root.to_path_buf();
        let pre_commit = tx.pre_restore_commit.clone();
        let pre_ref = tx.pre_restore_ref.clone();
        let paths = concrete_paths.to_vec();
        let timeout = self.inner.policy.git_op_timeout;

        let rollback_res = self
            .run_blocking("checkpoint automatic pre-restore rollback", move || {
                rollback_paths_to_commit(&cli, &repo, &exec, &pre_commit, &paths, timeout)?;
                let _ = delete_checkpoint_refs(&cli, &repo, &[pre_ref]);
                Ok(())
            })
            .await;

        let finished_at = now_epoch_millis();
        match rollback_res {
            Ok(()) => {
                let _ = self
                    .inner
                    .runtime
                    .update_checkpoint_restore_tx_status(
                        tx.thread_id,
                        tx.id,
                        CheckpointRestoreTxStatus::RolledBack,
                        Some(apply_err.code().as_str()),
                        Some(apply_err.summary()),
                        Some(finished_at),
                        None,
                    )
                    .await;
                Err(apply_err)
            }
            Err(rb_err) => {
                let mut interrupted_tx = tx.clone();
                interrupted_tx.status = CheckpointRestoreTxStatus::Interrupted;
                interrupted_tx.error_code = Some("checkpoint_restore_rollback_failed".into());
                interrupted_tx.error_message = Some(rb_err.summary().to_string());
                interrupted_tx.finished_at = Some(finished_at);
                let summary = interrupted_tx.to_interrupted_summary(true);
                let _ = self
                    .inner
                    .runtime
                    .update_checkpoint_restore_tx_status(
                        tx.thread_id,
                        tx.id,
                        CheckpointRestoreTxStatus::Interrupted,
                        interrupted_tx.error_code.as_deref(),
                        interrupted_tx.error_message.as_deref(),
                        Some(finished_at),
                        Some(Some(summary)),
                    )
                    .await;
                Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    format!("restore failed and automatic rollback failed: {rb_err}"),
                )))
            }
        }
    }

    /// Loads an existing `interrupted` restore transaction belonging to `thread_id`.
    async fn load_interrupted_tx(
        &self,
        thread_id: Uuid,
        tx_id: Uuid,
    ) -> Result<StoredCheckpointRestoreTx, RuntimeError> {
        self.inner
            .runtime
            .checkpoint_restore_tx(tx_id)
            .await?
            .filter(|row| {
                row.thread_id == thread_id && row.status == CheckpointRestoreTxStatus::Interrupted
            })
            .ok_or(RuntimeError::Checkpoint(
                CheckpointError::InterruptedRestoreMissing,
            ))
    }

    /// Loads the next remaining `interrupted` transaction summary for `thread_id`, verifying ref availability.
    async fn load_next_interrupted_summary(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<InterruptedCheckpointRestore>, RuntimeError> {
        let Some(tx) = self
            .inner
            .runtime
            .latest_interrupted_restore_for_thread(thread_id)
            .await?
        else {
            return Ok(None);
        };
        let cli = Arc::clone(&self.inner.cli);
        let repo = PathBuf::from(&tx.repo_root);
        let pre_ref = tx.pre_restore_ref.clone();
        let available = self
            .run_blocking("checkpoint probe next interrupted ref", move || {
                Ok(resolve_checkpoint_ref(&cli, &repo, &pre_ref)?.is_some())
            })
            .await
            .unwrap_or(false);
        Ok(Some(tx.to_interrupted_summary(available)))
    }
}

/// Normalizes and deduplicates user-requested restore paths, rejecting empty selections.
fn normalize_selected_paths(raw_paths: &[String]) -> Result<Vec<String>, RuntimeError> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in raw_paths {
        let norm = normalize_rel_path(raw);
        if !norm.is_empty() && seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    if out.is_empty() {
        return Err(RuntimeError::Checkpoint(CheckpointError::SelectionEmpty));
    }
    Ok(out)
}

/// Maps write-lease busy errors from `GitWriteLeaseGate` to `CheckpointError::RestoreBlocked`.
fn map_write_lease_error(err: RuntimeError) -> RuntimeError {
    match err {
        RuntimeError::Git(GitError::WriteLeaseBusy) => {
            RuntimeError::Checkpoint(CheckpointError::RestoreBlocked)
        }
        other => other,
    }
}

/// Enforces TOCTOU conflict rules and splits selected preview entries into restore vs safe-delete operations.
fn validate_and_build_ops(
    plan: &ComputedRestorePlan,
    selected_paths: &[String],
    allow_overwrite_conflicts: bool,
) -> Result<ConcreteRestoreOps, RuntimeError> {
    let restorable = matches!(
        plan.target_status,
        CheckpointStatus::Ready | CheckpointStatus::PartiallyRestored
    );
    if !restorable || plan.checkpoint_ref_missing {
        return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
    }

    let by_path: HashMap<&str, &PlannedRestoreEntry> = plan
        .entries
        .iter()
        .map(|entry| (entry.path.as_str(), entry))
        .collect();

    let mut selected_entries = Vec::with_capacity(selected_paths.len());
    let mut selected_set = HashSet::with_capacity(selected_paths.len());
    for path in selected_paths {
        let Some(&entry) = by_path.get(path.as_str()) else {
            return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
        };
        match entry.classification {
            CheckpointRestoreFileClassification::Unavailable => {
                return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
            }
            CheckpointRestoreFileClassification::ExternalModified
            | CheckpointRestoreFileClassification::UnsavedInEditor
                if !allow_overwrite_conflicts =>
            {
                return Err(RuntimeError::Checkpoint(
                    CheckpointError::ConflictConfirmationRequired,
                ));
            }
            _ => {}
        }
        selected_set.insert(entry.path.as_str());
        selected_entries.push(entry);
    }

    let skipped_logical_paths: Vec<String> = plan
        .entries
        .iter()
        .filter(|e| !selected_set.contains(e.path.as_str()))
        .map(|e| e.path.clone())
        .collect();

    let mut commit_order: Vec<String> = Vec::new();
    let mut restore_map: HashMap<String, Vec<(String, TreeEntry)>> = HashMap::new();
    let mut delete_paths: Vec<String> = Vec::new();
    let mut concrete_seen = HashSet::new();
    let mut all_concrete_paths = Vec::new();

    for entry in &selected_entries {
        if concrete_seen.insert(entry.path.clone()) {
            all_concrete_paths.push(entry.path.clone());
            if let Some(ref tree_entry) = entry.before_entry {
                push_restore_entry(
                    &mut commit_order,
                    &mut restore_map,
                    &entry.target_before_commit,
                    entry.path.clone(),
                    tree_entry.clone(),
                );
            } else {
                delete_paths.push(entry.path.clone());
            }
        }
        if let Some(ref old_p) = entry.old_path
            && concrete_seen.insert(old_p.clone())
        {
            all_concrete_paths.push(old_p.clone());
            if let Some(ref old_entry) = entry.old_path_before_entry {
                push_restore_entry(
                    &mut commit_order,
                    &mut restore_map,
                    &entry.target_before_commit,
                    old_p.clone(),
                    old_entry.clone(),
                );
            }
        }
    }

    let restore_by_commit = commit_order
        .into_iter()
        .filter_map(|commit| restore_map.remove(&commit).map(|items| (commit, items)))
        .collect();

    Ok(ConcreteRestoreOps {
        restored_logical_paths: selected_paths.to_vec(),
        skipped_logical_paths,
        all_concrete_paths,
        restore_by_commit,
        delete_paths,
    })
}

/// Appends one `(path, TreeEntry)` restore item grouped by its source commit while preserving order.
fn push_restore_entry(
    order: &mut Vec<String>,
    map: &mut HashMap<String, Vec<(String, TreeEntry)>>,
    commit: &str,
    path: String,
    entry: TreeEntry,
) {
    let bucket = map.entry(commit.to_string()).or_insert_with(|| {
        order.push(commit.to_string());
        Vec::new()
    });
    bucket.push((path, entry));
}
