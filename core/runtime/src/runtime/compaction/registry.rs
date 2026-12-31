//! Per-thread compaction registry, timeout policy bounds, and dispatch context types owned by
//! `State` for manual and mid-turn context compaction orchestration.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};

use pamu_provider_api::{
    CompactionTrigger, ProviderAdapter, ResolvedProviderLaunch, SessionMcpPolicy, TurnInput,
};
use tokio::task::AbortHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    model::Thread,
    session_ops::{CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS, CONTEXT_COMPACTION_TIMEOUT_MS},
};

/// Wall-clock timeout and interrupt watchdog policy governing context compaction turns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CompactionPolicy {
    pub timeout: Duration,
    pub interrupt_watchdog: Duration,
}

impl Default for CompactionPolicy {
    /// Returns the production ADR 0014 bounds (180s compaction timeout, 15s interrupt watchdog).
    fn default() -> Self {
        Self {
            timeout: Duration::from_millis(CONTEXT_COMPACTION_TIMEOUT_MS),
            interrupt_watchdog: Duration::from_millis(CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS),
        }
    }
}

/// Maximum normal user turns queued behind a single active dedicated compaction turn per thread.
pub const MAX_POST_COMPACTION_TURNS_PER_THREAD: usize = 16;

/// Bundled context for dispatching one dedicated `TurnKind::Compaction` turn to a provider.
pub(in crate::runtime) struct CompactionDispatchContext {
    pub thread_id: Uuid,
    pub record: Thread,
    pub runtime_launch: ResolvedProviderLaunch,
    pub provider: Arc<dyn ProviderAdapter>,
    pub workspace_trust: SessionMcpPolicy,
    pub repo_root_key: String,
    pub trigger: CompactionTrigger,
    pub custom_instructions: Option<String>,
    pub timeout: Duration,
}

/// Active compaction bookkeeping for one thread (manual dedicated turn or mid-turn auto-compaction).
pub(in crate::runtime) struct ActiveCompaction {
    pub turn_id: Uuid,
    pub trigger: CompactionTrigger,
    pub is_dedicated_turn: bool,
    pub saw_usage_update: bool,
    pub timed_out: bool,
    pub timeout_handle: Option<AbortHandle>,
}

impl Drop for ActiveCompaction {
    /// Aborts any armed compaction timeout task when this active compaction record is dropped.
    fn drop(&mut self) {
        if let Some(handle) = self.timeout_handle.take() {
            handle.abort();
        }
    }
}

/// Single queued maintenance compaction waiting behind an active turn on the same thread.
pub(in crate::runtime) struct QueuedCompaction {
    pub turn_id: Uuid,
    pub trigger: CompactionTrigger,
    pub custom_instructions: Option<String>,
    pub item_id: String,
    pub created_at: i64,
    pub tokens_before: Option<u32>,
}

/// Normal user turn queued behind an active dedicated compaction turn on the same thread.
pub(in crate::runtime) struct QueuedPostCompactionTurn {
    pub turn_id: Uuid,
    pub input: TurnInput,
}

/// Cancellable reservation metadata stored in `CompactionRegistry::starting` and `promoting`.
pub(in crate::runtime) struct PendingCompactionOp {
    pub cancel: CancellationToken,
}

/// Per-thread compaction registry owned by `State`.
#[derive(Default)]
pub(in crate::runtime) struct CompactionRegistry {
    pub active: HashMap<Uuid, ActiveCompaction>,
    pub queued: HashMap<Uuid, QueuedCompaction>,
    pub post_compaction_turns: HashMap<Uuid, VecDeque<QueuedPostCompactionTurn>>,
    pub post_compaction_promoting: std::collections::HashSet<Uuid>,
    pub promoting: HashMap<Uuid, PendingCompactionOp>,
    pub starting: HashMap<Uuid, PendingCompactionOp>,
}

impl CompactionRegistry {
    /// Returns whether `thread_id` has an in-flight `compact_thread` startup reservation.
    pub(in crate::runtime) fn is_starting(&self, thread_id: Uuid) -> bool {
        self.starting.contains_key(&thread_id)
    }

