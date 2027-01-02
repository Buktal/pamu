//! Off-lock promotion of persisted queued follow-ups into live turns and pause bookkeeping
//! after failed or interrupted turns.

use std::sync::{Arc, Weak};

use pamu_provider_api::{
    ProviderAdapter, ProviderNotice, ResolvedProviderLaunch, TurnInput, TurnStatus,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{FollowupQueuePauseReason, QueuedFollowupItem, Thread, ThreadChange},
    runtime::{
        commands::{
            pre_dispatch::{
                PreDispatchLaunch, PreDispatchTurnGuard, PreparedTurnDispatch,
                dispatch_prepared_turn, ensure_no_active_restore, enter_local_worktree_guard,
                register_pre_dispatch,
            },
            turn_skills::{normalize_and_strip_turn_skills, resolve_turn_skills_off_lock},
            turn_staging::{build_standard_turn, validate_turn_execution_inputs_off_lock},
        },
        state::{RuntimeInner, State},
        work_status::{ThreadSlotGuard, ThreadSlotKind, finish_unstarted_followup_rollback},
    },
    storage::{PendingStoreWrite, TurnFlushBatch},
    support::now_epoch_millis,
};

/// Resolves a thread's next ordinal and persisted follow-up queue after flushing writer state.
struct FollowupPromotionSnapshot {
    record: Thread,
    next_ordinal: u32,
    db_seq: i64,
    items: Vec<QueuedFollowupItem>,
    pause_reason: Option<FollowupQueuePauseReason>,
}

/// Awaits a FIFO-enqueued SQLite pause write and broadcasts the resulting queue update.
pub(in crate::runtime) async fn finish_enqueued_followup_pause(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    reason: FollowupQueuePauseReason,
    write: PendingStoreWrite<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>)>,
) {
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let Ok((items, effective_reason)) = write.await else {
        return;
    };
    if items.is_empty() || effective_reason != Some(reason) {
        return;
    }
    let next_seq = {
        let mut state = inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        state.broadcast_followup_queue(thread_id, items, effective_reason)
    };
    let _ = inner
        .store
        .advance_thread_seq_coalesced(thread_id, next_seq)
        .await;
}

/// Loads thread metadata, next ordinal, seq, and queued follow-ups after flushing writer commits.
async fn load_promotion_snapshot(
    inner: &RuntimeInner,
    thread_id: Uuid,
) -> Option<FollowupPromotionSnapshot> {
    let _ = inner.store.write(|_| Ok(())).await;
    inner
        .store
        .read(move |store| {
            let record = store.thread(thread_id)?;
            let next_ordinal = store.next_turn_ordinal(thread_id)?;
            let db_seq = store.thread_seq(thread_id)?;
            let (items, pause_reason) = store.list_thread_followups(thread_id)?;
            Ok(FollowupPromotionSnapshot {
                record,
                next_ordinal,
                db_seq,
                items,
                pause_reason,
            })
        })
        .await
        .ok()
}

/// Marks a thread's follow-up queue as `Failed` with a diagnostic notice when promotion cannot proceed.
async fn pause_failed_promotion(inner: &RuntimeInner, thread_id: Uuid, message: String) {
    let updated = inner
        .store
        .write(move |store| {
            store.set_followup_pause_reason(thread_id, Some(FollowupQueuePauseReason::Failed), true)
        })
        .await;
    let Ok((items, pause_reason)) = updated else {
        return;
    };
    let next_seq = {
        let mut state = inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        let _ = state.broadcast_followup_queue(thread_id, items, pause_reason);
        state.receive_provider_notice(
            thread_id,
            None,
            ProviderNotice::FollowupDispatchFailed { detail: message },
        );
        state.current_seq(thread_id)
    };
    let _ = inner
        .store
        .advance_thread_seq_coalesced(thread_id, next_seq)
        .await;
}

/// Prepared inputs ready for crash-atomic turn insertion and follow-up row deletion.
struct PreparedFollowupTurn {
    turn_id: Uuid,
    now_ms: i64,
    record: Thread,
    runtime_launch: ResolvedProviderLaunch,
    provider: Arc<dyn ProviderAdapter>,
    input: TurnInput,
}

/// Resolves provider launch, worktree guard, skills, and claimed attachments off-lock.
async fn prepare_followup_turn_inputs(
    inner: &RuntimeInner,
    record: &Thread,
    item: &QueuedFollowupItem,
) -> Result<
    (
        Option<crate::worktrees::RemovalOperationGuard>,
        PreparedFollowupTurn,
    ),
    RuntimeError,
