//! Single-source thread occupancy truth table (`ThreadWorkStatus`), tracked Tokio handle
//! resolution on `RuntimeInner`, and unified RAII slot cleanup guard (`ThreadSlotGuard`) for
//! `starting_send_turns`, `compactions.starting`, `compactions.promoting`, `followups.promoting`,
//! `post_compaction_promoting`, and `reconfiguring_threads`.

use std::{collections::HashSet, future::Future, sync::Weak};

use uuid::Uuid;

use super::state::{RuntimeInner, State};

impl RuntimeInner {
    /// Returns a live Tokio runtime handle, lazily seeding `self.tokio_handle` on first async use
    /// so subsequent non-Tokio drops retain a fallback handle.
    pub(in crate::runtime) fn resolve_tokio_handle(&self) -> Option<tokio::runtime::Handle> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let _ = self.tokio_handle.set(handle.clone());
            return Some(handle);
        }
        self.tokio_handle.get().cloned()
    }

    /// Spawns `future` onto `self.task_tracker` using the current or cached Tokio handle.
    pub(in crate::runtime) fn spawn_tracked<F>(
        &self,
        future: F,
    ) -> Option<tokio::task::JoinHandle<()>>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let handle = self.resolve_tokio_handle()?;
        Some(self.task_tracker.spawn_on(future, &handle))
    }

    /// Spawns `future` onto `self.task_tracker` and returns its `AbortHandle` when a Tokio handle is available.
    pub(in crate::runtime) fn spawn_tracked_abortable<F>(
        &self,
        future: F,
    ) -> Option<tokio::task::AbortHandle>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawn_tracked(future)
            .map(|handle| handle.abort_handle())
    }

    /// Runs drop-path state cleanup and drains any resulting `PersistBatch` via tracked Tokio task
    /// or synchronous `clear_overlays_sync` when no Tokio runtime handle exists.
    pub(in crate::runtime) fn run_drop_state_cleanup<F>(self: &std::sync::Arc<Self>, cleanup: F)
    where
        F: FnOnce(&mut State) + Send + 'static,
    {
        if let Ok(mut state) = self.state.try_lock() {
            cleanup(&mut state);
            let persist = state.take_persist_batch();
            if persist.is_empty() {
                return;
            }
            if let Some(handle) = self.resolve_tokio_handle() {
                drop(state);
                let inner_for_task = std::sync::Arc::clone(self);
                self.task_tracker.spawn_on(
                    async move {
                        let _ = persist.finish(&inner_for_task).await;
                    },
                    &handle,
                );
            } else {
                // No Tokio handle exists to await `persist.finish`, so clear commit overlays before dropping `state`.
                persist.clear_overlays_sync(&mut state);
            }
        } else if let Some(handle) = self.resolve_tokio_handle() {
            let inner_for_task = std::sync::Arc::clone(self);
            self.task_tracker.spawn_on(
                async move {
                    let persist = {
                        let mut state = inner_for_task.state.lock().await;
                        cleanup(&mut state);
                        state.take_persist_batch()
                    };
                    let _ = persist.finish(&inner_for_task).await;
                },
                &handle,
            );
        } else if tokio::runtime::Handle::try_current().is_err() {
            let mut state = self.state.blocking_lock();
            cleanup(&mut state);
            let persist = state.take_persist_batch();
            persist.clear_overlays_sync(&mut state);
        }
    }
}

/// Complete per-thread occupancy snapshot derived from all live runtime maps and queues.
/// Multiple fields may be `true` simultaneously (for example, an active dedicated compaction
/// alongside a queued post-compaction turn and a `starting_send` submission).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::runtime) struct ThreadWorkStatus {
    pub connection_turn: bool,
    pub live_active_turn: bool,
    pub pre_dispatch: bool,
    pub starting_send: bool,
    pub reconfiguring: bool,
    pub compaction_active: bool,
    pub compaction_starting: bool,
    pub compaction_queued: bool,
    pub compaction_promoting: bool,
    pub post_compaction_queued: bool,
    pub post_compaction_promoting: bool,
    pub followup_promoting: bool,
    pub pending_interaction: bool,
    pub active_subagents: bool,
}

