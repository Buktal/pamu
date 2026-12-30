//! Selective worktree-only checkpoint restore, TOCTOU conflict re-verification,
//! `pre-restore` hidden snapshot capture, and automatic rollback on mid-way failure.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError, error::CheckpointError, support::now_epoch_millis,
    workspace::normalize_identity_key,
};

use super::{
    classify::{PlannedRestoreEntry, TreeEntry, normalize_rel_path},
    diff_ops::delete_checkpoint_refs,
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
    preview::ComputedRestorePlan,
    service::{ActiveRestoreEntry, ActiveRestoreGuard, CheckpointService},
    types::{
        CheckpointRestoreFileClassification, CheckpointStatus, RestoreCheckpointRequest,
        RestoreCheckpointResult, pre_restore_ref_name,
    },
    worktree_apply::{
        rollback_paths_to_commit, run_git_restore_worktree, safe_delete_worktree_file,
        verify_restored_worktree,
    },
};

/// Concrete filesystem restore plan derived from user-selected preview entries.
struct ConcreteRestoreOps {
    applied_logical_paths: Vec<String>,
    already_at_baseline_paths: HashSet<String>,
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
        self.restore_checkpoint_with(request, |_| Ok(())).await
    }

    /// Pre-flight validates checkpoint restore guards, plan availability, and TOCTOU conflicts
    /// without mutating disk or SQLite so callers can abort before running a native session fork.
    pub(crate) async fn validate_restore_preflight(
        &self,
        request: &RestoreCheckpointRequest,
    ) -> Result<(), RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;
        let thread = self.inner.runtime.thread_record(request.thread_id).await?;
        let execution_root = thread.execution_root().to_path_buf();
        if !execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let exec_key = normalize_identity_key(&execution_root.to_string_lossy());
        if self
            .inner
            .active_restores
            .has_active_for(request.thread_id, &exec_key)
        {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let guards = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(request.thread_id)
            .await?;
        if guards.has_active_turn || guards.has_pending_interaction {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let plan = self
            .build_restore_plan(request.thread_id, request.turn_id, request.scope)
            .await?;
        let _ = validate_and_build_ops(
            &plan,
            &selected_normalized,
            request.allow_overwrite_conflicts,
        )?;
        Ok(())
    }

    /// Restores selected checkpoint files directly into a freshly created managed worktree
    /// without mutating the source thread's execution root or its SQLite checkpoint statuses.
    pub(crate) async fn restore_checkpoint_into_worktree(
        &self,
        request: &RestoreCheckpointRequest,
        target_execution_root: &Path,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;
        if !target_execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let plan = self
            .build_restore_plan(request.thread_id, request.turn_id, request.scope)
            .await?;
        let ops = validate_and_build_ops(
            &plan,
            &selected_normalized,
            request.allow_overwrite_conflicts,
        )?;
        self.apply_and_verify_ops(target_execution_root, target_execution_root, &ops, |_| {
            Ok(())
        })
        .await?;
        let now_ms = now_epoch_millis();
        let overall_status = if ops.skipped_logical_paths.is_empty() {
            CheckpointStatus::Restored
        } else {
            CheckpointStatus::PartiallyRestored
        };
        Ok(RestoreCheckpointResult {
            tx_id: Uuid::new_v4(),
            thread_id: request.thread_id,
            turn_id: request.turn_id,
            scope: request.scope,
            status: overall_status,
            restored_paths: ops.applied_logical_paths,
            skipped_paths: ops.skipped_logical_paths,
            restored_at: now_ms,
        })
    }

    /// Core transactional restore entry accepting a post-apply step before post-write verification.
    pub(super) async fn restore_checkpoint_with<F>(
        &self,
        request: RestoreCheckpointRequest,
        post_apply: F,
    ) -> Result<RestoreCheckpointResult, RuntimeError>
    where
        F: FnOnce(&Path) -> Result<(), RuntimeError> + Send + 'static,
    {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;

        let thread = self.inner.runtime.thread_record(request.thread_id).await?;
        let execution_root = thread.execution_root().to_path_buf();
        if !execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let exec_str = execution_root.to_string_lossy().into_owned();
        let tx_id = Uuid::new_v4();
        let _active_guard = self.acquire_restore_guards(
            &execution_root,
            ActiveRestoreEntry {
                tx_id,
                thread_id: request.thread_id,
                target_turn_id: request.turn_id,
                execution_root: exec_str.clone(),
                execution_root_key: normalize_identity_key(&exec_str),
                selected_file_count: selected_normalized.len() as u32,
            },
        )?;

        self.execute_restore_under_guard(
            tx_id,
            &request,
            &selected_normalized,
            &execution_root,
            post_apply,
        )
        .await
    }

    /// Acquires `WorktreeRemovalGate` transiently and registers the short per-execution-root
    /// atomic checkpoint restore lock without blocking unrelated Agent turns or Git operations.
    fn acquire_restore_guards(
        &self,
        execution_root: &Path,
        entry: ActiveRestoreEntry,
    ) -> Result<ActiveRestoreGuard, RuntimeError> {
        let removal_guard = self.inner.removal_gate.enter_operation(execution_root)?;
        let active_guard = self.inner.active_restores.try_begin(entry)?;
        drop(removal_guard);
        Ok(active_guard)
    }

    /// Runs TOCTOU verification, `pre-restore` capture, file writes, verification, and commit/rollback
    /// while holding the execution root's atomic restore lock.
    async fn execute_restore_under_guard<F>(
        &self,
        tx_id: Uuid,
        request: &RestoreCheckpointRequest,
        selected_normalized: &[String],
        execution_root: &Path,
        post_apply: F,
    ) -> Result<RestoreCheckpointResult, RuntimeError>
    where
        F: FnOnce(&Path) -> Result<(), RuntimeError> + Send + 'static,
    {
        let guards = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(request.thread_id)
            .await?;
        if guards.has_active_turn || guards.has_pending_interaction {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }

        let plan = self
            .build_restore_plan(request.thread_id, request.turn_id, request.scope)
            .await?;
        let ops = validate_and_build_ops(
            &plan,
            selected_normalized,
            request.allow_overwrite_conflicts,
        )?;

        let pre_restore_ref = pre_restore_ref_name(request.thread_id, tx_id);
        let pre_snap = self
            .capture_pre_restore_snapshot(execution_root, &pre_restore_ref)
            .await?;

        let apply_result = self
            .apply_and_verify_ops(&plan.repo_root, execution_root, &ops, post_apply)
            .await;

        match apply_result {
            Ok(()) => {
                self.commit_successful_restore(
                    tx_id,
                    request,
                    execution_root,
                    &plan,
                    &ops,
                    &pre_snap,
                )
                .await
            }
            Err(apply_err) => {
                self.rollback_failed_restore(
                    &plan.repo_root,
                    execution_root,
                    &pre_snap.commit_oid,
                    &pre_restore_ref,
                    &ops.all_concrete_paths,
                    apply_err,
                )
                .await
            }
        }
    }

    /// Captures the hidden `pre-restore` safety snapshot prior to mutating any worktree files.
    async fn capture_pre_restore_snapshot(
        &self,
        execution_root: &Path,
        pre_restore_ref: &str,
    ) -> Result<CapturedSnapshot, RuntimeError> {
        let request = CaptureSnapshotRequest {
            cwd: execution_root.to_path_buf(),
            checkpoint_ref: pre_restore_ref.to_string(),
            timeout: self.inner.policy.git_op_timeout,
            cancel: None,
        };
        let cli = Arc::clone(&self.inner.cli);
        let outcome = self
            .run_blocking("checkpoint pre-restore capture failed", move || {
                capture_checkpoint_snapshot(&cli, &request)
            })
            .await?;
        match outcome {
            CaptureOutcome::Captured(snap) => Ok(snap),
            CaptureOutcome::NonGit => Err(RuntimeError::Checkpoint(CheckpointError::Unavailable)),
        }
    }

    /// Applies worktree-only `git restore`, safe deletions, `post_apply` step, and post-write verification.
    async fn apply_and_verify_ops<F>(
        &self,
        repo_root: &Path,
        execution_root: &Path,
        ops: &ConcreteRestoreOps,
        post_apply: F,
    ) -> Result<(), RuntimeError>
    where
        F: FnOnce(&Path) -> Result<(), RuntimeError> + Send + 'static,
    {
        let cli = Arc::clone(&self.inner.cli);
        let repo = repo_root.to_path_buf();
        let exec = execution_root.to_path_buf();
        let restore_groups = ops.restore_by_commit.clone();
        let delete_paths = ops.delete_paths.clone();
        let timeout = self.inner.policy.git_op_timeout;

        self.run_blocking("checkpoint restore apply failed", move || {
            // Delete paths created after the checkpoint BEFORE restoring so file<->directory swaps never collide.
            for rel_path in &delete_paths {
                safe_delete_worktree_file(&repo, &exec, rel_path)?;
            }
            for (before_commit, entries) in &restore_groups {
                let paths: Vec<String> = entries.iter().map(|(p, _)| p.clone()).collect();
                run_git_restore_worktree(&cli, &repo, before_commit, &paths, timeout)?;
            }
            post_apply(&repo)?;
            verify_restored_worktree(&cli, &repo, &restore_groups, &delete_paths, timeout)
        })
        .await
    }

    /// Persists checkpoint statuses in one atomic transaction, rolls back disk on DB failure, and removes `pre-restore`.
    async fn commit_successful_restore(
        &self,
        tx_id: Uuid,
        request: &RestoreCheckpointRequest,
        execution_root: &Path,
        plan: &ComputedRestorePlan,
        ops: &ConcreteRestoreOps,
        pre_snap: &CapturedSnapshot,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let now_ms = now_epoch_millis();
        let selected_set: HashSet<&str> = ops
            .applied_logical_paths
            .iter()
            .map(String::as_str)
            .collect();
        let mut updates = Vec::new();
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
            if !turn_paths.iter().any(|p| {
                selected_set.contains(p.as_str())
                    || ops.already_at_baseline_paths.contains(p.as_str())
            }) {
                continue;
            }
            // Count both newly applied paths and paths already matching baseline as covered so
            // unchanged entries never downgrade a completely restored turn to `PartiallyRestored`.
            let all_covered = !turn_paths.is_empty()
                && turn_paths.iter().all(|p| {
                    selected_set.contains(p.as_str())
                        || ops.already_at_baseline_paths.contains(p.as_str())
                });
            let next_status = if all_covered {
                CheckpointStatus::Restored
            } else {
                CheckpointStatus::PartiallyRestored
            };
            updates.push((cp.turn_id, next_status));
        }

        if let Err(err) = self
            .inner
            .runtime
            .update_turn_checkpoints_status_and_broadcast(
                request.thread_id,
                &updates,
                Some(now_ms),
                now_ms,
            )
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "failed to persist restored checkpoint statuses for thread {}: {err}",
                request.thread_id
            );
            return self
                .rollback_failed_restore(
                    &plan.repo_root,
                    execution_root,
                    &pre_snap.commit_oid,
                    &pre_snap.ref_name,
                    &ops.all_concrete_paths,
                    err,
                )
                .await;
        }

        let repo_str = plan.repo_root.to_string_lossy();
        self.cleanup_orphan_checkpoint_refs(
            &repo_str,
            vec![pre_snap.ref_name.clone()],
            "pre-restore ref cleanup",
        )
        .await;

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
            restored_paths: ops.applied_logical_paths.clone(),
            skipped_paths: ops.skipped_logical_paths.clone(),
            restored_at: now_ms,
        })
    }

    /// Reverses a failed mid-way restore using the in-process `pre-restore` snapshot and cleans its ref.
    async fn rollback_failed_restore(
        &self,
        repo_root: &Path,
        execution_root: &Path,
        pre_restore_commit: &str,
        pre_restore_ref: &str,
        concrete_paths: &[String],
        apply_err: RuntimeError,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let repo = repo_root.to_path_buf();
        let exec = execution_root.to_path_buf();
        let pre_commit = pre_restore_commit.to_string();
        let pre_ref = pre_restore_ref.to_string();
        let paths = concrete_paths.to_vec();
        let timeout = self.inner.policy.git_op_timeout;

        let rollback_res = self
            .run_blocking("checkpoint automatic pre-restore rollback", move || {
                rollback_paths_to_commit(&cli, &repo, &exec, &pre_commit, &paths, timeout)?;
                let _ = delete_checkpoint_refs(&cli, &repo, &[pre_ref]);
                Ok(())
            })
            .await;

        match rollback_res {
            Ok(()) => Err(apply_err),
            Err(rb_err) => Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                format!("restore failed and automatic rollback failed: {rb_err}"),
            ))),
        }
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

