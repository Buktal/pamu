//! Single and batch thread deletion previews and cancellation-safe hard deletion with
//! off-lock provider teardown, attachment removal, checkpoint ref cleanup, and page reclamation.

use std::{collections::HashSet, sync::Weak};

use pamu_provider_api::TurnStatus;
use uuid::Uuid;

use crate::{
    RuntimeError,
    host_contracts::ThreadActivityStatus,
    model::{
        BatchDeleteThreadsResult, BatchThreadDeletePreview, DeleteThreadResult, ThreadChange,
        ThreadDeletePreview,
    },
    runtime::{
        AgentRuntime,
        connection::teardown_provider_connection,
        state::{RuntimeInner, State},
    },
};

/// Cancellation-safe RAII guard ensuring `deleting_threads` entries and write leases are never
/// leaked if a thread deletion future is dropped while awaiting off-lock provider teardown.
struct DeletingThreadsGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_ids: Vec<Uuid>,
}

impl DeletingThreadsGuard {
    /// Arms cleanup for `thread_ids` until `disarm()` is called when deletion resumes under lock.
    fn new(weak_inner: Weak<RuntimeInner>, thread_ids: Vec<Uuid>) -> Self {
        if let Some(inner) = weak_inner.upgrade() {
            let _ = inner.resolve_tokio_handle();
        }
        Self {
            weak_inner,
            thread_ids,
        }
    }

    /// Disarms the guard once the caller has re-acquired the runtime state mutex.
    fn disarm(&mut self) {
        self.thread_ids.clear();
    }
}

/// Removes `ids` from `deleting_threads` and releases any write leases held by them.
fn cleanup_deleting_threads(state: &mut State, ids: &[Uuid]) {
    for &id in ids {
        state.deleting_threads.remove(&id);
        if state.write_leases.holds_lease(id) {
            state.release_write_lease_and_promote(id, None);
        }
    }
}

