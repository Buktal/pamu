//! Thread organization and composer draft operations on `AgentRuntime`: composer drafts,
//! execution settings updates, manual rename with title lock, pin/unpin, archive/restore,
//! and archived thread queries. All SQLite I/O executes strictly outside `Mutex<State>`.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use pamu_provider_api::PermissionMode;
use uuid::Uuid;

use crate::{
    RuntimeError,
    host_contracts::AUTO_ARCHIVE_MAX_BATCH_THREADS,
    model::{
        ArchivedThreadsPage, ArchivedThreadsQuery, BatchArchiveThreadsResult,
        BatchUpdateThreadTagsResult, Thread, ThreadChange, ThreadDraftRecord,
        UpsertThreadDraftInput,
    },
    runtime::{AgentRuntime, work_status::ThreadSlotGuard},
    storage::{PendingStoreWrite, normalize_and_validate_title},
    support::now_epoch_millis,
};

/// Selects how `prepare_scheduled_task_thread` prepares an idle bound thread.
pub(crate) enum ScheduledThreadPrepMode {
    Continue,
    FreshSession { instance_id: String },
}

/// Parameters for atomically guarding, detaching, updating, and optionally rebinding a scheduled thread.
pub(crate) struct PrepareScheduledThreadRequest {
    pub thread_id: Uuid,
    pub mode: ScheduledThreadPrepMode,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub execution_path: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub worktree_branch: Option<String>,
}

/// Resolved provider launch spec and display metadata for a `FreshSession` scheduled run reset.
struct FreshResolvedInstance {
    provider_spec: pamu_provider_api::ProviderLaunchSpec,
    instance_id: String,
    display_name: String,
    accent_color: Option<pamu_provider_api::ProviderAccentColor>,
}

/// Result of attempting to prepare a bound thread for a scheduled run.
pub(crate) enum PreparedScheduledThread {
    Ready(Box<Thread>),
    Busy,
}

/// Builds a `ThreadChange::ThreadMetadataUpdated` payload mirroring all live metadata fields of `thread`.
pub(in crate::runtime) fn metadata_update_change(thread: &Thread) -> ThreadChange {
    ThreadChange::ThreadMetadataUpdated {
        title: thread.title.clone(),
        is_title_locked: thread.is_title_locked,
        pinned_at: thread.pinned_at,
        archived_at: thread.archived_at,
        permission_mode: thread.permission_mode,
        model_id: thread.model_id.clone(),
        reasoning_effort: thread.reasoning_effort.clone(),
    }
}

