//! Compaction lifecycle hooks on `State`: cancellation settlement, turn-finished promotion
//! triggers, raw exit-barrier snapshots (enriched off-lock), and shutdown draining.

use std::collections::VecDeque;

use pamu_provider_api::TurnStatus;
use uuid::Uuid;

use crate::{
    host_contracts::ThreadActivityStatus,
    model::{ThreadChange, TurnItem},
    runtime::state::State,
    session_ops::CompactionStatus,
    storage::{INTERRUPTED_UNSTARTED_BY_EXIT_REASON, TurnFlushBatch},
    support::now_epoch_millis,
};

use tokio_util::sync::CancellationToken;

use super::{
    PendingCompactionOp, QueuedCompaction, QueuedPostCompactionTurn,
    promotion::{
        finish_promoted_compaction_dispatch, finish_promoted_post_compaction_turn_dispatch,
    },
};

/// Raw in-memory compaction entry collected under `Mutex<State>` for off-lock title/provider enrichment.
pub(in crate::runtime) struct RawCompactionExitEntry {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub status: CompactionStatus,
}

impl State {
    /// Settles a queued compaction turn as `Cancelled` / `Interrupted` without perturbing any active live turn.
    pub(in crate::runtime) fn settle_queued_compaction_cancelled(
        &mut self,
        thread_id: Uuid,
        queued: QueuedCompaction,
        reason: Option<String>,
    ) {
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
        );
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id: queued.turn_id,
                status: TurnStatus::Interrupted,
                error: reason.clone(),
                failure: None,
                completed_at: Some(now_ms),
            },
        );
        let compaction_turn_id = queued.turn_id;
        let items = vec![(0_i64, item)];
        self.enqueue_store_write(move |store| {
            let checkpoint = TurnFlushBatch {
                turn_id: compaction_turn_id,
                status: TurnStatus::Interrupted,
                error: reason.as_deref(),
                failure: None,
                completed_at: Some(now_ms),
                items: &items,
                plan: None,
            };
            store.persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)
        });
        self.emit_thread_settled_or_running(
            thread_id,
            Some(compaction_turn_id),
            ThreadActivityStatus::Interrupted,
            Some(now_ms),
        );
    }

    /// Broadcasts `CompactionStateUpdated` whenever `is_starting || is_promoting` flips.
    pub(in crate::runtime) fn broadcast_compaction_starting_if_changed(
        &mut self,
        thread_id: Uuid,
        was_starting: bool,
    ) {
        let is_starting =
            self.compactions.is_starting(thread_id) || self.compactions.is_promoting(thread_id);
        if is_starting != was_starting {
            let _ = self.broadcast_change(
                thread_id,
                ThreadChange::CompactionStateUpdated {
                    starting: is_starting,
                },
            );
        }
    }

    /// Cleans up active compaction state after `turn_id` settles and advances queued
    /// compaction, post-compaction, or persistent follow-up work.
    pub(in crate::runtime) fn on_turn_finished_compaction_hooks(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        finished_status: TurnStatus,
    ) {
        if self
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id)
        {
            self.compactions.active.remove(&thread_id);
        }
        self.advance_thread_queues(thread_id, Some(finished_status));
    }

    /// Synchronously advances waiting queued compactions, post-compaction normal turns,
    /// and persisted follow-ups in priority order when `thread_id` is idle.
    pub(in crate::runtime) fn advance_thread_queues(
        &mut self,
        thread_id: Uuid,
        finished_status: Option<TurnStatus>,
    ) {
        let status = self.thread_work_status(thread_id);
        if self.shutting_down
            || self.deleting_threads.contains(&thread_id)
            || status.has_active_work()
            || status.pending_interaction
        {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        if inner.resolve_tokio_handle().is_none() {
            return;
        }
        if let Some(queued_comp) = self.compactions.queued.remove(&thread_id) {
            let was_starting =
                self.compactions.is_starting(thread_id) || self.compactions.is_promoting(thread_id);
            let cancel = CancellationToken::new();
            self.compactions.promoting.insert(
                thread_id,
                PendingCompactionOp {
                    cancel: cancel.clone(),
                },
            );
            self.broadcast_compaction_starting_if_changed(thread_id, was_starting);
            let _ = inner.spawn_tracked(finish_promoted_compaction_dispatch(
                self.weak_inner.clone(),
                thread_id,
                queued_comp,
                cancel,
            ));
            return;
        }
        if let Some(next_turn) = self.compactions.pop_post_compaction_turn(thread_id) {
            self.compactions.post_compaction_promoting.insert(thread_id);
            let _ = inner.spawn_tracked(finish_promoted_post_compaction_turn_dispatch(
                self.weak_inner.clone(),
                thread_id,
                next_turn,
            ));
            return;
        }
        if let Some(target_id) = self.followups.pending_immediate.remove(&thread_id) {
            self.followups.promoting.insert(thread_id);
            let _ = inner.spawn_tracked(crate::runtime::followups::promote_queued_followup(
                self.weak_inner.clone(),
                thread_id,
                Some(target_id),
                true,
            ));
            return;
        }
        match finished_status {
            Some(TurnStatus::Failed) => {
                if self.followups.has_queued_items(thread_id) {
                    self.followups.mark_paused_if_non_empty(thread_id);
                    let _ = inner.spawn_tracked(
                        crate::runtime::followups::pause_followups_if_non_empty(
                            self.weak_inner.clone(),
                            thread_id,
                            crate::model::FollowupQueuePauseReason::Failed,
                        ),
                    );
                }
            }
            Some(TurnStatus::Interrupted) => {
                if self.followups.has_queued_items(thread_id) {
                    self.followups.mark_paused_if_non_empty(thread_id);
                    let _ = inner.spawn_tracked(
                        crate::runtime::followups::pause_followups_if_non_empty(
                            self.weak_inner.clone(),
                            thread_id,
                            crate::model::FollowupQueuePauseReason::Stopped,
                        ),
                    );
                }
            }
            None | Some(TurnStatus::Completed) => {
                self.try_promote_followup_when_idle(thread_id);
            }
            _ => {}
        }
    }

    /// Cancels one normal turn waiting in the post-compaction queue without disturbing the active compaction.
    pub(in crate::runtime) fn remove_queued_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> bool {
        if !self
            .compactions
            .remove_post_compaction_turn(thread_id, turn_id)
        {
            return false;
        }
        let now_ms = now_epoch_millis();
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Interrupted,
                error: None,
                failure: None,
                completed_at: Some(now_ms),
            },
        );
        self.enqueue_store_write(move |store| {
            let checkpoint = TurnFlushBatch {
                turn_id,
                status: TurnStatus::Interrupted,
                error: None,
                failure: None,
                completed_at: Some(now_ms),
                items: &[],
                plan: None,
            };
            store.persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)
        });
        self.emit_thread_settled_or_running(
            thread_id,
            Some(turn_id),
            ThreadActivityStatus::Interrupted,
            Some(now_ms),
        );
        true
    }

    /// Collects raw active and queued compaction identifiers under `Mutex<State>` for off-lock enrichment.
    pub(in crate::runtime) fn raw_active_compaction_entries(&self) -> Vec<RawCompactionExitEntry> {
        let mut entries = Vec::new();
        let mut active_ids: Vec<Uuid> = self.compactions.active.keys().copied().collect();
        active_ids.sort();
        for thread_id in active_ids {
            if let Some(active) = self.compactions.active.get(&thread_id) {
                entries.push(RawCompactionExitEntry {
                    thread_id,
                    turn_id: active.turn_id,
                    status: CompactionStatus::Running,
                });
            }
        }
        let mut queued_ids: Vec<Uuid> = self.compactions.queued.keys().copied().collect();
        queued_ids.sort();
        for thread_id in queued_ids {
            if let Some(queued) = self.compactions.queued.get(&thread_id) {
                entries.push(RawCompactionExitEntry {
                    thread_id,
                    turn_id: queued.turn_id,
                    status: CompactionStatus::Queued,
                });
            }
        }
        entries
    }

    /// Drains all queued compactions and queued post-compaction normal turns during shutdown.
    pub(in crate::runtime) fn drain_compactions_on_shutdown(&mut self) {
        let queued_compactions: Vec<(Uuid, QueuedCompaction)> =
            self.compactions.queued.drain().collect();
        for (thread_id, queued) in queued_compactions {
            self.settle_queued_compaction_cancelled(
                thread_id,
                queued,
                Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
            );
        }
        let queued_posts: Vec<(Uuid, VecDeque<QueuedPostCompactionTurn>)> =
            self.compactions.post_compaction_turns.drain().collect();
        let now_ms = now_epoch_millis();
        for (thread_id, turns) in queued_posts {
            for entry in turns {
                self.set_status(
                    thread_id,
                    entry.turn_id,
                    crate::runtime::state::TurnStatusUpdate {
                        status: TurnStatus::Interrupted,
                        error: Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                        failure: None,
                        completed_at: Some(now_ms),
                    },
                );
            }
        }
    }

    /// Discards all compaction state associated with a thread being hard-deleted.
    pub(in crate::runtime) fn clear_thread_compactions(&mut self, thread_id: Uuid) {
        self.compactions.active.remove(&thread_id);
        self.compactions.queued.remove(&thread_id);
        self.compactions.post_compaction_turns.remove(&thread_id);
        self.compactions
            .post_compaction_promoting
            .remove(&thread_id);
        self.compactions.promoting.remove(&thread_id);
    }
}
