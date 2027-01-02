//! Public `AgentRuntime` commands managing persisted per-thread follow-up queues.

use std::sync::Arc;

use pamu_provider_api::{SkillReference, TurnAttachmentMeta, WorkspaceReference};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{
        EnqueueThreadFollowupInput, FollowupQueuePauseReason, FollowupReorderDirection,
        QueuedFollowupItem, ThreadFollowupQueueState, UpdateThreadFollowupInput,
    },
    runtime::{
        AgentRuntime,
        commands::turn_staging::{commit_claimed_off_lock, rollback_claimed_off_lock},
    },
    support::{normalize_and_strip_turn_skills, now_epoch_millis},
};

use super::dispatch::promote_queued_followup;

/// Maximum UTF-8 byte length allowed for a queued follow-up or mid-turn steer prompt.
pub(in crate::runtime) const MAX_FOLLOWUP_PROMPT_BYTES: usize = 256 * 1024;
/// Maximum UTF-8 byte length allowed for a queued follow-up rich editor JSON payload.
const MAX_FOLLOWUP_RICH_PROMPT_BYTES: usize = 512 * 1024;
/// Maximum number of workspace references stored on a queued follow-up or mid-turn steer item.
pub(in crate::runtime) const MAX_FOLLOWUP_REFERENCES: usize = 64;

/// Ensures a queued follow-up payload carries at least prompt text, attachments, references, or skills.
fn ensure_followup_non_empty(
    prompt: &str,
    attachments: &[TurnAttachmentMeta],
    references: &[WorkspaceReference],
    skills: &[SkillReference],
) -> Result<(), RuntimeError> {
    if prompt.trim().is_empty()
        && attachments.is_empty()
        && references.is_empty()
        && skills.is_empty()
    {
        return Err(RuntimeError::Core(RuntimeCoreError::EmptyMessage));
    }
    Ok(())
}

/// Validates follow-up byte budgets, reference/skill counts, and `rich_prompt_json` syntax at the boundary.
fn validate_followup_payload(
    prompt: &str,
    rich_prompt_json: Option<&str>,
    references: &[WorkspaceReference],
    skills: &[SkillReference],
) -> Result<(), RuntimeError> {
    if prompt.len() > MAX_FOLLOWUP_PROMPT_BYTES
        || references.len() > MAX_FOLLOWUP_REFERENCES
        || skills.len() > pamu_provider_api::MAX_TURN_SKILLS
    {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidFollowupPayload));
    }
    if let Some(raw) = rich_prompt_json
        && (raw.len() > MAX_FOLLOWUP_RICH_PROMPT_BYTES
            || serde_json::from_str::<serde_json::Value>(raw).is_err())
    {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidFollowupPayload));
    }
    Ok(())
}

impl AgentRuntime {
    /// Combines a follow-up snapshot read (`items`, `pause_reason`, `seq`) with pending immediate state.
    async fn build_followup_state(
        &self,
        thread_id: Uuid,
        items: Vec<QueuedFollowupItem>,
        pause_reason: Option<FollowupQueuePauseReason>,
        seq: i64,
    ) -> ThreadFollowupQueueState {
        let pending_immediate_item_id = {
            let state = self.inner.state.lock().await;
            state.followups.pending_immediate.get(&thread_id).copied()
        };
        ThreadFollowupQueueState {
            seq,
            items,
            pause_reason,
            pending_immediate_item_id,
        }
    }

