//! Off-lock background promotion tasks for queued compactions and post-compaction normal turns.

use std::sync::{Arc, Weak};

use pamu_provider_api::{ProviderAdapter, ResolvedProviderLaunch, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, Turn, TurnStatus},
    runtime::{
        hooks::CheckpointLifecycleHook,
        state::{RuntimeInner, State},
        write_lease::{LeaseAcquisition, PreDispatchTurnGuard, lease_key_for_thread},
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
            handle.spawn(async move {
                let mut state = inner.state.lock().await;
                state.compactions.promoting.remove(&thread_id);
                state.advance_compaction_or_post_queue(thread_id);
            });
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

/// Resolved inputs needed to dispatch a validated queued compaction under the runtime lock.
struct ValidatedCompactionDispatch {
    record: Thread,
    runtime_launch: ResolvedProviderLaunch,
    provider: Arc<dyn ProviderAdapter>,
    persisted_turn: Turn,
    queued: QueuedCompaction,
}

/// Validates thread/provider state and loads the persisted turn for a promoted compaction.
fn validate_promoted_compaction_inputs(
    state: &mut State,
    inner: &RuntimeInner,
    thread_id: Uuid,
    queued: QueuedCompaction,
    record: Option<Thread>,
    resolved: Option<Result<ResolvedProviderLaunch, crate::RuntimeError>>,
) -> Option<ValidatedCompactionDispatch> {
    let Some(record) = record else {
        let _ = state.settle_queued_compaction_cancelled(thread_id, queued, None);
        state.advance_compaction_or_post_queue(thread_id);
        return None;
    };
    let runtime_launch = match resolved {
        Some(Ok(launch)) => launch,
        Some(Err(error)) => {
            let _ = state.settle_queued_compaction_cancelled(
                thread_id,
                queued,
                Some(error.to_string()),
            );
            state.advance_compaction_or_post_queue(thread_id);
            return None;
        }
        None => unreachable!("record was validated above"),
    };
    let Some(provider) = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
    else {
        let _ = state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some("Provider 不可用".into()),
        );
        state.advance_compaction_or_post_queue(thread_id);
        return None;
    };
    let completed_turns = state
        .store
        .with_reader_sync(|store| store.count_completed_conversation_turns(thread_id))
        .unwrap_or(0);
    if completed_turns == 0 {
        let _ = state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some("没有可压缩的已完成对话历史".into()),
        );
        state.advance_compaction_or_post_queue(thread_id);
        return None;
    }
    let Ok(Some(persisted_turn)) = state
        .store
        .with_reader_sync(|store| store.turn(thread_id, queued.turn_id))
    else {
        state.advance_compaction_or_post_queue(thread_id);
        return None;
    };
    Some(ValidatedCompactionDispatch {
        record,
        runtime_launch,
        provider,
        persisted_turn,
        queued,
    })
}

/// Promotes a queued compaction turn after the preceding normal turn settles, resolving provider
/// instance settings outside the global runtime mutex.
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
    let record = load_promotable_thread(&inner, thread_id).await;
    let resolved = record
        .as_ref()
        .map(|rec| inner.instance_resolver.resolve_for_turn(rec));
    let prepared_mcps = match (&record, &resolved) {
        (Some(rec), Some(Ok(_))) => {
            crate::runtime::commands::extensions::prepare_session_mcp_servers_inner(&inner, rec)
                .await
        }
        _ => crate::runtime::commands::extensions::PreparedSessionMcps::default(),
    };

    let mut state = inner.state.lock().await;
    state.compactions.promoting.remove(&thread_id);
    promotion_guard.disarm();
    if state.deleting_threads.contains(&thread_id) {
        return;
    }
    if state.shutting_down {
        let _ = state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some(crate::storage::INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
        );
        return;
    }
    let Some(ValidatedCompactionDispatch {
        record,
        runtime_launch,
        provider,
        mut persisted_turn,
        queued,
    }) = validate_promoted_compaction_inputs(
        &mut state, &inner, thread_id, queued, record, resolved,
    )
    else {
        return;
    };
    persisted_turn.status = TurnStatus::Starting;
    let mut live = LiveTurnState::new(&persisted_turn);
    let running_item = live.start_compaction_item(
        queued.trigger,
        queued.custom_instructions.clone(),
        queued.tokens_before,
        now_epoch_millis(),
    );
    state.live_turns.insert(thread_id, live);
    let _ = state.broadcast_change(
        thread_id,
        ThreadChange::TurnItemUpserted {
            turn_id: queued.turn_id,
            item: running_item,
        },
    );
    let _ = state.set_status(
        thread_id,
        queued.turn_id,
        TurnStatus::Starting,
        None,
        None,
        None,
        None,
    );
    let _ = state.dispatch_compaction_to_provider(
        queued.turn_id,
        CompactionDispatchContext {
            thread_id,
            record,
            runtime_launch,
            provider,
            external_mcp_servers: prepared_mcps.servers,
            external_mcp_fingerprint: prepared_mcps.fingerprint,
            trigger: queued.trigger,
            custom_instructions: queued.custom_instructions,
            timeout: inner.compaction.timeout,
        },
    );
    for notice in prepared_mcps.notices {
        let _ = state.receive_provider_notice(thread_id, Some(queued.turn_id), notice);
    }
}

