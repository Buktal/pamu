//! Provider dispatch and 180s/15s watchdog enforcement for dedicated context compaction turns.
//! Reuses `State::ensure_ready_provider_connection` so compaction and normal turns share a single
//! hot-switch and restart decision path with zero blocking I/O under `Mutex<State>`.

use std::{sync::Weak, time::Duration};

use pamu_provider_api::{CompactionTrigger, ProviderCommand, TurnStatus};
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

use crate::{
    model::ThreadChange,
    runtime::{
        connection::{ConnectionExecution, stop_watchdog_after},
        state::{ActiveTurn, RuntimeInner, State, TurnStatusUpdate},
    },
    session_ops::CompactionStatus,
    support::now_epoch_millis,
};

use super::{ActiveCompaction, CompactionDispatchContext};

impl State {
    /// Dispatches a dedicated `TurnKind::Compaction` turn to the thread's provider connection
    /// using the unified `ensure_ready_provider_connection` seam and arms its timeout watchdog.
    pub(in crate::runtime) fn dispatch_compaction_to_provider(
        &mut self,
        turn_id: Uuid,
        dispatch: CompactionDispatchContext,
    ) -> bool {
        let CompactionDispatchContext {
            thread_id,
            record,
            runtime_launch,
            provider,
            workspace_trust,
            repo_root_key,
            trigger,
            custom_instructions,
            timeout: timeout_duration,
        } = dispatch;
        self.cache_thread_meta(&record);
        let execution = ConnectionExecution {
            permission_mode: record.permission_mode,
            model_id: record.model_id.clone(),
            reasoning_effort: record.reasoning_effort.clone(),
            allow_hot_switch: false,
            repo_root_key,
        };
        let connection = self.ensure_ready_provider_connection(
            thread_id,
            &record,
            execution,
            runtime_launch,
            provider,
            workspace_trust,
        );
        let generation = connection.generation;
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        let commands = connection.commands.clone();

        let watchdog = compaction_timeout_watchdog(
            self.weak_inner.clone(),
            thread_id,
            generation,
            turn_id,
            timeout_duration,
        );
        let timeout_handle = self
            .weak_inner
            .upgrade()
            .and_then(|inner| inner.spawn_tracked_abortable(watchdog));
        self.compactions.active.insert(
            thread_id,
            ActiveCompaction {
                turn_id,
                trigger,
                is_dedicated_turn: true,
                saw_usage_update: false,
                timed_out: false,
                timeout_handle,
            },
        );

        match commands.try_send(ProviderCommand::Compact {
            turn_id,
            custom_instructions,
        }) {
            Ok(()) => true,
            Err(err) => {
                if matches!(err, tokio::sync::mpsc::error::TrySendError::Closed(_)) {
                    self.connections.remove(&thread_id);
                }
                self.finish(
                    thread_id,
                    turn_id,
                    TurnStatus::Failed,
                    Some("Provider 连接已断开".into()),
                    None,
                );
                false
            }
        }
    }
}

/// Enforces the 180-second wall-clock compaction timeout by marking failure, sending `Interrupt`,
/// and arming the 15-second interrupt watchdog to reclaim a hung provider subprocess.
async fn compaction_timeout_watchdog(
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    timeout_duration: Duration,
) {
    sleep_until(Instant::now() + timeout_duration).await;
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let persist = {
        let mut state = inner.state.lock().await;
        let still_active = state
            .connections
            .get(&thread_id)
            .filter(|conn| conn.generation == generation)
            .and_then(|conn| conn.turn)
            .is_some_and(|turn| {
                turn.id == turn_id
                    && turn.status != TurnStatus::Stopping
                    && !turn.status.is_terminal()
            });
        if !still_active {
            return;
        }

        let timeout_secs = timeout_duration.as_secs().max(1);
        let timeout_msg = format!("上下文压缩超时（超过 {timeout_secs} 秒），已中止");
        let now_ms = now_epoch_millis();
        if let Some(active) = state.compactions.active.get_mut(&thread_id)
            && active.turn_id == turn_id
        {
            active.timed_out = true;
        }
        let trigger = state
            .compactions
            .active
            .get(&thread_id)
            .map(|entry| entry.trigger)
            .unwrap_or(CompactionTrigger::Manual);
        if let Some(item) = state.live_turns.get_mut(&thread_id).map(|live| {
            live.fail_compaction_item(
                trigger,
                CompactionStatus::Failed,
                Some(timeout_msg.clone()),
                now_ms,
            )
        }) {
            state.flush_pending_deltas(thread_id);
            state.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            state.enqueue_persist_live_turn(thread_id);
        }

        let commands = state
            .connections
            .get(&thread_id)
            .map(|conn| conn.commands.clone());
        state.close_requests(thread_id);
        state.set_status(
            thread_id,
            turn_id,
            TurnStatusUpdate {
                status: TurnStatus::Stopping,
                error: Some(timeout_msg.clone()),
                failure: None,
                completed_at: None,
            },
        );
        let interrupt_sent =
            commands.is_some_and(|tx| tx.try_send(ProviderCommand::Interrupt { turn_id }).is_ok());
        if !interrupt_sent {
            state.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some(timeout_msg),
                None,
            );
        } else {
            inner.task_tracker.spawn(stop_watchdog_after(
                weak_inner,
                thread_id,
                generation,
                turn_id,
                inner.options.compaction.interrupt_watchdog,
            ));
        }
        state.take_persist_batch()
    };
    let _ = persist.finish(&inner).await;
}
