//! In-memory follow-up queue occupancy counts, transient edit-pause registry, and
//! `State`-level broadcast and auto-promotion helpers.
//! Pause state (`threads.followup_pause_reason`) lives strictly in SQLite as the single source of truth.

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

/// In-memory coordination state for persisted `thread_queued_followups` queues.
pub(in crate::runtime) struct FollowupRuntimeRegistry {
    pub promoting: HashSet<Uuid>,
    pub pending_immediate: HashMap<Uuid, Uuid>,
    editing_threads: LruCache<Uuid, ()>,
    queued_counts: HashMap<Uuid, usize>,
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
            queued_counts: HashMap::new(),
        }
    }
}

impl FollowupRuntimeRegistry {
    /// Seeds occupancy counts from startup SQLite rows, ignoring empty entries.
    pub(in crate::runtime) fn from_counts(entries: Vec<(Uuid, usize)>) -> Self {
        let mut queued_counts = HashMap::new();
        for (thread_id, count) in entries {
            if count > 0 {
                queued_counts.insert(thread_id, count);
            }
        }
        Self {
            queued_counts,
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

    /// Clears `thread_id`'s transient follow-up edit pause lock, returning whether it was active.
    pub(in crate::runtime) fn stop_editing(&mut self, thread_id: Uuid) -> bool {
        self.editing_threads.pop(&thread_id).is_some()
    }

    /// Updates or removes `thread_id`'s cached queue item count from authoritative SQLite state.
    pub(in crate::runtime) fn sync_count(&mut self, thread_id: Uuid, count: usize) {
        if count == 0 {
            self.queued_counts.remove(&thread_id);
        } else {
            self.queued_counts.insert(thread_id, count);
        }
    }

    /// Reports whether `thread_id` is known to hold at least one queued follow-up item.
    pub(in crate::runtime) fn has_queued_items(&self, thread_id: Uuid) -> bool {
        self.queued_counts.get(&thread_id).is_some_and(|&n| n > 0)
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
        self.followups.sync_count(thread_id, items.len());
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
        self.followups.queued_counts.remove(&thread_id);
    }

    /// Schedules head-of-queue promotion when `thread_id` has queued items, is idle, and is not
    /// currently editing; authoritative archive and pause checks execute against SQLite off-lock.
    pub(in crate::runtime) fn try_promote_followup_when_idle(&mut self, thread_id: Uuid) {
        if !self.followups.has_queued_items(thread_id) {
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
