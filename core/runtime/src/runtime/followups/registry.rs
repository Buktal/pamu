//! In-memory follow-up queue occupancy summaries, edit-pause registry, and
//! `State`-level broadcast and auto-promotion helpers.

use std::{
    collections::{HashMap, HashSet},
    num::NonZeroUsize,
};

use lru::LruCache;
use uuid::Uuid;

use crate::{
    model::{
        FollowupQueuePauseReason, MAX_EDITING_FOLLOWUP_THREADS, QueuedFollowupItem, ThreadChange,
    },
    runtime::state::State,
};

use super::dispatch::promote_queued_followup;

/// Lightweight in-memory occupancy snapshot for a thread's persisted follow-up queue.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) struct FollowupQueueSummary {
    pub count: usize,
    pub paused: bool,
}

/// In-memory coordination state for persisted `thread_queued_followups` queues.
pub(in crate::runtime) struct FollowupRuntimeRegistry {
    pub promoting: HashSet<Uuid>,
    pub pending_immediate: HashMap<Uuid, Uuid>,
    editing_threads: LruCache<Uuid, ()>,
    summaries: HashMap<Uuid, FollowupQueueSummary>,
}

impl Default for FollowupRuntimeRegistry {
    /// Creates an empty follow-up coordination registry with bounded edit-pause tracking.
    fn default() -> Self {
        Self {
            promoting: HashSet::new(),
            pending_immediate: HashMap::new(),
            editing_threads: LruCache::new(
                NonZeroUsize::new(MAX_EDITING_FOLLOWUP_THREADS)
                    .expect("non-zero editing followup thread cap"),
            ),
            summaries: HashMap::new(),
        }
    }
}

impl FollowupRuntimeRegistry {
    /// Seeds occupancy summaries from startup SQLite rows, ignoring empty entries.
    pub(in crate::runtime) fn from_summaries(entries: Vec<(Uuid, usize, bool)>) -> Self {
        let mut summaries = HashMap::new();
        for (thread_id, count, paused) in entries {
            if count > 0 {
                summaries.insert(thread_id, FollowupQueueSummary { count, paused });
            }
        }
        Self {
            summaries,
            ..Self::default()
        }
    }

    /// Returns whether `thread_id` currently holds the transient follow-up edit pause lock.
    pub(in crate::runtime) fn is_editing(&self, thread_id: Uuid) -> bool {
        self.editing_threads.contains(&thread_id)
    }

    /// Marks `thread_id` as actively editing under the bounded `MAX_EDITING_FOLLOWUP_THREADS` LRU cap.
    pub(in crate::runtime) fn start_editing(&mut self, thread_id: Uuid) {
        self.editing_threads.put(thread_id, ());
    }

    /// Clears `thread_id`'s transient follow-up edit pause lock if present.
    pub(in crate::runtime) fn stop_editing(&mut self, thread_id: Uuid) {
        self.editing_threads.pop(&thread_id);
    }

    /// Updates or removes `thread_id`'s cached queue summary from authoritative state.
    pub(in crate::runtime) fn sync_summary(&mut self, thread_id: Uuid, count: usize, paused: bool) {
        if count == 0 {
            self.summaries.remove(&thread_id);
        } else {
            self.summaries
                .insert(thread_id, FollowupQueueSummary { count, paused });
        }
    }

    /// Marks an existing non-empty summary as paused before async SQLite persistence runs.
    pub(in crate::runtime) fn mark_paused_if_non_empty(&mut self, thread_id: Uuid) {
        if let Some(summary) = self.summaries.get_mut(&thread_id) {
            summary.paused = true;
        }
    }

    /// Reports whether `thread_id` is known to hold at least one queued follow-up item.
    pub(in crate::runtime) fn has_queued_items(&self, thread_id: Uuid) -> bool {
        self.summaries.get(&thread_id).is_some_and(|s| s.count > 0)
    }

    /// Reports whether `thread_id` holds at least one unpaused queued follow-up item.
    pub(in crate::runtime) fn has_auto_promotable_items(&self, thread_id: Uuid) -> bool {
        self.summaries
            .get(&thread_id)
            .is_some_and(|s| s.count > 0 && !s.paused)
    }
}

impl State {
    /// Broadcasts the authoritative follow-up queue snapshot onto `thread_id`'s live stream.
    pub(in crate::runtime) fn broadcast_followup_queue(
        &mut self,
        thread_id: Uuid,
        items: Vec<QueuedFollowupItem>,
        pause_reason: Option<FollowupQueuePauseReason>,
    ) -> i64 {
        self.followups
            .sync_summary(thread_id, items.len(), pause_reason.is_some());
        let pending_immediate_item_id = self.followups.pending_immediate.get(&thread_id).copied();
        self.broadcast_change(
            thread_id,
            ThreadChange::FollowupQueueUpdated {
                items,
                pause_reason,
                pending_immediate_item_id,
            },
        )
    }

    /// Clears transient in-memory follow-up coordination flags when hard-deleting `thread_id`.
    pub(in crate::runtime) fn clear_thread_followups(&mut self, thread_id: Uuid) {
        self.followups.promoting.remove(&thread_id);
        self.followups.pending_immediate.remove(&thread_id);
        self.followups.stop_editing(thread_id);
        self.followups.summaries.remove(&thread_id);
    }

    /// Attempts to schedule head-of-queue promotion when `thread_id` has unpaused queued items,
    /// is idle, and is not currently editing.
    pub(in crate::runtime) fn try_promote_followup_when_idle(&mut self, thread_id: Uuid) {
        if !self.followups.has_auto_promotable_items(thread_id) {
            return;
        }
        let status = self.thread_work_status(thread_id);
        if self.shutting_down
            || self.deleting_threads.contains(&thread_id)
            || status.has_active_work()
            || status.pending_interaction
            || self.followups.is_editing(thread_id)
        {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        if inner.resolve_tokio_handle().is_none() {
            return;
        }
        self.followups.promoting.insert(thread_id);
        let _ = inner.spawn_tracked(promote_queued_followup(
            self.weak_inner.clone(),
            thread_id,
            None,
            false,
        ));
    }
}