> {
    let runtime_launch = inner.instance_resolver.resolve_for_turn(record)?;
    let provider = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
        .ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(
                runtime_launch.spec.provider.clone(),
            ))
        })?;
    let binding = provider.workspace_binding(&runtime_launch.spec);
    let is_local_binding = binding == pamu_provider_api::WorkspaceBinding::Local;
    let removal_guard = enter_local_worktree_guard(inner, record, &runtime_launch)?;
    ensure_no_active_restore(inner, record)?;
    validate_turn_execution_inputs_off_lock(binding, record).await?;
    let effective_caps = {
        let state = inner.state.lock().await;
        state
            .connections
            .get(&record.id)
            .and_then(|c| c.negotiated_capabilities)
            .unwrap_or_else(|| provider.description().capabilities)
    };
    let mut skills = item.skills.clone();
    normalize_and_strip_turn_skills(&mut skills);
    resolve_turn_skills_off_lock(
        &inner.store,
        &inner.disabled_user_skills_provider,
        is_local_binding,
        record,
        &runtime_launch,
        Some(provider.as_ref()),
        &mut skills,
    )
    .await?;
    let attachments_mgr = inner.attachments.clone();
    let thread_id = record.id;
    let raw_attachments = item.attachments.clone();
    let resolved_attachments = tokio::task::spawn_blocking(move || {
        attachments_mgr.resolve_claimed_for_turn(thread_id, &raw_attachments, effective_caps)
    })
    .await
    .map_err(|err| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            format!("followup attachment resolution failed: {err}"),
        )))
    })??;
    let input = TurnInput {
        prompt: item.prompt.clone(),
        permission_mode: record.permission_mode,
        model_id: record.model_id.clone(),
        reasoning_effort: record.reasoning_effort.clone(),
        attachments: resolved_attachments,
        references: item.references.clone(),
        skills,
        handoff_context: None,
    };
    Ok((
        removal_guard,
        PreparedFollowupTurn {
            turn_id: item.id,
            now_ms: now_epoch_millis(),
            record: record.clone(),
            runtime_launch,
            provider,
            input,
        },
    ))
}

/// Checks whether a thread can currently promote the selected follow-up item under `State` lock.
fn can_promote_locked(state: &State, thread_id: Uuid, force_immediate: bool) -> bool {
    if state.shutting_down || state.deleting_threads.contains(&thread_id) {
        return false;
    }
    if !force_immediate && state.followups.is_editing(thread_id) {
        return false;
    }
    let status = state.thread_work_status(thread_id);
    !status.has_other_work_excluding_followup_promotion() && !status.pending_interaction
}

/// Selects the target follow-up item and verifies preconditions before preparing dispatch.
fn select_promotable_item(
    snap: &FollowupPromotionSnapshot,
    target_id: Option<Uuid>,
    force_immediate: bool,
) -> Option<QueuedFollowupItem> {
    if snap.record.archived_at.is_some() || snap.items.is_empty() {
        return None;
    }
    if !force_immediate && snap.pause_reason.is_some() {
        return None;
    }
    match target_id {
        Some(id) => snap.items.iter().find(|item| item.id == id).cloned(),
        None => snap.items.first().cloned(),
    }
}

/// Persisted turn and queue state handed off from `promote_queued_followup` to final live staging.
struct PromotedFollowupCommit {
    thread_id: Uuid,
    turn: crate::model::Turn,
    prepared: PreparedFollowupTurn,
    removal_guard: Option<crate::worktrees::RemovalOperationGuard>,
    item: QueuedFollowupItem,
    remaining_items: Vec<QueuedFollowupItem>,
    pause_reason: Option<FollowupQueuePauseReason>,
    force_immediate: bool,
}

/// Releases `followups.promoting` and disarms `promotion_guard`, advancing only queued
/// compactions or explicit `pending_immediate` promotions so paused/archived queues never spin.
async fn release_promotion_without_auto_followup(
    inner: &RuntimeInner,
    thread_id: Uuid,
    promotion_guard: &mut ThreadSlotGuard,
    synced_count: Option<usize>,
) {
    let mut state = inner.state.lock().await;
    if let Some(count) = synced_count {
        state.followups.sync_count(thread_id, count);
    }
    state.followups.promoting.remove(&thread_id);
    promotion_guard.disarm();
    state.advance_priority_queues_without_auto_followup(thread_id);
}

/// Target parameters identifying a follow-up promotion request.
#[derive(Clone, Copy)]
struct FollowupPromotionTarget {
    thread_id: Uuid,
    target_id: Option<Uuid>,
    force_immediate: bool,
}

