//! Automatic pre-turn (`before`) and post-turn (`after`) checkpoint capture lifecycle.

use std::{path::PathBuf, sync::Arc};

use pamu_provider_api::TurnStatus;
use uuid::Uuid;

use crate::{
    RuntimeError, error::CheckpointError, storage::StoredTurnCheckpoint, support::now_epoch_millis,
    workspace::normalize_identity_key,
};

use super::{
    backoff::DirectRecoveryGuard,
    diff_ops::{ComputedTurnChanges, compute_turn_changes_cancellable, delete_checkpoint_refs},
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
    service::CheckpointService,
    types::{CheckpointStatus, TurnCheckpointSummary, after_ref_name, before_ref_name},
};

/// Context carried while persisting a pre-turn `before` checkpoint capture outcome.
struct BeforeCaptureContext {
    thread_id: Uuid,
    turn_id: Uuid,
    execution_root: String,
    root_key: String,
    concurrent_sibling_turn: bool,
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
            file_count: 0,
            addition_count: 0,
            deletion_count: 0,
            error_code: self.error_code,
            error_message: self.error_message,
            concurrent_sibling_turn: false,
            restored_at: None,
            created_at: self.now_ms,
            updated_at: self.now_ms,
        }
    }
}

/// Decision returned when checking timeout-backoff state before a `before` snapshot capture.
enum BeforeBackoffDecision {
    Proceed,
    ProceedDirectRecovery(DirectRecoveryGuard),
    Skip,
}

impl CheckpointService {
    /// Evaluates timeout-backoff eligibility before a `before` capture: skips during cooldown or when
    /// another recovery attempt is active, and claims a direct post-cooldown capture once expired.
    async fn check_before_timeout_backoff(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        exec_str: &str,
        root_key: &str,
        now_ms: i64,
    ) -> BeforeBackoffDecision {
        if self.inner.timeout_backoff.is_cooling_down(root_key, now_ms) {
            self.persist_status_checkpoint(StatusCheckpointInput {
                thread_id,
                turn_id,
                execution_root: exec_str.to_string(),
                status: CheckpointStatus::SkippedTimeout,
                error_code: Some("checkpoint_baseline_timeout_backoff".into()),
                error_message: Some(
                    "Consecutive baseline captures timed out for this execution root; checkpoint skipped temporarily."
                        .into(),
                ),
                now_ms,
            })
            .await;
            return BeforeBackoffDecision::Skip;
        }
        if !self.is_in_timeout_backoff(root_key) {
            return BeforeBackoffDecision::Proceed;
        }
        if let Some(epoch) = self
            .inner
            .timeout_backoff
            .claim_due_recovery(root_key, now_ms)
        {
            return BeforeBackoffDecision::ProceedDirectRecovery(DirectRecoveryGuard::new(
                Arc::clone(&self.inner),
                root_key.to_string(),
                epoch,
            ));
        }
        self.persist_status_checkpoint(StatusCheckpointInput {
            thread_id,
            turn_id,
            execution_root: exec_str.to_string(),
            status: CheckpointStatus::SkippedTimeout,
            error_code: Some("checkpoint_baseline_timeout_backoff".into()),
            error_message: Some(
                "Consecutive baseline captures timed out for this execution root; checkpoint recovery capture in progress."
                    .into(),
            ),
            now_ms,
        })
        .await;
        BeforeBackoffDecision::Skip
    }

