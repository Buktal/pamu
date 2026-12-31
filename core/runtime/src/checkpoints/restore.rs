//! Selective worktree-only checkpoint restore, TOCTOU conflict re-verification,
//! `pre-restore` hidden snapshot capture, and automatic rollback on mid-way failure.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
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
        execute_apply_and_verify, group_restore_operations, rollback_paths_to_commit,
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
        for_new_worktree: bool,
    ) -> Result<(), RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;
        if !for_new_worktree {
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
        }
        let plan = self
            .build_restore_plan(request.thread_id, request.turn_id, request.scope)
            .await?;
        let _ = validate_and_build_ops(
            &plan,
            &selected_normalized,
            request.allow_overwrite_conflicts,
            for_new_worktree,
        )?;
        Ok(())
    }

    /// Restores selected checkpoint files directly into a freshly created managed worktree
    /// without evaluating source-workspace baseline/conflict checks or mutating source statuses.
    pub(crate) async fn restore_checkpoint_into_worktree(
        &self,
        request: &RestoreCheckpointRequest,
        target_repo_root: &Path,
        target_execution_root: &Path,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let selected_normalized = normalize_selected_paths(&request.selected_paths)?;
        if !target_repo_root.is_dir() || !target_execution_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreBlocked));
        }
        let plan = self
            .build_restore_plan(request.thread_id, request.turn_id, request.scope)
            .await?;
        let ops = validate_and_build_ops(&plan, &selected_normalized, false, true)?;
        self.apply_and_verify_ops(target_repo_root, target_execution_root, &ops, |_| Ok(()))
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

    /// Applies a `CurrentRoot` checkpoint restore while retaining the `pre-restore` snapshot ref
    /// and deferring checkpoint status persistence until the caller commits after child creation.
    pub(crate) async fn begin_staged_restore(
        &self,
        request: &RestoreCheckpointRequest,
    ) -> Result<StagedCurrentRootRestore, RuntimeError> {
        self.begin_staged_restore_with(request, |_| Ok(())).await
    }

    /// Applies a cancellation-safe `CurrentRoot` restore inside a blocking task owning `ActiveRestoreGuard`
    /// so dropping the awaiting future never releases the root lock mid-write or skips rollback.
    async fn begin_staged_restore_with<F>(
        &self,
        request: &RestoreCheckpointRequest,
        post_apply: F,
    ) -> Result<StagedCurrentRootRestore, RuntimeError>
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
        let active_guard = self.acquire_restore_guards(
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
            &selected_normalized,
            request.allow_overwrite_conflicts,
            false,
        )?;
        let pre_restore_ref = pre_restore_ref_name(request.thread_id, tx_id);
        let state = StagedRestoreInput {
            tx_id,
            request: request.clone(),
            execution_root,
            plan,
            ops,
            pre_restore_ref,
            active_guard,
        };
        let inner = Arc::clone(&self.inner);
        let handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            apply_staged_restore_blocking(state, inner, handle, post_apply)
        })
        .await
        .map_err(|err| {
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(format!(
                "checkpoint restore apply failed: {err}"
            )))
        })?
    }

    /// Commits a staged `CurrentRoot` restore's checkpoint statuses and deletes `pre-restore`
    /// inside a shielded task so caller cancellation cannot split SQLite status from disk state.
    pub(crate) async fn commit_staged_restore(
        &self,
        staged: StagedCurrentRootRestore,
    ) -> Result<RestoreCheckpointResult, RuntimeError> {
        let inner = Arc::clone(&self.inner);
        tokio::spawn(commit_staged_restore_task(inner, staged))
            .await
            .map_err(|err| {
                RuntimeError::Checkpoint(CheckpointError::RestoreFailed(format!(
                    "checkpoint restore commit task failed: {err}"
                )))
            })?
    }

    /// Rolls back a staged `CurrentRoot` restore inside a shielded task so caller cancellation
    /// mid-rollback cannot trigger a duplicate `Drop` rollback.
    pub(crate) async fn rollback_staged_restore(
        &self,
        mut staged: StagedCurrentRootRestore,
        cause: RuntimeError,
    ) -> RuntimeError {
        let inner = Arc::clone(&self.inner);
        let handle = tokio::spawn(async move {
            let s = staged.disarm().expect("staged restore already consumed");
            let err = rollback_failed_restore_inner(
                &inner,
                &s.plan.repo_root,
                &s.execution_root,
                &s.pre_snap.commit_oid,
                &s.pre_snap.ref_name,
                &s.ops.all_concrete_paths,
                s.tx_id,
                cause,
            )
            .await
            .unwrap_err();
            drop(s.active_guard);
            err
        });
        handle.await.unwrap_or_else(|join_err| {
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(format!(
                "checkpoint restore rollback task failed: {join_err}"
            )))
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
        let staged = self.begin_staged_restore_with(&request, post_apply).await?;
        self.commit_staged_restore(staged).await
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
            execute_apply_and_verify(
                &cli,
                &repo,
                &exec,
                &restore_groups,
                &delete_paths,
                timeout,
                post_apply,
            )
        })
        .await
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