    /// Broadcasts updated follow-up queue state and persists its monotonic sequence watermark.
    pub(in crate::runtime) async fn publish_followup_queue_update(
        &self,
        thread_id: Uuid,
        items: Vec<QueuedFollowupItem>,
        pause_reason: Option<FollowupQueuePauseReason>,
    ) -> ThreadFollowupQueueState {
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let (next_seq, pending_immediate_item_id) = {
            let mut state = self.inner.state.lock().await;
            let seq = state.broadcast_followup_queue(thread_id, items.clone(), pause_reason);
            let pending = state.followups.pending_immediate.get(&thread_id).copied();
            (seq, pending)
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
        ThreadFollowupQueueState {
            seq: next_seq,
            items,
            pause_reason,
            pending_immediate_item_id,
        }
    }

    /// Appends a follow-up item to `thread_id`'s SQLite queue, claiming staged attachments on enqueue.
    pub async fn enqueue_thread_followup(
        &self,
        thread_id: Uuid,
        mut input: EnqueueThreadFollowupInput,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        validate_followup_payload(
            &input.prompt,
            input.rich_prompt_json.as_deref(),
            &input.references,
            &input.skills,
        )?;
        normalize_and_strip_turn_skills(&mut input.skills);
        ensure_followup_non_empty(
            &input.prompt,
            &input.attachments,
            &input.references,
            &input.skills,
        )?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        if thread.archived_at.is_some() {
            return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
        }
        let attachments_mgr = self.inner.attachments.clone();
        let raw_attachments = input.attachments;
        let claimed = tokio::task::spawn_blocking(move || {
            attachments_mgr.claim_for_followup(thread_id, &raw_attachments)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("followup attachment claim failed: {err}"),
            )))
        })??;

        let now_ms = now_epoch_millis();
        let item = QueuedFollowupItem {
            id: Uuid::new_v4(),
            prompt: input.prompt,
            rich_prompt_json: input.rich_prompt_json,
            references: input.references,
            skills: input.skills,
            attachments: claimed.attachments.clone(),
            created_at: now_ms,
            updated_at: now_ms,
        };
        let item_id = item.id;
        let (items, pause_reason) = match self
            .inner
            .store
            .write(move |store| store.enqueue_thread_followup(thread_id, &item))
            .await
        {
            Ok(res) => res,
            Err(err) => {
                rollback_claimed_off_lock(&self.inner, claimed).await;
                return Err(err);
            }
        };
        if input.send_now {
            return self
                .finish_send_now_enqueue(thread_id, item_id, claimed)
                .await;
        }
        commit_claimed_off_lock(&self.inner, claimed).await;
        let queue_state = self
            .publish_followup_queue_update(thread_id, items, pause_reason)
            .await;
        {
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        Ok(queue_state)
    }

    /// Replaces one queued follow-up item in place, updating claimed attachments safely on commit.
    pub async fn update_thread_followup(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
        mut input: UpdateThreadFollowupInput,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        validate_followup_payload(
            &input.prompt,
            input.rich_prompt_json.as_deref(),
            &input.references,
            &input.skills,
        )?;
        normalize_and_strip_turn_skills(&mut input.skills);
        ensure_followup_non_empty(
            &input.prompt,
            &input.attachments,
            &input.references,
            &input.skills,
        )?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let existing = self
            .inner
            .store
            .read(move |store| store.get_thread_followup(thread_id, item_id))
            .await?
            .ok_or(RuntimeError::Core(RuntimeCoreError::FollowupNotFound))?;

        let attachments_mgr = self.inner.attachments.clone();
        let old_atts = existing.attachments.clone();
        let req_atts = input.attachments;
        let (claimed, removed_ids) = tokio::task::spawn_blocking(move || {
            attachments_mgr.claim_for_followup_update(thread_id, &old_atts, &req_atts)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("followup attachment update failed: {err}"),
            )))
        })??;

        let updated = QueuedFollowupItem {
            id: item_id,
            prompt: input.prompt,
            rich_prompt_json: input.rich_prompt_json,
            references: input.references,
            skills: input.skills,
            attachments: claimed.attachments.clone(),
            created_at: existing.created_at,
            updated_at: now_epoch_millis(),
        };
        let (items, pause_reason) = match self
            .inner
            .store
            .write(move |store| store.update_thread_followup(thread_id, item_id, &updated))
            .await
        {
            Ok(res) => res,
            Err(err) => {
                rollback_claimed_off_lock(&self.inner, claimed).await;
                return Err(err);
            }
        };
        commit_claimed_off_lock(&self.inner, claimed).await;
        if !removed_ids.is_empty() {
            let mgr = self.inner.attachments.clone();
            let _ = tokio::task::spawn_blocking(move || {
                mgr.delete_claimed_files(thread_id, &removed_ids)
            })
            .await;
        }
        {
            let mut state = self.inner.state.lock().await;
            state.followups.stop_editing(thread_id);
        }
        let queue_state = self
            .publish_followup_queue_update(thread_id, items, pause_reason)
            .await;
        {
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        Ok(queue_state)
    }

    /// Removes one queued follow-up item and cleans up its claimed attachment files off-lock.
    pub async fn remove_thread_followup(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let (removed, items, pause_reason) = self
            .inner
            .store
            .write(move |store| store.remove_thread_followup(thread_id, item_id))
            .await?;
        let removed_ids: Vec<String> = removed.attachments.into_iter().map(|att| att.id).collect();
        if !removed_ids.is_empty() {
            let mgr = self.inner.attachments.clone();
            let _ = tokio::task::spawn_blocking(move || {
                mgr.delete_claimed_files(thread_id, &removed_ids)
            })
            .await;
        }
        {
            let mut state = self.inner.state.lock().await;
            if state.followups.pending_immediate.get(&thread_id) == Some(&item_id) {
                state.followups.pending_immediate.remove(&thread_id);
            }
            if items.is_empty() {
                state.followups.stop_editing(thread_id);
            }
        }
        Ok(self
            .publish_followup_queue_update(thread_id, items, pause_reason)
            .await)
    }

    /// Swaps one queued follow-up item with its adjacent neighbor (`up` or `down`).
    pub async fn reorder_thread_followup(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
        direction: FollowupReorderDirection,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let (items, pause_reason) = self
            .inner
            .store
            .write(move |store| store.reorder_thread_followup(thread_id, item_id, direction))
            .await?;
        Ok(self
            .publish_followup_queue_update(thread_id, items, pause_reason)
            .await)
    }

    /// Clears pause/edit gates and either promotes `item_id` immediately (if idle) or marks it
    /// pending immediate promotion and interrupts the active turn.
    pub async fn promote_thread_followup(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let exists = self
            .inner
            .store
            .read(move |store| store.get_thread_followup(thread_id, item_id))
            .await?
            .is_some();
        if !exists {
            return Err(RuntimeError::Core(RuntimeCoreError::FollowupNotFound));
        }
        let (items, pause_reason) = self
            .inner
            .store
            .write(move |store| store.set_followup_pause_reason(thread_id, None, false))
            .await?;
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let (active_turn_to_interrupt, next_seq, state_snapshot) = {
            let mut state = self.inner.state.lock().await;
            state.followups.stop_editing(thread_id);
            let active_turn = state
                .connections
                .get(&thread_id)
                .and_then(|c| c.turn.map(|t| t.id))
                .or_else(|| {
                    state
                        .live_turns
                        .get(&thread_id)
                        .filter(|l| !l.status().is_terminal())
                        .map(|l| l.turn_id())
                });
            let should_spawn = if active_turn.is_some() {
                state.followups.pending_immediate.insert(thread_id, item_id);
                false
            } else {
                let status = state.thread_work_status(thread_id);
                if status.has_active_work() || status.pending_interaction {
                    state.followups.pending_immediate.insert(thread_id, item_id);
                    false
                } else {
                    state.followups.pending_immediate.remove(&thread_id);
                    state.followups.promoting.insert(thread_id)
                }
            };
            let seq = state.broadcast_followup_queue(thread_id, items.clone(), pause_reason);
            let pending_immediate_item_id =
                state.followups.pending_immediate.get(&thread_id).copied();
            let snapshot = ThreadFollowupQueueState {
                seq,
                items: items.clone(),
                pause_reason,
                pending_immediate_item_id,
            };
            if should_spawn {
                let _ = self.inner.spawn_tracked(promote_queued_followup(
                    Arc::downgrade(&self.inner),
                    thread_id,
                    Some(item_id),
                    true,
                ));
            }
            (active_turn, seq, snapshot)
        };
        let _ = self
            .inner
            .store
            .advance_thread_seq_coalesced(thread_id, next_seq)
            .await;
        if let Some(turn_id) = active_turn_to_interrupt
            && let Err(err) = self.interrupt(thread_id, turn_id).await
        {
            return self
                .reconcile_promote_interrupt_failure(thread_id, item_id, err)
                .await;
        }
        Ok(state_snapshot)
    }

    /// Promotes a newly enqueued `send_now` follow-up item and protects claimed files on race.
    async fn finish_send_now_enqueue(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
        claimed: crate::attachments::ClaimedBatch,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        match self.promote_thread_followup(thread_id, item_id).await {
            Ok(promoted) => {
                commit_claimed_off_lock(&self.inner, claimed).await;
                Ok(promoted)
            }
            Err(err) => {
                let is_promoting = self
                    .inner
                    .state
                    .lock()
                    .await
                    .followups
                    .promoting
                    .contains(&thread_id);
                if is_promoting {
                    // Active promotion owns the queued row; preserve claimed files on disk.
                    commit_claimed_off_lock(&self.inner, claimed).await;
                    return Err(err);
                }
                match self
                    .inner
                    .store
                    .write(move |store| store.remove_thread_followup(thread_id, item_id))
                    .await
                {
                    Ok((_, restored_items, restored_pause)) => {
                        let _ = self
                            .publish_followup_queue_update(
                                thread_id,
                                restored_items,
                                restored_pause,
                            )
                            .await;
                        rollback_claimed_off_lock(&self.inner, claimed).await;
                    }
                    Err(_) => {
                        // Row was already promoted into a live turn; preserve its claimed files.
                        commit_claimed_off_lock(&self.inner, claimed).await;
                    }
                }
                Err(err)
            }
        }
    }

    /// Reconciles `promote_thread_followup` when interrupting the active turn races natural completion.
    pub(in crate::runtime) async fn reconcile_promote_interrupt_failure(
        &self,
        thread_id: Uuid,
        item_id: Uuid,
        err: RuntimeError,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        let is_turn_not_active = matches!(err, RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        if is_turn_not_active {
            let reconciled = {
                let mut state = self.inner.state.lock().await;
                if state.followups.promoting.contains(&thread_id) {
                    true
                } else if state.followups.pending_immediate.get(&thread_id) == Some(&item_id) {
                    let status = state.thread_work_status(thread_id);
                    if !status.has_active_work() && !status.pending_interaction {
                        state.followups.pending_immediate.remove(&thread_id);
                        if state.followups.promoting.insert(thread_id) {
                            let _ = self.inner.spawn_tracked(promote_queued_followup(
                                Arc::downgrade(&self.inner),
                                thread_id,
                                Some(item_id),
                                true,
                            ));
                        }
                    }
                    // Retain `pending_immediate` when concurrent blocking work started before interrupt.
                    true
                } else {
                    false
                }
            };
            let still_queued = self
                .inner
                .store
                .read(move |store| store.list_thread_followups_with_seq(thread_id))
                .await?;
            if reconciled || !still_queued.0.iter().any(|it| it.id == item_id) {
                return Ok(self
                    .build_followup_state(thread_id, still_queued.0, still_queued.1, still_queued.2)
                    .await);
            }
        }
        {
            let mut state = self.inner.state.lock().await;
            if state.followups.pending_immediate.get(&thread_id) == Some(&item_id) {
                state.followups.pending_immediate.remove(&thread_id);
            }
        }
        let still_queued = self
            .inner
            .store
            .read(move |store| store.list_thread_followups(thread_id))
            .await?;
        let _ = self
            .publish_followup_queue_update(thread_id, still_queued.0, still_queued.1)
            .await;
        Err(err)
    }

    /// Clears a paused follow-up queue and promotes its head item immediately when idle.
    pub async fn resume_thread_followups(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let (items, pause_reason) = self
            .inner
            .store
            .write(move |store| store.set_followup_pause_reason(thread_id, None, false))
            .await?;
        let queue_state = self
            .publish_followup_queue_update(thread_id, items, pause_reason)
            .await;
        {
            let mut state = self.inner.state.lock().await;
            state.followups.stop_editing(thread_id);
            state.try_promote_followup_when_idle(thread_id);
        }
        Ok(queue_state)
    }

    /// Toggles the transient in-memory edit-pause guard so auto-dequeue never snatches an item mid-edit.
    pub async fn set_thread_followup_editing(
        &self,
        thread_id: Uuid,
        editing: bool,
    ) -> Result<ThreadFollowupQueueState, RuntimeError> {
        let thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        if editing && thread.archived_at.is_some() {
            return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
        }
        {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            if editing {
                state.followups.start_editing(thread_id);
            } else {
                state.followups.stop_editing(thread_id);
                state.try_promote_followup_when_idle(thread_id);
            }
        }
        let (items, pause_reason, seq) = self
            .inner
            .store
            .read(move |store| store.list_thread_followups_with_seq(thread_id))
            .await?;
        Ok(self
            .build_followup_state(thread_id, items, pause_reason, seq)
            .await)
    }

    /// Releases transient follow-up edit pause when the last live subscriber for `thread_id` exits
    /// and auto-advances the idle follow-up queue if edit mode was active.
    pub async fn on_stream_subscription_closed(&self, thread_id: Uuid) {
        let mut state = self.inner.state.lock().await;
        let has_receivers = state
            .subscriptions
            .get(&thread_id)
            .is_some_and(|tx| tx.receiver_count() > 0);
        if !has_receivers && state.followups.stop_editing(thread_id) {
            state.try_promote_followup_when_idle(thread_id);
        }
    }
}
