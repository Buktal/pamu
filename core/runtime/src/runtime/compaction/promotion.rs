//! Off-lock background promotion task for queued context compactions.

use std::sync::Weak;

use pamu_provider_api::{ResolvedProviderLaunch, TurnStatus};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, Turn},
    runtime::{
        commands::pre_dispatch::{enter_local_worktree_guard, prepare_session_mcps},
        state::{RuntimeInner, State, TurnStatusUpdate},
        work_status::ThreadSlotGuard,
    },
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use tokio_util::sync::CancellationToken;

use super::{CompactionDispatchContext, QueuedCompaction};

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

/// Resolves session MCP servers and internal anti-recursion policy off-lock for a promotable
/// compaction turn via the single shared `prepare_session_mcps` path.
async fn resolve_promoted_compaction_mcps(
    inner: &RuntimeInner,
    record: Option<&Thread>,
    resolved: Option<&Result<ResolvedProviderLaunch, crate::RuntimeError>>,
) -> (
    crate::extensions::PreparedSessionMcps,
    pamu_provider_api::SessionMcpPolicy,
) {
    match (record, resolved) {
        (Some(rec), Some(Ok(_))) => prepare_session_mcps(inner, rec, rec.permission_mode).await,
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