struct StagedRestoreInput {
    tx_id: Uuid,
    request: RestoreCheckpointRequest,
    execution_root: PathBuf,
    plan: ComputedRestorePlan,
    ops: ConcreteRestoreOps,
    pre_restore_ref: String,
    active_guard: ActiveRestoreGuard,
}

struct StagedRestoreState {
    tx_id: Uuid,
    request: RestoreCheckpointRequest,
    execution_root: PathBuf,
    plan: ComputedRestorePlan,
    ops: ConcreteRestoreOps,
    pre_snap: CapturedSnapshot,
    active_guard: ActiveRestoreGuard,
}

/// In-flight `CurrentRoot` checkpoint restore holding its active root lock and `pre-restore` snapshot.
/// Dispatches an automatic rollback if dropped uncommitted (e.g., on task cancellation).
pub(crate) struct StagedCurrentRootRestore {
    state: Option<StagedRestoreState>,
    inner: Option<Arc<super::service::CheckpointServiceInner>>,
    tokio_handle: Option<tokio::runtime::Handle>,
}

impl StagedCurrentRootRestore {
    /// Transfers ownership of staged state and disarms automatic `Drop` rollback.
    fn disarm(&mut self) -> Option<StagedRestoreState> {
        self.inner = None;
        self.tokio_handle = None;
        self.state.take()
    }
}

impl Drop for StagedCurrentRootRestore {
    fn drop(&mut self) {
        let (Some(inner), Some(handle), Some(s)) = (
            self.inner.take(),
            self.tokio_handle.take(),
            self.state.take(),
        ) else {
            return;
        };
        let timeout = inner.policy.git_op_timeout;
        let cli = Arc::clone(&inner.cli);
        handle.spawn_blocking(move || {
            let _keep_lock = s.active_guard;
            let _ = rollback_and_cleanup_pre_restore(
                &cli,
                &s.plan.repo_root,
                &s.execution_root,
                &s.pre_snap.commit_oid,
                &s.pre_snap.ref_name,
                &s.ops.all_concrete_paths,
                timeout,
                s.tx_id,
            );
        });
    }
}

