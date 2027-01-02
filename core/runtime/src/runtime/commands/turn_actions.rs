//! Mid-turn steering (`steer_turn`) and latest-turn regeneration (`regenerate_turn`) runtime commands.

use pamu_provider_api::{ProviderCommand, TurnAttachmentMeta, TurnInput, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::RuntimeCoreError,
    model::{
        RegenerateTurnInput, RegenerateTurnResult, SteerTurnInput, SteerTurnResult, ThreadChange,
    },
    runtime::{
        AgentRuntime,
        commands::{
            pre_dispatch::ensure_no_active_restore,
            turn_staging::{commit_claimed_off_lock, rollback_claimed_off_lock},
        },
        followups::{MAX_FOLLOWUP_PROMPT_BYTES, MAX_FOLLOWUP_REFERENCES},
    },
    session_ops::TurnKind,
    support::now_epoch_millis,
};

/// Validates mid-turn steer payload bounds and rejects slash commands or skill invocations.
fn validate_steer_input(input: &SteerTurnInput) -> Result<(), RuntimeError> {
    if input.prompt.trim().is_empty() && input.attachments.is_empty() && input.references.is_empty()
    {
        return Err(RuntimeError::Core(RuntimeCoreError::EmptyMessage));
    }
    if input.prompt.len() > MAX_FOLLOWUP_PROMPT_BYTES
        || input.references.len() > MAX_FOLLOWUP_REFERENCES
    {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidSteerPayload));
    }
    if input.prompt.trim_start().starts_with('/') {
        return Err(RuntimeError::Core(RuntimeCoreError::InvalidSteerPayload));
    }
    Ok(())
}

/// Validated active-turn state required before claiming attachments for mid-turn steer.
struct SteerPrecheck {
    turn_id: Uuid,
    capabilities: pamu_provider_api::ProviderCapabilities,
    permission_mode: pamu_provider_api::PermissionMode,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
}

