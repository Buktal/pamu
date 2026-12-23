//! Off-lock turn snapshot loading, input/reference validation, attachment commit/rollback,
//! cancellation-safe startup slot guards, and write-lease / post-compaction queue staging.

use std::sync::Weak;

use pamu_provider_api::{TurnInput, TurnStatus, WorkspaceBinding, WorkspaceReference};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::ClaimedBatch,
    model::{Thread, Turn},
    runtime::{
        compaction::MAX_POST_COMPACTION_TURNS_PER_THREAD,
        state::{RuntimeInner, State},
        write_lease::{LeaseAcquisition, lease_key_for_thread},
    },
    workspace_files::{
        validate_remote_workspace_references,
        validate_workspace_references as validate_workspace_references_sync,
    },
};

/// Cancellation-safe RAII guard ensuring `State::starting_send_turns` is cleared and any
/// persisted unstarted turn row is deleted if `send_turn` returns early or is dropped mid-await.
pub(super) struct StartingSendTurnGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    persisted_turn_id: Option<Uuid>,
    armed: bool,
}

impl StartingSendTurnGuard {
    /// Arms the guard for `thread_id`.
    pub(super) fn new(weak_inner: Weak<RuntimeInner>, thread_id: Uuid) -> Self {
        Self {
            weak_inner,
            thread_id,
            persisted_turn_id: None,
            armed: true,
        }
    }

    /// Records that `turn_id` has been enqueued for SQLite insertion before live publication.
    pub(super) fn mark_turn_persisted(&mut self, turn_id: Uuid) {
        self.persisted_turn_id = Some(turn_id);
    }

    /// Clears the tracked persisted turn once rolled back or published into live runtime state.
    pub(super) fn clear_turn_persisted(&mut self) {
        self.persisted_turn_id = None;
    }

    /// Disarms the guard once `thread_id` has been explicitly removed from `starting_send_turns`.
    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StartingSendTurnGuard {
    /// Clears `thread_id` from `starting_send_turns` and rolls back any unstarted turn on drop.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let thread_id = self.thread_id;
        if let Some(turn_id) = self.persisted_turn_id.take() {
            inner
                .store
                .enqueue_write_detached("rollback cancelled unstarted turn", move |store| {
                    store.delete_unstarted_turn(thread_id, turn_id)
                });
        }
        if let Ok(mut state) = inner.state.try_lock() {
            state.starting_send_turns.remove(&thread_id);
        } else if let Some(handle) = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| inner.tokio_handle.get().cloned())
        {
            let tracker = inner.task_tracker.clone();
            tracker.spawn_on(
                async move {
                    inner
                        .state
                        .lock()
                        .await
                        .starting_send_turns
                        .remove(&thread_id);
                },
                &handle,
            );
        }
    }
}

/// Snapshot read off-lock before validating and persisting a `send_turn` submission.
pub(super) struct SendTurnStoreSnapshot {
    pub record: Thread,
    pub existing_turn: Option<Turn>,
    pub next_ordinal: u32,
    pub db_seq: i64,
}

/// Reads thread metadata, idempotency row, next ordinal, and sequence off-lock in one WAL query.
pub(super) async fn load_send_turn_snapshot(
    inner: &RuntimeInner,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Result<SendTurnStoreSnapshot, RuntimeError> {
    inner
        .store
        .read(move |store| {
            let record = store.thread(thread_id)?;
            let existing_turn = store.turn(thread_id, turn_id)?;
            let next_ordinal = store.next_turn_ordinal(thread_id)?;
            let db_seq = store.thread_seq(thread_id)?;
            Ok(SendTurnStoreSnapshot {
                record,
                existing_turn,
                next_ordinal,
                db_seq,
            })
        })
        .await
}

/// Validates archive status and idempotent duplicate retry semantics against a loaded snapshot.
pub(super) fn check_snapshot_idempotency(
    snapshot: &SendTurnStoreSnapshot,
    prompt: &str,
) -> Result<bool, RuntimeError> {
    if snapshot.record.archived_at.is_some() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
        ));
    }
    if let Some(previous) = &snapshot.existing_turn {
        return (previous.prompt == prompt)
            .then_some(false)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::CommandConflict,
            ));
    }
    Ok(true)
}

/// Validates local worktree root availability and file references off-lock before claiming attachments.
pub(super) async fn validate_turn_execution_inputs_off_lock(
    binding: WorkspaceBinding,
    record: &Thread,
    references: Vec<WorkspaceReference>,
) -> Result<(), RuntimeError> {
    let has_worktree = record.worktree_path.is_some();
    let execution_root = record.execution_root().to_path_buf();
    tokio::task::spawn_blocking(move || {
        if binding == WorkspaceBinding::Local && has_worktree && !execution_root.is_dir() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorktreeRootUnavailable,
            ));
        }
        if !references.is_empty() {
            match binding {
                WorkspaceBinding::Local => {
                    let results = validate_workspace_references_sync(&execution_root, &references)?;
                    if results.iter().any(|item| !item.valid) {
                        return Err(RuntimeError::WorkspaceFile(
                            crate::error::WorkspaceFileError::InvalidReference,
                        ));
                    }
                }
                WorkspaceBinding::Remote => {
                    validate_remote_workspace_references(&references)?;
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|err| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            format!("turn input validation task failed: {err}"),
        )))
    })?
}