/// Enforces TOCTOU conflict rules (skipped for freshly created worktrees) and splits selected
/// preview entries into restore vs safe-delete operations.
fn validate_and_build_ops(
    plan: &ComputedRestorePlan,
    selected_paths: &[String],
    allow_overwrite_conflicts: bool,
    for_new_worktree: bool,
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
            CheckpointRestoreFileClassification::AlreadyAtBaseline if !for_new_worktree => {
                continue;
            }
            CheckpointRestoreFileClassification::ExternalModified
                if !for_new_worktree && !allow_overwrite_conflicts =>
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
    if selected_entries.is_empty() {
        return Err(RuntimeError::Checkpoint(CheckpointError::SelectionEmpty));
    }

    let already_at_baseline_paths: HashSet<String> = if for_new_worktree {
        HashSet::new()
    } else {
        plan.entries
            .iter()
            .filter(|e| e.classification == CheckpointRestoreFileClassification::AlreadyAtBaseline)
            .map(|e| e.path.clone())
            .collect()
    };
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

/// Commits staged checkpoint statuses in SQLite, disarms `Drop` rollback immediately on success
/// (before ref cleanup), and keeps `active_guard` alive until `pre-restore` ref cleanup completes.
async fn commit_staged_restore_task(
    inner: Arc<super::service::CheckpointServiceInner>,
    mut staged: StagedCurrentRootRestore,
) -> Result<RestoreCheckpointResult, RuntimeError> {
    let now_ms = now_epoch_millis();
    let updates = {
        let s = staged
            .state
            .as_ref()
            .expect("staged restore already consumed");
        build_restore_status_updates(&s.plan, &s.ops)
    };
    let (tx_id, thread_id) = {
        let s = staged
            .state
            .as_ref()
            .expect("staged restore already consumed");
        (s.tx_id, s.request.thread_id)
    };

    if let Err(err) = inner
        .runtime
        .update_turn_checkpoints_status_and_broadcast(thread_id, &updates, Some(now_ms), now_ms)
        .await
    {
        log::warn!(
            target: "pamu::checkpoints",
            "failed to persist restored checkpoint statuses for thread {thread_id}: {err}",
        );
        let s = staged.disarm().expect("staged restore already consumed");
        let res = rollback_failed_restore_inner(
            &inner,
            &s.plan.repo_root,
            &s.execution_root,
            &s.pre_snap.commit_oid,
            &s.pre_snap.ref_name,
            &s.ops.all_concrete_paths,
            tx_id,
            err,
        )
        .await;
        drop(s.active_guard);
        return res;
    }

    // Disarm immediately after SQLite commit so Drop rollback can never fire during ref cleanup.
    let s = staged.disarm().expect("staged restore already consumed");
    let cli = Arc::clone(&inner.cli);
    let repo = s.plan.repo_root.clone();
    let pre_ref = s.pre_snap.ref_name.clone();
    if let Err(err) = tokio::task::spawn_blocking(move || {
        delete_checkpoint_refs(&cli, &repo, std::slice::from_ref(&pre_ref))
    })
    .await
    .map_err(|join_err| join_err.to_string())
    .and_then(|res| res.map_err(|e| e.to_string()))
    {
        log::warn!(target: "pamu::checkpoints", "pre-restore ref cleanup failed: {err}");
    }
    drop(s.active_guard);

    let overall_status = if s.ops.skipped_logical_paths.is_empty() {
        CheckpointStatus::Restored
    } else {
        CheckpointStatus::PartiallyRestored
    };
    Ok(RestoreCheckpointResult {
        tx_id: s.tx_id,
        thread_id: s.request.thread_id,
        turn_id: s.request.turn_id,
        scope: s.request.scope,
        status: overall_status,
        restored_paths: s.ops.applied_logical_paths,
        skipped_paths: s.ops.skipped_logical_paths,
        restored_at: now_ms,
    })
}

/// Computes per-turn `Restored` vs `PartiallyRestored` checkpoint status transitions.
fn build_restore_status_updates(
    plan: &ComputedRestorePlan,
    ops: &ConcreteRestoreOps,
) -> Vec<(Uuid, CheckpointStatus)> {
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
            selected_set.contains(p.as_str()) || ops.already_at_baseline_paths.contains(p.as_str())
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
    updates
}

/// Rolls back modified paths to `pre_restore_commit`, removing `pre_restore_ref` only on success
/// so a failed rollback always keeps the safety snapshot pinned for manual recovery.
#[expect(
    clippy::too_many_arguments,
    reason = "single-source blocking rollback helper shared across drop, async rollback, and apply failure paths"
)]
pub(super) fn rollback_and_cleanup_pre_restore(
    cli: &crate::git::cli::GitCli,
    repo_root: &Path,
    execution_root: &Path,
    pre_restore_commit: &str,
    pre_restore_ref: &str,
    concrete_paths: &[String],
    timeout: std::time::Duration,
    tx_id: Uuid,
) -> Result<(), RuntimeError> {
    match rollback_paths_to_commit(
        cli,
        repo_root,
        execution_root,
        pre_restore_commit,
        concrete_paths,
        timeout,
    ) {
        Ok(()) => {
            let _ = delete_checkpoint_refs(cli, repo_root, &[pre_restore_ref.to_string()]);
            Ok(())
        }
        Err(err) => {
            log::warn!(
                target: "pamu::checkpoints",
                "rollback failed for restore {tx_id}; retaining safety ref {pre_restore_ref}: {err}"
            );
            Err(err)
        }
    }
}

