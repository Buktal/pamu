//! Turn submission with off-lock attachment claiming, pre-dispatch-safe turn interruption,
//! and validated interaction replies.

use std::sync::Arc;

use pamu_provider_api::{InteractionReply, ProviderCommand, TurnInput, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    host_contracts::ThreadActivityStatus,
    model::{Thread, ThreadChange, Turn},
    runtime::state::{State, TurnStatusUpdate},
    storage::TurnFlushBatch,
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use crate::runtime::{
    AgentRuntime,
    commands::pre_dispatch::{
        PreDispatchLaunch, PreDispatchTurnGuard, PreparedTurnDispatch, dispatch_prepared_turn,
        ensure_no_active_restore, enter_local_worktree_guard, register_pre_dispatch,
        wait_for_pre_dispatch_convergence,
    },
    connection::{stop_watchdog, stop_watchdog_after},
    work_status::ThreadSlotGuard,
};

use super::turn_skills::{normalize_and_strip_turn_skills, resolve_turn_skills_off_lock};
use super::turn_staging::{
    SendTurnRoute, SendTurnStoreSnapshot, build_standard_turn, check_snapshot_idempotency,
    classify_send_turn_route, commit_claimed_off_lock, load_send_turn_snapshot,
    persist_turn_behind_compaction, rollback_claimed_off_lock, validate_immediate_turn_can_stage,
    validate_turn_execution_inputs_off_lock,
};

impl AgentRuntime {
    /// Submits one idempotent plain-text user turn using the thread's persisted execution settings.
    pub async fn send(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: String,
    ) -> Result<(), RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let record = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        self.send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt,
                permission_mode: record.permission_mode,
                model_id: record.model_id,
                reasoning_effort: record.reasoning_effort,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
    }

    /// Claims attachments off-lock and reloads the thread snapshot to confirm idempotency and binding stability.
    async fn claim_attachments_and_recheck_snapshot(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        record: &Thread,
        effective_caps: pamu_provider_api::ProviderCapabilities,
        input: &mut TurnInput,
    ) -> Result<Option<(crate::attachments::ClaimedBatch, SendTurnStoreSnapshot)>, RuntimeError>
    {
        let attachments_mgr = self.inner.attachments.clone();
        let raw_attachments = input.attachments.clone();
        let claimed_batch = tokio::task::spawn_blocking(move || {
            attachments_mgr.claim_for_turn(thread_id, &raw_attachments, effective_caps)
        })
        .await
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                format!("attachment claim task failed: {err}"),
            )))
        })??;
        input.attachments = claimed_batch.attachments.clone();

        let fresh_snapshot = match load_send_turn_snapshot(&self.inner, thread_id, turn_id).await {
            Ok(snap) => snap,
            Err(error) => {
                rollback_claimed_off_lock(&self.inner, claimed_batch).await;
                return Err(error);
            }
        };
        match check_snapshot_idempotency(&fresh_snapshot, &input.prompt) {
            Ok(true) => {}
            Ok(false) => {
                rollback_claimed_off_lock(&self.inner, claimed_batch).await;
                return Ok(None);
            }
            Err(error) => {
                rollback_claimed_off_lock(&self.inner, claimed_batch).await;
                return Err(error);
            }
        }
        if fresh_snapshot.record.instance_id != record.instance_id
            || fresh_snapshot.record.worktree_path != record.worktree_path
        {
            rollback_claimed_off_lock(&self.inner, claimed_batch).await;
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::CommandConflict,
            ));
        }
        Ok(Some((claimed_batch, fresh_snapshot)))
    }

    /// Publishes an already-persisted turn into live runtime state, returning an armed
    /// `PreDispatchTurnGuard` along with the sequence watermark.
    fn publish_persisted_turn(
        &self,
        state: &mut State,
        thread_id: Uuid,
        turn: &Turn,
        record: &Thread,
    ) -> (PreDispatchTurnGuard, i64) {
        let turn_id = turn.id;
        let next_seq =
            state.broadcast_change(thread_id, ThreadChange::TurnAdded { turn: turn.clone() });
        state.emit_thread_activity(
            thread_id,
            crate::runtime::activity::WorkspaceHint::Known(record.workspace_id),
            Some(turn_id),
            ThreadActivityStatus::Running,
            None,
        );
        state.live_turns.insert(thread_id, LiveTurnState::new(turn));
        let pre_dispatch_guard = register_pre_dispatch(state, &self.inner, thread_id, turn_id);
        (pre_dispatch_guard, next_seq)
    }

    /// Persists the turn row and commits claimed attachments off-lock before atomically
    /// publishing into live state under a single `State` lock.
    async fn persist_and_publish_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        fresh_snapshot: &SendTurnStoreSnapshot,
        input: &TurnInput,
        claimed_batch: crate::attachments::ClaimedBatch,
        starting_guard: &mut ThreadSlotGuard,
    ) -> Result<PreDispatchTurnGuard, RuntimeError> {
        let now_ms = now_epoch_millis();
        let insert_write = {
            let mut state = self.inner.state.lock().await;
            state.seed_thread_seq(thread_id, fresh_snapshot.db_seq);
            state.cache_thread_meta(&fresh_snapshot.record);
            if let Err(error) = validate_immediate_turn_can_stage(&state, thread_id)
                .and_then(|()| ensure_no_active_restore(&self.inner, &fresh_snapshot.record))
            {
                drop(state);
                rollback_claimed_off_lock(&self.inner, claimed_batch).await;
                return Err(error);
            }
            let initial_turn = build_standard_turn(
                turn_id,
                fresh_snapshot.next_ordinal,
                &fresh_snapshot.record,
                input,
                TurnStatus::Starting,
                now_ms,
            );
            let write = self
                .inner
                .store
                .enqueue_write(move |store| store.insert_turn(thread_id, &initial_turn, 0, now_ms));
            starting_guard.mark_turn_persisted(turn_id);
            write
        };

        if let Err(error) = insert_write.await {
            {
                let mut state = self.inner.state.lock().await;
                state.starting_send_turns.remove(&thread_id);
                state.advance_thread_queues(thread_id, None);
                starting_guard.clear_turn_persisted();
                starting_guard.disarm();
            }
            rollback_claimed_off_lock(&self.inner, claimed_batch).await;
            return Err(error);
        }

        let mut state = self.inner.state.lock().await;
        if let Err(error) = ensure_no_active_restore(&self.inner, &fresh_snapshot.record)
            .and_then(|()| validate_immediate_turn_can_stage(&state, thread_id))
        {
            self.abort_unstarted_turn_publish(
                state,
                thread_id,
                turn_id,
                claimed_batch,
                starting_guard,
            )
            .await;
            return Err(error);
        }
        let turn = build_standard_turn(
            turn_id,
            fresh_snapshot.next_ordinal,
            &fresh_snapshot.record,
            input,
            TurnStatus::Starting,
            now_ms,
        );
        state.starting_send_turns.remove(&thread_id);
        starting_guard.clear_turn_persisted();
        starting_guard.disarm();
        let (pre_dispatch_guard, next_seq) =
            self.publish_persisted_turn(&mut state, thread_id, &turn, &fresh_snapshot.record);
        let final_status = turn.status;
        let started_at = turn.started_at;
        drop(state);
        self.sync_published_turn_state(thread_id, turn_id, final_status, started_at, next_seq)
            .await;
        commit_claimed_off_lock(&self.inner, claimed_batch).await;
        Ok(pre_dispatch_guard)
    }

    /// Rolls back an unstarted persisted turn and its claimed attachments before releasing `starting_send_turns`.
    async fn abort_unstarted_turn_publish(
        &self,
        state: tokio::sync::MutexGuard<'_, State>,
        thread_id: Uuid,
        turn_id: Uuid,
        claimed_batch: crate::attachments::ClaimedBatch,
        starting_guard: &mut ThreadSlotGuard,
    ) {
        drop(state);
        let _ = self
            .inner
            .store
            .write(move |store| store.delete_unstarted_turn(thread_id, turn_id))
            .await;
        rollback_claimed_off_lock(&self.inner, claimed_batch).await;
        let mut state = self.inner.state.lock().await;
        state.starting_send_turns.remove(&thread_id);
        state.advance_thread_queues(thread_id, None);
        starting_guard.clear_turn_persisted();
        starting_guard.disarm();
    }

    /// Persists the initial turn checkpoint and sequence watermark for immediate dispatch.
    async fn sync_published_turn_state(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        final_status: TurnStatus,
        started_at: i64,
        next_seq: i64,
    ) {
        let _ = self
            .inner
            .store
            .write(move |store| {
                let checkpoint = TurnFlushBatch {
                    turn_id,
                    status: final_status,
                    error: None,
                    failure: None,
                    completed_at: None,
                    items: &[],
                    plan: None,
                };
                store.persist_turn_checkpoint(thread_id, &checkpoint, next_seq, started_at)
            })
            .await;
    }

    /// Validates that a turn carries prompt text, attachments, references, or skills.
    fn ensure_turn_input_non_empty(input: &TurnInput) -> Result<(), RuntimeError> {
        if input.prompt.trim().is_empty()
            && input.attachments.is_empty()
            && input.references.is_empty()
            && input.skills.is_empty()
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::EmptyMessage,
            ));
        }
        Ok(())
    }

    /// Routes a `send_turn` payload into persisted `thread_queued_followups` behind compaction
    /// and triggers promotion if compaction settled concurrently.
    async fn enqueue_turn_behind_compaction(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        binding: pamu_provider_api::WorkspaceBinding,
        record: &Thread,
        input: TurnInput,
    ) -> Result<(), RuntimeError> {
        validate_turn_execution_inputs_off_lock(binding, record).await?;
        if let Some((items, pause_reason)) =
            persist_turn_behind_compaction(&self.inner, thread_id, turn_id, input).await?
        {
            let _ = self
                .publish_followup_queue_update(thread_id, items, pause_reason)
                .await;
            let mut state = self.inner.state.lock().await;
            state.try_promote_followup_when_idle(thread_id);
        }
        Ok(())
    }

    /// Dispatches a published turn's off-lock pre-dispatch pipeline on the tracked Tokio pool
    /// (falling back inline only when no Tokio runtime handle exists).
    async fn launch_prepared_turn(&self, prepared: PreparedTurnDispatch) {
        if let Some(handle) = self.inner.resolve_tokio_handle() {
            self.inner.task_tracker.spawn_on(
                dispatch_prepared_turn(Arc::clone(&self.inner), prepared),
                &handle,
            );
        } else {
            dispatch_prepared_turn(Arc::clone(&self.inner), prepared).await;
        }
    }

    /// Submits one idempotent structured turn input with off-lock validation, attachment claiming,
    /// and asynchronous off-lock pre-dispatch.
    pub async fn send_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        mut input: TurnInput,
    ) -> Result<(), RuntimeError> {
        input.handoff_context = None;
        normalize_and_strip_turn_skills(&mut input.skills);
        Self::ensure_turn_input_non_empty(&input)?;
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
        }
        let initial_snapshot = load_send_turn_snapshot(&self.inner, thread_id, turn_id).await?;
        if !check_snapshot_idempotency(&initial_snapshot, &input.prompt)? {
            return Ok(());
        }
        let record = initial_snapshot.record;
        let runtime_launch = self.inner.instance_resolver.resolve_for_turn(&record)?;
        let provider = self.provider(&runtime_launch.spec.provider)?;
        let binding = provider.workspace_binding(&runtime_launch.spec);
        let is_local_binding = binding == pamu_provider_api::WorkspaceBinding::Local;
        let removal_guard = enter_local_worktree_guard(&self.inner, &record, &runtime_launch)?;
        ensure_no_active_restore(&self.inner, &record)?;

        let route_caps = {
            let mut state = self.inner.state.lock().await;
            let route = classify_send_turn_route(&state, thread_id)?;
            state.seed_thread_seq(thread_id, initial_snapshot.db_seq);
            state.cache_thread_meta(&record);
            match route {
                SendTurnRoute::QueueBehindCompaction => None,
                SendTurnRoute::Immediate => {
                    if !state.starting_send_turns.insert(thread_id) {
                        return Err(RuntimeError::Core(
                            crate::error::RuntimeCoreError::TurnInProgress,
                        ));
                    }
                    Some(self.effective_thread_capabilities(
                        &state,
                        thread_id,
                        &runtime_launch,
                        &*provider,
                    ))
                }
            }
        };
        let Some(effective_caps) = route_caps else {
            drop(removal_guard);
            return self
                .enqueue_turn_behind_compaction(thread_id, turn_id, binding, &record, input)
                .await;
        };
        let mut starting_guard =
            ThreadSlotGuard::starting_send(Arc::downgrade(&self.inner), thread_id);

        validate_turn_execution_inputs_off_lock(binding, &record).await?;
        resolve_turn_skills_off_lock(
            &self.inner.store,
            &self.inner.disabled_user_skills_provider,
            is_local_binding,
            &record,
            &runtime_launch,
            Some(provider.as_ref()),
            &mut input.skills,
        )
        .await?;
        Self::ensure_turn_input_non_empty(&input)?;
        let Some((claimed_batch, fresh_snapshot)) = self
            .claim_attachments_and_recheck_snapshot(
                thread_id,
                turn_id,
                &record,
                effective_caps,
                &mut input,
            )
            .await?
        else {
            return Ok(());
        };
        let pre_dispatch_guard = self
            .persist_and_publish_turn(
                thread_id,
                turn_id,
                &fresh_snapshot,
                &input,
                claimed_batch,
                &mut starting_guard,
            )
            .await?;

        self.launch_prepared_turn(PreparedTurnDispatch {
            thread_id,
            turn_id,
            record: fresh_snapshot.record,
            input,
            launch: PreDispatchLaunch {
                runtime_launch: Box::new(runtime_launch),
                provider,
            },
            removal_guard,
            pre_armed_guard: pre_dispatch_guard,
        })
        .await;
        Ok(())
    }

    /// Requests cancellation of an active or pre-dispatch turn and cascades active cancellation
    /// to any running MCP child threads while preserving completed child results.
    /// Pre-dispatch `Starting` turns running `capture_before` settle once pre-dispatch cleanup finishes.
    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let result = self.interrupt_single_turn(thread_id, turn_id).await;
        if result.is_ok() {
            self.cascade_interrupt_mcp_children(thread_id).await;
        }
        result
    }

    /// Interrupts one specific turn on `thread_id` without cascading to child threads.
    pub(crate) async fn interrupt_single_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<(), RuntimeError> {
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let (persist, pre_dispatch_waiter) = {
            let mut state = self.inner.state.lock().await;
            if let Some(entry) = state
                .pre_dispatch_turns
                .get_mut(&thread_id)
                .filter(|entry| entry.turn_id == turn_id)
            {
                entry.cancel.cancel();
                let waiter = entry.finished.clone();
                if !entry.interrupt_requested {
                    entry.interrupt_requested = true;
                    state.set_status(
                        thread_id,
                        turn_id,
                        TurnStatusUpdate {
                            status: TurnStatus::Stopping,
                            error: None,
                            failure: None,
                            completed_at: None,
                        },
                    );
                }
                (state.take_persist_batch(), Some(waiter))
            } else {
                (
                    self.interrupt_connected_turn(&mut state, thread_id, turn_id)?,
                    None,
                )
            }
        };
        let persist_result = if persist.has_committed_turns() {
            persist.finish(&self.inner).await
        } else {
            persist.detach_with_logging(&self.inner);
            Ok(())
        };
        if let Some(waiter) = pre_dispatch_waiter {
            wait_for_pre_dispatch_convergence(vec![waiter]).await;
        }
        persist_result
    }

    /// Cascades active turn interruption to all direct and transitive MCP child threads of
    /// `parent_thread_id` using a bounded breadth-first walk, leaving completed children untouched.
    pub(crate) async fn cascade_interrupt_mcp_children(&self, parent_thread_id: Uuid) {
        let mut visited = std::collections::HashSet::new();
        visited.insert(parent_thread_id);
        let mut frontier = std::collections::VecDeque::from([parent_thread_id]);
        while let Some(current_id) = frontier.pop_front() {
            if visited.len() > crate::mcp::MCP_MAX_PARENT_DEPTH {
                break;
            }
            let Ok(children) = self
                .inner
                .store
                .read(move |store| store.list_mcp_child_thread_ids(current_id))
                .await
            else {
                continue;
            };
            for child_id in children {
                if !visited.insert(child_id) {
                    continue;
                }
                let _ = self.interrupt_active_turn_single_thread(child_id).await;
                frontier.push_back(child_id);
            }
        }
    }

    /// Sends `ProviderCommand::Interrupt` to a live connected turn and arms its bounded stop watchdog.
    fn interrupt_connected_turn(
        &self,
        state: &mut State,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<crate::runtime::state::PersistBatch, RuntimeError> {
        let connection = match state.connections.get(&thread_id) {
            Some(connection) if connection.turn.is_some_and(|turn| turn.id == turn_id) => {
                connection
            }
            _ => {
                if state.live_turns.get(&thread_id).is_some_and(|live| {
                    live.turn_id() == turn_id && live.status() == TurnStatus::Starting
                }) {
                    state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None);
                    return Ok(state.take_persist_batch());
                }
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::TurnNotActive,
                ));
            }
        };
        let turn = connection
            .turn
            .filter(|turn| turn.id == turn_id)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnNotActive,
            ))?;
        if turn.status == TurnStatus::Stopping {
            return Ok(state.take_persist_batch());
        }
        let generation = connection.generation;
        let commands = connection.commands.clone();
        state.flush_pending_deltas(thread_id);
        state.set_status(
            thread_id,
            turn_id,
            TurnStatusUpdate {
                status: TurnStatus::Stopping,
                error: None,
                failure: None,
                completed_at: None,
            },
        );
        state.close_requests(thread_id);
        let is_compaction_turn = state
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id);
        if commands
            .try_send(ProviderCommand::Interrupt { turn_id })
            .is_err()
        {
            state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None);
        } else if is_compaction_turn {
            self.inner.task_tracker.spawn(stop_watchdog_after(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
                self.inner.options.compaction.interrupt_watchdog,
            ));
        } else {
            self.inner.task_tracker.spawn(stop_watchdog(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
            ));
        }
        Ok(state.take_persist_batch())
    }

    /// Delivers a validated reply to an open interaction request and closes it.
    pub async fn respond(
        &self,
        thread_id: Uuid,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), RuntimeError> {
        self.respond_guarded(thread_id, request_id, reply, None, None)
            .await
    }

    /// Delivers a validated reply to an open interaction request after verifying optional
    /// `generation_id` and `action_id` guards so stale replies are safely ignored as closed.
    pub async fn respond_guarded(
        &self,
        thread_id: Uuid,
        request_id: Uuid,
        reply: InteractionReply,
        generation_id: Option<Uuid>,
        action_id: Option<Uuid>,
    ) -> Result<(), RuntimeError> {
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
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let persist = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            let connection = state.connections.get(&thread_id).ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::RequestClosed,
            ))?;
            if let Some(expected_gen) = generation_id
                && connection.generation != expected_gen
            {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::RequestClosed,
                ));
            }
            let request = connection
                .requests
                .iter()
                .find(|request| request.id == request_id)
                .ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::RequestClosed,
                ))?;
            if let Some(expected_gen) = generation_id
                && request
                    .generation_id
                    .is_some_and(|gen_id| gen_id != expected_gen)
            {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::RequestClosed,
                ));
            }
            if let Some(expected_action) = action_id
                && request
                    .action_id
                    .is_some_and(|act_id| act_id != expected_action)
            {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::RequestClosed,
                ));
            }
            if !request.interaction.accepts(&reply) {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::InvalidReply,
                ));
            }
            connection
                .commands
                .try_send(ProviderCommand::Respond { request_id, reply })
                .map_err(|_| {
                    RuntimeError::Core(crate::error::RuntimeCoreError::ConnectionUnavailable)
                })?;
            state.close_request(thread_id, request_id);
            state.take_persist_batch()
        };
        persist.finish(&self.inner).await
    }

    /// Cancels one active native subagent on `thread_id` without interrupting the parent turn.
    pub async fn cancel_subagent(
        &self,
        thread_id: Uuid,
        native_subagent_id: &str,
    ) -> Result<(), RuntimeError> {
        let target_id = native_subagent_id.trim();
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
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        let (commands, target_id) = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            if target_id.is_empty() {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::SubagentNotActive,
                ));
            }
            let connection = state.connections.get(&thread_id).ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::SubagentNotActive,
            ))?;
            let tracked = connection
                .subagent_states
                .get(target_id)
                .ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::SubagentNotActive,
                ))?;
            if !tracked.status.is_active() {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::SubagentNotActive,
                ));
            }
            let supports_subagent_cancel = connection
                .negotiated_capabilities
                .as_ref()
                .map(|caps| caps.subagent_cancel)
                .or_else(|| {
                    self.inner
                        .providers
                        .get(connection.provider_launch.spec.provider.as_str())
                        .map(|provider| provider.description().capabilities.subagent_cancel)
                })
                .unwrap_or(false);
            if !tracked.can_cancel || !supports_subagent_cancel {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::SubagentCancelUnsupported,
                ));
            }
            if connection.commands.is_closed() {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ConnectionUnavailable,
                ));
            }
            (connection.commands.clone(), target_id.to_string())
        };
        commands
            .send(ProviderCommand::CancelSubagent {
                native_subagent_id: target_id,
            })
            .await
            .map_err(|_| RuntimeError::Core(crate::error::RuntimeCoreError::ConnectionUnavailable))
    }
}