impl ThreadWorkStatus {
    /// Returns whether the thread currently has an active, starting, pre-dispatch, or promoting execution.
    pub(in crate::runtime) fn has_active_work(self) -> bool {
        self.connection_turn
            || self.live_active_turn
            || self.pre_dispatch
            || self.starting_send
            || self.reconfiguring
            || self.compaction_active
            || self.compaction_starting
            || self.compaction_promoting
            || self.post_compaction_promoting
            || self.followup_promoting
    }

    /// Returns whether the thread currently has any active, starting, queued, or promoting compaction work.
    pub(in crate::runtime) fn has_compaction_work(self) -> bool {
        self.compaction_active
            || self.compaction_starting
            || self.compaction_queued
            || self.compaction_promoting
            || self.post_compaction_queued
            || self.post_compaction_promoting
    }

    /// Returns whether the thread has any queued compaction or post-compaction work.
    pub(in crate::runtime) fn has_queued_work(self) -> bool {
        self.compaction_queued || self.post_compaction_queued
    }

    /// Returns whether the thread has any active or queued turn or compaction work.
    pub(in crate::runtime) fn has_active_or_queued_turn(self) -> bool {
        self.has_active_work() || self.has_queued_work()
    }

    /// Returns whether a turn/promotion/queue blocks immediate compaction start, excluding the
    /// caller's own `compactions.starting` reservation.
    pub(in crate::runtime) fn has_busy_turn_excluding_compaction_starting(self) -> bool {
        self.connection_turn
            || self.live_active_turn
            || self.pre_dispatch
            || self.starting_send
            || self.reconfiguring
            || self.compaction_promoting
            || self.post_compaction_queued
            || self.post_compaction_promoting
            || self.followup_promoting
    }

    /// Returns whether any work other than the optionally excluded self-reservation exists.
    fn has_other_work_excluding(
        self,
        exclude_send_starting: bool,
        exclude_followup_promoting: bool,
    ) -> bool {
        self.connection_turn
            || self.live_active_turn
            || self.pre_dispatch
            || (!exclude_send_starting && self.starting_send)
            || self.reconfiguring
            || self.compaction_active
            || self.compaction_starting
            || self.compaction_queued
            || self.compaction_promoting
            || self.post_compaction_queued
            || self.post_compaction_promoting
            || (!exclude_followup_promoting && self.followup_promoting)
    }

    /// Returns whether any work other than the caller's own `starting_send_turns` reservation exists.
    pub(in crate::runtime) fn has_other_work_excluding_send_starting(self) -> bool {
        self.has_other_work_excluding(true, false)
    }

    /// Returns whether any work other than the caller's own `followups.promoting` reservation exists.
    pub(in crate::runtime) fn has_other_work_excluding_followup_promotion(self) -> bool {
        self.has_other_work_excluding(false, true)
    }

    /// Returns whether any active work, queued work, open interaction, or active subagent blocks
    /// archive, fork, provider-switch, or idle-connection teardown.
    pub(in crate::runtime) fn has_any_blocking_work(self) -> bool {
        self.has_active_or_queued_turn() || self.pending_interaction || self.active_subagents
    }
}

impl State {
    /// Computes the canonical `ThreadWorkStatus` truth table for `thread_id` without I/O.
    pub(in crate::runtime) fn thread_work_status(&self, thread_id: Uuid) -> ThreadWorkStatus {
        let conn = self.connections.get(&thread_id);
        let live_active_turn = self
            .live_turns
            .get(&thread_id)
            .is_some_and(|live| !live.status().is_terminal());
        ThreadWorkStatus {
            connection_turn: conn.is_some_and(|c| c.turn.is_some()),
            live_active_turn,
            pre_dispatch: self.pre_dispatch_turns.contains_key(&thread_id),
            starting_send: self.starting_send_turns.contains(&thread_id),
            reconfiguring: self.reconfiguring_threads.contains(&thread_id),
            compaction_active: self.compactions.is_any_active(thread_id),
            compaction_starting: self.compactions.is_starting(thread_id),
            compaction_queued: self.compactions.has_queued(thread_id),
            compaction_promoting: self.compactions.is_promoting(thread_id),
            post_compaction_queued: self.compactions.has_post_compaction_turns(thread_id),
            post_compaction_promoting: self.compactions.is_post_compaction_promoting(thread_id),
            followup_promoting: self.followups.promoting.contains(&thread_id),
            pending_interaction: conn.is_some_and(|c| !c.requests.is_empty()),
            active_subagents: self.has_active_subagents(thread_id),
        }
    }