/// Reverses a failed restore using the `pre-restore` snapshot and removes its hidden ref on success.
#[expect(
    clippy::too_many_arguments,
    reason = "passes transaction context and error cause directly into the shielded rollback task"
)]
async fn rollback_failed_restore_inner(
    inner: &Arc<super::service::CheckpointServiceInner>,
    repo_root: &Path,
    execution_root: &Path,
    pre_restore_commit: &str,
    pre_restore_ref: &str,
    concrete_paths: &[String],
    tx_id: Uuid,
    apply_err: RuntimeError,
) -> Result<RestoreCheckpointResult, RuntimeError> {
    let cli = Arc::clone(&inner.cli);
    let repo = repo_root.to_path_buf();
    let exec = execution_root.to_path_buf();
    let pre_commit = pre_restore_commit.to_string();
    let pre_ref = pre_restore_ref.to_string();
    let paths = concrete_paths.to_vec();
    let timeout = inner.policy.git_op_timeout;

    let rollback_res = tokio::task::spawn_blocking(move || {
        rollback_and_cleanup_pre_restore(
            &cli,
            &repo,
            &exec,
            &pre_commit,
            &pre_ref,
            &paths,
            timeout,
            tx_id,
        )
    })
    .await
    .map_err(|err| {
        RuntimeError::Checkpoint(CheckpointError::RestoreFailed(format!(
            "checkpoint automatic pre-restore rollback failed: {err}"
        )))
    })
    .and_then(|res| res);

    match rollback_res {
        Ok(()) => Err(apply_err),
        Err(rb_err) => Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
            format!("restore failed and automatic rollback failed: {rb_err}"),
        ))),
    }
}

/// Captures the `pre-restore` snapshot and applies staged restore operations on a single blocking
/// thread while owning `ActiveRestoreGuard`, so cancelling the awaiting future cannot leak an
/// orphaned `pre-restore` ref or release the root lock before rollback completes.
fn apply_staged_restore_blocking<F>(
    input: StagedRestoreInput,
    inner: Arc<super::service::CheckpointServiceInner>,
    tokio_handle: tokio::runtime::Handle,
    post_apply: F,
) -> Result<StagedCurrentRootRestore, RuntimeError>
where
    F: FnOnce(&Path) -> Result<(), RuntimeError> + Send + 'static,
{
    let cli = Arc::clone(&inner.cli);
    let timeout = inner.policy.git_op_timeout;
    let capture_req = CaptureSnapshotRequest {
        cwd: input.execution_root.clone(),
        checkpoint_ref: input.pre_restore_ref.clone(),
        timeout,
        cancel: None,
    };
    let capture_res = capture_checkpoint_snapshot(&cli, &capture_req);
    let pre_snap = match capture_res {
        Ok(CaptureOutcome::Captured(snap)) => snap,
        other => {
            // Best-effort cleanup in case Git updated the ref before returning an error.
            let _ = delete_checkpoint_refs(
                &cli,
                &input.plan.repo_root,
                std::slice::from_ref(&input.pre_restore_ref),
            );
            drop(input.active_guard);
            return Err(match other {
                Err(err) => err,
                _ => RuntimeError::Checkpoint(CheckpointError::Unavailable),
            });
        }
    };
    let state = StagedRestoreState {
        tx_id: input.tx_id,
        request: input.request,
        execution_root: input.execution_root,
        plan: input.plan,
        ops: input.ops,
        pre_snap,
        active_guard: input.active_guard,
    };
    match execute_apply_and_verify(
        &cli,
        &state.plan.repo_root,
        &state.execution_root,
        &state.ops.restore_by_commit,
        &state.ops.delete_paths,
        timeout,
        post_apply,
    ) {
        Ok(()) => Ok(StagedCurrentRootRestore {
            state: Some(state),
            inner: Some(inner),
            tokio_handle: Some(tokio_handle),
        }),
        Err(apply_err) => {
            let rb_res = rollback_and_cleanup_pre_restore(
                &cli,
                &state.plan.repo_root,
                &state.execution_root,
                &state.pre_snap.commit_oid,
                &state.pre_snap.ref_name,
                &state.ops.all_concrete_paths,
                timeout,
                state.tx_id,
            );
            drop(state);
            match rb_res {
                Ok(()) => Err(apply_err),
                Err(rb_err) => Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    format!("restore failed and automatic rollback failed: {rb_err}"),
                ))),
            }
        }
    }
}
