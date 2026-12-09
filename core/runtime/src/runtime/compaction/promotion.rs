//! Off-lock background promotion tasks for queued compactions and post-compaction normal turns.

use std::sync::{Arc, Weak};

use pamu_provider_api::{ProviderAdapter, ProviderSettings, WorkspaceBinding};
use uuid::Uuid;

use crate::{
    model::{Thread, ThreadChange, TurnStatus},
    runtime::{
        hooks::CheckpointLifecycleHook,
        state::RuntimeInner,
        write_lease::{LeaseAcquisition, lease_key_for_thread},
    },
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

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

/// Promotes a queued compaction turn after the preceding normal turn settles, resolving provider
/// instance settings outside the global runtime mutex.
pub(super) async fn finish_promoted_compaction_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    queued: QueuedCompaction,
) {
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let Some(record) = load_promotable_thread(&inner, thread_id).await else {
        return;
    };
    let resolved = inner.instance_resolver.resolve_for_turn(&record);

    let mut state = inner.state.lock().await;
    if state.shutting_down || state.deleting_threads.contains(&thread_id) {
        return;
    }
    let runtime_settings = match resolved {
        Ok(settings) => settings,
        Err(error) => {
            let _ = state.settle_queued_compaction_cancelled(
                thread_id,
                queued,
                Some(error.to_string()),
            );
            return;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_settings.provider.as_str())
        .cloned()
    else {
        let _ = state.settle_queued_compaction_cancelled(
            thread_id,
            queued,
            Some("Provider 不可用".into()),
        );
        return;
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
        return;
    }

    let Ok(Some(mut persisted_turn)) = state
        .store
        .with_reader_sync(|store| store.turn(thread_id, queued.turn_id))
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
            runtime_settings,
            provider,
            trigger: queued.trigger,
            custom_instructions: queued.custom_instructions,
            timeout: inner.compaction.timeout,
        },
    );
}

/// Captures an optional pre-turn checkpoint off-lock and dispatches a promoted post-compaction turn.
async fn dispatch_promoted_post_compaction_turn(
    inner: Arc<RuntimeInner>,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
    record: Thread,
    runtime_settings: ProviderSettings,
    provider: Arc<dyn ProviderAdapter>,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
) {
    let should_capture_before = next.input.permission_mode.requires_write_lease()
        && provider.workspace_binding(&runtime_settings) == WorkspaceBinding::Local
        && record.provider.server_url.is_none();
    let (mcp_endpoint, suppressed_native) =
        crate::runtime::commands::extensions::prepare_session_mcp_endpoint_inner(
            &inner,
            &record,
            &runtime_settings.provider,
        )
        .await;
    if should_capture_before && let Some(hook) = checkpoint_hook {
        let workspace_id = record.workspace_id;
        let execution_root = record.execution_root().to_path_buf();
        hook.capture_before(thread_id, next.turn_id, workspace_id, execution_root)
            .await;
        let mut state = inner.state.lock().await;
        let still_starting = !state.shutting_down
            && !state.deleting_threads.contains(&thread_id)
            && state.live_turns.get(&thread_id).is_some_and(|live| {
                live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
            });
        if !still_starting {
            drop(state);
            hook.abort_before(thread_id, next.turn_id).await;
            return;
        }
        let _ = state.dispatch_turn_to_provider(
            thread_id,
            next.turn_id,
            record,
            runtime_settings,
            provider,
            next.input,
            mcp_endpoint,
            suppressed_native,
        );
        return;
    }

    let mut state = inner.state.lock().await;
    let still_starting = !state.shutting_down
        && !state.deleting_threads.contains(&thread_id)
        && state.live_turns.get(&thread_id).is_some_and(|live| {
            live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
        });
    if still_starting {
        let _ = state.dispatch_turn_to_provider(
            thread_id,
            next.turn_id,
            record,
            runtime_settings,
            provider,
            next.input,
            mcp_endpoint,
            suppressed_native,
        );
    }
}

/// Acquires any required write lease and transitions a queued post-compaction turn into `Starting`.
async fn prepare_promoted_post_compaction_turn(
    inner: &RuntimeInner,
    thread_id: Uuid,
    next: &QueuedPostCompactionTurn,
    record: &Thread,
    resolved: Result<ProviderSettings, crate::RuntimeError>,
) -> Option<(ProviderSettings, Arc<dyn ProviderAdapter>)> {
    let mut state = inner.state.lock().await;
    if state.shutting_down || state.deleting_threads.contains(&thread_id) {
        return None;
    }
    let persisted_turn = state
        .store
        .with_reader_sync(|store| store.turn(thread_id, next.turn_id))
        .ok()
        .flatten()?;
    if persisted_turn.status != TurnStatus::Queued {
        return None;
    }
    let runtime_settings = match resolved {
        Ok(settings) => settings,
        Err(error) => {
            let _ = state.set_status(
                thread_id,
                next.turn_id,
                TurnStatus::Failed,
                None,
                Some(error.to_string()),
                None,
                Some(now_epoch_millis()),
            );
            return None;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_settings.provider.as_str())
        .cloned()
    else {
        let _ = state.set_status(
            thread_id,
            next.turn_id,
            TurnStatus::Failed,
            None,
            Some("Provider 不可用".into()),
            None,
            Some(now_epoch_millis()),
        );
        return None;
    };
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&persisted_turn));
    if next.input.permission_mode.requires_write_lease() {
        let key = lease_key_for_thread(record);
        if let LeaseAcquisition::Queued {
            position,
            holder_thread_id,
        } =
            state
                .write_leases
                .acquire_or_enqueue(key, thread_id, next.turn_id, next.input.clone())
        {
            let summary = state.build_queue_summary(position, holder_thread_id);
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
    Some((runtime_settings, provider))
}

/// Promotes a normal user turn queued behind a completed compaction turn, acquiring its write
/// lease (if needed) and dispatching off-lock.
pub(super) async fn finish_promoted_post_compaction_turn_dispatch(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    next: QueuedPostCompactionTurn,
) {
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let Some(record) = load_promotable_thread(&inner, thread_id).await else {
        return;
    };
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let checkpoint_hook = inner.checkpoint_hook.read().expect("lock poisoned").clone();

    let Some((runtime_settings, provider)) =
        prepare_promoted_post_compaction_turn(&inner, thread_id, &next, &record, resolved).await
    else {
        return;
    };

    dispatch_promoted_post_compaction_turn(
        inner,
        thread_id,
        next,
        record,
        runtime_settings,
        provider,
        checkpoint_hook,
    )
    .await;
}
