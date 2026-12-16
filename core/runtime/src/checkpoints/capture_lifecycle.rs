//! Automatic pre-turn (`before`) and post-turn (`after`) checkpoint capture lifecycle,
//! consecutive baseline timeout backoff, 64-checkpoint FIFO pruning, and thread/workspace
//! hidden Git ref cleanup.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::CheckpointError,
    model::TurnStatus,
    storage::{StoredCheckpointRef, StoredTurnCheckpoint},
    support::now_epoch_millis,
    workspace::normalize_identity_key,
};

use super::{
    diff_ops::{
        ComputedTurnChanges, compute_turn_changes, delete_checkpoint_refs, list_checkpoint_refs,
    },
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
    service::{BASELINE_TIMEOUT_BACKOFF_THRESHOLD, CheckpointService},
    types::{
        CheckpointStatus, TurnCheckpointSummary, after_ref_name, before_ref_name, thread_ref_prefix,
    },
};

/// Context carried while persisting a pre-turn `before` checkpoint capture outcome.
struct BeforeCaptureContext {
    thread_id: Uuid,
    turn_id: Uuid,
    execution_root: String,
    root_key: String,
    now_ms: i64,
}

/// Parameters for persisting a status-only `StoredTurnCheckpoint` without Git ref coordinates.
struct StatusCheckpointInput {
    thread_id: Uuid,
    turn_id: Uuid,
    execution_root: String,
    status: CheckpointStatus,
    error_code: Option<String>,
    error_message: Option<String>,
    now_ms: i64,
}

impl StatusCheckpointInput {
    /// Converts this status-only input into a persistable `StoredTurnCheckpoint` row.
    fn into_record(self) -> StoredTurnCheckpoint {
        StoredTurnCheckpoint {
            turn_id: self.turn_id,
            thread_id: self.thread_id,
            execution_root: self.execution_root,
            repo_root: None,
            status: self.status,
            before_ref: None,
            before_commit: None,
            before_head: None,
            after_ref: None,
            after_commit: None,
            after_head: None,
            files: Vec::new(),
            total_files: 0,
            total_additions: 0,
            total_deletions: 0,
            error_code: self.error_code,
            error_message: self.error_message,
            restored_at: None,
            created_at: self.now_ms,
            updated_at: self.now_ms,
        }
    }
}