impl Drop for DeletingThreadsGuard {
    /// Cleans up `deleting_threads` and releases any held write leases on future cancellation.
    fn drop(&mut self) {
        if self.thread_ids.is_empty() {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let ids = std::mem::take(&mut self.thread_ids);
        inner.run_drop_state_cleanup(move |state| cleanup_deleting_threads(state, &ids));
    }
}

/// Removes per-thread attachment directories on a blocking thread off-lock.
async fn delete_attachment_dirs_off_lock(inner: &RuntimeInner, thread_ids: Vec<Uuid>) {
    if thread_ids.is_empty() {
        return;
    }
    let attachments = inner.attachments.clone();
    let _ = tokio::task::spawn_blocking(move || {
        for thread_id in thread_ids {
            attachments.delete_thread_dir(thread_id);
        }
    })
    .await;
}

/// Clears in-memory transient state for one thread undergoing deletion, returning whether a queued
/// write-lease turn was removed.
fn clear_transient_thread_state_for_delete(state: &mut State, thread_id: Uuid) -> bool {
    state.committing_turns.remove(&thread_id);
    state.abort_live_turn_timers(thread_id);
    state.clear_thread_compactions(thread_id);
    state.pending_handoffs.pop(&thread_id);
    state.in_flight_handoffs.remove(&thread_id);
    if let Some((_, updates)) = state.write_leases.remove_queued(thread_id, None) {
        state.publish_queue_updates(updates);
        true
    } else {
        false
    }
}

/// Removes residual in-memory thread metadata, subscriptions, and write leases after SQLite deletion.
fn finalize_deleted_threads_in_state(state: &mut State, thread_ids: &[Uuid]) {
    for &thread_id in thread_ids {
        state.deleting_threads.remove(&thread_id);
        state.thread_seqs.remove(&thread_id);
        state.thread_meta.pop(&thread_id);
        state.subscriptions.remove(&thread_id);
        if state.write_leases.holds_lease(thread_id) {
            state.release_write_lease_and_promote(thread_id, None);
        }
    }
}

impl AgentRuntime {
    /// Summarizes aggregated local turns, native bindings, and live activity before batch deletion.
    pub async fn preview_batch_thread_delete(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchThreadDeletePreview, RuntimeError> {
        let mut seen = HashSet::new();
        let unique_ids: Vec<Uuid> = thread_ids
            .into_iter()
            .filter(|id| seen.insert(*id))
            .collect();
        let records = self
            .inner
            .store
            .read(move |store| {
                let mut rows = Vec::with_capacity(unique_ids.len());
                for thread_id in unique_ids {
                    let Ok(thread) = store.thread(thread_id) else {
                        continue;
                    };
                    let turns = store.count_turns(thread_id)?;
                    rows.push((thread_id, thread.native_session, turns));
                }
                Ok(rows)
            })
            .await?;
        let state = self.inner.state.lock().await;
        let mut thread_count = 0usize;
        let mut total_local_turn_count = 0u64;
        let mut native_session_count = 0usize;
        let mut active_turn_count = 0usize;
        let mut pending_interaction_count = 0usize;

        for (thread_id, native_session, turn_count) in records {
            if state.deleting_threads.contains(&thread_id) {
                continue;
            }
            thread_count += 1;
            total_local_turn_count = total_local_turn_count.saturating_add(turn_count);
            if native_session
                .as_deref()
                .is_some_and(|session| !session.trim().is_empty())
            {
                native_session_count += 1;
            }
            let status = state.thread_work_status(thread_id);
            if status.has_active_or_queued_turn() || status.active_subagents {
                active_turn_count += 1;
            }
            if let Some(conn) = state.connections.get(&thread_id) {
                pending_interaction_count += conn.requests.len();
            }
        }

        Ok(BatchThreadDeletePreview {
            thread_count,
            total_local_turn_count,
            native_session_count,
            active_turn_count,
            pending_interaction_count,
        })
    }

    /// Permanently deletes a batch of archived threads in one transaction off-lock and reclaims SQLite pages.
    /// Non-archived or missing IDs are reported in `skipped_thread_ids` without aborting the batch.
    pub async fn delete_archived_threads(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchDeleteThreadsResult, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }
        let mut seen = HashSet::new();
        let unique_ids: Vec<Uuid> = thread_ids
            .into_iter()
            .filter(|id| seen.insert(*id))
            .collect();
        let archived_flags = self
            .inner
            .store
            .read(move |store| {
                let mut rows = Vec::with_capacity(unique_ids.len());
                for thread_id in unique_ids {
                    let is_archived = store
                        .thread(thread_id)
                        .ok()
                        .is_some_and(|thread| thread.archived_at.is_some());
                    rows.push((thread_id, is_archived));
                }
                Ok(rows)
            })
            .await?;

        let (target_ids, skipped_ids, detached_connections) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            let mut targets = Vec::new();
            let mut skipped = Vec::new();
            let mut connections = Vec::new();

            for (thread_id, is_archived) in archived_flags {
                if !is_archived || state.deleting_threads.contains(&thread_id) {
                    skipped.push(thread_id);
                    continue;
                }
                state.deleting_threads.insert(thread_id);
                state.live_turns.remove(&thread_id);
                state.pre_dispatch_turns.remove(&thread_id);
                clear_transient_thread_state_for_delete(&mut state, thread_id);
                if let Some(connection) = state.connections.remove(&thread_id) {
                    connections.push((connection.turn, connection.commands, connection.closed));
                }
                targets.push(thread_id);
            }
            (targets, skipped, connections)
        };

