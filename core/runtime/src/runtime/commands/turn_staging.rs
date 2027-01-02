//! Off-lock turn snapshot loading, input/reference validation, attachment commit/rollback,
//! and compaction-aware routing into immediate dispatch or persisted follow-up queues.

use pamu_provider_api::{TurnInput, TurnStatus, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::ClaimedBatch,
    model::{FollowupQueuePauseReason, QueuedFollowupItem, Thread, Turn},
    runtime::state::{RuntimeInner, State},
    support::now_epoch_millis,
};

/// Snapshot read off-lock before validating and persisting a `send_turn` submission.
pub(super) struct SendTurnStoreSnapshot {
    pub record: Thread,
    pub existing_turn: Option<Turn>,
    pub existing_followup: Option<QueuedFollowupItem>,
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
            let existing_followup = store.get_thread_followup(thread_id, turn_id)?;
            let next_ordinal = store.next_turn_ordinal(thread_id)?;
            let db_seq = store.thread_seq(thread_id)?;
            Ok(SendTurnStoreSnapshot {
                record,
                existing_turn,
                existing_followup,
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
    if let Some(previous) = &snapshot.existing_followup {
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

/// Routing decision for `send_turn` evaluated under `State` lock before slot reservation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SendTurnRoute {
    Immediate,
    QueueBehindCompaction,
}

/// Classifies whether `send_turn` should dispatch immediately or enqueue into the persisted
/// follow-up queue behind starting, promoting, queued, or dedicated active compaction.
pub(super) fn classify_send_turn_route(
    state: &State,
    thread_id: Uuid,
) -> Result<SendTurnRoute, RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    let status = state.thread_work_status(thread_id);
    if status.reconfiguring
        || status.starting_send
        || status.followup_promoting
        || status.pre_dispatch
    {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    if state.compactions.is_dedicated_compaction_active(thread_id) {
        return Ok(SendTurnRoute::QueueBehindCompaction);
    }
    if status.connection_turn || status.live_active_turn {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    if status.compaction_active
        || status.compaction_starting
        || status.compaction_promoting
        || status.compaction_queued
    {
        return Ok(SendTurnRoute::QueueBehindCompaction);
    }
    Ok(SendTurnRoute::Immediate)
}

/// Validates under `State` lock that an already-reserved `starting_send_turns` submission can still
/// publish immediately without conflicting with any active execution or promotion.
pub(super) fn validate_immediate_turn_can_stage(
    state: &State,
    thread_id: Uuid,
) -> Result<(), RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    let status = state.thread_work_status(thread_id);
    if status.connection_turn
        || status.live_active_turn
        || status.pre_dispatch
        || status.reconfiguring
        || status.compaction_active
        || status.compaction_promoting
        || status.followup_promoting
    {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnInProgress,
        ));
    }
    Ok(())
}

/// Persists a `send_turn` payload into `thread_queued_followups` behind an in-flight compaction,
/// preserving `turn_id` idempotency and attachment claiming without rejecting startup windows.
pub(super) async fn persist_turn_behind_compaction(
    inner: &RuntimeInner,
    thread_id: Uuid,
    turn_id: Uuid,
    input: TurnInput,
) -> Result<Option<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>)>, RuntimeError> {
    let attachments_mgr = inner.attachments.clone();
    let raw_attachments = input.attachments;
    let claimed = tokio::task::spawn_blocking(move || {
        attachments_mgr.claim_for_followup(thread_id, &raw_attachments)
    })
    .await
    .map_err(|err| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            format!("followup attachment claim failed: {err}"),
        )))
    })??;

    let now_ms = now_epoch_millis();
    let item = QueuedFollowupItem {
        id: turn_id,
        prompt: input.prompt,
        rich_prompt_json: None,
        references: input.references,
        skills: input.skills,
        attachments: claimed.attachments.clone(),
        created_at: now_ms,
        updated_at: now_ms,
    };
    let queued =
        inner
            .store
            .write(move |store| {
                if let Some(existing) = store.turn(thread_id, turn_id)? {
                    return (existing.prompt == item.prompt).then_some(None).ok_or(
                        RuntimeError::Core(crate::error::RuntimeCoreError::CommandConflict),
                    );
                }
                if let Some(existing) = store.get_thread_followup(thread_id, turn_id)? {
                    return (existing.prompt == item.prompt).then_some(None).ok_or(
                        RuntimeError::Core(crate::error::RuntimeCoreError::CommandConflict),
                    );
                }
                store.enqueue_thread_followup(thread_id, &item).map(Some)
            })
            .await;
    match queued {
        Ok(Some(queue_state)) => {
            commit_claimed_off_lock(inner, claimed).await;
            Ok(Some(queue_state))
        }
        Ok(None) => {
            rollback_claimed_off_lock(inner, claimed).await;
            Ok(None)
        }
        Err(err) => {
            rollback_claimed_off_lock(inner, claimed).await;
            Err(err)
        }
    }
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