impl CheckpointService {
    /// Captures the pre-turn `before` baseline snapshot under the configured 5-second budget.
    pub(super) async fn handle_capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        execution_root: PathBuf,
    ) {
        let exec_str = execution_root.to_string_lossy().into_owned();
        let root_key = normalize_identity_key(&exec_str);
        let now_ms = now_epoch_millis();

        if self.is_in_timeout_backoff(&root_key) {
            self.persist_status_checkpoint(StatusCheckpointInput {
                thread_id,
                turn_id,
                execution_root: exec_str,
                status: CheckpointStatus::SkippedTimeout,
                error_code: Some("checkpoint_baseline_timeout_backoff".into()),
                error_message: Some(
                    "Consecutive baseline captures timed out for this execution root; checkpoint skipped temporarily."
                        .into(),
                ),
                now_ms,
            })
            .await;
            return;
        }

        let request = CaptureSnapshotRequest {
            cwd: execution_root,
            checkpoint_ref: before_ref_name(thread_id, turn_id),
            timeout: self.inner.policy.baseline_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let capture_result = self
            .run_blocking("checkpoint before capture failed", move || {
                capture_checkpoint_snapshot(&cli, &request)
            })
            .await;

        self.record_before_capture_outcome(
            BeforeCaptureContext {
                thread_id,
                turn_id,
                execution_root: exec_str,
                root_key,
                now_ms,
            },
            capture_result,
        )
        .await;
    }

    /// Persists the `before` snapshot outcome (`capturing`, `non_git`, `skipped_timeout`, or `error`).
    async fn record_before_capture_outcome(
        &self,
        ctx: BeforeCaptureContext,
        capture_result: Result<CaptureOutcome, RuntimeError>,
    ) {
        match capture_result {
            Ok(CaptureOutcome::NonGit) => {
                self.record_timeout_reset(&ctx.root_key);
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::NonGit,
                    error_code: None,
                    error_message: None,
                    now_ms: ctx.now_ms,
                })
                .await;
            }
            Ok(CaptureOutcome::Captured(snap)) => {
                self.record_timeout_reset(&ctx.root_key);
                self.persist_captured_before(ctx, snap).await;
            }
            Err(err) if is_timeout_error(&err) => {
                self.record_timeout_increment(&ctx.root_key);
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::SkippedTimeout,
                    error_code: Some("checkpoint_baseline_timeout".into()),
                    error_message: Some(
                        "Pre-turn baseline capture timed out; checkpoint skipped for this turn."
                            .into(),
                    ),
                    now_ms: ctx.now_ms,
                })
                .await;
            }
            Err(err) => {
                self.persist_status_checkpoint(StatusCheckpointInput {
                    thread_id: ctx.thread_id,
                    turn_id: ctx.turn_id,
                    execution_root: ctx.execution_root,
                    status: CheckpointStatus::Error,
                    error_code: Some(err.code().as_str().to_string()),
                    error_message: Some(err.summary().to_string()),
                    now_ms: ctx.now_ms,
                })
                .await;
            }
        }
    }

    /// Persists a captured `before` snapshot row and deletes the orphaned Git ref on DB write failure.
    async fn persist_captured_before(&self, ctx: BeforeCaptureContext, snap: CapturedSnapshot) {
        let mut record = StoredTurnCheckpoint {
            turn_id: ctx.turn_id,
            thread_id: ctx.thread_id,
            execution_root: ctx.execution_root,
            repo_root: Some(snap.repo_root.to_string_lossy().into_owned()),
            status: CheckpointStatus::Capturing,
            before_ref: Some(snap.ref_name),
            before_commit: Some(snap.commit_oid),
            before_head: snap.head_oid,
            after_ref: None,
            after_commit: None,
            after_head: None,
            files: Vec::new(),
            total_files: 0,
            total_additions: 0,
            total_deletions: 0,
            error_code: None,
            error_message: None,
            restored_at: None,
            created_at: ctx.now_ms,
            updated_at: ctx.now_ms,
        };
        if let Err(err) = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, false)
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "checkpoint before upsert failed for turn {}: {err}",
                record.turn_id
            );
            if let (Some(repo_root), Some(b_ref)) =
                (record.repo_root.as_deref(), record.before_ref.take())
            {
                self.cleanup_orphan_checkpoint_refs(
                    repo_root,
                    vec![b_ref],
                    "checkpoint before upsert compensation",
                )
                .await;
            }
        }
    }

    /// Persists a status-only checkpoint record (without Git refs) and broadcasts `TurnCheckpointUpdated`.
    async fn persist_status_checkpoint(&self, input: StatusCheckpointInput) {
        let record = input.into_record();
        if let Err(err) = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, true)
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "checkpoint status upsert failed for turn {}: {err}",
                record.turn_id
            );
        }
    }

    /// Deletes orphan hidden Git checkpoint refs, logging a warning if Git cleanup fails.
    pub(super) async fn cleanup_orphan_checkpoint_refs(
        &self,
        repo_root: &str,
        refs: Vec<String>,
        context: &'static str,
    ) -> bool {
        if refs.is_empty() {
            return true;
        }
        let cli = Arc::clone(&self.inner.cli);
        let repo = PathBuf::from(repo_root);
        match self
            .run_blocking(context, move || delete_checkpoint_refs(&cli, &repo, &refs))
            .await
        {
            Ok(_) => true,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "{context} failed: {err}");
                false
            }
        }
    }

    /// Captures the post-turn `after` snapshot, attributes changes, clears empty refs, prunes FIFO,
    /// and returns `(turn_id, summary)` updates for synchronous broadcast right after terminal `TurnState`.
    pub(super) async fn handle_capture_after(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        _terminal_status: TurnStatus,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let Ok(Some(existing)) = self.inner.runtime.turn_checkpoint(thread_id, turn_id).await
        else {
            return Vec::new();
        };
        let root_key = normalize_identity_key(&existing.execution_root);

        if existing.status == CheckpointStatus::SkippedTimeout {
            self.probe_timeout_backoff_recovery(&existing.execution_root, &root_key, thread_id)
                .await;
            return Vec::new();
        }
        if existing.status != CheckpointStatus::Capturing {
            return Vec::new();
        }
        let Some(before_commit) = existing.before_commit.clone() else {
            return Vec::new();
        };
        let after_ref = after_ref_name(thread_id, turn_id);
        let outcome = self
            .capture_after_and_diff(&existing, &before_commit, &after_ref)
            .await;
        self.apply_after_capture_outcome(existing, &root_key, after_ref, outcome)
            .await
    }

    /// Executes blocking `after` snapshot capture and direct `before -> after` diff.
    async fn capture_after_and_diff(
        &self,
        existing: &StoredTurnCheckpoint,
        before_commit: &str,
        after_ref: &str,
    ) -> Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError> {
        let request = CaptureSnapshotRequest {
            cwd: PathBuf::from(&existing.execution_root),
            checkpoint_ref: after_ref.to_string(),
            timeout: self.inner.policy.git_op_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let before_commit = before_commit.to_string();

        self.run_blocking("checkpoint after capture failed", move || {
            match capture_checkpoint_snapshot(&cli, &request)? {
                CaptureOutcome::NonGit => Ok(None),
                CaptureOutcome::Captured(snap) => {
                    let changes = compute_turn_changes(
                        &cli,
                        &snap.repo_root,
                        &before_commit,
                        &snap.commit_oid,
                    )?;
                    Ok(Some((snap, changes)))
                }
            }
        })
        .await
    }

    /// Persists the final post-turn checkpoint record (`ready`, `empty`, `non_git`, or `error`),
    /// runs 64-checkpoint FIFO pruning when `ready`, and returns deferred broadcast summaries.
    async fn apply_after_capture_outcome(
        &self,
        mut record: StoredTurnCheckpoint,
        root_key: &str,
        after_ref: String,
        outcome: Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError>,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let thread_id = record.thread_id;
        let now_ms = now_epoch_millis();
        let mut should_prune = false;

        match outcome {
            Ok(None) => {
                self.record_timeout_reset(root_key);
                record.status = CheckpointStatus::NonGit;
                record.before_ref = None;
                record.before_commit = None;
            }
            Ok(Some((snap, changes))) if changes.total_files == 0 => {
                self.record_timeout_reset(root_key);
                self.apply_empty_after_outcome(&mut record, snap).await;
            }
            Ok(Some((snap, changes))) => {
                self.record_timeout_reset(root_key);
                record.repo_root = Some(snap.repo_root.to_string_lossy().into_owned());
                record.status = CheckpointStatus::Ready;
                record.after_ref = Some(snap.ref_name);
                record.after_commit = Some(snap.commit_oid);
                record.after_head = snap.head_oid;
                record.files = changes.files;
                record.total_files = changes.total_files;
                record.total_additions = changes.total_additions;
                record.total_deletions = changes.total_deletions;
                record.error_code = None;
                record.error_message = None;
                should_prune = true;
            }
            Err(err) => {
                let refs_cleared = match (record.repo_root.clone(), record.before_ref.clone()) {
                    (Some(repo_root), Some(b_ref)) => {
                        self.cleanup_orphan_checkpoint_refs(
                            &repo_root,
                            vec![b_ref, after_ref],
                            "checkpoint error cleanup",
                        )
                        .await
                    }
                    _ => true,
                };
                record.status = CheckpointStatus::Error;
                if refs_cleared {
                    record.before_ref = None;
                    record.after_ref = None;
                }
                record.error_code = Some(err.code().as_str().to_string());
                record.error_message = Some(err.summary().to_string());
            }
        }
        record.updated_at = now_ms;
        let mut broadcasts = Vec::new();
        if let Err(err) = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&record, false)
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "checkpoint after upsert failed for turn {}: {err}",
                record.turn_id
            );
            if let Some(repo_root) = record.repo_root.as_deref()
                && let Some(a_ref) = record.after_ref.take()
            {
                self.cleanup_orphan_checkpoint_refs(
                    repo_root,
                    vec![a_ref],
                    "checkpoint after upsert compensation",
                )
                .await;
            }
            return broadcasts;
        }
        broadcasts.push((record.turn_id, record.to_summary()));
        if should_prune {
            broadcasts.extend(self.prune_thread_checkpoints_if_needed(thread_id).await);
        }
        broadcasts
    }

    /// Cleans hidden refs for a zero-change turn and updates `record` as `Empty`, keeping refs tracked if cleanup fails.
    async fn apply_empty_after_outcome(
        &self,
        record: &mut StoredTurnCheckpoint,
        snap: CapturedSnapshot,
    ) {
        let repo_str = snap.repo_root.to_string_lossy().into_owned();
        let mut refs = vec![snap.ref_name.clone()];
        if let Some(b_ref) = record.before_ref.clone() {
            refs.push(b_ref);
        }
        let refs_cleared = self
            .cleanup_orphan_checkpoint_refs(&repo_str, refs, "checkpoint empty cleanup")
            .await;
        record.repo_root = Some(repo_str);
        record.status = CheckpointStatus::Empty;
        if refs_cleared {
            record.before_ref = None;
            record.before_commit = None;
            record.after_ref = None;
            record.after_commit = None;
        } else {
            record.after_ref = Some(snap.ref_name);
            record.after_commit = Some(snap.commit_oid);
        }
        record.after_head = snap.head_oid;
        record.files = Vec::new();
        record.total_files = 0;
        record.total_additions = 0;
        record.total_deletions = 0;
        record.error_code = None;
        record.error_message = None;
    }

    /// Probes whether an execution root in consecutive-timeout backoff has recovered on terminal turn settle.
    async fn probe_timeout_backoff_recovery(
        &self,
        execution_root: &str,
        root_key: &str,
        thread_id: Uuid,
    ) {
        let probe_ref = format!(
            "{}/probe-{}",
            thread_ref_prefix(thread_id).trim_end_matches('/'),
            Uuid::new_v4()
        );
        let request = CaptureSnapshotRequest {
            cwd: PathBuf::from(execution_root),
            checkpoint_ref: probe_ref.clone(),
            timeout: self.inner.policy.baseline_timeout,
        };
        let cli = Arc::clone(&self.inner.cli);
        let ok = self
            .run_blocking("checkpoint timeout recovery probe", move || {
                match capture_checkpoint_snapshot(&cli, &request)? {
                    CaptureOutcome::Captured(snap) => {
                        let _ = delete_checkpoint_refs(&cli, &snap.repo_root, &[probe_ref]);
                        Ok(true)
                    }
                    CaptureOutcome::NonGit => Ok(true),
                }
            })
            .await
            .unwrap_or(false);
        if ok {
            self.record_timeout_reset(root_key);
        }
    }

    /// Cleans up an orphaned `before` snapshot when a turn was cancelled before provider dispatch.
    pub(super) async fn handle_abort_before(&self, thread_id: Uuid, turn_id: Uuid) {
        let Ok(Some(mut existing)) = self.inner.runtime.turn_checkpoint(thread_id, turn_id).await
        else {
            return;
        };
        if existing.status != CheckpointStatus::Capturing {
            return;
        }
        let refs_cleared = match (existing.repo_root.clone(), existing.before_ref.clone()) {
            (Some(repo_root), Some(b_ref)) => {
                self.cleanup_orphan_checkpoint_refs(
                    &repo_root,
                    vec![b_ref],
                    "checkpoint abort_before ref delete",
                )
                .await
            }
            _ => true,
        };
        if !refs_cleared {
            return;
        }
        existing.status = CheckpointStatus::Empty;
        existing.before_ref = None;
        existing.before_commit = None;
        existing.updated_at = now_epoch_millis();
        if let Err(err) = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&existing, false)
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "checkpoint abort_before DB update failed for turn {}: {err}",
                turn_id
            );
        }
    }

    /// Enforces FIFO checkpoint pruning per repository so SQLite only marks pruned those turns
    /// whose Git hidden refs actually succeeded in deleting (avoiding multi-repo DB/Git desync).
    async fn prune_thread_checkpoints_if_needed(
        &self,
        thread_id: Uuid,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let all_rows = match self.inner.runtime.list_thread_checkpoints(thread_id).await {
            Ok(rows) => rows,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO list failed: {err}");
                return Vec::new();
            }
        };
        let plan =
            collect_fifo_prune_batches(&all_rows, self.inner.policy.max_checkpoints_per_thread);
        if plan.db_only_turn_ids.is_empty() && plan.repo_batches.is_empty() {
            return Vec::new();
        }

        let mut prunable_turn_ids = plan.db_only_turn_ids;
        let cli = Arc::clone(&self.inner.cli);
        let repo_batches = plan.repo_batches;
        let deleted_repo_turn_ids = match self
            .run_blocking("checkpoint fifo prune refs", move || {
                let mut deleted_turn_ids = Vec::new();
                for (repo_root, batch) in repo_batches {
                    if !repo_root.is_dir() {
                        deleted_turn_ids.extend_from_slice(&batch.turn_ids);
                        continue;
                    }
                    match delete_checkpoint_refs(&cli, &repo_root, &batch.refs) {
                        Ok(_) => deleted_turn_ids.extend_from_slice(&batch.turn_ids),
                        Err(err) => log::warn!(
                            target: "pamu::checkpoints",
                            "checkpoint FIFO ref delete failed for {}: {err}",
                            repo_root.display()
                        ),
                    }
                }
                Ok(deleted_turn_ids)
            })
            .await
        {
            Ok(ids) => ids,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO prune task failed: {err}");
                return Vec::new();
            }
        };

        prunable_turn_ids.extend(deleted_repo_turn_ids);
        if prunable_turn_ids.is_empty() {
            return Vec::new();
        }
        match self
            .inner
            .runtime
            .mark_turn_checkpoints_pruned(thread_id, &prunable_turn_ids, now_epoch_millis())
            .await
        {
            Ok(summaries) => summaries,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO DB prune update failed: {err}");
                Vec::new()
            }
        }
    }

    /// Batch-deletes all hidden Git refs owned by `thread_ids`.
    pub(super) async fn handle_cleanup_threads(
        &self,
        thread_ids: Vec<Uuid>,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint thread cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, HashSet<String>> = HashMap::new();
                for item in collected_refs {
                    refs_by_repo
                        .entry(PathBuf::from(item.repo_root))
                        .or_default()
                        .insert(item.ref_name);
                }
                for (repo_root, mut refs) in refs_by_repo {
                    if !repo_root.is_dir() {
                        continue;
                    }
                    for &thread_id in &thread_ids {
                        if let Ok(extra) =
                            list_checkpoint_refs(&cli, &repo_root, &thread_ref_prefix(thread_id))
                        {
                            refs.extend(extra);
                        }
                    }
                    let ref_list: Vec<String> = refs.into_iter().collect();
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &ref_list);
                }
                Ok(())
            })
            .await;
    }

    /// Batch-deletes any hidden Git refs owned by a removed workspace.
    pub(super) async fn handle_cleanup_workspace(
        &self,
        _workspace_path: PathBuf,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        if collected_refs.is_empty() {
            return;
        }
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint workspace cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, Vec<String>> = HashMap::new();
                for item in collected_refs {
                    refs_by_repo
                        .entry(PathBuf::from(item.repo_root))
                        .or_default()
                        .push(item.ref_name);
                }
                for (repo_root, refs) in refs_by_repo {
                    if repo_root.is_dir() {
                        let _ = delete_checkpoint_refs(&cli, &repo_root, &refs);
                    }
                }
                Ok(())
            })
            .await;
    }

    /// Returns whether `root_key` has hit the consecutive baseline timeout backoff threshold.
    fn is_in_timeout_backoff(&self, root_key: &str) -> bool {
        self.inner
            .consecutive_timeouts
            .lock()
            .expect("lock poisoned")
            .get(root_key)
            .copied()
            .unwrap_or(0)
            >= BASELINE_TIMEOUT_BACKOFF_THRESHOLD
    }

    /// Increments the consecutive baseline timeout count for `root_key`.
    fn record_timeout_increment(&self, root_key: &str) {
        let mut map = self
            .inner
            .consecutive_timeouts
            .lock()
            .expect("lock poisoned");
        let counter = map.entry(root_key.to_string()).or_insert(0);
        *counter = counter.saturating_add(1);
    }

    /// Resets the consecutive baseline timeout backoff counter for `root_key`.
    fn record_timeout_reset(&self, root_key: &str) {
        self.inner
            .consecutive_timeouts
            .lock()
            .expect("lock poisoned")
            .remove(root_key);
    }
}