    /// Returns the union of thread IDs present in any occupancy map, set, or queue.
    pub(in crate::runtime) fn occupied_thread_ids(&self) -> HashSet<Uuid> {
        let mut ids: HashSet<Uuid> = HashSet::new();
        ids.extend(self.connections.keys().copied());
        ids.extend(self.live_turns.keys().copied());
        ids.extend(self.pre_dispatch_turns.keys().copied());
        ids.extend(self.starting_send_turns.iter().copied());
        ids.extend(self.reconfiguring_threads.iter().copied());
        ids.extend(self.compactions.active.keys().copied());
        ids.extend(self.compactions.queued.keys().copied());
        ids.extend(self.compactions.starting.keys().copied());
        ids.extend(self.compactions.promoting.keys().copied());
        ids.extend(self.compactions.post_compaction_turns.keys().copied());
        ids.extend(self.compactions.post_compaction_promoting.iter().copied());
        ids.extend(self.followups.promoting.iter().copied());
        ids
    }

    /// Returns whether `thread_id`'s live provider connection has zero blocking work and may be torn down.
    pub(in crate::runtime) fn is_connection_idle(&self, thread_id: Uuid) -> bool {
        !self.thread_work_status(thread_id).has_any_blocking_work()
    }
}

impl super::AgentRuntime {
    /// Atomically reserves the idle reconfiguration slot for `thread_id`, failing with `busy_error`
    /// if the thread has any active, queued, interaction, subagent, or concurrent reconfiguration work.
    pub(in crate::runtime) async fn try_acquire_idle_reconfiguration(
        &self,
        thread_id: Uuid,
        busy_error: crate::RuntimeError,
    ) -> Result<ThreadSlotGuard, crate::RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        if state.thread_work_status(thread_id).has_any_blocking_work() {
            return Err(busy_error);
        }
        state.reconfiguring_threads.insert(thread_id);
        Ok(ThreadSlotGuard::reconfiguring(
            std::sync::Arc::downgrade(&self.inner),
            thread_id,
        ))
    }

    /// Atomically verifies every unique thread in `thread_ids` is idle and mutable under a single
    /// `State` lock, reserving `reconfiguring_threads` slots for all of them or none.
    pub(in crate::runtime) async fn try_acquire_idle_reconfigurations(
        &self,
        thread_ids: &[Uuid],
        busy_error: crate::RuntimeError,
    ) -> Result<Vec<ThreadSlotGuard>, crate::RuntimeError> {
        let mut unique_ids = Vec::with_capacity(thread_ids.len());
        for &id in thread_ids {
            if !unique_ids.contains(&id) {
                unique_ids.push(id);
            }
        }
        let mut state = self.inner.state.lock().await;
        for &id in &unique_ids {
            state.ensure_thread_mutable(id)?;
            if state.thread_work_status(id).has_any_blocking_work() {
                return Err(busy_error);
            }
        }
        let mut guards = Vec::with_capacity(unique_ids.len());
        for id in unique_ids {
            state.reconfiguring_threads.insert(id);
            guards.push(ThreadSlotGuard::reconfiguring(
                std::sync::Arc::downgrade(&self.inner),
                id,
            ));
        }
        Ok(guards)
    }
}

/// Identifies which per-thread reservation slot a `ThreadSlotGuard` owns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) enum ThreadSlotKind {
    StartingSend,
    StartingCompaction,
    CompactionPromotion,
    PostCompactionPromotion,
    FollowupPromotion,
    Reconfiguring,
}

