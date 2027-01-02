//! Single and batch thread deletion previews and cancellation-safe hard deletion with
//! off-lock provider teardown, attachment removal, checkpoint ref cleanup, and page reclamation.

use std::{collections::HashSet, sync::Weak};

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
        commands::pre_dispatch::wait_for_pre_dispatch_convergence,
        connection::teardown_provider_connection,
        state::{RuntimeInner, State},
    },
};

/// Cancellation-safe RAII guard ensuring `deleting_threads` entries are never
/// leaked if a thread deletion future is dropped while awaiting off-lock provider teardown.
pub(super) struct DeletingThreadsGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_ids: Vec<Uuid>,
}

impl DeletingThreadsGuard {
    /// Arms cleanup for `thread_ids` until `disarm()` is called when deletion resumes under lock.
    pub(super) fn new(weak_inner: Weak<RuntimeInner>, thread_ids: Vec<Uuid>) -> Self {
        if let Some(inner) = weak_inner.upgrade() {
            let _ = inner.resolve_tokio_handle();
        }
        Self {
            weak_inner,
            thread_ids,
        }
    }

    /// Disarms the guard once the caller has re-acquired the runtime state mutex.
    pub(super) fn disarm(&mut self) {
        self.thread_ids.clear();
    }
}

/// Removes `ids` from `deleting_threads`.
fn cleanup_deleting_threads(state: &mut State, ids: &[Uuid]) {
    for &id in ids {
        state.deleting_threads.remove(&id);
    }
}