    /// Returns whether `thread_id` is currently inside an off-lock compaction promotion task.
    pub(in crate::runtime) fn is_promoting(&self, thread_id: Uuid) -> bool {
        self.promoting.contains_key(&thread_id)
    }

    /// Returns whether `thread_id` is currently promoting a queued normal post-compaction turn.
    pub(in crate::runtime) fn is_post_compaction_promoting(&self, thread_id: Uuid) -> bool {
        self.post_compaction_promoting.contains(&thread_id)
    }

    /// Returns whether `thread_id` has one or more queued post-compaction normal turns.
    pub(in crate::runtime) fn has_post_compaction_turns(&self, thread_id: Uuid) -> bool {
        self.post_compaction_turns
            .get(&thread_id)
            .is_some_and(|queue| !queue.is_empty())
    }
    /// Returns whether `thread_id` currently has a dedicated manual compaction turn running.
    pub(in crate::runtime) fn is_dedicated_compaction_active(&self, thread_id: Uuid) -> bool {
        self.active
            .get(&thread_id)
            .is_some_and(|entry| entry.is_dedicated_turn)
    }

    /// Returns whether `thread_id` has any active compaction (manual or mid-turn auto).
    pub(in crate::runtime) fn is_any_active(&self, thread_id: Uuid) -> bool {
        self.active.contains_key(&thread_id)
    }

    /// Returns whether `thread_id` already holds a queued compaction waiting for an active turn.
    pub(in crate::runtime) fn has_queued(&self, thread_id: Uuid) -> bool {
        self.queued.contains_key(&thread_id)
    }

    /// Records that fresh post-compaction token usage arrived while a compaction was active.
    pub(in crate::runtime) fn mark_usage_seen(&mut self, thread_id: Uuid) {
        if let Some(entry) = self.active.get_mut(&thread_id) {
            entry.saw_usage_update = true;
        }
    }

    /// Returns whether fresh token usage was already observed during the active compaction.
    pub(in crate::runtime) fn saw_usage_update(&self, thread_id: Uuid) -> bool {
        self.active
            .get(&thread_id)
            .is_some_and(|entry| entry.saw_usage_update)
    }

    /// Returns whether the active compaction for `thread_id` was terminated by wall-clock timeout.
    pub(in crate::runtime) fn is_timed_out(&self, thread_id: Uuid, turn_id: Uuid) -> bool {
        self.active
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id && entry.timed_out)
    }

    /// Pushes a popped post-compaction turn back to the front of `thread_id`'s FIFO queue so a
    /// racing active execution can never drop it.
    pub(in crate::runtime) fn push_front_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
        turn: QueuedPostCompactionTurn,
    ) {
        self.post_compaction_turns
            .entry(thread_id)
            .or_default()
            .push_front(turn);
    }

    /// Pops the next FIFO normal turn waiting behind a completed compaction on `thread_id`.
    pub(in crate::runtime) fn pop_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
    ) -> Option<QueuedPostCompactionTurn> {
        let queue = self.post_compaction_turns.get_mut(&thread_id)?;
        let next = queue.pop_front();
        if queue.is_empty() {
            self.post_compaction_turns.remove(&thread_id);
        }
        next
    }

    /// Removes one specific queued post-compaction turn on user cancellation.
    pub(in crate::runtime) fn remove_post_compaction_turn(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> bool {
        let Some(queue) = self.post_compaction_turns.get_mut(&thread_id) else {
            return false;
        };
        let Some(pos) = queue.iter().position(|entry| entry.turn_id == turn_id) else {
            return false;
        };
        queue.remove(pos);
        if queue.is_empty() {
            self.post_compaction_turns.remove(&thread_id);
        }
        true
    }

    /// Returns all `(thread_id, turn_id)` pairs currently queued behind active compactions.
    pub(in crate::runtime) fn all_queued_post_compaction_turns(&self) -> Vec<(Uuid, Uuid)> {
        let mut items = Vec::new();
        for (&thread_id, queue) in &self.post_compaction_turns {
            for entry in queue {
                items.push((thread_id, entry.turn_id));
            }
        }
        items
    }
}