impl AgentRuntime {
    /// Checks active turn, capability, and thread mutability invariants before mid-turn steer.
    async fn precheck_active_steer(&self, thread_id: Uuid) -> Result<SteerPrecheck, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        let conn = state
            .connections
            .get(&thread_id)
            .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotActive))?;
        let active = conn
            .turn
            .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotActive))?;
        if !conn.requests.is_empty() {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnInProgress));
        }
        let live = state
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == active.id)
            .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotActive))?;
        if live.kind() != TurnKind::Standard
            || live.status().is_terminal()
            || live.status() == TurnStatus::Stopping
        {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        }
        let provider = self
            .inner
            .providers
            .get(conn.provider_launch.spec.provider.as_str());
        let capabilities = conn
            .negotiated_capabilities
            .or_else(|| provider.map(|p| p.description().capabilities))
            .unwrap_or_default();
        if !capabilities.steer {
            return Err(RuntimeError::Core(RuntimeCoreError::SteerNotSupported));
        }
        Ok(SteerPrecheck {
            turn_id: active.id,
            capabilities,
            permission_mode: conn.applied_permission_mode,
            model_id: conn.applied_model_id.clone(),
            reasoning_effort: conn.applied_reasoning_effort.clone(),
        })
    }

    /// Re-verifies turn liveness, flushes buffered deltas, appends a pending `UserSteer` item,
    /// and returns `(command_channel, persist_batch)`.
    async fn record_pending_steer(
        &self,
        thread_id: Uuid,
        active_turn_id: Uuid,
        steer_id: Uuid,
        prompt: String,
        attachments: Vec<TurnAttachmentMeta>,
        references: Vec<pamu_provider_api::WorkspaceReference>,
    ) -> Result<
        (
            tokio::sync::mpsc::Sender<ProviderCommand>,
            crate::runtime::state::PersistBatch,
        ),
        RuntimeError,
    > {
        let mut state = self.inner.state.lock().await;
        let still_active = state.connections.get(&thread_id).and_then(|c| {
            c.turn
                .map(|t| (t.id, c.commands.clone(), c.requests.is_empty()))
        });
        let Some((curr_turn_id, tx, no_requests)) = still_active else {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        };
        if curr_turn_id != active_turn_id || !no_requests {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        }
        state.flush_pending_deltas(thread_id);
        let Some(live) = state.live_turns.get_mut(&thread_id).filter(|live| {
            live.turn_id() == active_turn_id
                && !live.status().is_terminal()
                && live.status() != TurnStatus::Stopping
        }) else {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        };
        let item = live
            .record_user_steer(
                steer_id,
                prompt,
                attachments,
                references,
                now_epoch_millis(),
            )
            .map_err(|()| RuntimeError::Core(RuntimeCoreError::SteerLimitReached))?;
        state.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id: active_turn_id,
                item,
            },
        );
        state.enqueue_persist_live_turn(thread_id);
        Ok((tx, state.take_persist_batch()))
    }

    /// Injects mid-turn user guidance into a running turn on a steer-capable provider without interrupting it.
    pub async fn steer_turn(
        &self,
        thread_id: Uuid,
        input: SteerTurnInput,
    ) -> Result<SteerTurnResult, RuntimeError> {
        validate_steer_input(&input)?;
        let pre = self.precheck_active_steer(thread_id).await?;
        let thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        if thread.archived_at.is_some() {
            return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
        }

        let attachments_mgr = self.inner.attachments.clone();
        let raw_attachments = input.attachments.clone();
        let caps = pre.capabilities;
        let claimed = tokio::task::spawn_blocking(move || {
            attachments_mgr.claim_for_turn(thread_id, &raw_attachments, caps)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("steer attachment claim failed: {err}"),
            )))
        })??;

        let steer_id = Uuid::new_v4();
        let claimed_metas = claimed.attachments.clone();
        let (commands_tx, persist) = match self
            .record_pending_steer(
                thread_id,
                pre.turn_id,
                steer_id,
                input.prompt.clone(),
                claimed_metas.clone(),
                input.references.clone(),
            )
            .await
        {
            Ok(res) => res,
            Err(err) => {
                rollback_claimed_off_lock(&self.inner, claimed).await;
                return Err(err);
            }
        };
        persist.detach_with_logging(&self.inner);

        let turn_input = TurnInput {
            prompt: crate::runtime::state::project_prompt_quotes_for_provider(&input.prompt),
            attachments: claimed_metas,
            references: input.references,
            skills: Vec::new(),
            handoff_context: None,
            permission_mode: pre.permission_mode,
            model_id: pre.model_id,
            reasoning_effort: pre.reasoning_effort,
        };
        if commands_tx
            .send(ProviderCommand::Steer {
                turn_id: pre.turn_id,
                steer_id,
                input: turn_input,
            })
            .await
            .is_err()
        {
            let fail_persist = {
                let mut state = self.inner.state.lock().await;
                state.reject_unsent_steer(
                    thread_id,
                    pre.turn_id,
                    steer_id,
                    "Provider session disconnected before steer delivery".into(),
                    now_epoch_millis(),
                );
                state.take_persist_batch()
            };
            fail_persist.detach_with_logging(&self.inner);
            rollback_claimed_off_lock(&self.inner, claimed).await;
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        }

        commit_claimed_off_lock(&self.inner, claimed).await;
        Ok(SteerTurnResult {
            steer_id,
            turn_id: pre.turn_id,
        })
    }

    /// Re-stages claimed attachments from a source turn into fresh staged files for regeneration,
    /// returning staged IDs, attachment metadata, and the count of missing attachments skipped.
    async fn stage_attachments_for_regenerate(
        &self,
        thread_id: Uuid,
        source_attachments: Vec<TurnAttachmentMeta>,
    ) -> Result<(Vec<String>, Vec<TurnAttachmentMeta>, u32), RuntimeError> {
        if source_attachments.is_empty() {
            return Ok((Vec::new(), Vec::new(), 0));
        }
        let mgr = self.inner.attachments.clone();
        let (staged, skipped) = tokio::task::spawn_blocking(move || {
            mgr.stage_claimed_attachments(thread_id, &source_attachments)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("regenerate attachment staging failed: {err}"),
            )))
        })?;
        let ids: Vec<String> = staged.iter().map(|s| s.id.clone()).collect();
        let metas: Vec<TurnAttachmentMeta> = staged
            .into_iter()
            .map(|s| TurnAttachmentMeta {
                id: s.id,
                file_name: s.file_name,
                mime_type: s.mime_type,
                size_bytes: s.size_bytes,
                source: s.source,
                delivery: pamu_provider_api::TurnAttachmentDelivery::default(),
                thumbnail_data_url: s.thumbnail_data_url,
                claimed_path: None,
            })
            .collect();
        Ok((ids, metas, skipped))
    }

    /// Replays or regenerates the latest settled (`Completed`, `Interrupted`, or `Failed`) standard
    /// turn in `thread_id`, preserving its prompt, references, skills, and re-cloned attachments
    /// under the caller's execution settings while reporting any skipped missing attachments.
    pub async fn regenerate_turn(
        &self,
        thread_id: Uuid,
        input: RegenerateTurnInput,
    ) -> Result<RegenerateTurnResult, RuntimeError> {
        self.flush_committing_turns(thread_id).await?;
        let (record, latest_standard) = self
            .inner
            .store
            .read(move |store| {
                let thread = store.thread(thread_id)?;
                let latest = store.latest_standard_turn(thread_id)?;
                Ok((thread, latest))
            })
            .await?;
        if record.archived_at.is_some() {
            return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
        }
        let latest_standard =
            latest_standard.ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotFound))?;
        if latest_standard.id != input.source_turn_id
            || !matches!(
                latest_standard.status,
                TurnStatus::Completed | TurnStatus::Interrupted | TurnStatus::Failed
            )
        {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotFound));
        }
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            if state.thread_work_status(thread_id).has_active_work() {
                return Err(RuntimeError::Core(RuntimeCoreError::TurnInProgress));
            }
        }
        ensure_no_active_restore(&self.inner, &record)?;

        let (staged_ids, attachment_metas, skipped_attachment_count) = self
            .stage_attachments_for_regenerate(thread_id, latest_standard.attachments.clone())
            .await?;
        let new_turn_id = Uuid::new_v4();
        let turn_input = TurnInput {
            prompt: latest_standard.prompt.clone(),
            attachments: attachment_metas,
            references: latest_standard.references.clone(),
            skills: latest_standard.skills.clone(),
            handoff_context: None,
            permission_mode: input.permission_mode.unwrap_or(record.permission_mode),
            model_id: input.model_id,
            reasoning_effort: input.reasoning_effort,
        };
        if let Err(err) = self.send_turn(thread_id, new_turn_id, turn_input).await {
            if !staged_ids.is_empty() {
                let mgr = self.inner.attachments.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    for id in staged_ids {
                        let _ = mgr.cancel_staged(&id);
                    }
                })
                .await;
            }
            return Err(err);
        }
        let snapshot = self.snapshot(thread_id).await?;
        let turn = snapshot
            .turns
            .into_iter()
            .find(|turn| turn.id == new_turn_id)
            .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotFound))?;
        Ok(RegenerateTurnResult {
            turn,
            skipped_attachment_count,
        })
    }
}