/// Returns whether `error` represents a checkpoint Git subprocess or deadline timeout.
fn is_timeout_error(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Checkpoint(CheckpointError::Timeout(_)))
}

/// Overflow checkpoint turn IDs and hidden refs grouped for one repository root.
struct RepoPruneBatch {
    turn_ids: Vec<Uuid>,
    refs: Vec<String>,
}

/// Partitioned FIFO prune plan separating ref-less rows from repo-backed batches.
struct FifoPrunePlan {
    db_only_turn_ids: Vec<Uuid>,
    repo_batches: HashMap<PathBuf, RepoPruneBatch>,
}

/// Groups overflow `ready`/`restored` checkpoints past `retain_limit` into ref-less turn IDs and per-repo ref batches.
fn collect_fifo_prune_batches(
    all_rows: &[StoredTurnCheckpoint],
    retain_limit: usize,
) -> FifoPrunePlan {
    let retained: Vec<&StoredTurnCheckpoint> = all_rows
        .iter()
        .filter(|row| {
            matches!(
                row.status,
                CheckpointStatus::Ready
                    | CheckpointStatus::PartiallyRestored
                    | CheckpointStatus::Restored
            ) && (row.before_ref.is_some() || row.after_ref.is_some())
        })
        .collect();
    if retained.len() <= retain_limit {
        return FifoPrunePlan {
            db_only_turn_ids: Vec::new(),
            repo_batches: HashMap::new(),
        };
    }

    let mut db_only_turn_ids = Vec::new();
    let mut repo_batches: HashMap<PathBuf, RepoPruneBatch> = HashMap::new();
    for row in &retained[retain_limit..] {
        let Some(repo_root) = row.repo_root.as_deref() else {
            db_only_turn_ids.push(row.turn_id);
            continue;
        };
        let entry = repo_batches
            .entry(PathBuf::from(repo_root))
            .or_insert_with(|| RepoPruneBatch {
                turn_ids: Vec::new(),
                refs: Vec::new(),
            });
        entry.turn_ids.push(row.turn_id);
        entry.refs.extend(row.before_ref.iter().cloned());
        entry.refs.extend(row.after_ref.iter().cloned());
    }
    FifoPrunePlan {
        db_only_turn_ids,
        repo_batches,
    }
}