/// Resolved provider binding, checkpoint hook, and RAII pre-dispatch guard for dispatching one
/// promoted post-compaction turn off-lock.
struct PreparedPostCompactionDispatch {
    record: Thread,
    runtime_launch: ResolvedProviderLaunch,
    provider: Arc<dyn ProviderAdapter>,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    pre_dispatch_guard: PreDispatchTurnGuard,
}

/// Captures an optional pre-turn checkpoint off-lock and dispatches a promoted post-compaction turn.
async fn dispatch_promoted_post_compaction_turn(
    inner: Arc<RuntimeInner>,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
    mut prepared: PreparedPostCompactionDispatch,
) {
    let should_capture_before = next.input.permission_mode.requires_write_lease()
        && prepared
            .provider
            .workspace_binding(&prepared.runtime_launch.spec)
            == WorkspaceBinding::Local
        && prepared.record.provider.server_url.is_none();
    let captured_before =
        if should_capture_before && let Some(hook) = prepared.checkpoint_hook.as_ref() {
            let workspace_id = prepared.record.workspace_id;
            let execution_root = prepared.record.execution_root().to_path_buf();
            hook.capture_before(thread_id, next.turn_id, workspace_id, execution_root)
                .await;
            prepared.pre_dispatch_guard.mark_captured_before();
            true
        } else {
            false
        };
    let prepared_mcps = crate::runtime::commands::extensions::prepare_session_mcp_servers_inner(
        &inner,
        &prepared.record,
    )
    .await;
    let mut state = inner.state.lock().await;
    let still_starting = !state.shutting_down
        && !state.deleting_threads.contains(&thread_id)
        && state.live_turns.get(&thread_id).is_some_and(|live| {
            live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
        });
    if !still_starting {
        if state.write_leases.holds_lease(thread_id) {
            state.release_write_lease_and_promote(thread_id, Some(next.turn_id));
        }
        prepared.pre_dispatch_guard.disarm();
        state.advance_compaction_or_post_queue(thread_id);
        drop(state);
        if captured_before && let Some(hook) = prepared.checkpoint_hook {
            hook.abort_before(thread_id, next.turn_id).await;
        }
        return;
    }
    prepared.pre_dispatch_guard.disarm();
    let _ = state.dispatch_turn_to_provider(
        thread_id,
        next.turn_id,
        prepared.record,
        prepared.runtime_launch,
        prepared.provider,
        next.input,
        prepared_mcps.servers,
        prepared_mcps.fingerprint,
    );
    for notice in prepared_mcps.notices {
        let _ = state.receive_provider_notice(thread_id, Some(next.turn_id), notice);
    }
}

/// Settles a failed promoted post-compaction turn and advances the thread's promotion queue.
fn fail_promoted_post_compaction_turn(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    message: String,
) {
    let _ = state.set_status(
        thread_id,
        turn_id,
        TurnStatus::Failed,
        None,
        Some(message),
        None,
        Some(now_epoch_millis()),
    );
    state.advance_compaction_or_post_queue(thread_id);
}