/// Removes `thread_id` from the reserved slot and immediately advances any waiting compaction or
/// post-compaction queue so cancelled reservations can never strand follow-up work.
fn clear_slot_and_advance(state: &mut State, kind: ThreadSlotKind, thread_id: Uuid) {
    let was_compaction_starting =
        state.compactions.is_starting(thread_id) || state.compactions.is_promoting(thread_id);
    match kind {
        ThreadSlotKind::StartingSend => {
            state.starting_send_turns.remove(&thread_id);
        }
        ThreadSlotKind::StartingCompaction => {
            state.compactions.starting.remove(&thread_id);
            state.broadcast_compaction_starting_if_changed(thread_id, was_compaction_starting);
        }
        ThreadSlotKind::CompactionPromotion => {
            state.compactions.promoting.remove(&thread_id);
            state.broadcast_compaction_starting_if_changed(thread_id, was_compaction_starting);
        }
        ThreadSlotKind::PostCompactionPromotion => {
            state
                .compactions
                .post_compaction_promoting
                .remove(&thread_id);
        }
        ThreadSlotKind::FollowupPromotion => {
            state.followups.promoting.remove(&thread_id);
        }
        ThreadSlotKind::Reconfiguring => {
            state.reconfiguring_threads.remove(&thread_id);
        }
    }
    state.advance_thread_queues(thread_id, None);
}

/// Cancellation-safe RAII guard releasing a single thread reservation slot (`starting_send_turns`,
/// `compactions.starting`, `compactions.promoting`, `followups.promoting`, `post_compaction_promoting`,
/// or `reconfiguring_threads`), rolling back any tracked unstarted SQLite turn row, and advancing queued continuations on early exit or drop.
pub(in crate::runtime) struct ThreadSlotGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    kind: ThreadSlotKind,
    persisted_turn_id: Option<Uuid>,
    persisted_followup_rollback: Option<crate::model::QueuedFollowupItem>,
    armed: bool,
}

impl ThreadSlotGuard {
    /// Arms a `starting_send_turns` reservation guard for `thread_id`.
    pub(in crate::runtime) fn starting_send(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(weak_inner, thread_id, ThreadSlotKind::StartingSend)
    }

    /// Arms a `compactions.starting` reservation guard for `thread_id`.
    pub(in crate::runtime) fn starting_compaction(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(weak_inner, thread_id, ThreadSlotKind::StartingCompaction)
    }

    /// Arms a `compactions.promoting` reservation guard for `thread_id`.
    pub(in crate::runtime) fn compaction_promotion(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(weak_inner, thread_id, ThreadSlotKind::CompactionPromotion)
    }

    /// Arms a `compactions.post_compaction_promoting` reservation guard for `thread_id`.
    pub(in crate::runtime) fn post_compaction_promotion(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(
            weak_inner,
            thread_id,
            ThreadSlotKind::PostCompactionPromotion,
        )
    }

    /// Arms a `followups.promoting` reservation guard for `thread_id`.
    pub(in crate::runtime) fn followup_promotion(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(weak_inner, thread_id, ThreadSlotKind::FollowupPromotion)
    }

    /// Arms a `reconfiguring_threads` reservation guard for `thread_id`.
    pub(in crate::runtime) fn reconfiguring(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
    ) -> Self {
        Self::new(weak_inner, thread_id, ThreadSlotKind::Reconfiguring)
    }

    /// Explicitly clears this guard's reservation under an already-held `State` lock and disarms drop cleanup.
    pub(in crate::runtime) fn release_locked(&mut self, state: &mut State) {
        if self.armed {
            self.armed = false;
            clear_slot_and_advance(state, self.kind, self.thread_id);
        }
    }

    fn new(weak_inner: Weak<RuntimeInner>, thread_id: Uuid, kind: ThreadSlotKind) -> Self {
        if let Some(inner) = weak_inner.upgrade() {
            let _ = inner.resolve_tokio_handle();
        }
        Self {
            weak_inner,
            thread_id,
            kind,
            persisted_turn_id: None,
            persisted_followup_rollback: None,
            armed: true,
        }
    }

    /// Records a durably inserted unstarted turn row for detached rollback on drop.
    pub(in crate::runtime) fn mark_turn_persisted(&mut self, turn_id: Uuid) {
        self.persisted_turn_id = Some(turn_id);
        self.persisted_followup_rollback = None;
    }

    /// Records a durably promoted follow-up turn for atomic FIFO-head rollback on drop.
    pub(in crate::runtime) fn mark_followup_turn_persisted(
        &mut self,
        turn_id: Uuid,
        item: crate::model::QueuedFollowupItem,
    ) {
        self.persisted_turn_id = Some(turn_id);
        self.persisted_followup_rollback = Some(item);
    }

