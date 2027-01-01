//! Off-lock background promotion tasks for queued compactions and post-compaction normal turns.
//! Post-compaction normal turns hand off to the unified `dispatch_prepared_turn` pipeline.

use std::sync::{Arc, Weak};

use pamu_provider_api::{ProviderAdapter, ResolvedProviderLaunch, TurnInput, TurnStatus};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, Turn},
    runtime::{
        commands::pre_dispatch::{
            PreDispatchLaunch, PreDispatchTurnGuard, PreparedTurnDispatch, dispatch_prepared_turn,
            ensure_no_active_restore, enter_local_worktree_guard,
        },
        state::{PreDispatchState, RuntimeInner, State, TurnStatusUpdate},
        work_status::ThreadSlotGuard,
    },
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use tokio_util::sync::CancellationToken;

use super::{CompactionDispatchContext, QueuedCompaction, QueuedPostCompactionTurn};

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

/// Resolves session MCP servers and workspace trust off-lock for a promotable compaction turn.
async fn resolve_promoted_compaction_mcps(
    inner: &RuntimeInner,
    record: Option<&Thread>,
    resolved: Option<&Result<ResolvedProviderLaunch, crate::RuntimeError>>,
) -> (
    crate::extensions::PreparedSessionMcps,
    pamu_provider_api::SessionMcpPolicy,
) {
    match (record, resolved) {
        (Some(rec), Some(Ok(_))) => {
            let mut mcps = inner.extensions.prepare_session_mcp_servers(rec).await;
            let servers = std::mem::take(&mut mcps.servers);
            let fingerprint = std::mem::take(&mut mcps.fingerprint);
            let enabled_user_names = std::mem::take(&mut mcps.enabled_user_names);
            let trust = inner
                .extensions
                .resolve_session_mcp_policy(
                    rec.workspace_id,
                    rec.execution_root().to_path_buf(),
                    servers,
                    fingerprint,
                    enabled_user_names,
                )
                .await;
            (mcps, trust)
        }
        _ => (
            crate::extensions::PreparedSessionMcps::default(),
            pamu_provider_api::SessionMcpPolicy::default(),
        ),
    }
}

/// Promotes a queued compaction turn after the preceding normal turn settles, resolving provider
/// settings, MCPs, workspace trust, and SQLite preconditions strictly outside `Mutex<State>`.
pub(super) async fn finish_promoted_compaction_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    queued: QueuedCompaction,
    cancel: CancellationToken,
) {
    let mut promotion_guard = ThreadSlotGuard::compaction_promotion(weak_inner.clone(), thread_id);
    let Some(inner) = weak_inner.upgrade() else {
        promotion_guard.disarm();
        return;
    };
    let _ = inner.ensure_thread_seq(thread_id).await;
    if cancel.is_cancelled() {
        let persist = {
            let mut state = inner.state.lock().await;
            state.compactions.promoting.remove(&thread_id);
            promotion_guard.disarm();
            state.broadcast_compaction_starting_if_changed(thread_id, true);
            state.settle_queued_compaction_cancelled(thread_id, queued, None);
            state.advance_thread_queues(thread_id, None);
            state.take_persist_batch()
        };
        let _ = persist.finish(&inner).await;
        return;
    }
    let record = load_promotable_thread(&inner, thread_id).await;
    let raw_resolved = record
        .as_ref()
        .map(|rec| inner.instance_resolver.resolve_for_turn(rec));
    let (_removal_guard, resolved) = match (&record, raw_resolved) {
        (Some(rec), Some(Ok(launch))) => match enter_local_worktree_guard(&inner, rec, &launch) {
            Ok(guard) => (guard, Some(Ok(launch))),
            Err(err) => (None, Some(Err(err))),
        },
        (_, other) => (None, other),
    };
    let (prepared_mcps, workspace_trust) =
        resolve_promoted_compaction_mcps(&inner, record.as_ref(), resolved.as_ref()).await;
    let queued_turn_id = queued.turn_id;
    let repo_root_key = match record.as_ref() {
        Some(rec) => Some(
            crate::runtime::connection::resolve_repo_root_key_off_lock(
                rec.execution_root().to_path_buf(),
            )
            .await,
        ),
        None => None,
    };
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
        state.broadcast_compaction_starting_if_changed(thread_id, true);
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        if cancel.is_cancelled() {
            state.settle_queued_compaction_cancelled(thread_id, queued, None);
            state.advance_thread_queues(thread_id, None);
            state.take_persist_batch()
        } else if state.shutting_down {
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
                    repo_root_key,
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
    workspace_trust: pamu_provider_api::SessionMcpPolicy,
    repo_root_key: Option<String>,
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
        repo_root_key,
    } = inputs;
    let Some(record) = record else {
        state.settle_queued_compaction_cancelled(thread_id, queued, None);
        state.advance_thread_queues(thread_id, None);
        return;
    };
    let Some(repo_root_key) = repo_root_key else {
        unreachable!("repo_root_key is always resolved when record is Some");
    };
    let runtime_launch = match resolved {
        Some(Ok(launch)) => launch,
        Some(Err(error)) => {
            state.settle_queued_compaction_cancelled(thread_id, queued, Some(error.to_string()));
            state.advance_thread_queues(thread_id, None);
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
        state.advance_thread_queues(thread_id, None);
        return;
    };
    let Some(PromotedCompactionStoreState {
        completed_turns,
        persisted_turn: Some(mut persisted_turn),
    }) = store_state
    else {
        state.advance_thread_queues(thread_id, None);
        return;
    };
    if completed_turns == 0 {
        state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some("没有可压缩的已完成对话历史".into()),
        );
        state.advance_thread_queues(thread_id, None);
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
            repo_root_key,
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
            error: Some(message),
            failure: None,
            completed_at: Some(now_epoch_millis()),
        },
    );
    state.advance_thread_queues(thread_id, None);
}