/// Atomically inserts a promoted follow-up turn row and deletes its source queue row off-lock,
/// returning `None` if blocked by concurrent work or paused on restore/storage failure.
async fn persist_promoted_followup_turn(
    inner: &RuntimeInner,
    target: FollowupPromotionTarget,
    turn: &crate::model::Turn,
    prepared: &PreparedFollowupTurn,
    item: &QueuedFollowupItem,
    promotion_guard: &mut ThreadSlotGuard,
) -> Option<(Vec<QueuedFollowupItem>, Option<FollowupQueuePauseReason>)> {
    let thread_id = target.thread_id;
    let followup_id = item.id;
    let turn_for_db = turn.clone();
    let now_ms = prepared.now_ms;
    let promoted = {
        let mut state = inner.state.lock().await;
        if !can_promote_locked(&state, thread_id, target.force_immediate) {
            restore_pending_immediate_if_forced(
                &mut state,
                thread_id,
                target.target_id,
                target.force_immediate,
            );
            return None;
        }
        if let Err(err) = ensure_no_active_restore(inner, &prepared.record) {
            drop(state);
            pause_failed_promotion(inner, thread_id, err.summary().to_string()).await;
            release_promotion_without_auto_followup(inner, thread_id, promotion_guard, None).await;
            return None;
        }
        let item_for_rollback = item.clone();
        let write = inner.store.enqueue_write(move |store| {
            store.insert_turn_and_delete_followup(thread_id, &turn_for_db, followup_id, now_ms)
        });
        promotion_guard.mark_followup_turn_persisted(prepared.turn_id, item_for_rollback);
        drop(state);
        write.await
    };
    match promoted {
        Ok(next) => Some(next),
        Err(err) => {
            promotion_guard.clear_turn_persisted();
            pause_failed_promotion(inner, thread_id, err.summary().to_string()).await;
            release_promotion_without_auto_followup(inner, thread_id, promotion_guard, None).await;
            None
        }
    }
}

/// Promotes the targeted or head persisted follow-up row into a live turn, leaving the row
/// intact and pausing on pre-insert validation failure.
pub(in crate::runtime) async fn promote_queued_followup(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    target_id: Option<Uuid>,
    force_immediate: bool,
) {
    let mut promotion_guard = ThreadSlotGuard::followup_promotion(weak_inner.clone(), thread_id);
    let Some(inner) = weak_inner.upgrade() else {
        promotion_guard.disarm();
        return;
    };
    let Some(snap) = load_promotion_snapshot(&inner, thread_id).await else {
        release_promotion_without_auto_followup(&inner, thread_id, &mut promotion_guard, None)
            .await;
        return;
    };
    let Some(item) = select_promotable_item(&snap, target_id, force_immediate) else {
        release_promotion_without_auto_followup(
            &inner,
            thread_id,
            &mut promotion_guard,
            Some(snap.items.len()),
        )
        .await;
        return;
    };
    {
        let mut state = inner.state.lock().await;
        state.seed_thread_seq(thread_id, snap.db_seq);
        state.cache_thread_meta(&snap.record);
        if !can_promote_locked(&state, thread_id, force_immediate) {
            restore_pending_immediate_if_forced(&mut state, thread_id, target_id, force_immediate);
            return;
        }
    }

    let (removal_guard, prepared) = match prepare_followup_turn_inputs(&inner, &snap.record, &item)
        .await
    {
        Ok(ready) => ready,
        Err(err) => {
            pause_failed_promotion(&inner, thread_id, err.summary().to_string()).await;
            release_promotion_without_auto_followup(&inner, thread_id, &mut promotion_guard, None)
                .await;
            return;
        }
    };

    let turn = build_standard_turn(
        prepared.turn_id,
        snap.next_ordinal,
        &prepared.record,
        &prepared.input,
        TurnStatus::Starting,
        prepared.now_ms,
    );
    let target = FollowupPromotionTarget {
        thread_id,
        target_id,
        force_immediate,
    };
    let Some((remaining_items, pause_reason)) = persist_promoted_followup_turn(
        &inner,
        target,
        &turn,
        &prepared,
        &item,
        &mut promotion_guard,
    )
    .await
    else {
        return;
    };
    finalize_promoted_followup(
        inner,
        PromotedFollowupCommit {
            thread_id,
            turn,
            prepared,
            removal_guard,
            item,
            remaining_items,
            pause_reason,
            force_immediate,
        },
        promotion_guard,
    )
    .await;
}