        let mut delete_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), target_ids.clone());
        for (active_turn, commands, closed) in detached_connections {
            teardown_provider_connection(active_turn, commands, closed).await;
        }

        let target_ids_for_db = target_ids.clone();
        let (reclaimed_pages, collected_refs) = self
            .inner
            .store
            .write(move |store| {
                let mut refs = Vec::new();
                for &thread_id in &target_ids_for_db {
                    if let Ok(thread_refs) = store.collect_thread_checkpoint_refs(thread_id) {
                        refs.extend(thread_refs);
                    }
                }
                let reclaimed = store.delete_threads_batch(&target_ids_for_db)?;
                Ok((reclaimed, refs))
            })
            .await?;

        delete_attachment_dirs_off_lock(&self.inner, target_ids.clone()).await;

        let persist = {
            let mut state = self.inner.state.lock().await;
            delete_guard.disarm();
            finalize_deleted_threads_in_state(&mut state, &target_ids);
            state.take_persist_batch()
        };
        let _ = persist.finish(&self.inner).await;

        if let Some(hook) = self.checkpoint_lifecycle_hook()
            && !target_ids.is_empty()
        {
            hook.cleanup_threads(target_ids.clone(), collected_refs)
                .await;
        }

        Ok(BatchDeleteThreadsResult {
            deleted_thread_ids: target_ids,
            skipped_thread_ids: skipped_ids,
            reclaimed_pages,
        })
    }

    /// Summarizes local turn count, live execution state, and native session binding before thread deletion.
    pub async fn preview_thread_delete(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadDeletePreview, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let (thread, local_turn_count) = self
            .inner
            .store
            .read(move |store| {
                let thread = store.thread(thread_id)?;
                let count = store.count_turns(thread_id)?;
                Ok((thread, count))
            })
            .await?;
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let status = state.thread_work_status(thread_id);
        let has_active_turn = status.has_active_or_queued_turn() || status.active_subagents;
        let pending_interaction_count = state
            .connections
            .get(&thread_id)
            .map(|conn| conn.requests.len())
            .unwrap_or(0);

        let in_memory_native_session = state
            .thread_meta
            .peek(&thread_id)
            .and_then(|meta| meta.native_session.as_deref())
            .is_some_and(|session| !session.trim().is_empty());

        Ok(ThreadDeletePreview {
            thread_id,
            thread_title: thread.title,
            provider: thread.provider.provider,
            local_turn_count,
            has_active_turn,
            pending_interaction_count,
            has_native_session: in_memory_native_session
                || thread
                    .native_session
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            is_archived: thread.archived_at.is_some(),
            exclusive_worktree: None,
        })
    }

    /// Safely stops any active turn (including pre-dispatch `Starting` turns) and pending
    /// interactions, reclaims its provider subprocess, then hard-deletes SQLite records and
    /// thread attachments strictly outside `Mutex<State>`.
    pub async fn delete_thread(&self, thread_id: Uuid) -> Result<DeleteThreadResult, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let workspace_id = self
            .inner
            .store
            .read(move |store| Ok(store.thread(thread_id)?.workspace_id))
            .await?;

        let (stopped_active_turn, closed_pending_interactions, active_connection) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            state.deleting_threads.insert(thread_id);

            // Detach the connection and record any active/starting live turn before removing it.
            let detached = state.connections.remove(&thread_id);
            let had_active_live_turn = state.live_turns.remove(&thread_id).is_some_and(|live| {
                !live.status().is_terminal() && live.status() != TurnStatus::Queued
            });
            let had_pre_dispatch = state.pre_dispatch_turns.remove(&thread_id).is_some();
            let stopped_queued = clear_transient_thread_state_for_delete(&mut state, thread_id);
            state.emit_thread_activity(
                thread_id,
                crate::runtime::activity::WorkspaceHint::Known(workspace_id),
                None,
                ThreadActivityStatus::Idle,
                None,
            );

            if let Some(connection) = detached {
                let stopped = connection.turn.is_some()
                    || had_active_live_turn
                    || had_pre_dispatch
                    || stopped_queued;
                let closed_count = connection.requests.len();
                for request in &connection.requests {
                    state.broadcast_change(
                        thread_id,
                        ThreadChange::InteractionClosed {
                            request_id: request.id,
                        },
                    );
                }
                (
                    stopped,
                    closed_count,
                    Some((connection.turn, connection.commands, connection.closed)),
                )
            } else {
                (
                    had_active_live_turn || had_pre_dispatch || stopped_queued,
                    0,
                    None,
                )
            }
        };

        let mut delete_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), vec![thread_id]);
        if let Some((active_turn, commands, closed)) = active_connection {
            teardown_provider_connection(active_turn, commands, closed).await;
        }

        let (reclaimed_pages, collected_refs) = self
            .inner
            .store
            .write(move |store| {
                let refs = store
                    .collect_thread_checkpoint_refs(thread_id)
                    .unwrap_or_default();
                let reclaimed = store.delete_thread(thread_id)?;
                Ok((reclaimed, refs))
            })
            .await?;

        delete_attachment_dirs_off_lock(&self.inner, vec![thread_id]).await;

        let persist = {
            let mut state = self.inner.state.lock().await;
            delete_guard.disarm();
            finalize_deleted_threads_in_state(&mut state, &[thread_id]);
            state.take_persist_batch()
        };
        let _ = persist.finish(&self.inner).await;

        if let Some(hook) = self.checkpoint_lifecycle_hook() {
            hook.cleanup_threads(vec![thread_id], collected_refs).await;
        }

        Ok(DeleteThreadResult {
            thread_id,
            stopped_active_turn,
            closed_pending_interactions,
            reclaimed_pages,
            worktree_removal: None,
        })
    }
}
