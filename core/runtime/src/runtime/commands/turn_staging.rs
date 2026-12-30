//! Off-lock turn snapshot loading, input/reference validation, attachment commit/rollback,
//! and post-compaction queue staging.

use pamu_provider_api::{TurnInput, TurnStatus, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::ClaimedBatch,
    model::{Thread, Turn},
    runtime::{
        compaction::MAX_POST_COMPACTION_TURNS_PER_THREAD,
        state::{RuntimeInner, State},
    },
};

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

/// Validates local worktree root availability off-lock before claiming attachments.
/// Workspace `@` references remain non-blocking and are passed through verbatim to the agent.
pub(in crate::runtime) async fn validate_turn_execution_inputs_off_lock(
    binding: WorkspaceBinding,
    record: &Thread,
) -> Result<(), RuntimeError> {
    let has_worktree = record.worktree_path.is_some();
    let execution_root = record.execution_root().to_path_buf();
    tokio::task::spawn_blocking(move || {
        if binding == WorkspaceBinding::Local && has_worktree && !execution_root.is_dir() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorktreeRootUnavailable,
            ));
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
pub(in crate::runtime) async fn rollback_claimed_off_lock(
    inner: &RuntimeInner,
    batch: ClaimedBatch,
) {
    let attachments = inner.attachments.clone();
    let _ = tokio::task::spawn_blocking(move || attachments.rollback_claimed(&batch)).await;
}

/// Runs `AttachmentManager::commit_claimed` on a tracked blocking task off-lock so cancellation
/// of `send_turn` cannot strand claimed attachments on disk.
pub(in crate::runtime) async fn commit_claimed_off_lock(inner: &RuntimeInner, batch: ClaimedBatch) {
    let attachments = inner.attachments.clone();
    let _ = inner
        .task_tracker
        .spawn_blocking(move || attachments.commit_claimed(&batch))
        .await;
}

/// Placement chosen under `State` lock right before live publication.
pub(super) enum TurnPlacement {
    PostCompaction,
    Immediate,
}

/// Validates under `State` lock that `thread_id` is mutable and eligible to accept a new turn,
/// without mutating `compactions` before off-lock SQLite persistence succeeds.
pub(super) fn validate_turn_can_stage(state: &State, thread_id: Uuid) -> Result<(), RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    let status = state.thread_work_status(thread_id);
    if status.compaction_starting {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    let queue_behind_compaction = state.compactions.is_dedicated_compaction_active(thread_id);
    if status.has_other_work_excluding_send_starting() && !queue_behind_compaction {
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

/// Stages turn placement under the same `State` lock that immediately inserts `live_turns` or
/// `post_compaction_turns` and broadcasts `TurnAdded`.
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
    let queue_behind_compaction = state.compactions.is_dedicated_compaction_active(thread_id);
    let turn = build_standard_turn(
        turn_id,
        next_ordinal,
        record,
        input,
        TurnStatus::Starting,
        now_ms,
    );
    let placement = if queue_behind_compaction {
        TurnPlacement::PostCompaction
    } else {
        TurnPlacement::Immediate
    };
    Ok((turn, placement))
}

/// Constructs a `TurnKind::Standard` row prior to SQLite insertion or live publication.
pub(in crate::runtime) fn build_standard_turn(
    turn_id: Uuid,
    ordinal: u32,
    record: &Thread,
    input: &TurnInput,
    status: TurnStatus,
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
        skills: input.skills.clone(),
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at,
        completed_at: None,
    }
}
