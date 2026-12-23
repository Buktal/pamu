//! Implements thread organization operations on `AgentRuntime`: manual rename with title lock,
//! pin/unpin toggling, archive/restore lifecycle with read-only protection, delete impact previews,
//! and safe single or batch hard deletion with active-turn teardown and page reclamation.
//! All SQLite and attachment filesystem I/O executes strictly outside `Mutex<State>`.

use std::{collections::HashSet, sync::Weak};

use pamu_provider_api::{PermissionMode, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    host_contracts::ThreadActivityStatus,
    model::{
        ArchivedThreadsQuery, BatchDeleteThreadsResult, BatchThreadDeletePreview,
        ComposerDraftRecord, DeleteThreadResult, Thread, ThreadChange, ThreadDeletePreview,
        UpsertComposerDraftInput,
    },
    storage::normalize_and_validate_title,
    support::now_epoch_millis,
};

use super::{
    AgentRuntime,
    connection::{settle_drained_connection_subagents, teardown_provider_connection},
    state::RuntimeInner,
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
        let cleanup = move |state: &mut super::state::State| {
            for id in ids {
                state.deleting_threads.remove(&id);
                if state.write_leases.holds_lease(id) {
                    state.release_write_lease_and_promote(id, None);
                }
            }
        };
        if let Ok(mut state) = inner.state.try_lock() {
            cleanup(&mut state);
        } else if let Some(handle) = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| inner.tokio_handle.get().cloned())
        {
            handle.spawn(async move {
                let mut state = inner.state.lock().await;
                cleanup(&mut state);
            });
        }
    }
}

