//! Off-lock background promotion tasks for queued compactions and post-compaction normal turns.
//! Post-compaction normal turns hand off to the unified `dispatch_prepared_turn` pipeline.

use std::sync::{Arc, Weak};

use pamu_provider_api::{ProviderAdapter, ResolvedProviderLaunch, TurnStatus};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, Turn},
    runtime::{
        commands::pre_dispatch::{PreDispatchLaunch, PreparedTurnDispatch, dispatch_prepared_turn},
        state::{PreDispatchState, RuntimeInner, State, TurnStatusUpdate},
        write_lease::{LeaseAcquisition, lease_key_for_thread},
    },
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use super::{CompactionDispatchContext, QueuedCompaction, QueuedPostCompactionTurn};

/// RAII guard clearing `compactions.promoting` and driving queued follow-up promotion if a
/// background compaction or post-compaction promotion task exits early or is cancelled.
struct PromotionSlotGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    armed: bool,
}

impl PromotionSlotGuard {
    /// Creates an armed promotion slot guard for `thread_id`.
    fn new(weak_inner: Weak<RuntimeInner>, thread_id: Uuid) -> Self {
        Self {
            weak_inner,
            thread_id,
            armed: true,
        }
    }

    /// Disarms the guard once the owning task has already updated `promoting` under the state lock.
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PromotionSlotGuard {
    /// Clears any residual `promoting` reservation and advances queued compaction/post-compaction work.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let thread_id = self.thread_id;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let tracker = inner.task_tracker.clone();
            tracker.spawn_on(
                async move {
                    let mut state = inner.state.lock().await;
                    state.compactions.promoting.remove(&thread_id);
                    state.advance_compaction_or_post_queue(thread_id);
                },
                &handle,
            );
        }
    }
}

/// Resolves an unarchived, non-deleting thread record for background promotion tasks.
async fn load_promotable_thread(inner: &RuntimeInner, thread_id: Uuid) -> Option<Thread> {
    {
        let state = inner.state.lock().await;
        if state.shutting_down || state.deleting_threads.contains(&thread_id) {
            return None;
        }
    }
    match inner.store.read(move |store| store.thread(thread_id)).await {
        Ok(record) if record.archived_at.is_none() => Some(record),
        _ => None,
    }
}

/// Off-lock store snapshot loaded before promoting a queued compaction turn.
struct PromotedCompactionStoreState {
    completed_turns: u64,
    persisted_turn: Option<Turn>,
}