/// Enforces TOCTOU conflict rules and splits selected preview entries into restore vs safe-delete operations.
fn validate_and_build_ops(
    plan: &ComputedRestorePlan,
    selected_paths: &[String],
    allow_overwrite_conflicts: bool,
) -> Result<ConcreteRestoreOps, RuntimeError> {
    let restorable = matches!(
        plan.target_status,
        CheckpointStatus::Ready | CheckpointStatus::Restored | CheckpointStatus::PartiallyRestored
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
            CheckpointRestoreFileClassification::AlreadyAtBaseline => continue,
            CheckpointRestoreFileClassification::ExternalModified if !allow_overwrite_conflicts => {
                return Err(RuntimeError::Checkpoint(
                    CheckpointError::ConflictConfirmationRequired,
                ));
            }
            _ => {}
        }
        selected_set.insert(entry.path.as_str());
        selected_entries.push(entry);
    }
    if selected_entries.is_empty() {
        return Err(RuntimeError::Checkpoint(CheckpointError::SelectionEmpty));
    }

    let already_at_baseline_paths: HashSet<String> = plan
        .entries
        .iter()
        .filter(|e| e.classification == CheckpointRestoreFileClassification::AlreadyAtBaseline)
        .map(|e| e.path.clone())
        .collect();
    let applied_logical_paths: Vec<String> =
        selected_entries.iter().map(|e| e.path.clone()).collect();
    let skipped_logical_paths: Vec<String> = plan
        .entries
        .iter()
        .filter(|e| {
            !selected_set.contains(e.path.as_str())
                && !already_at_baseline_paths.contains(e.path.as_str())
        })
        .map(|e| e.path.clone())
        .collect();

    let (all_concrete_paths, restore_by_commit, delete_paths) =
        group_restore_operations(&selected_entries);

    Ok(ConcreteRestoreOps {
        applied_logical_paths,
        already_at_baseline_paths,
        skipped_logical_paths,
        all_concrete_paths,
        restore_by_commit,
        delete_paths,
    })
}

/// Groups concrete restore and delete operations from validated preview entries by source commit.
#[expect(
    clippy::type_complexity,
    reason = "internal tuple mirrors ConcreteRestoreOps fields cleanly"
)]
fn group_restore_operations(
    selected_entries: &[&PlannedRestoreEntry],
) -> (
    Vec<String>,
    Vec<(String, Vec<(String, TreeEntry)>)>,
    Vec<String>,
) {
    let mut commit_order: Vec<String> = Vec::new();
    let mut restore_map: HashMap<String, Vec<(String, TreeEntry)>> = HashMap::new();
    let mut delete_paths: Vec<String> = Vec::new();
    let mut concrete_seen = HashSet::new();
    let mut all_concrete_paths = Vec::new();

    for entry in selected_entries {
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
                let old_commit = entry
                    .old_path_before_commit
                    .as_deref()
                    .unwrap_or(&entry.target_before_commit);
                push_restore_entry(
                    &mut commit_order,
                    &mut restore_map,
                    old_commit,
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
    (all_concrete_paths, restore_by_commit, delete_paths)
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
