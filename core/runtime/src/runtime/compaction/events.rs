//! Structured compaction `ProviderEvent` projection onto active live turns and `context_usage_pending`.

use pamu_provider_api::{CompactionTrigger, ContextUsage, ProviderEvent};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{ThreadChange, TurnStatus},
    runtime::state::{ActiveTurn, State},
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
    ) -> Result<(), RuntimeError> {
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
            _ => Ok(()),
        }
    }

    /// Marks the active turn running (if starting) and upserts a `Running` compaction item.
    fn handle_compaction_started(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        trigger: CompactionTrigger,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if turn.status == TurnStatus::Starting {
            self.flush_pending_deltas(thread_id)?;
            self.set_status(
                thread_id,
                turn.id,
                TurnStatus::Running,
                None,
                None,
                None,
                None,
            )?;
        }
        let tokens_before = self
            .store
            .with_reader_sync(|store| store.thread(thread_id))
            .ok()
            .and_then(|thread| thread.context_usage)
            .and_then(|usage| u32::try_from(usage.used_tokens).ok());
        if let Some(item) = self
            .live_turns
            .get_mut(&thread_id)
            .map(|live| live.start_compaction_item(trigger, None, tokens_before, now_ms))
        {
            self.flush_pending_deltas(thread_id)?;
            self.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id: turn.id,
                    item,
                },
            )?;
            self.persist_live_turn(thread_id)?;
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
        Ok(())
    }

    /// Marks the compaction item completed and updates `context_usage` or `context_usage_pending`.
    fn handle_compaction_completed(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        summary: Option<String>,
        usage: Option<ContextUsage>,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if self.compactions.is_timed_out(thread_id, turn_id) {
            return Ok(());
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
            self.flush_pending_deltas(thread_id)?;
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
            self.persist_live_turn(thread_id)?;
        }
        if let Some(new_usage) = usage {
            self.compactions.mark_usage_seen(thread_id);
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::ContextUsageUpdated {
                    usage: Some(new_usage),
                    pending: false,
                },
            )?;
            self.store.with_writer_sync(|store| {
                store.update_thread_context_usage(thread_id, Some(&new_usage), false, seq)
            })?;
        } else if !self.compactions.saw_usage_update(thread_id) {
            let existing_usage = self
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok()
                .and_then(|thread| thread.context_usage);
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::ContextUsageUpdated {
                    usage: existing_usage,
                    pending: true,
                },
            )?;
            self.store.with_writer_sync(|store| {
                store.update_thread_context_usage(thread_id, existing_usage.as_ref(), true, seq)
            })?;
        }
        if self
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| !entry.is_dedicated_turn)
        {
            self.compactions.active.remove(&thread_id);
        }
        Ok(())
    }

    /// Marks the active compaction item failed or cancelled and releases mid-turn auto tracking.
    fn handle_compaction_failed(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        message: String,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        if self.compactions.is_timed_out(thread_id, turn.id) {
            return Ok(());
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
            self.flush_pending_deltas(thread_id)?;
            self.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id: turn.id,
                    item,
                },
            )?;
            self.persist_live_turn(thread_id)?;
        }
        if !is_dedicated {
            self.compactions.active.remove(&thread_id);
        }
        Ok(())
    }
}