/// Runs `AttachmentManager::rollback_claimed` on a blocking thread off-lock.
pub(super) async fn rollback_claimed_off_lock(inner: &RuntimeInner, batch: ClaimedBatch) {
    let attachments = inner.attachments.clone();
    let _ = tokio::task::spawn_blocking(move || attachments.rollback_claimed(&batch)).await;
}

/// Runs `AttachmentManager::commit_claimed` on a tracked blocking task off-lock so cancellation
/// of `send_turn` cannot strand claimed attachments on disk.
pub(super) async fn commit_claimed_off_lock(inner: &RuntimeInner, batch: ClaimedBatch) {
    let attachments = inner.attachments.clone();
    let _ = inner
        .task_tracker
        .spawn_blocking(move || attachments.commit_claimed(&batch))
        .await;
}

/// Checks whether `thread_id` has active or queued work other than the current `send_turn` reservation.
fn has_other_active_or_queued_turn(state: &State, thread_id: Uuid) -> bool {
    state
        .connections
        .get(&thread_id)
        .is_some_and(|connection| connection.turn.is_some())
        || state.live_turns.contains_key(&thread_id)
        || state.pre_dispatch_turns.contains_key(&thread_id)
        || state.write_leases.has_queued_turn(thread_id)
        || state.compactions.is_promoting(thread_id)
}

/// Placement chosen under `State` lock right before live publication.
pub(super) enum TurnPlacement {
    PostCompaction,
    ImmediateOrQueued { initial_status: TurnStatus },
}

/// Validates under `State` lock that `thread_id` is mutable and eligible to accept a new turn,
/// without mutating `write_leases` or `compactions` before off-lock SQLite persistence succeeds.
pub(super) fn validate_turn_can_stage(state: &State, thread_id: Uuid) -> Result<(), RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    if state.compactions.is_starting(thread_id) {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    let queue_behind_compaction = state.compactions.is_dedicated_compaction_active(thread_id)
        && !state.write_leases.has_queued_turn(thread_id);
    if has_other_active_or_queued_turn(state, thread_id) && !queue_behind_compaction {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    if queue_behind_compaction
        && state
            .compactions
            .post_compaction_turns
            .get(&thread_id)
            .is_some_and(|queue| queue.len() >= MAX_POST_COMPACTION_TURNS_PER_THREAD)
    {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    Ok(())
}

/// Stages lease/queue placement and builds the published `Turn` row under the same `State` lock
/// that immediately inserts `live_turns` / `post_compaction_turns` and broadcasts `TurnAdded`.
pub(super) fn stage_turn_placement(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    record: &Thread,
    next_ordinal: u32,
    input: &TurnInput,
    now_ms: i64,
) -> Result<(Turn, TurnPlacement), RuntimeError> {
    validate_turn_can_stage(state, thread_id)?;
    let queue_behind_compaction = state.compactions.is_dedicated_compaction_active(thread_id)
        && !state.write_leases.has_queued_turn(thread_id);
    if queue_behind_compaction {
        let turn = build_standard_turn(
            turn_id,
            next_ordinal,
            record,
            input,
            TurnStatus::Queued,
            None,
            now_ms,
        );
        return Ok((turn, TurnPlacement::PostCompaction));
    }

    let lease_result = if input.permission_mode.requires_write_lease() {
        let identity_key = lease_key_for_thread(record);
        Some(
            state
                .write_leases
                .acquire_or_enqueue(identity_key, thread_id, turn_id, input.clone()),
        )
    } else {
        None
    };
    let (initial_status, queue_summary) = match lease_result {
        Some(LeaseAcquisition::Queued { position, blocker }) => (
            TurnStatus::Queued,
            Some(state.build_queue_summary(position, blocker)),
        ),
        _ => (TurnStatus::Starting, None),
    };
    let turn = build_standard_turn(
        turn_id,
        next_ordinal,
        record,
        input,
        initial_status,
        queue_summary,
        now_ms,
    );
    Ok((turn, TurnPlacement::ImmediateOrQueued { initial_status }))
}

/// Constructs a `TurnKind::Standard` row prior to SQLite insertion or live publication.
pub(super) fn build_standard_turn(
    turn_id: Uuid,
    ordinal: u32,
    record: &Thread,
    input: &TurnInput,
    status: TurnStatus,
    queue: Option<crate::model::TurnQueueSummary>,
    started_at: i64,
) -> Turn {
    Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal,
        instance_id: Some(record.instance_id.clone()),
        provider: Some(record.provider.provider.clone()),
        model_id: input.model_id.clone(),
        prompt: input.prompt.clone(),
        response: String::new(),
        status,
        permission_mode: input.permission_mode,
        attachments: input.attachments.clone(),
        references: input.references.clone(),
        queue,
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at,
        completed_at: None,
    }
}
