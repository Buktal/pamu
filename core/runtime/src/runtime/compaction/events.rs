//! Structured compaction `ProviderEvent` projection onto active live turns and `context_usage_pending`.
//! Uses cached in-memory thread metadata and non-blocking FIFO SQLite writes so `Mutex<State>` never blocks.

use pamu_provider_api::{CompactionTrigger, ContextUsage, ProviderEvent, TurnStatus};
use uuid::Uuid;

use crate::{
    model::ThreadChange,
    runtime::state::{ActiveTurn, State, TurnStatusUpdate},
    session_ops::CompactionStatus,
};

use super::ActiveCompaction;

impl State {
    /// Applies structured `CompactionStarted`, `CompactionCompleted`, and `CompactionFailed` events
    /// onto the active live turn and updates `context_usage_pending` when post-compaction usage is absent.
    pub(in crate::runtime) fn receive_compaction_event(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        event: ProviderEvent,
        now_ms: i64,
    ) {
        match event {
            ProviderEvent::CompactionStarted { turn_id, trigger } if turn_id == turn.id => {
                self.handle_compaction_started(thread_id, turn, trigger, now_ms)
            }
            ProviderEvent::CompactionCompleted {
                turn_id,
                summary,
                usage,
            } if turn_id == turn.id => {
                self.handle_compaction_completed(thread_id, turn_id, summary, usage, now_ms)
            }
            ProviderEvent::CompactionFailed { turn_id, message } if turn_id == turn.id => {
                self.handle_compaction_failed(thread_id, turn, message, now_ms)
            }
            _ => {}
        }
    }

    /// Marks the active turn running (if starting) and upserts a `Running` compaction item.
    fn handle_compaction_started(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        trigger: CompactionTrigger,
        now_ms: i64,
    ) {
        if turn.status == TurnStatus::Starting {
            self.flush_pending_deltas(thread_id);
            self.set_status(
                thread_id,
                turn.id,
                TurnStatusUpdate {
                    status: TurnStatus::Running,
                    queue: None,
                    error: None,
                    failure: None,
                    completed_at: None,
                },
            );
        }
        let tokens_before = self
            .thread_meta
            .peek(&thread_id)
            .and_then(|meta| meta.context_usage)
            .and_then(|usage| u32::try_from(usage.used_tokens).ok());
        if let Some(item) = self
            .live_turns
            .get_mut(&thread_id)
            .map(|live| live.start_compaction_item(trigger, None, tokens_before, now_ms))
        {
            self.flush_pending_deltas(thread_id);
            self.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id: turn.id,
                    item,
                },
            );
            self.enqueue_persist_live_turn(thread_id);
        }
        self.compactions
            .active
            .entry(thread_id)
            .or_insert(ActiveCompaction {
                turn_id: turn.id,
                trigger,
                is_dedicated_turn: false,
                saw_usage_update: false,
                timed_out: false,
                timeout_handle: None,
            });
    }

    /// Marks the compaction item completed and updates `context_usage` or `context_usage_pending`.
    fn handle_compaction_completed(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        summary: Option<String>,
        usage: Option<ContextUsage>,
        now_ms: i64,
    ) {
        if self.compactions.is_timed_out(thread_id, turn_id) {
            return;
        }
        let secret_values = self
            .connections
            .get(&thread_id)
            .map(|conn| conn.active_secret_values.as_slice())
            .unwrap_or(&[]);
        let summary = summary.map(|raw| {
            let scrubbed = crate::redaction::redact_secrets_with_values(&raw, secret_values);
            crate::turn::truncate_utf8_head_str(&scrubbed, crate::turn::MAX_FAILURE_SUMMARY_BYTES).0
        });
        let default_trigger = self
            .compactions
            .active
            .get(&thread_id)
            .map(|entry| entry.trigger)
            .unwrap_or(CompactionTrigger::Manual);
        if let Some(item) = self
            .live_turns
            .get_mut(&thread_id)
            .map(|live| live.complete_compaction_item(default_trigger, summary, usage, now_ms))
        {
            self.flush_pending_deltas(thread_id);
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            self.enqueue_persist_live_turn(thread_id);
        }
        if let Some(new_usage) = usage {
            self.compactions.mark_usage_seen(thread_id);
            if let Some(meta) = self.thread_meta.get_mut(&thread_id) {
                meta.context_usage = Some(new_usage);
            }
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::ContextUsageUpdated {
                    usage: Some(new_usage),
                    pending: false,
                },
            );
            self.enqueue_store_write(move |store| {
                store.update_thread_context_usage(thread_id, Some(&new_usage), false, seq)
            });
        } else if !self.compactions.saw_usage_update(thread_id) {
            let existing_usage = self
                .thread_meta
                .peek(&thread_id)
                .and_then(|meta| meta.context_usage);
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::ContextUsageUpdated {
                    usage: existing_usage,
                    pending: true,
                },
            );
            self.enqueue_store_write(move |store| {
                store.update_thread_context_usage(thread_id, existing_usage.as_ref(), true, seq)
            });
        }
        if self
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| !entry.is_dedicated_turn)
        {
            self.compactions.active.remove(&thread_id);
        }
    }

    /// Marks the active compaction item failed or cancelled and releases mid-turn auto tracking.
    fn handle_compaction_failed(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        message: String,
        now_ms: i64,
    ) {
        if self.compactions.is_timed_out(thread_id, turn.id) {
            return;
        }
        let secret_values = self
            .connections
            .get(&thread_id)
            .map(|conn| conn.active_secret_values.as_slice())
            .unwrap_or(&[]);
        let scrubbed = crate::redaction::redact_secrets_with_values(&message, secret_values);
        let (message, _) =
            crate::turn::truncate_utf8_head_str(&scrubbed, crate::turn::MAX_FAILURE_SUMMARY_BYTES);
        let (default_trigger, is_dedicated) = self
            .compactions
            .active
            .get(&thread_id)
            .map(|entry| (entry.trigger, entry.is_dedicated_turn))
            .unwrap_or((CompactionTrigger::Manual, false));
        let terminal = if turn.status == TurnStatus::Stopping {
            CompactionStatus::Cancelled
        } else {
            CompactionStatus::Failed
        };
        if let Some(item) = self
            .live_turns
            .get_mut(&thread_id)
            .map(|live| live.fail_compaction_item(default_trigger, terminal, Some(message), now_ms))
        {
            self.flush_pending_deltas(thread_id);
            self.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id: turn.id,
                    item,
                },
            );
            self.enqueue_persist_live_turn(thread_id);
        }
        if !is_dedicated {
            self.compactions.active.remove(&thread_id);
        }
    }
}