/// Promotes a queued compaction turn after the preceding normal turn settles, resolving provider
/// settings, MCPs, workspace trust, and SQLite preconditions strictly outside `Mutex<State>`.
pub(super) async fn finish_promoted_compaction_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    queued: QueuedCompaction,
) {
    let mut promotion_guard = PromotionSlotGuard::new(weak_inner.clone(), thread_id);
    let Some(inner) = weak_inner.upgrade() else {
        promotion_guard.disarm();
        return;
    };
    let _ = inner.ensure_thread_seq(thread_id).await;
    let record = load_promotable_thread(&inner, thread_id).await;
    let resolved = record
        .as_ref()
        .map(|rec| inner.instance_resolver.resolve_for_turn(rec));
    let (prepared_mcps, workspace_trust) = match (&record, &resolved) {
        (Some(rec), Some(Ok(_))) => {
            let mut mcps = inner.extensions.prepare_session_mcp_servers(rec).await;
            let servers = std::mem::take(&mut mcps.servers);
            let fingerprint = std::mem::take(&mut mcps.fingerprint);
            let trust = inner
                .extensions
                .resolve_workspace_trust_policy_with_mcps(
                    rec.workspace_id,
                    rec.execution_root().to_path_buf(),
                    servers,
                    fingerprint,
                )
                .await;
            (mcps, trust)
        }
        _ => (
            crate::extensions::PreparedSessionMcps::default(),
            pamu_provider_api::WorkspaceSessionTrustPolicy::default(),
        ),
    };
    let queued_turn_id = queued.turn_id;
    let store_state = inner
        .store
        .read(move |store| {
            let completed_turns = store.count_completed_conversation_turns(thread_id)?;
            let persisted_turn = store.turn(thread_id, queued_turn_id)?;
            Ok(PromotedCompactionStoreState {
                completed_turns,
                persisted_turn,
            })
        })
        .await
        .ok();

    let persist = {
        let mut state = inner.state.lock().await;
        state.compactions.promoting.remove(&thread_id);
        promotion_guard.disarm();
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        if state.shutting_down {
            state.settle_queued_compaction_cancelled(
                thread_id,
                queued,
                Some(crate::storage::INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
            );
            state.take_persist_batch()
        } else {
            dispatch_promoted_compaction_locked(
                &mut state,
                &inner,
                PromotedCompactionInputs {
                    thread_id,
                    queued,
                    record,
                    resolved,
                    store_state,
                    notices: prepared_mcps.notices,
                    workspace_trust,
                },
            );
            state.take_persist_batch()
        }
    };
    let _ = persist.finish(&inner).await;
}

/// Pre-loaded off-lock inputs passed into `dispatch_promoted_compaction_locked`.
struct PromotedCompactionInputs {
    thread_id: Uuid,
    queued: QueuedCompaction,
    record: Option<Thread>,
    resolved: Option<Result<ResolvedProviderLaunch, crate::RuntimeError>>,
    store_state: Option<PromotedCompactionStoreState>,
    notices: Vec<pamu_provider_api::ProviderNotice>,
    workspace_trust: pamu_provider_api::WorkspaceSessionTrustPolicy,
}

/// Validates pre-loaded compaction inputs and dispatches under `State` lock with zero blocking I/O.
fn dispatch_promoted_compaction_locked(
    state: &mut State,
    inner: &RuntimeInner,
    inputs: PromotedCompactionInputs,
) {
    let PromotedCompactionInputs {
        thread_id,
        queued,
        record,
        resolved,
        store_state,
        notices,
        workspace_trust,
    } = inputs;
    let Some(record) = record else {
        state.settle_queued_compaction_cancelled(thread_id, queued, None);
        state.advance_compaction_or_post_queue(thread_id);
        return;
    };
    let runtime_launch = match resolved {
        Some(Ok(launch)) => launch,
        Some(Err(error)) => {
            state.settle_queued_compaction_cancelled(thread_id, queued, Some(error.to_string()));
            state.advance_compaction_or_post_queue(thread_id);
            return;
        }
        None => unreachable!("record was validated above"),
    };
    let Some(provider) = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
    else {
        state.settle_queued_compaction_cancelled(thread_id, queued, Some("Provider 不可用".into()));
        state.advance_compaction_or_post_queue(thread_id);
        return;
    };
    let Some(PromotedCompactionStoreState {
        completed_turns,
        persisted_turn: Some(mut persisted_turn),
    }) = store_state
    else {
        state.advance_compaction_or_post_queue(thread_id);
        return;
    };
    if completed_turns == 0 {
        state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some("没有可压缩的已完成对话历史".into()),
        );
        state.advance_compaction_or_post_queue(thread_id);
        return;
    }

    persisted_turn.status = TurnStatus::Starting;
    let mut live = LiveTurnState::new(&persisted_turn);
    let running_item = live.start_compaction_item(
        queued.trigger,
        queued.custom_instructions.clone(),
        queued.tokens_before,
        now_epoch_millis(),
    );
    state.live_turns.insert(thread_id, live);
    state.broadcast_change(
        thread_id,
        ThreadChange::TurnItemUpserted {
            turn_id: queued.turn_id,
            item: running_item,
        },
    );
    state.set_status(
        thread_id,
        queued.turn_id,
        TurnStatusUpdate {
            status: TurnStatus::Starting,
            queue: None,
            error: None,
            failure: None,
            completed_at: None,
        },
    );
    state.dispatch_compaction_to_provider(
        queued.turn_id,
        CompactionDispatchContext {
            thread_id,
            record,
            runtime_launch,
            provider,
            workspace_trust,
            trigger: queued.trigger,
            custom_instructions: queued.custom_instructions,
            timeout: inner.options.compaction.timeout,
        },
    );
    for notice in notices {
        state.receive_provider_notice(thread_id, Some(queued.turn_id), notice);
    }
}

/// Settles a failed promoted post-compaction turn and advances the thread's promotion queue.
fn fail_promoted_post_compaction_turn(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    message: String,
) {
    state.set_status(
        thread_id,
        turn_id,
        TurnStatusUpdate {
            status: TurnStatus::Failed,
            queue: None,
            error: Some(message),
            failure: None,
            completed_at: Some(now_epoch_millis()),
        },
    );
    state.advance_compaction_or_post_queue(thread_id);
}