impl Drop for DeletingThreadsGuard {
    /// Cleans up `deleting_threads` on future cancellation.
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
pub(super) async fn delete_attachment_dirs_off_lock(inner: &RuntimeInner, thread_ids: Vec<Uuid>) {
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

/// Clears in-memory transient state for one thread undergoing deletion.
pub(super) fn clear_transient_thread_state_for_delete(state: &mut State, thread_id: Uuid) {
    state.committing_turns.remove(&thread_id);
    state.abort_live_turn_timers(thread_id);
    state.clear_thread_compactions(thread_id);
    state.clear_thread_followups(thread_id);
    state.clear_thread_handoff_queues(thread_id);
}

/// Detached provider connection triple handed off for off-lock shutdown teardown.
type DetachedDeleteConnection = (
    Option<crate::runtime::state::ActiveTurn>,
    tokio::sync::mpsc::Sender<pamu_provider_api::ProviderCommand>,
    tokio::sync::watch::Receiver<()>,
);

/// Detached connections, pre-dispatch cancellation waiters, and activity counts collected under lock.
struct DetachedThreadDeleteWork {
    stopped_active_turn: bool,
    closed_pending_interactions: usize,
    connections: Vec<DetachedDeleteConnection>,
    pre_dispatch_waiters: Vec<tokio::sync::watch::Receiver<bool>>,
}

/// Removes residual in-memory thread metadata and subscriptions after SQLite deletion.
pub(super) fn finalize_deleted_threads_in_state(state: &mut State, thread_ids: &[Uuid]) {
    for &thread_id in thread_ids {
        state.deleting_threads.remove(&thread_id);
        state.thread_seqs.remove(&thread_id);
        state.thread_meta.pop(&thread_id);
        state.subscriptions.remove(&thread_id);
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
                    rows.push((thread_id, thread.native_session_id, turns));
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

        for (thread_id, native_session_id, turn_count) in records {
            if state.deleting_threads.contains(&thread_id) {
                continue;
            }
            thread_count += 1;
            total_local_turn_count = total_local_turn_count.saturating_add(turn_count);
            if native_session_id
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
        self.delete_threads_batch_inner(thread_ids, true).await
    }

    /// Permanently deletes a batch of active or archived threads in one SQLite transaction off-lock,
    /// stopping active turns and provider connections safely and reclaiming freed SQLite pages.
    /// Missing or already-deleting IDs are reported in `skipped_thread_ids` without aborting the batch.
    pub async fn delete_threads(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchDeleteThreadsResult, RuntimeError> {
        self.delete_threads_batch_inner(thread_ids, false).await
    }

    /// Deduplicates `thread_ids`, filters by eligibility, and reserves targets in `deleting_threads`.
    async fn reserve_batch_delete_targets(
        &self,
        thread_ids: Vec<Uuid>,
        archived_only: bool,
    ) -> Result<
        (
            Vec<Uuid>,
            Vec<Uuid>,
            std::collections::HashMap<Uuid, Option<Uuid>>,
        ),
        RuntimeError,
    > {
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }
        let mut seen = HashSet::new();
        let unique_ids: Vec<Uuid> = thread_ids
            .into_iter()
            .filter(|id| seen.insert(*id))
            .collect();
        let eligible_rows = self
            .inner
            .store
            .read(move |store| {
                let mut rows = Vec::with_capacity(unique_ids.len());
                for thread_id in unique_ids {
                    let workspace_id = store.thread(thread_id).ok().and_then(|thread| {
                        if archived_only && thread.archived_at.is_none() {
                            None
                        } else {
                            Some(thread.workspace_id)
                        }
                    });
                    rows.push((thread_id, workspace_id));
                }
                Ok(rows)
            })
            .await?;

        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        let mut targets = Vec::new();
        let mut skipped = Vec::new();
        let mut workspaces = std::collections::HashMap::new();
        for (thread_id, maybe_ws) in eligible_rows {
            let Some(workspace_id) = maybe_ws else {
                skipped.push(thread_id);
                continue;
            };
            if state.deleting_threads.contains(&thread_id) {
                skipped.push(thread_id);
                continue;
            }
            state.deleting_threads.insert(thread_id);
            workspaces.insert(thread_id, workspace_id);
            targets.push(thread_id);
        }
        Ok((targets, skipped, workspaces))
    }

    /// Shared cancellation-safe batch deletion pipeline for archived-only or arbitrary threads.
    async fn delete_threads_batch_inner(
        &self,
        thread_ids: Vec<Uuid>,
        archived_only: bool,
    ) -> Result<BatchDeleteThreadsResult, RuntimeError> {
        let (target_ids, skipped_ids, workspace_by_id) = self
            .reserve_batch_delete_targets(thread_ids, archived_only)
            .await?;
        let mut parent_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), target_ids.clone());

        let targets_for_children = target_ids.clone();
        let cascade_ids = self
            .inner
            .store
            .read(move |store| {
                let mut ids = targets_for_children.clone();
                for parent_id in targets_for_children {
                    ids.extend(store.list_side_chat_thread_ids(parent_id)?);
                }
                Ok(ids)
            })
            .await?;

        for &id in &cascade_ids {
            self.inner.revoke_internal_mcp_token(id);
            self.cascade_interrupt_mcp_children(id).await;
        }
        let detached = self
            .detach_connections_for_batch_delete(&mut parent_guard, &cascade_ids, &workspace_by_id)
            .await;

        let delete_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), cascade_ids.clone());
        wait_for_pre_dispatch_convergence(detached.pre_dispatch_waiters).await;
        for (active_turn, commands, closed) in detached.connections {
            teardown_provider_connection(active_turn, commands, closed).await;
        }

        let target_ids_for_db = target_ids.clone();
        let cascade_ids_for_refs = cascade_ids.clone();
        let (reclaimed_pages, collected_refs) = self
            .inner
            .store
            .write(move |store| {
                let mut refs = Vec::new();
                for &id in &cascade_ids_for_refs {
                    if let Ok(thread_refs) = store.collect_thread_checkpoint_refs(id) {
                        refs.extend(thread_refs);
                    }
                }
                let reclaimed = store.delete_threads_batch(&target_ids_for_db)?;
                Ok((reclaimed, refs))
            })
            .await?;