/// Stages a persisted promoted follow-up turn under `Mutex<State>` or rolls it back atomically
/// while holding `FollowupPromotion` until SQLite completes.
async fn finalize_promoted_followup(
    inner: Arc<RuntimeInner>,
    commit: PromotedFollowupCommit,
    mut promotion_guard: ThreadSlotGuard,
) {
    let (pre_dispatch_guard, next_seq) = {
        let mut state = inner.state.lock().await;
        if !can_promote_locked(&state, commit.thread_id, commit.force_immediate) {
            let deleting = state.deleting_threads.contains(&commit.thread_id);
            if !deleting && !state.shutting_down {
                restore_pending_immediate_if_forced(
                    &mut state,
                    commit.thread_id,
                    Some(commit.item.id),
                    commit.force_immediate,
                );
            }
            promotion_guard.clear_turn_persisted();
            promotion_guard.disarm();
            drop(state);
            finish_unstarted_followup_rollback(
                &inner,
                commit.thread_id,
                commit.prepared.turn_id,
                commit.item,
                !deleting,
                Some(ThreadSlotKind::FollowupPromotion),
            )
            .await;
            return;
        }
        if let Err(err) = ensure_no_active_restore(&inner, &commit.prepared.record) {
            promotion_guard.clear_turn_persisted();
            drop(state);
            finish_unstarted_followup_rollback(
                &inner,
                commit.thread_id,
                commit.prepared.turn_id,
                commit.item,
                true,
                None,
            )
            .await;
            pause_failed_promotion(&inner, commit.thread_id, err.summary().to_string()).await;
            release_promotion_without_auto_followup(
                &inner,
                commit.thread_id,
                &mut promotion_guard,
                None,
            )
            .await;
            return;
        }
        state.followups.promoting.remove(&commit.thread_id);
        promotion_guard.clear_turn_persisted();
        promotion_guard.disarm();
        stage_promoted_followup_locked(
            &mut state,
            &inner,
            commit.thread_id,
            &commit.turn,
            &commit.prepared,
            commit.remaining_items,
            commit.pause_reason,
        )
    };
    publish_and_dispatch_promoted_followup(
        inner,
        commit.thread_id,
        commit.prepared,
        commit.removal_guard,
        next_seq,
        pre_dispatch_guard,
    )
    .await;
}

/// Restores `pending_immediate` when an immediate promotion aborts behind concurrent blocking work.
fn restore_pending_immediate_if_forced(
    state: &mut State,
    thread_id: Uuid,
    target_id: Option<Uuid>,
    force_immediate: bool,
) {
    if force_immediate && let Some(target) = target_id {
        state
            .followups
            .pending_immediate
            .entry(thread_id)
            .or_insert(target);
    }
}

/// Broadcasts the remaining queue and stages a promoted follow-up turn under `Mutex<State>`.
fn stage_promoted_followup_locked(
    state: &mut State,
    inner: &Arc<RuntimeInner>,
    thread_id: Uuid,
    turn: &crate::model::Turn,
    prepared: &PreparedFollowupTurn,
    remaining_items: Vec<QueuedFollowupItem>,
    pause_reason: Option<FollowupQueuePauseReason>,
) -> (PreDispatchTurnGuard, i64) {
    let _ = state.broadcast_followup_queue(thread_id, remaining_items, pause_reason);
    let seq = state.broadcast_change(thread_id, ThreadChange::TurnAdded { turn: turn.clone() });
    state.emit_thread_activity(
        thread_id,
        crate::runtime::activity::WorkspaceHint::Known(prepared.record.workspace_id),
        Some(prepared.turn_id),
        crate::host_contracts::ThreadActivityStatus::Running,
        None,
    );
    state
        .live_turns
        .insert(thread_id, crate::turn::live::LiveTurnState::new(turn));
    let guard = register_pre_dispatch(state, inner, thread_id, prepared.turn_id);
    (guard, seq)
}

/// Persists the initial checkpoint row and dispatches a staged follow-up turn off-lock.
async fn publish_and_dispatch_promoted_followup(
    inner: Arc<RuntimeInner>,
    thread_id: Uuid,
    prepared: PreparedFollowupTurn,
    removal_guard: Option<crate::worktrees::RemovalOperationGuard>,
    next_seq: i64,
    pre_dispatch_guard: PreDispatchTurnGuard,
) {
    let turn_id = prepared.turn_id;
    let now_ms = prepared.now_ms;
    let _ = inner
        .store
        .write(move |store| {
            let checkpoint = TurnFlushBatch {
                turn_id,
                status: TurnStatus::Starting,
                error: None,
                failure: None,
                completed_at: None,
                items: &[],
                plan: None,
            };
            store.persist_turn_checkpoint(thread_id, &checkpoint, next_seq, now_ms)
        })
        .await;
    dispatch_prepared_turn(
        inner,
        PreparedTurnDispatch {
            thread_id,
            turn_id,
            record: prepared.record,
            input: prepared.input,
            launch: PreDispatchLaunch {
                runtime_launch: Box::new(prepared.runtime_launch),
                provider: prepared.provider,
            },
            removal_guard,
            pre_armed_guard: pre_dispatch_guard,
        },
    )
    .await;
}