    /// Clears the tracked persisted turn once rolled back or published into live state.
    pub(in crate::runtime) fn clear_turn_persisted(&mut self) {
        self.persisted_turn_id = None;
        self.persisted_followup_rollback = None;
    }

    /// Disarms the guard after the owning task explicitly clears its reservation under `State` lock.
    pub(in crate::runtime) fn disarm(&mut self) {
        self.armed = false;
    }
}

/// Rolls back an unstarted follow-up turn, broadcasts the restored FIFO queue, persists seq,
/// and only then releases `clear_kind` and advances queued work.
pub(in crate::runtime) async fn finish_unstarted_followup_rollback(
    inner: &std::sync::Arc<RuntimeInner>,
    thread_id: Uuid,
    turn_id: Uuid,
    item: crate::model::QueuedFollowupItem,
    restore_followup: bool,
    clear_kind: Option<ThreadSlotKind>,
) {
    let outcome = inner
        .store
        .write(move |store| {
            store.rollback_unstarted_followup_turn(thread_id, turn_id, &item, restore_followup)
        })
        .await;
    let seq_to_persist = {
        let mut state = inner.state.lock().await;
        match outcome {
            Ok(Some((items, pause_reason))) if !state.deleting_threads.contains(&thread_id) => {
                Some(state.broadcast_followup_queue(thread_id, items, pause_reason))
            }
            Ok(_) => None,
            Err(err) => {
                log::warn!(
                    target: "pamu::storage",
                    "rollback cancelled follow-up turn failed: {err}"
                );
                None
            }
        }
    };
    if let Some(seq) = seq_to_persist {
        let _ = inner
            .store
            .advance_thread_seq_coalesced(thread_id, seq)
            .await;
    }
    if let Some(slot_kind) = clear_kind {
        let mut state = inner.state.lock().await;
        clear_slot_and_advance(&mut state, slot_kind, thread_id);
    }
}

/// Dispatches rollback for a cancelled unstarted turn, holding `kind` until SQLite rollback completes.
fn spawn_turn_rollback_and_release(
    inner: &std::sync::Arc<RuntimeInner>,
    thread_id: Uuid,
    turn_id: Uuid,
    followup_item: Option<crate::model::QueuedFollowupItem>,
    kind: ThreadSlotKind,
) {
    let inner_for_rollback = std::sync::Arc::clone(inner);
    if let Some(handle) = inner.resolve_tokio_handle() {
        inner.task_tracker.spawn_on(
            async move {
                if let Some(item) = followup_item {
                    finish_unstarted_followup_rollback(
                        &inner_for_rollback,
                        thread_id,
                        turn_id,
                        item,
                        true,
                        Some(kind),
                    )
                    .await;
                } else {
                    if let Err(err) = inner_for_rollback
                        .store
                        .write(move |store| store.delete_unstarted_turn(thread_id, turn_id))
                        .await
                    {
                        log::warn!(
                            target: "pamu::storage",
                            "rollback cancelled unstarted turn failed: {err}"
                        );
                    }
                    let mut state = inner_for_rollback.state.lock().await;
                    clear_slot_and_advance(&mut state, kind, thread_id);
                }
            },
            &handle,
        );
        return;
    }
    if let Some(item) = followup_item {
        inner
            .store
            .write_blocking("rollback cancelled follow-up turn", move |store| {
                let _ = store.rollback_unstarted_followup_turn(thread_id, turn_id, &item, true)?;
                Ok(())
            });
    } else {
        inner
            .store
            .write_blocking("rollback cancelled unstarted turn", move |store| {
                store.delete_unstarted_turn(thread_id, turn_id)
            });
    }
    inner.run_drop_state_cleanup(move |state| clear_slot_and_advance(state, kind, thread_id));
}

impl Drop for ThreadSlotGuard {
    /// Releases the slot via `try_lock` fast path or tracked Tokio fallback without blocking.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let thread_id = self.thread_id;
        let kind = self.kind;
        if let Some(turn_id) = self.persisted_turn_id.take() {
            let followup_item = self.persisted_followup_rollback.take();
            spawn_turn_rollback_and_release(&inner, thread_id, turn_id, followup_item, kind);
            return;
        }
        inner.run_drop_state_cleanup(move |state| clear_slot_and_advance(state, kind, thread_id));
    }
}