/// Promotes a normal user turn queued behind a completed compaction turn, acquiring its write
/// lease (if needed) and delegating off-lock pre-dispatch to `dispatch_prepared_turn`.
pub(super) async fn finish_promoted_post_compaction_turn_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
) {
    let mut promotion_guard = PromotionSlotGuard::new(weak_inner.clone(), thread_id);
    let Some(inner) = weak_inner.upgrade() else {
        promotion_guard.disarm();
        return;
    };
    let _ = inner.ensure_thread_seq(thread_id).await;
    let Some(record) = load_promotable_thread(&inner, thread_id).await else {
        let persist = {
            let mut state = inner.state.lock().await;
            state.compactions.promoting.remove(&thread_id);
            promotion_guard.disarm();
            let now_ms = now_epoch_millis();
            state.set_status(
                thread_id,
                next.turn_id,
                TurnStatusUpdate {
                    status: TurnStatus::Interrupted,
                    queue: None,
                    error: None,
                    failure: None,
                    completed_at: Some(now_ms),
                },
            );
            state.advance_compaction_or_post_queue(thread_id);
            state.take_persist_batch()
        };
        let _ = persist.finish(&inner).await;
        return;
    };
    let turn_id = next.turn_id;
    let persisted_turn = inner
        .store
        .read(move |store| store.turn(thread_id, turn_id))
        .await
        .ok()
        .flatten()
        .filter(|turn| turn.status == TurnStatus::Queued);
    let resolved = inner.instance_resolver.resolve_for_turn(&record);

    let (ready_launch, persist) = {
        let mut state = inner.state.lock().await;
        state.compactions.promoting.remove(&thread_id);
        promotion_guard.disarm();
        let ready = stage_promoted_post_compaction_turn(
            &mut state,
            &inner,
            thread_id,
            &next,
            &record,
            persisted_turn,
            resolved,
        );
        (ready, state.take_persist_batch())
    };
    let _ = persist.finish(&inner).await;

    if let Some((runtime_launch, provider)) = ready_launch {
        dispatch_prepared_turn(
            inner,
            PreparedTurnDispatch {
                thread_id,
                turn_id: next.turn_id,
                record,
                input: next.input,
                launch: PreDispatchLaunch::Resolved {
                    runtime_launch: Box::new(runtime_launch),
                    provider,
                },
                advance_compaction_on_abort: true,
                pre_armed_guard: None,
            },
        )
        .await;
    }
}

/// Validates thread liveness, acquires any required write lease, and registers `pre_dispatch_turns`
/// for a promoted post-compaction normal turn under `Mutex<State>`.
fn stage_promoted_post_compaction_turn(
    state: &mut State,
    inner: &RuntimeInner,
    thread_id: Uuid,
    next: &QueuedPostCompactionTurn,
    record: &Thread,
    persisted_turn: Option<Turn>,
    resolved: Result<ResolvedProviderLaunch, crate::RuntimeError>,
) -> Option<(ResolvedProviderLaunch, Arc<dyn ProviderAdapter>)> {
    if state.deleting_threads.contains(&thread_id) {
        return None;
    }
    if state.shutting_down {
        state.set_status(
            thread_id,
            next.turn_id,
            TurnStatusUpdate {
                status: TurnStatus::Interrupted,
                queue: None,
                error: Some(crate::storage::INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                failure: None,
                completed_at: Some(now_epoch_millis()),
            },
        );
        return None;
    }
    if state
        .connections
        .get(&thread_id)
        .is_some_and(|conn| conn.turn.is_some())
        || state.live_turns.contains_key(&thread_id)
    {
        return None;
    }
    let Some(persisted_turn) = persisted_turn else {
        state.advance_compaction_or_post_queue(thread_id);
        return None;
    };
    let runtime_launch = match resolved {
        Ok(launch) => launch,
        Err(error) => {
            fail_promoted_post_compaction_turn(state, thread_id, next.turn_id, error.to_string());
            return None;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
    else {
        fail_promoted_post_compaction_turn(
            state,
            thread_id,
            next.turn_id,
            "Provider 不可用".into(),
        );
        return None;
    };
    state.cache_thread_meta(record);
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&persisted_turn));
    if next.input.permission_mode.requires_write_lease() {
        let key = lease_key_for_thread(record);
        if let LeaseAcquisition::Queued { position, blocker } = state
            .write_leases
            .acquire_or_enqueue(key, thread_id, next.turn_id, next.input.clone())
        {
            let summary = state.build_queue_summary(position, blocker);
            state.set_status(
                thread_id,
                next.turn_id,
                TurnStatusUpdate {
                    status: TurnStatus::Queued,
                    queue: Some(summary),
                    error: None,
                    failure: None,
                    completed_at: None,
                },
            );
            return None;
        }
    }
    state.set_status(
        thread_id,
        next.turn_id,
        TurnStatusUpdate {
            status: TurnStatus::Starting,
            queue: None,
            error: None,
            failure: None,
            completed_at: None,
        },
    );
    state.pre_dispatch_turns.insert(
        thread_id,
        PreDispatchState {
            turn_id: next.turn_id,
            interrupt_requested: false,
        },
    );
    Some((runtime_launch, provider))
}