impl AgentRuntime {
    /// Loads the persisted thread draft for `thread_id`, if present.
    pub async fn get_thread_draft(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<ThreadDraftRecord>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.get_thread_draft(thread_id))
            .await
    }

    /// Upserts a bounded per-thread draft into SQLite (256 KiB cap, 64-thread LRU).
    pub async fn upsert_thread_draft(
        &self,
        input: UpsertThreadDraftInput,
    ) -> Result<ThreadDraftRecord, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(input.thread_id)?;
        }
        let now = now_epoch_millis();
        self.inner
            .store
            .write(move |store| {
                store.upsert_thread_draft(
                    input.thread_id,
                    &input.prompt,
                    input.rich_prompt_json.as_deref(),
                    &input.references,
                    &input.skills,
                    now,
                )
            })
            .await
    }

    /// Removes any persisted thread draft for `thread_id`.
    pub async fn delete_thread_draft(&self, thread_id: Uuid) -> Result<bool, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner
            .store
            .write(move |store| store.delete_thread_draft(thread_id))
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
        let next_seq = {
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
            state.broadcast_change(thread_id, metadata_update_change(&updated))
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
        self.annotate_thread_instance_status(&mut updated).await;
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
        self.publish_thread_metadata(thread_id, &updated).await;
        {
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        self.annotate_thread_instance_status(&mut updated).await;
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
        self.publish_thread_metadata(thread_id, &updated).await;
        {
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        self.annotate_thread_instance_status(&mut updated).await;
        Ok(updated)
    }

    /// Publishes updated thread metadata to in-memory cache, live subscribers, and coalesced seq storage.
    async fn publish_thread_metadata(&self, thread_id: Uuid, updated: &Thread) {
        let next_seq = {
            let mut state = self.inner.state.lock().await;
            state.cache_thread_meta(updated);
            state.broadcast_change(thread_id, metadata_update_change(updated))
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
    }

    /// Awaits a FIFO-enqueued archive write, then publishes metadata and detaches any idle connection only if archived.
    async fn finalize_archive_write(
        &self,
        thread_id: Uuid,
        archive_write: PendingStoreWrite<Option<Thread>>,
        mut reconfig_guard: Option<ThreadSlotGuard>,
        now_ms: i64,
    ) -> Result<Option<Thread>, RuntimeError> {
        let Some(mut updated) = archive_write.await? else {
            return Ok(None);
        };
        let (detached, next_seq) = {
            let mut state = self.inner.state.lock().await;
            // Release reconfiguration and clear transient follow-up flags without advancing queues.
            if let Some(guard) = reconfig_guard.as_mut() {
                state.reconfiguring_threads.remove(&thread_id);
                guard.disarm();
            }
            state.followups.pending_immediate.remove(&thread_id);
            state.followups.stop_editing(thread_id);
            let next_seq = self.publish_thread_metadata_locked(&mut state, &updated);
            let detached = if state.thread_work_status(thread_id).has_any_blocking_work() {
                None
            } else {
                Some(state.detach_connection(thread_id))
            };
            (detached, next_seq)
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
        if let Some(detached) = detached {
            detached
                .settle_and_teardown(&self.inner, now_ms, true)
                .await;
        }
        self.inner.revoke_internal_mcp_token(thread_id);
        if let Some(bindings) = self.inner.sibling_bindings.get() {
            bindings.lifecycle_hooks.notify_threads_inactivated();
        }
        self.annotate_thread_instance_status(&mut updated).await;
        Ok(Some(updated))
    }

    /// Archives an idle thread (auto-unpinning it and tearing down any idle provider session)
    /// while rejecting threads that still have an active/queued turn or pending interaction request.
    pub async fn archive_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        let reconfig_guard = self
            .try_acquire_idle_reconfiguration(
                thread_id,
                RuntimeError::Core(crate::error::RuntimeCoreError::ActiveTurnCannotArchive),
            )
            .await?;
        let _ = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        self.inner.ensure_thread_seq(thread_id).await?;

        let now_ms = now_epoch_millis();
        let archive_write = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            // Enqueue under `state.lock()` so SQLite FIFO ordering matches in-memory turn staging.
            self.inner
                .store
                .enqueue_write(move |store| store.archive_thread(thread_id, now_ms, 0).map(Some))
        };

        self.finalize_archive_write(thread_id, archive_write, Some(reconfig_guard), now_ms)
            .await?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Restores an archived thread back to its workspace's active list and broadcasts updated metadata.
    pub async fn restore_thread(&self, thread_id: Uuid) -> Result<Thread, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        self.inner.ensure_thread_seq(thread_id).await?;
        let now_ms = now_epoch_millis();
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let mut updated = self
            .inner
            .store
            .write(move |store| store.restore_thread(thread_id, now_ms, 0))
            .await?;
        self.publish_thread_metadata(thread_id, &updated).await;
        {
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        self.annotate_thread_instance_status(&mut updated).await;
        Ok(updated)
    }

    /// Adds and/or removes custom tags across one or more threads in a single SQLite transaction.
    pub async fn batch_update_thread_tags(
        &self,
        thread_ids: Vec<Uuid>,
        add_tags: Vec<String>,
        remove_tags: Vec<String>,
    ) -> Result<BatchUpdateThreadTagsResult, RuntimeError> {
        let mut seen = HashSet::new();
        let unique_ids: Vec<Uuid> = thread_ids
            .into_iter()
            .filter(|id| seen.insert(*id))
            .collect();
        let (mutable_ids, mut skipped_ids) = {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            let mut mutable = Vec::new();
            let mut skipped = Vec::new();
            for id in unique_ids {
                if state.deleting_threads.contains(&id) {
                    skipped.push(id);
                } else {
                    mutable.push(id);
                }
            }
            (mutable, skipped)
        };
        let now_ms = now_epoch_millis();
        let (mut updated_threads, db_skipped) = self
            .inner
            .store
            .write(move |store| {
                let (updated_ids, missing_ids) = store.update_thread_tags_batch(
                    &mutable_ids,
                    &add_tags,
                    &remove_tags,
                    now_ms,
                )?;
                let mut threads = Vec::with_capacity(updated_ids.len());
                for id in updated_ids {
                    if let Ok(thread) = store.thread(id) {
                        threads.push(thread);
                    }
                }
                Ok((threads, missing_ids))
            })
            .await?;
        skipped_ids.extend(db_skipped);
        self.annotate_threads_instance_status(&mut updated_threads)
            .await;
        Ok(BatchUpdateThreadTagsResult {
            updated_threads,
            skipped_thread_ids: skipped_ids,
        })
    }

    /// Archives a batch of idle threads while skipping running, pending-approval, already-archived,
    /// or missing threads.
    pub async fn archive_threads_batch(
        &self,
        thread_ids: Vec<Uuid>,
    ) -> Result<BatchArchiveThreadsResult, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }
        let mut seen = HashSet::new();
        let unique_ids: Vec<Uuid> = thread_ids
            .into_iter()
            .filter(|id| seen.insert(*id))
            .collect();
        let active_flags = self
            .inner
            .store
            .read(move |store| {
                let mut rows = Vec::with_capacity(unique_ids.len());
                for id in unique_ids {
                    let is_active = store
                        .thread(id)
                        .ok()
                        .is_some_and(|thread| thread.archived_at.is_none());
                    rows.push((id, is_active));
                }
                Ok(rows)
            })
            .await?;

        let mut archived_thread_ids = Vec::new();
        let mut skipped_thread_ids = Vec::new();
        for (thread_id, is_active) in active_flags {
            if !is_active {
                skipped_thread_ids.push(thread_id);
                continue;
            }
            match self.archive_thread(thread_id).await {
                Ok(_) => archived_thread_ids.push(thread_id),
                Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ActiveTurnCannotArchive
                    | crate::error::RuntimeCoreError::ThreadNotFound,
                )) => skipped_thread_ids.push(thread_id),
                Err(err) => return Err(err),
            }
        }
        Ok(BatchArchiveThreadsResult {
            archived_thread_ids,
            skipped_thread_ids,
        })
    }

    /// Attempts to auto-archive one inactive candidate thread without interrupting active or deleting work.
    pub(crate) async fn try_auto_archive_candidate(
        &self,
        thread_id: Uuid,
        cutoff_epoch_ms: i64,
        now_ms: i64,
    ) -> Result<Option<Thread>, RuntimeError> {
        if let Err(err) = self.inner.ensure_thread_seq(thread_id).await {
            if matches!(
                err,
                RuntimeError::Core(crate::error::RuntimeCoreError::ThreadNotFound)
            ) {
                return Ok(None);
            }
            return Err(err);
        }
        let (archive_write, reconfig_guard) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if state.deleting_threads.contains(&thread_id)
                || state.thread_work_status(thread_id).has_any_blocking_work()
            {
                return Ok(None);
            }
            state.reconfiguring_threads.insert(thread_id);
            let guard =
                ThreadSlotGuard::reconfiguring(std::sync::Arc::downgrade(&self.inner), thread_id);
            // Enqueue under `state.lock()` so SQLite FIFO ordering matches in-memory turn staging.
            let write = self.inner.store.enqueue_write(move |store| {
                store.archive_thread_if_inactive(thread_id, cutoff_epoch_ms, now_ms, 0)
            });
            (write, guard)
        };

        self.finalize_archive_write(thread_id, archive_write, Some(reconfig_guard), now_ms)
            .await
    }

    /// Scans up to `AUTO_ARCHIVE_MAX_BATCH_THREADS` inactive unpinned threads and archives idle ones.
    pub async fn auto_archive_inactive_threads(
        &self,
        cutoff_epoch_ms: i64,
    ) -> Result<Vec<Thread>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
        }
        let candidates = self
            .inner
            .store
            .read(move |store| {
                store.list_auto_archive_candidate_ids(
                    cutoff_epoch_ms,
                    AUTO_ARCHIVE_MAX_BATCH_THREADS,
                )
            })
            .await?;
        let now_ms = now_epoch_millis();
        let mut archived_threads = Vec::new();
        for thread_id in candidates {
            match self
                .try_auto_archive_candidate(thread_id, cutoff_epoch_ms, now_ms)
                .await
            {
                Ok(Some(archived)) => archived_threads.push(archived),
                Ok(None) => {}
                Err(err) => {
                    if archived_threads.is_empty() {
                        return Err(err);
                    }
                    log::warn!(
                        target: "pamu::runtime",
                        "auto-archive sweep stopped after archiving {} threads: {err}",
                        archived_threads.len()
                    );
                    break;
                }
            }
        }
        Ok(archived_threads)
    }

    /// Lists a bounded page of archived threads filtered by workspace, keyword, and sort order.
    pub async fn list_archived_threads(
        &self,
        query: ArchivedThreadsQuery,
    ) -> Result<ArchivedThreadsPage, RuntimeError> {
        let mut page = self
            .inner
            .store
            .read(move |store| store.list_archived_threads(&query))
            .await?;
        self.annotate_threads_instance_status(&mut page.items).await;
        Ok(page)
    }

    /// Lists all archived thread IDs matching `query` for on-demand batch delete and group restore.
    pub async fn list_archived_thread_ids(
        &self,
        query: ArchivedThreadsQuery,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        self.inner
            .store
            .read(move |store| store.list_archived_thread_ids(&query))
            .await
    }

    /// Resolves and sanitizes a provider instance launch spec for scheduled task validation/dispatch.
    pub(crate) fn resolve_instance_for_scheduled_task(
        &self,
        instance_id: &str,
    ) -> Result<pamu_provider_api::ProviderLaunchSpec, RuntimeError> {
        let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
        let adapter = self.provider(&resolved.runtime_launch.spec.provider)?;
        adapter
            .normalize_settings(resolved.runtime_launch.spec)
            .map_err(|err| {
                RuntimeError::Core(crate::error::RuntimeCoreError::from_provider_error(err))
            })
    }

    /// Atomically reserves an idle scheduled thread under one `reconfiguring_threads` slot, detaches
    /// any idle connection once, applies `Continue` or `FreshSession` settings plus optional worktree
    /// rebinding, clears handoff queues on `FreshSession`, and broadcasts monotonic `seq` updates.
    pub(crate) async fn prepare_scheduled_task_thread(
        &self,
        req: PrepareScheduledThreadRequest,
    ) -> Result<PreparedScheduledThread, RuntimeError> {
        let thread_id = req.thread_id;
        let mut reconfig_guard = match self
            .try_acquire_idle_reconfiguration(
                thread_id,
                RuntimeError::Core(crate::error::RuntimeCoreError::TurnInProgress),
            )
            .await
        {
            Ok(guard) => guard,
            Err(RuntimeError::Core(crate::error::RuntimeCoreError::TurnInProgress)) => {
                return Ok(PreparedScheduledThread::Busy);
            }
            Err(err) => return Err(err),
        };
        let is_fresh = matches!(req.mode, ScheduledThreadPrepMode::FreshSession { .. });
        let fresh_resolved = match &req.mode {
            ScheduledThreadPrepMode::FreshSession { instance_id } => {
                let resolved = self.inner.instance_resolver.resolve_instance(instance_id)?;
                let adapter = self.provider(&resolved.runtime_launch.spec.provider)?;
                let provider_spec = adapter
                    .normalize_settings(resolved.runtime_launch.spec)
                    .map_err(|err| {
                        RuntimeError::Core(crate::error::RuntimeCoreError::from_provider_error(err))
                    })?;
                Some(FreshResolvedInstance {
                    provider_spec,
                    instance_id: resolved.instance_id,
                    display_name: resolved.display_name,
                    accent_color: resolved.accent_color,
                })
            }
            ScheduledThreadPrepMode::Continue => None,
        };
        self.inner.ensure_thread_seq(thread_id).await?;
        let now_ms = now_epoch_millis();
        let detached = {
            let mut state = self.inner.state.lock().await;
            if is_fresh {
                state.clear_thread_handoff_queues(thread_id);
                Some(state.detach_connection(thread_id))
            } else {
                let needs_detach = state
                    .connections
                    .get(&thread_id)
                    .is_some_and(|conn| conn.needs_restart || conn.workspace != req.execution_path);
                needs_detach.then(|| state.detach_connection(thread_id))
            }
        };
        if let Some(detached) = detached {
            detached
                .settle_and_teardown(&self.inner, now_ms, false)
                .await;
        }

        let mut updated = self
            .persist_prepared_scheduled_thread(thread_id, &req, fresh_resolved)
            .await?;
        let next_seq = {
            let mut state = self.inner.state.lock().await;
            if is_fresh {
                state.clear_thread_handoff_queues(thread_id);
                let _ = state.broadcast_change(
                    thread_id,
                    ThreadChange::ProviderBindingUpdated {
                        provider: updated.provider.clone(),
                        instance_id: updated.instance_id.clone(),
                        instance_display_name: updated.instance_display_name.clone(),
                        instance_accent_color: updated.instance_accent_color,
                        instance_deleted: false,
                        native_session_id: updated.native_session_id.clone(),
                    },
                );
                let _ = state.broadcast_change(
                    thread_id,
                    ThreadChange::ContextUsageUpdated {
                        usage: None,
                        pending: false,
                    },
                );
            }
            let next_seq = self.publish_thread_metadata_locked(&mut state, &updated);
            reconfig_guard.release_locked(&mut state);
            next_seq
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
        self.annotate_thread_instance_status(&mut updated).await;
        Ok(PreparedScheduledThread::Ready(Box::new(updated)))
    }

    /// Persists `FreshSession` or `Continue` execution settings and optional worktree rebinding.
    async fn persist_prepared_scheduled_thread(
        &self,
        thread_id: Uuid,
        req: &PrepareScheduledThreadRequest,
        fresh_resolved: Option<FreshResolvedInstance>,
    ) -> Result<Thread, RuntimeError> {
        let mode = req.permission_mode;
        let model_id = req.model_id.clone();
        let effort = req.reasoning_effort.clone();
        let exec_path = req.execution_path.clone();
        let wt_path = req.worktree_path.clone();
        let wt_branch = req.worktree_branch.clone();
        self.inner
            .store
            .write(move |store| {
                let mut thread = if let Some(fresh) = fresh_resolved {
                    store.reset_thread_for_fresh_scheduled_run(
                        thread_id,
                        &fresh.provider_spec,
                        &fresh.instance_id,
                        Some(fresh.display_name.as_str()),
                        fresh.accent_color,
                        mode,
                        model_id.as_deref(),
                        effort.as_deref(),
                        0,
                    )?
                } else {
                    store.update_thread_execution_settings(
                        thread_id,
                        mode,
                        model_id.as_deref(),
                        effort.as_deref(),
                        0,
                    )?
                };
                if thread.worktree_path != wt_path {
                    thread = store.update_thread_worktree(
                        thread_id,
                        Path::new(&exec_path),
                        wt_path.as_deref(),
                        wt_branch.as_deref(),
                        0,
                    )?;
                }
                Ok(thread)
            })
            .await
    }

    /// Caches `updated` metadata and broadcasts `metadata_update_change`, returning the new `seq`
    /// for off-lock coalesced persistence via `StoreHandle::advance_thread_seq_coalesced`.
    pub(super) fn publish_thread_metadata_locked(
        &self,
        state: &mut crate::runtime::state::State,
        updated: &Thread,
    ) -> i64 {
        let thread_id = updated.id;
        state.cache_thread_meta(updated);
        state.broadcast_change(thread_id, metadata_update_change(updated))
    }
}
