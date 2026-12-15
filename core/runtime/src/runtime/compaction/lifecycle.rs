//! Compaction lifecycle hooks on `State`: cancellation settlement, post-compaction normal-turn
//! queueing, turn-finished promotion triggers, exit-barrier summaries, and shutdown draining.

use std::collections::VecDeque;

use pamu_provider_api::TurnInput;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{Thread, ThreadChange, Turn, TurnItem, TurnStatus},
    runtime::state::State,
    session_ops::{ActiveCompactionSummary, CompactionStatus, TurnKind},
    storage::{INTERRUPTED_UNSTARTED_BY_EXIT_REASON, TurnCheckpoint},
    support::now_epoch_millis,
};

use super::{
    MAX_POST_COMPACTION_TURNS_PER_THREAD, QueuedCompaction, QueuedPostCompactionTurn,
    promotion::{
        finish_promoted_compaction_dispatch, finish_promoted_post_compaction_turn_dispatch,
    },
};

impl State {
    /// Settles a queued compaction turn as `Cancelled` / `Interrupted` without perturbing any active live turn.
    pub(in crate::runtime) fn settle_queued_compaction_cancelled(
        &mut self,
        thread_id: Uuid,
        queued: QueuedCompaction,
        reason: Option<String>,
    ) -> Result<(), RuntimeError> {
        let now_ms = now_epoch_millis();
        let item = TurnItem::Compaction {
            id: queued.item_id,
            trigger: queued.trigger,
            status: CompactionStatus::Cancelled,
            summary: None,
            tokens_before: queued.tokens_before,
            tokens_after: None,
            custom_instructions: queued.custom_instructions,
            error: reason.clone(),
            created_at: queued.created_at,
            completed_at: Some(now_ms),
        };
        self.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id: queued.turn_id,
                item: item.clone(),
            },
        )?;
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id: queued.turn_id,
                status: TurnStatus::Interrupted,
                queue: None,
                error: reason.clone(),
                failure: None,
                completed_at: Some(now_ms),
            },
        )?;
        let compaction_turn_id = queued.turn_id;
        let items = vec![(0_i64, item)];
        let checkpoint = TurnCheckpoint {
            turn_id: compaction_turn_id,
            response: "",
            status: TurnStatus::Interrupted,
            error: reason.as_deref(),
            failure: None,
            completed_at: Some(now_ms),
            items: &items,
            plan: None,
        };
        self.store.with_writer_sync(|store| {
            store.persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)
        })?;
        self.emit_thread_settled_or_running(
            thread_id,
            Some(compaction_turn_id),
            crate::ThreadActivityStatus::Interrupted,
            Some(now_ms),
        );
        Ok(())
    }

    /// Cleans up active compaction state after `turn_id` settles and advances any queued
    /// compaction or post-compaction normal turns.
    pub(in crate::runtime) fn on_turn_finished_compaction_hooks(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) {
        if self
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id)
        {
            self.compactions.active.remove(&thread_id);
        }
        self.advance_compaction_or_post_queue(thread_id);
    }

    /// Synchronously reserves `compactions.promoting` and spawns the next queued compaction or
    /// post-compaction normal turn when `thread_id` is idle.
    pub(in crate::runtime) fn advance_compaction_or_post_queue(&mut self, thread_id: Uuid) {
        if self.shutting_down
            || self.deleting_threads.contains(&thread_id)
            || self.compactions.is_promoting(thread_id)
            || self.has_active_or_queued_turn(thread_id)
            || self.compactions.is_any_active(thread_id)
        {
            return;
        }
        if let Some(queued_comp) = self.compactions.queued.remove(&thread_id) {
            self.compactions.promoting.insert(thread_id);
            tokio::spawn(finish_promoted_compaction_dispatch(
                self.weak_inner.clone(),
                thread_id,
                queued_comp,
            ));
            return;
        }
        if let Some(next_turn) = self.compactions.pop_post_compaction_turn(thread_id) {
            self.compactions.promoting.insert(thread_id);
            tokio::spawn(finish_promoted_post_compaction_turn_dispatch(
                self.weak_inner.clone(),
                thread_id,
                next_turn,
            ));
        }
    }

    /// Enqueues a normal user turn behind an active dedicated compaction turn on `thread_id`.
    pub(in crate::runtime) fn enqueue_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        record: &Thread,
        input: TurnInput,
    ) -> Result<(), RuntimeError> {
        if self
            .compactions
            .post_compaction_turns
            .get(&thread_id)
            .is_some_and(|queue| queue.len() >= MAX_POST_COMPACTION_TURNS_PER_THREAD)
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnInProgress,
            ));
        }
        let now_ms = now_epoch_millis();
        let next_ordinal = self
            .store
            .with_reader_sync(|store| store.next_turn_ordinal(thread_id))?;
        let turn = Turn {
            id: turn_id,
            kind: TurnKind::Standard,
            ordinal: next_ordinal,
            instance_id: Some(record.instance_id.clone()),
            provider: Some(record.provider.provider.clone()),
            model_id: input.model_id.clone(),
            prompt: input.prompt.clone(),
            response: String::new(),
            status: TurnStatus::Queued,
            permission_mode: input.permission_mode,
            attachments: input.attachments.clone(),
            references: input.references.clone(),
            queue: None,
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: now_ms,
            completed_at: None,
        };
        let next_seq = self.current_seq(thread_id)? + 1;
        self.store
            .with_writer_sync(|store| store.insert_turn(thread_id, &turn, next_seq, now_ms))?;
        self.publish_metadata_update(thread_id, next_seq, ThreadChange::TurnAdded { turn });
        self.compactions
            .post_compaction_turns
            .entry(thread_id)
            .or_default()
            .push_back(QueuedPostCompactionTurn { turn_id, input });
        self.emit_thread_activity(
            thread_id,
            crate::runtime::activity::WorkspaceHint::Known(record.workspace_id),
            Some(turn_id),
            crate::ThreadActivityStatus::Running,
            None,
        );
        Ok(())
    }

    /// Cancels one normal turn waiting in the post-compaction queue without disturbing the active compaction.
    pub(in crate::runtime) fn remove_queued_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<bool, RuntimeError> {
        if !self
            .compactions
            .remove_post_compaction_turn(thread_id, turn_id)
        {
            return Ok(false);
        }
        let now_ms = now_epoch_millis();
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Interrupted,
                queue: None,
                error: None,
                failure: None,
                completed_at: Some(now_ms),
            },
        )?;
        let checkpoint = TurnCheckpoint {
            turn_id,
            response: "",
            status: TurnStatus::Interrupted,
            error: None,
            failure: None,
            completed_at: Some(now_ms),
            items: &[],
            plan: None,
        };
        self.store.with_writer_sync(|store| {
            store.persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)
        })?;
        self.emit_thread_settled_or_running(
            thread_id,
            Some(turn_id),
            crate::ThreadActivityStatus::Interrupted,
            Some(now_ms),
        );
        Ok(true)
    }

    /// Builds exit-barrier summaries for all active and queued context compactions across threads.
    pub(in crate::runtime) fn active_compaction_summaries(&self) -> Vec<ActiveCompactionSummary> {
        let mut summaries = Vec::new();
        let mut active_ids: Vec<Uuid> = self.compactions.active.keys().copied().collect();
        active_ids.sort();
        for thread_id in active_ids {
            let Some(active) = self.compactions.active.get(&thread_id) else {
                continue;
            };
            let thread = self
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok();
            summaries.push(ActiveCompactionSummary {
                thread_id,
                thread_title: thread.as_ref().and_then(|record| record.title.clone()),
                provider: thread
                    .as_ref()
                    .map(|record| record.provider.provider.clone())
                    .unwrap_or_default(),
                turn_id: Some(active.turn_id),
                status: CompactionStatus::Running,
            });
        }
        let mut queued_ids: Vec<Uuid> = self.compactions.queued.keys().copied().collect();
        queued_ids.sort();
        for thread_id in queued_ids {
            let Some(queued) = self.compactions.queued.get(&thread_id) else {
                continue;
            };
            let thread = self
                .store
                .with_reader_sync(|store| store.thread(thread_id))
                .ok();
            summaries.push(ActiveCompactionSummary {
                thread_id,
                thread_title: thread.as_ref().and_then(|record| record.title.clone()),
                provider: thread
                    .as_ref()
                    .map(|record| record.provider.provider.clone())
                    .unwrap_or_default(),
                turn_id: Some(queued.turn_id),
                status: CompactionStatus::Queued,
            });
        }
        summaries
    }

    /// Drains all queued compactions and queued post-compaction normal turns during shutdown or thread deletion.
    pub(in crate::runtime) fn drain_compactions_on_shutdown(&mut self) {
        let queued_compactions: Vec<(Uuid, QueuedCompaction)> =
            self.compactions.queued.drain().collect();
        for (thread_id, queued) in queued_compactions {
            let _ = self.settle_queued_compaction_cancelled(
                thread_id,
                queued,
                Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
            );
        }
        let post_turns: Vec<(Uuid, VecDeque<QueuedPostCompactionTurn>)> =
            self.compactions.post_compaction_turns.drain().collect();
        let now_ms = now_epoch_millis();
        for (thread_id, queue) in post_turns {
            for entry in queue {
                let _ = self.set_status(
                    thread_id,
                    entry.turn_id,
                    TurnStatus::Interrupted,
                    None,
                    Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                    None,
                    Some(now_ms),
                );
            }
        }
        self.compactions.active.clear();
        self.compactions.promoting.clear();
    }

    /// Drops any queued compactions or post-compaction turns belonging to one deleted thread.
    pub(in crate::runtime) fn clear_thread_compactions(&mut self, thread_id: Uuid) {
        self.compactions.active.remove(&thread_id);
        self.compactions.queued.remove(&thread_id);
        self.compactions.post_compaction_turns.remove(&thread_id);
        self.compactions.promoting.remove(&thread_id);
    }
}