/// Promotes a normal user turn queued behind a completed compaction turn and delegates
/// off-lock pre-dispatch to `dispatch_prepared_turn`.
pub(super) async fn finish_promoted_post_compaction_turn_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
) {
    let mut promotion_guard =
        ThreadSlotGuard::post_compaction_promotion(weak_inner.clone(), thread_id);
    let Some(inner) = weak_inner.upgrade() else {
        promotion_guard.disarm();
        return;
    };
    let _ = inner.ensure_thread_seq(thread_id).await;
    let Some(record) = load_promotable_thread(&inner, thread_id).await else {
        let persist = {
            let mut state = inner.state.lock().await;
            state
                .compactions
                .post_compaction_promoting
                .remove(&thread_id);
            promotion_guard.disarm();
            let now_ms = now_epoch_millis();
            state.set_status(
                thread_id,
                next.turn_id,
                TurnStatusUpdate {
                    status: TurnStatus::Interrupted,
                    error: None,
                    failure: None,
                    completed_at: Some(now_ms),
                },
            );
            state.advance_thread_queues(thread_id, None);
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
        .filter(|turn| turn.status == TurnStatus::Starting);
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let (_removal_guard, resolved) = match resolved {
        Ok(launch) => match enter_local_worktree_guard(&inner, &record, &launch) {
            Ok(guard) => match ensure_no_active_restore(&inner, &record) {
                Ok(()) => (guard, Ok(launch)),
                Err(err) => (guard, Err(err)),
            },
            Err(err) => (None, Err(err)),
        },
        Err(err) => (None, Err(err)),
    };

    let next_turn_id = next.turn_id;
    let (ready_launch, pre_dispatch_guard, persist) = {
        let mut state = inner.state.lock().await;
        state
            .compactions
            .post_compaction_promoting
            .remove(&thread_id);
        promotion_guard.disarm();
        let ready = stage_promoted_post_compaction_turn(
            &mut state,
            &inner,
            thread_id,
            next,
            &record,
            persisted_turn,
            resolved,
        );
        // Arm `PreDispatchTurnGuard` before dropping `state` so cancellation during
        // `persist.finish` still settles `Starting`.
        let guard = ready.is_some().then(|| {
            PreDispatchTurnGuard::new(
                Arc::downgrade(&inner),
                thread_id,
                next_turn_id,
                inner.checkpoint_hook(),
            )
        });
        (ready, guard, state.take_persist_batch())
    };
    let _ = persist.finish(&inner).await;

    if let (Some((runtime_launch, provider, input)), Some(guard)) =
        (ready_launch, pre_dispatch_guard)
    {
        dispatch_prepared_turn(
            inner,
            PreparedTurnDispatch {
                thread_id,
                turn_id: next_turn_id,
                record,
                input,
                launch: PreDispatchLaunch {
                    runtime_launch: Box::new(runtime_launch),
                    provider,
                },
                pre_armed_guard: Some(guard),
            },
        )
        .await;
    }
}

/// Validates thread liveness and registers `pre_dispatch_turns` for a promoted post-compaction
/// normal turn under `Mutex<State>`.
pub(in crate::runtime) fn stage_promoted_post_compaction_turn(
    state: &mut State,
    inner: &RuntimeInner,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
    record: &Thread,
    persisted_turn: Option<Turn>,
    resolved: Result<ResolvedProviderLaunch, crate::RuntimeError>,
) -> Option<(ResolvedProviderLaunch, Arc<dyn ProviderAdapter>, TurnInput)> {
    if state.deleting_threads.contains(&thread_id) {
        return None;
    }
    if state.shutting_down {
        state.set_status(
            thread_id,
            next.turn_id,
            TurnStatusUpdate {
                status: TurnStatus::Interrupted,
                error: Some(crate::storage::INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                failure: None,
                completed_at: Some(now_epoch_millis()),
            },
        );
        return None;
    }
    let status = state.thread_work_status(thread_id);
    if status.has_active_work() {
        // Re-queue at the front so a racing active execution never drops or orphans this turn.
        state
            .compactions
            .push_front_post_compaction_turn(thread_id, next);
        return None;
    }
    let Some(persisted_turn) = persisted_turn else {
        state.advance_thread_queues(thread_id, None);
        return None;
    };
    let runtime_launch = match resolved.and_then(|launch| {
        ensure_no_active_restore(inner, record)?;
        Ok(launch)
    }) {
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
    state.set_status(
        thread_id,
        next.turn_id,
        TurnStatusUpdate {
            status: TurnStatus::Starting,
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
    Some((runtime_launch, provider, next.input))
}