/// Builds a `ThreadChange::ThreadMetadataUpdated` payload mirroring all live metadata fields of `thread`.
fn metadata_update_change(thread: &Thread) -> ThreadChange {
    ThreadChange::ThreadMetadataUpdated {
        title: thread.title.clone(),
        title_locked: thread.title_locked,
        pinned_at: thread.pinned_at,
        archived_at: thread.archived_at,
        permission_mode: thread.permission_mode,
        model_id: thread.model_id.clone(),
        reasoning_effort: thread.reasoning_effort.clone(),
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
fn clear_transient_thread_state_for_delete(
    state: &mut super::state::State,
    thread_id: Uuid,
) -> bool {
    state.committing_turns.remove(&thread_id);
    state.abort_live_turn_timers(thread_id);
    state.clear_thread_compactions(thread_id);
    state.pending_handoffs.remove(&thread_id);
    state.in_flight_handoffs.remove(&thread_id);
    if let Some((_, updates)) = state.write_leases.remove_queued(thread_id, None) {
        state.publish_queue_updates(updates);
        true
    } else {
        false
    }
}

/// Removes residual in-memory thread metadata, subscriptions, and write leases after SQLite deletion.
fn finalize_deleted_threads_in_state(state: &mut super::state::State, thread_ids: &[Uuid]) {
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
    /// Loads the persisted composer draft for `thread_id`, if present.
    pub async fn get_composer_draft(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<ComposerDraftRecord>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.get_composer_draft(thread_id))
            .await
    }

    /// Upserts a bounded per-thread composer draft into SQLite (256 KiB cap, 64-thread LRU).
    pub async fn upsert_composer_draft(
        &self,
        input: UpsertComposerDraftInput,
    ) -> Result<ComposerDraftRecord, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(input.thread_id)?;
        }
        let now = now_epoch_millis();
        self.inner
            .store
            .write(move |store| {
                store.upsert_composer_draft(
                    input.thread_id,
                    &input.text,
                    input.rich_doc_json.as_deref(),
                    input.references_json.as_deref(),
                    now,
                )
            })
            .await
    }

    /// Removes any persisted composer draft for `thread_id`.
    pub async fn delete_composer_draft(&self, thread_id: Uuid) -> Result<bool, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner
            .store
            .write(move |store| store.delete_composer_draft(thread_id))
            .await
    }

    /// Updates a thread's persisted permission mode (taking effect on the next turn) and broadcasts metadata update.
    pub async fn set_thread_permission_mode(
        &self,
        thread_id: Uuid,
        permission_mode: PermissionMode,
    ) -> Result<Thread, RuntimeError> {
        self.set_thread_execution_settings(thread_id, Some(permission_mode), None, None)
            .await
    }

    /// Updates a thread's persisted execution settings (permission mode, optional model and reasoning effort).
    /// Applies on the next turn (`apply_on_next_turn`), marking non-hot-switch connections dirty for restart-and-resume.
    pub async fn set_thread_execution_settings(
        &self,
        thread_id: Uuid,
        permission_mode: Option<PermissionMode>,
        model_id: Option<Option<String>>,
        reasoning_effort: Option<Option<String>>,
    ) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner.ensure_thread_seq(thread_id).await?;
        let existing = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        if existing.archived_at.is_some() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        let next_mode = permission_mode.unwrap_or(existing.permission_mode);
        let next_model = match model_id {
            Some(value) => value
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            None => existing.model_id,
        };
        let next_effort = match reasoning_effort {
            Some(value) => value
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            None => existing.reasoning_effort,
        };
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let mut updated = self
            .inner
            .store
            .write(move |store| {
                store.update_thread_execution_settings(
                    thread_id,
                    next_mode,
                    next_model.as_deref(),
                    next_effort.as_deref(),
                    0,
                )
            })
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            if let Some(connection) = state.connections.get_mut(&thread_id) {
                let model_changed = connection.applied_model_id != updated.model_id
                    || connection.applied_reasoning_effort != updated.reasoning_effort;
                let permission_changed =
                    connection.applied_permission_mode != updated.permission_mode;
                if (model_changed && !connection.supports_hot_switch_model)
                    || (permission_changed && !connection.supports_hot_switch_permission)
                {
                    connection.needs_restart = true;
                }
            }
            let next_seq = state.broadcast_change(thread_id, metadata_update_change(&updated));
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
        }
        self.annotate_thread_instance_status(&mut updated);
        Ok(updated)
    }

    /// Renames a thread with a validated non-empty title (<= 120 chars), locks it, and broadcasts metadata update.
    pub async fn rename_thread(
        &self,
        thread_id: Uuid,
        raw_title: String,
    ) -> Result<Thread, RuntimeError> {
        let normalized = normalize_and_validate_title(&raw_title)?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner.ensure_thread_seq(thread_id).await?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let mut updated = self
            .inner
            .store
            .write(move |store| {
                let _ = store.thread(thread_id)?;
                store.rename_thread(thread_id, &normalized, 0)
            })
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            let next_seq = state.broadcast_change(thread_id, metadata_update_change(&updated));
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
        }
        self.annotate_thread_instance_status(&mut updated);
        Ok(updated)
    }

    /// Pins or unpins a non-archived thread and broadcasts the updated metadata frame to live subscribers.
    pub async fn set_thread_pinned(
        &self,
        thread_id: Uuid,
        pinned: bool,
    ) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner.ensure_thread_seq(thread_id).await?;
        let pinned_at = pinned.then(now_epoch_millis);
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let mut updated = self
            .inner
            .store
            .write(move |store| store.set_thread_pinned(thread_id, pinned_at, 0))
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            let next_seq = state.broadcast_change(thread_id, metadata_update_change(&updated));
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
        }
        self.annotate_thread_instance_status(&mut updated);
        Ok(updated)
    }

    /// Archives an idle thread (auto-unpinning it and tearing down any idle provider session)
    /// while rejecting threads that still have an active/queued turn or pending interaction request.
    pub async fn archive_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let _ = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        self.inner.ensure_thread_seq(thread_id).await?;

        let now_ms = now_epoch_millis();
        let (idle_connection, drained_subagents) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            let has_live_work = state
                .connections
                .get(&thread_id)
                .is_some_and(|conn| conn.turn.is_some() || !conn.requests.is_empty())
                || state.live_turns.contains_key(&thread_id)
                || state.pre_dispatch_turns.contains_key(&thread_id)
                || state.starting_send_turns.contains(&thread_id)
                || state.write_leases.has_queued_turn(thread_id)
                || state.compactions.is_any_active(thread_id)
                || state.compactions.has_queued(thread_id)
                || state.compactions.is_starting(thread_id)
                || state.compactions.has_post_compaction_turns(thread_id)
                || state.compactions.is_promoting(thread_id)
                || state.has_active_subagents(thread_id);
            if has_live_work {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ActiveTurnCannotArchive,
                ));
            }
            let drained = state.drain_connection_subagents(thread_id);
            let idle = state
                .connections
                .remove(&thread_id)
                .map(|conn| (conn.commands, conn.closed));
            (idle, drained)
        };

        let mut updated = self
            .inner
            .store
            .write(move |store| store.archive_thread(thread_id, now_ms, 0))
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            let next_seq = state.broadcast_change(thread_id, metadata_update_change(&updated));
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
        }

        settle_drained_connection_subagents(&self.inner, thread_id, drained_subagents, now_ms)
            .await;
        if let Some((commands, closed)) = idle_connection {
            teardown_provider_connection(None, commands, closed).await;
        }

        self.annotate_thread_instance_status(&mut updated);
        Ok(updated)
    }

    /// Restores an archived thread back to its workspace's active list and broadcasts updated metadata.
    pub async fn restore_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner.ensure_thread_seq(thread_id).await?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let mut updated = self
            .inner
            .store
            .write(move |store| store.restore_thread(thread_id, 0))
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(&updated);
            let next_seq = state.broadcast_change(thread_id, metadata_update_change(&updated));
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
        }
        self.annotate_thread_instance_status(&mut updated);
        Ok(updated)
    }

    /// Lists archived threads filtered by workspace, keyword, and sort order.
    pub async fn list_archived_threads(
        &self,
        query: ArchivedThreadsQuery,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self
            .inner
            .store
            .read(move |store| store.list_archived_threads(&query))
            .await?;
        for thread in &mut threads {
            self.annotate_thread_instance_status(thread);
        }
        Ok(threads)
    }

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
            if state.has_active_or_queued_turn(thread_id) {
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
        let has_active_turn = state.has_active_or_queued_turn(thread_id);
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