        self.finalize_cascade_thread_delete(
            delete_guard,
            cascade_ids,
            collected_refs,
            !target_ids.is_empty(),
        )
        .await;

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
            .and_then(|meta| meta.native_session_id.as_deref())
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
                    .native_session_id
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            is_archived: thread.archived_at.is_some(),
            exclusive_worktree: None,
        })
    }

    /// Transitions reserved parent/side-chat threads into `deleting_threads`, cancels any in-flight
    /// pre-dispatch tasks, emits idle activity and closed interactions, and detaches live connections.
    async fn detach_connections_for_batch_delete(
        &self,
        parent_guard: &mut DeletingThreadsGuard,
        cascade_ids: &[Uuid],
        workspace_by_id: &std::collections::HashMap<Uuid, Option<Uuid>>,
    ) -> DetachedThreadDeleteWork {
        let mut state = self.inner.state.lock().await;
        parent_guard.disarm();
        let mut connections = Vec::new();
        let mut pre_dispatch_waiters = Vec::new();
        for &id in cascade_ids {
            state.deleting_threads.insert(id);
            state.live_turns.remove(&id);
            if let Some(pre) = state.pre_dispatch_turns.remove(&id) {
                pre.cancel.cancel();
                pre_dispatch_waiters.push(pre.finished);
            }
            clear_transient_thread_state_for_delete(&mut state, id);
            let ws_hint = workspace_by_id.get(&id).copied().map_or(
                crate::runtime::activity::WorkspaceHint::Unknown,
                crate::runtime::activity::WorkspaceHint::Known,
            );
            state.emit_thread_activity(id, ws_hint, None, ThreadActivityStatus::Idle, None);
            if let Some(connection) = state.connections.remove(&id) {
                for request in &connection.requests {
                    state.broadcast_change(
                        id,
                        ThreadChange::InteractionClosed {
                            request_id: request.id,
                        },
                    );
                }
                connections.push((connection.turn, connection.commands, connection.closed));
            }
        }
        DetachedThreadDeleteWork {
            stopped_active_turn: false,
            closed_pending_interactions: 0,
            connections,
            pre_dispatch_waiters,
        }
    }

    /// Cancels in-flight pre-dispatch work, closes open interactions, emits idle activity, and
    /// detaches live provider connections for a single cascade thread deletion under `State` lock.
    async fn detach_single_delete_scope(
        &self,
        parent_guard: &mut DeletingThreadsGuard,
        workspace_id: Option<Uuid>,
        cascade_ids: &[Uuid],
    ) -> DetachedThreadDeleteWork {
        let mut state = self.inner.state.lock().await;
        parent_guard.disarm();
        for &id in cascade_ids {
            state.deleting_threads.insert(id);
        }

        let mut stopped_active_turn = false;
        let mut closed_pending_interactions = 0usize;
        let mut connections = Vec::new();
        let mut pre_dispatch_waiters = Vec::new();
        for &id in cascade_ids {
            let detached = state.connections.remove(&id);
            let had_active_live_turn = state
                .live_turns
                .remove(&id)
                .is_some_and(|live| !live.status().is_terminal());
            let had_pre_dispatch = if let Some(pre) = state.pre_dispatch_turns.remove(&id) {
                pre.cancel.cancel();
                pre_dispatch_waiters.push(pre.finished);
                true
            } else {
                false
            };
            let had_compaction_pending = state.compactions.queued.contains_key(&id);
            clear_transient_thread_state_for_delete(&mut state, id);
            state.emit_thread_activity(
                id,
                crate::runtime::activity::WorkspaceHint::Known(workspace_id),
                None,
                ThreadActivityStatus::Idle,
                None,
            );
            if let Some(connection) = detached {
                if connection.turn.is_some()
                    || had_active_live_turn
                    || had_pre_dispatch
                    || had_compaction_pending
                {
                    stopped_active_turn = true;
                }
                closed_pending_interactions += connection.requests.len();
                for request in &connection.requests {
                    state.broadcast_change(
                        id,
                        ThreadChange::InteractionClosed {
                            request_id: request.id,
                        },
                    );
                }
                connections.push((connection.turn, connection.commands, connection.closed));
            } else if had_active_live_turn || had_pre_dispatch || had_compaction_pending {
                stopped_active_turn = true;
            }
        }
        DetachedThreadDeleteWork {
            stopped_active_turn,
            closed_pending_interactions,
            connections,
            pre_dispatch_waiters,
        }
    }

    /// Runs off-lock attachment removal, runtime state settlement, checkpoint cleanup, and hooks after SQLite deletion.
    async fn finalize_cascade_thread_delete(
        &self,
        mut delete_guard: DeletingThreadsGuard,
        cascade_ids: Vec<Uuid>,
        collected_refs: Vec<crate::storage::StoredCheckpointRef>,
        notify_inactivated: bool,
    ) {
        delete_attachment_dirs_off_lock(&self.inner, cascade_ids.clone()).await;

        let persist = {
            let mut state = self.inner.state.lock().await;
            delete_guard.disarm();
            finalize_deleted_threads_in_state(&mut state, &cascade_ids);
            state.take_persist_batch()
        };
        let _ = persist.finish(&self.inner).await;

        if let Some(hook) = self.checkpoint_lifecycle_hook()
            && !cascade_ids.is_empty()
        {
            hook.cleanup_threads(cascade_ids, collected_refs).await;
        }
        if notify_inactivated && let Some(bindings) = self.inner.sibling_bindings.get() {
            bindings.lifecycle_hooks.notify_threads_inactivated();
        }
    }

    /// Loads cascade side-chat IDs, revokes internal MCP tokens, and interrupts any active
    /// delegated MCP child turns before deletion.
    async fn prepare_thread_delete_scope(
        &self,
        thread_id: Uuid,
    ) -> Result<(Option<Uuid>, Vec<Uuid>), RuntimeError> {
        let (workspace_id, cascade_ids) = self
            .inner
            .store
            .read(move |store| {
                let ws_id = store.thread(thread_id)?.workspace_id;
                let mut ids = store.list_side_chat_thread_ids(thread_id)?;
                ids.push(thread_id);
                Ok((ws_id, ids))
            })
            .await?;
        for &id in &cascade_ids {
            self.inner.revoke_internal_mcp_token(id);
            self.cascade_interrupt_mcp_children(id).await;
        }
        Ok((workspace_id, cascade_ids))
    }

    /// Safely stops any active turn (including pre-dispatch `Starting` turns) and pending
    /// interactions, reclaims its provider subprocess, then hard-deletes SQLite records and
    /// thread attachments strictly outside `Mutex<State>`.
    pub async fn delete_thread(&self, thread_id: Uuid) -> Result<DeleteThreadResult, RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            // Reserve `thread_id` before listing side chats so `create_thread` cannot spawn a racing child.
            state.deleting_threads.insert(thread_id);
        }
        let mut parent_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), vec![thread_id]);
        let (workspace_id, cascade_ids) = self.prepare_thread_delete_scope(thread_id).await?;

        let detached = self
            .detach_single_delete_scope(&mut parent_guard, workspace_id, &cascade_ids)
            .await;

        let delete_guard =
            DeletingThreadsGuard::new(std::sync::Arc::downgrade(&self.inner), cascade_ids.clone());
        wait_for_pre_dispatch_convergence(detached.pre_dispatch_waiters).await;
        for (active_turn, commands, closed) in detached.connections {
            teardown_provider_connection(active_turn, commands, closed).await;
        }

        let ids_for_refs = cascade_ids.clone();
        let (reclaimed_pages, collected_refs) = self
            .inner
            .store
            .write(move |store| {
                let mut refs = Vec::new();
                for &id in &ids_for_refs {
                    if let Ok(thread_refs) = store.collect_thread_checkpoint_refs(id) {
                        refs.extend(thread_refs);
                    }
                }
                let reclaimed = store.delete_thread(thread_id)?;
                Ok((reclaimed, refs))
            })
            .await?;

        self.finalize_cascade_thread_delete(delete_guard, cascade_ids, collected_refs, true)
            .await;

        Ok(DeleteThreadResult {
            thread_id,
            stopped_active_turn: detached.stopped_active_turn,
            closed_pending_interactions: detached.closed_pending_interactions,
            reclaimed_pages,
            worktree_removal: None,
        })
    }
}