    /// Captures the pre-turn `before` baseline snapshot under the configured 5-second budget.
    pub(super) async fn handle_capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        execution_root: PathBuf,
        cancel: tokio_util::sync::CancellationToken,
    ) {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            _ = self.wait_for_in_flight_after(thread_id) => {}
        }
        if cancel.is_cancelled() {
            return;
        }
        let exec_str = execution_root.to_string_lossy().into_owned();
        let root_key = normalize_identity_key(&exec_str);
        let now_ms = now_epoch_millis();
        let recovery_guard = match self
            .check_before_timeout_backoff(thread_id, turn_id, &exec_str, &root_key, now_ms)
            .await
        {
            BeforeBackoffDecision::Proceed => None,
            BeforeBackoffDecision::ProceedDirectRecovery(guard) => Some(guard),
            BeforeBackoffDecision::Skip => return,
        };

        let concurrent_sibling_turn = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(thread_id)
            .await
            .is_ok_and(|guards| guards.other_active_thread_count > 0);
        if cancel.is_cancelled() {
            return;
        }
        let request = CaptureSnapshotRequest {
            cwd: execution_root,
            checkpoint_ref: before_ref_name(thread_id, turn_id),
            timeout: self.inner.policy.baseline_timeout,
            cancel: Some(cancel.clone()),
        };
        let capture_result = self
            .run_bounded_before_capture(&root_key, request, &cancel)
            .await;
        if cancel.is_cancelled() {
            if let Ok(CaptureOutcome::Captured(snap)) = capture_result {
                self.cleanup_orphan_checkpoint_refs(
                    &snap.repo_root.to_string_lossy(),
                    vec![snap.ref_name],
                    "checkpoint before cancel cleanup",
                )
                .await;
            }
            return;
        }

        self.record_before_capture_outcome(
            BeforeCaptureContext {
                thread_id,
                turn_id,
                execution_root: exec_str,
                root_key,
                concurrent_sibling_turn,
                now_ms,
            },
            capture_result,
            recovery_guard,
        )
        .await;
    }

    /// Acquires the checkpoint-capture lock and executes the `before` snapshot within `baseline_timeout`.
    async fn run_bounded_before_capture(
        &self,
        root_key: &str,
        mut request: CaptureSnapshotRequest,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<CaptureOutcome, RuntimeError> {
        let deadline = tokio::time::Instant::now() + self.inner.policy.baseline_timeout;
        let repo_res = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    "checkpoint capture cancelled".into(),
                )));
            }
            res = tokio::time::timeout_at(
                deadline,
                self.inner.cli.resolve_repository_async(&request.cwd),
            ) => res,
        };
        let git_dir_key = repo_res
            .map_err(|_| {
                RuntimeError::Checkpoint(CheckpointError::Timeout(
                    "checkpoint baseline repository resolution timed out".into(),
                ))
            })?
            .map(|repo| normalize_identity_key(&repo.git_dir.to_string_lossy()))
            .unwrap_or_else(|_| root_key.to_string());
        let cli = Arc::clone(&self.inner.cli);
        let lock_res = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    "checkpoint capture cancelled".into(),
                )));
            }
            res = tokio::time::timeout_at(
                deadline,
                self.inner.locks.lock_checkpoint_capture(&git_dir_key),
            ) => res,
        };
        match lock_res {
            Err(_) => Err(RuntimeError::Checkpoint(CheckpointError::Timeout(
                "checkpoint baseline lock wait timed out".into(),
            ))),
            Ok(dir_lock) => {
                request.timeout = deadline.saturating_duration_since(tokio::time::Instant::now());
                let res = self
                    .run_blocking("checkpoint before capture failed", move || {
                        capture_checkpoint_snapshot(&cli, &request)
                    })
                    .await;
                drop(dir_lock);
                res
            }
        }
    }

    /// Persists the `before` snapshot outcome (`capturing`, `non_git`, `skipped_timeout`, or `error`).
    async fn record_before_capture_outcome(
        &self,
        ctx: BeforeCaptureContext,
        capture_result: Result<CaptureOutcome, RuntimeError>,
        mut recovery_guard: Option<DirectRecoveryGuard>,
    ) {
        match capture_result {
            Ok(CaptureOutcome::NonGit) => {
                self.record_timeout_reset(&ctx.root_key);
                if let Some(guard) = recovery_guard.as_mut() {
                    guard.mark_settled();
                }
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
                if let Some(guard) = recovery_guard.as_mut() {
                    guard.mark_settled();
                }
                self.persist_captured_before(ctx, snap).await;
            }
            Err(err) if is_timeout_error(&err) => {
                if let Some(guard) = recovery_guard.as_mut() {
                    self.inner.timeout_backoff.finish_recovery_failure(
                        &ctx.root_key,
                        guard.epoch(),
                        now_epoch_millis(),
                    );
                    guard.mark_settled();
                } else {
                    self.record_timeout_increment(&ctx.root_key);
                }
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
            file_count: 0,
            addition_count: 0,
            deletion_count: 0,
            error_code: None,
            error_message: None,
            concurrent_sibling_turn: ctx.concurrent_sibling_turn,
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
        cancel: tokio_util::sync::CancellationToken,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let Ok(Some(existing)) = self.inner.runtime.turn_checkpoint(thread_id, turn_id).await
        else {
            return Vec::new();
        };
        if existing.status != CheckpointStatus::Capturing {
            return Vec::new();
        }
        let root_key = normalize_identity_key(&existing.execution_root);
        let Some(before_commit) = existing.before_commit.clone() else {
            return Vec::new();
        };
        let other_active_now = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(thread_id)
            .await
            .is_ok_and(|guards| guards.other_active_thread_count > 0);
        let mut existing = existing;
        existing.concurrent_sibling_turn |= other_active_now;
        let after_ref = after_ref_name(thread_id, turn_id);
        let outcome = self
            .capture_after_and_diff(
                &existing,
                &root_key,
                &before_commit,
                &after_ref,
                cancel.clone(),
            )
            .await;
        self.apply_after_capture_outcome(
            existing,
            &root_key,
            after_ref,
            outcome,
            cancel.is_cancelled(),
        )
        .await
    }

    /// Executes blocking `after` snapshot capture and direct `before -> after` diff with cancellation propagation.
    async fn capture_after_and_diff(
        &self,
        existing: &StoredTurnCheckpoint,
        root_key: &str,
        before_commit: &str,
        after_ref: &str,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError> {
        let request = CaptureSnapshotRequest {
            cwd: PathBuf::from(&existing.execution_root),
            checkpoint_ref: after_ref.to_string(),
            timeout: self.inner.policy.git_op_timeout,
            cancel: Some(cancel.clone()),
        };
        let git_dir_key = self
            .inner
            .cli
            .resolve_repository_async(&request.cwd)
            .await
            .map(|repo| normalize_identity_key(&repo.git_dir.to_string_lossy()))
            .unwrap_or_else(|_| root_key.to_string());
        let cli = Arc::clone(&self.inner.cli);
        let before_commit = before_commit.to_string();
        let _dir_lock = self.inner.locks.lock_checkpoint_capture(&git_dir_key).await;

        self.run_blocking("checkpoint after capture failed", move || {
            match capture_checkpoint_snapshot(&cli, &request)? {
                CaptureOutcome::NonGit => Ok(None),
                CaptureOutcome::Captured(snap) => {
                    let changes = compute_turn_changes_cancellable(
                        &cli,
                        &snap.repo_root,
                        &before_commit,
                        &snap.commit_oid,
                        Some(&cancel),
                    )?;
                    Ok(Some((snap, changes)))
                }
            }
        })
        .await
    }

    /// Cleans hidden `before`/`after` refs for a cancelled capture and settles the record as `Empty`.
    async fn apply_cancelled_after_outcome(
        &self,
        record: &mut StoredTurnCheckpoint,
        after_ref: String,
    ) {
        let mut refs = vec![after_ref.clone()];
        if let Some(b_ref) = record.before_ref.clone() {
            refs.push(b_ref);
        }
        let refs_cleared = match record.repo_root.clone() {
            Some(repo_root) => {
                self.cleanup_orphan_checkpoint_refs(&repo_root, refs, "checkpoint cancel cleanup")
                    .await
            }
            None => true,
        };
        record.status = CheckpointStatus::Empty;
        if refs_cleared {
            record.before_ref = None;
            record.before_commit = None;
            record.after_ref = None;
            record.after_commit = None;
        } else {
            record.after_ref = Some(after_ref);
        }
        record.error_code = None;
        record.error_message = None;
    }

    /// Persists the final post-turn checkpoint record (`ready`, `empty`, `non_git`, or `error`),
    /// runs 64-checkpoint FIFO pruning when `ready`, and returns deferred broadcast summaries.
    async fn apply_after_capture_outcome(
        &self,
        mut record: StoredTurnCheckpoint,
        root_key: &str,
        after_ref: String,
        outcome: Result<Option<(CapturedSnapshot, ComputedTurnChanges)>, RuntimeError>,
        cancelled: bool,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let thread_id = record.thread_id;
        let now_ms = now_epoch_millis();
        let mut should_prune = false;

        if cancelled {
            self.apply_cancelled_after_outcome(&mut record, after_ref)
                .await;
        } else {
            match outcome {
                Ok(None) => {
                    self.record_timeout_reset(root_key);
                    record.status = CheckpointStatus::NonGit;
                    record.before_ref = None;
                    record.before_commit = None;
                }
                Ok(Some((snap, changes))) if changes.file_count == 0 => {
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
                    record.file_count = changes.file_count;
                    record.addition_count = changes.addition_count;
                    record.deletion_count = changes.deletion_count;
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
        record.file_count = 0;
        record.addition_count = 0;
        record.deletion_count = 0;
        record.error_code = None;
        record.error_message = None;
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
        let mut refs_to_clean = Vec::new();
        if let Some(b_ref) = existing.before_ref.clone() {
            refs_to_clean.push(b_ref);
        }
        refs_to_clean.push(after_ref_name(thread_id, turn_id));
        let refs_cleared = match existing.repo_root.clone() {
            Some(repo_root) => {
                self.cleanup_orphan_checkpoint_refs(
                    &repo_root,
                    refs_to_clean,
                    "checkpoint abort_before ref delete",
                )
                .await
            }
            None => true,
        };
        if !refs_cleared {
            return;
        }
        existing.status = CheckpointStatus::Empty;
        existing.before_ref = None;
        existing.before_commit = None;
        existing.after_ref = None;
        existing.after_commit = None;
        existing.updated_at = now_epoch_millis();
        if let Err(err) = self
            .inner
            .runtime
            .upsert_turn_checkpoint_and_broadcast(&existing, true)
            .await
        {
            log::warn!(
                target: "pamu::checkpoints",
                "checkpoint abort_before DB update failed for turn {}: {err}",
                turn_id
            );
        }
    }
}

/// Returns whether `error` represents a checkpoint Git subprocess or deadline timeout.
fn is_timeout_error(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Checkpoint(CheckpointError::Timeout(_)))
}
