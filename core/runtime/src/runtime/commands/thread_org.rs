//! Thread organization and composer draft operations on `AgentRuntime`: composer drafts,
//! execution settings updates, manual rename with title lock, pin/unpin, archive/restore,
//! and archived thread queries. All SQLite I/O executes strictly outside `Mutex<State>`.

use pamu_provider_api::PermissionMode;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ArchivedThreadsQuery, ComposerDraftRecord, Thread, ThreadChange, UpsertComposerDraftInput,
    },
    runtime::{
        AgentRuntime,
        connection::{settle_drained_connection_subagents, teardown_provider_connection},
    },
    storage::normalize_and_validate_title,
    support::now_epoch_millis,
};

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
        self.annotate_thread_instance_status(&mut updated).await;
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
            if state.thread_work_status(thread_id).has_any_blocking_work() {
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

        self.annotate_thread_instance_status(&mut updated).await;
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
        self.annotate_thread_instance_status(&mut updated).await;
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
        self.annotate_threads_instance_status(&mut threads).await;
        Ok(threads)
    }
}