/// Validates thread liveness, shutdown state, and persisted `Queued` turn row before promotion.
fn take_promotable_queued_turn(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Option<crate::model::Turn> {
    if state.deleting_threads.contains(&thread_id) {
        return None;
    }
    if state.shutting_down {
        let _ = state.set_status(
            thread_id,
            turn_id,
            TurnStatus::Interrupted,
            None,
            Some(crate::storage::INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
            None,
            Some(now_epoch_millis()),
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
    let persisted = state
        .store
        .with_reader_sync(|store| store.turn(thread_id, turn_id))
        .ok()
        .flatten()
        .filter(|turn| turn.status == TurnStatus::Queued);
    if persisted.is_none() {
        state.advance_compaction_or_post_queue(thread_id);
    }
    persisted
}

/// Acquires any required write lease and transitions a queued post-compaction turn into `Starting`.
async fn prepare_promoted_post_compaction_turn(
    inner: &Arc<RuntimeInner>,
    thread_id: Uuid,
    next: &QueuedPostCompactionTurn,
    record: Thread,
    resolved: Result<ResolvedProviderLaunch, crate::RuntimeError>,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    promotion_guard: &mut PromotionSlotGuard,
) -> Option<PreparedPostCompactionDispatch> {
    let mut state = inner.state.lock().await;
    state.compactions.promoting.remove(&thread_id);
    promotion_guard.disarm();
    let persisted_turn = take_promotable_queued_turn(&mut state, thread_id, next.turn_id)?;
    let runtime_launch = match resolved {
        Ok(launch) => launch,
        Err(error) => {
            fail_promoted_post_compaction_turn(
                &mut state,
                thread_id,
                next.turn_id,
                error.to_string(),
            );
            return None;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_launch.spec.provider.as_str())
        .cloned()
    else {
        fail_promoted_post_compaction_turn(
            &mut state,
            thread_id,
            next.turn_id,
            "Provider 不可用".into(),
        );
        return None;
    };
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&persisted_turn));
    if next.input.permission_mode.requires_write_lease() {
        let key = lease_key_for_thread(&record);
        if let LeaseAcquisition::Queued { position, blocker } = state
            .write_leases
            .acquire_or_enqueue(key, thread_id, next.turn_id, next.input.clone())
        {
            let summary = state.build_queue_summary(position, blocker);
            let _ = state.set_status(
                thread_id,
                next.turn_id,
                TurnStatus::Queued,
                Some(summary),
                None,
                None,
                None,
            );
            return None;
        }
    }
    let _ = state.set_status(
        thread_id,
        next.turn_id,
        TurnStatus::Starting,
        None,
        None,
        None,
        None,
    );
    let pre_dispatch_guard = PreDispatchTurnGuard::new(
        Arc::downgrade(inner),
        thread_id,
        next.turn_id,
        checkpoint_hook.clone(),
    );
    Some(PreparedPostCompactionDispatch {
        record,
        runtime_launch,
        provider,
        checkpoint_hook,
        pre_dispatch_guard,
    })
}

/// Promotes a normal user turn queued behind a completed compaction turn, acquiring its write
/// lease (if needed) and dispatching off-lock.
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
    let Some(record) = load_promotable_thread(&inner, thread_id).await else {
        let mut state = inner.state.lock().await;
        state.compactions.promoting.remove(&thread_id);
        promotion_guard.disarm();
        let now_ms = now_epoch_millis();
        let _ = state.set_status(
            thread_id,
            next.turn_id,
            TurnStatus::Interrupted,
            None,
            None,
            None,
            Some(now_ms),
        );
        state.advance_compaction_or_post_queue(thread_id);
        return;
    };
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let checkpoint_hook = inner.checkpoint_hook.read().expect("lock poisoned").clone();

    let Some(prepared) = prepare_promoted_post_compaction_turn(
        &inner,
        thread_id,
        &next,
        record,
        resolved,
        checkpoint_hook,
        &mut promotion_guard,
    )
    .await
    else {
        return;
    };

    dispatch_promoted_post_compaction_turn(inner, thread_id, next, prepared).await;
}
