//! Turn submission with attachment claiming and FIFO workspace write leases, turn interruption,
//! and validated interaction replies.

use std::sync::Arc;

use pamu_provider_api::{
    InteractionReply, ProviderAdapter, ProviderCommand, ResolvedProviderLaunch, TurnInput,
    TurnStatus, WorkspaceBinding,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    host_contracts::ThreadActivityStatus,
    model::{Thread, ThreadChange, Turn},
    runtime::state::State,
    support::now_epoch_millis,
    turn::live::LiveTurnState,
    workspace_files::{
        validate_remote_workspace_references,
        validate_workspace_references as validate_workspace_references_sync,
    },
};

use crate::runtime::{
    AgentRuntime,
    connection::{stop_watchdog, stop_watchdog_after},
    write_lease::{LeaseAcquisition, PreDispatchTurnGuard, lease_key_for_thread},
};

/// Validated turn context passed off-lock for pre-turn checkpointing and provider dispatch.
struct StartedTurnDispatch {
    thread_id: Uuid,
    turn_id: Uuid,
    record: Thread,
    runtime_launch: ResolvedProviderLaunch,
    provider: Arc<dyn ProviderAdapter>,
    input: TurnInput,
}

/// Validates local worktree root availability and file references for a turn before claiming attachments.
fn validate_turn_execution_inputs(
    provider: &dyn ProviderAdapter,
    runtime_launch: &ResolvedProviderLaunch,
    record: &Thread,
    input: &TurnInput,
) -> Result<(), RuntimeError> {
    if provider.workspace_binding(&runtime_launch.spec) == WorkspaceBinding::Local
        && record.worktree_path.is_some()
        && !record.execution_root().is_dir()
    {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorktreeRootUnavailable,
        ));
    }
    if !input.references.is_empty() {
        match provider.workspace_binding(&runtime_launch.spec) {
            WorkspaceBinding::Local => {
                let results =
                    validate_workspace_references_sync(record.execution_root(), &input.references)?;
                if results.iter().any(|item| !item.valid) {
                    return Err(RuntimeError::WorkspaceFile(
                        crate::error::WorkspaceFileError::InvalidReference,
                    ));
                }
            }
            WorkspaceBinding::Remote => {
                validate_remote_workspace_references(&input.references)?;
            }
        }
    }
    Ok(())
}

/// Acquires any required write lease, persists the turn row, and rolls back lease/queue state on failure.
fn persist_turn_with_lease_rollback(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    record: &Thread,
    input: &TurnInput,
) -> Result<TurnStatus, RuntimeError> {
    let now_ms = now_epoch_millis();
    let next_ordinal = state
        .store
        .with_reader_sync(|store| store.next_turn_ordinal(thread_id))?;
    let next_seq = state.current_seq(thread_id)? + 1;
    let lease_result = if input.permission_mode.requires_write_lease() {
        let identity_key = lease_key_for_thread(record);
        Some(
            state
                .write_leases
                .acquire_or_enqueue(identity_key, thread_id, turn_id, input.clone()),
        )
    } else {
        None
    };

    let (initial_status, queue_summary) = match lease_result {
        Some(LeaseAcquisition::Queued { position, blocker }) => (
            TurnStatus::Queued,
            Some(state.build_queue_summary(position, blocker)),
        ),
        _ => (TurnStatus::Starting, None),
    };

    let turn = Turn {
        id: turn_id,
        kind: crate::session_ops::TurnKind::Standard,
        ordinal: next_ordinal,
        instance_id: Some(record.instance_id.clone()),
        provider: Some(record.provider.provider.clone()),
        model_id: input.model_id.clone(),
        prompt: input.prompt.clone(),
        response: String::new(),
        status: initial_status,
        permission_mode: input.permission_mode,
        attachments: input.attachments.clone(),
        references: input.references.clone(),
        queue: queue_summary,
        error: None,
        items: Vec::new(),
        failure: None,
        checkpoint: None,
        started_at: now_ms,
        completed_at: None,
    };
    if let Err(error) = state
        .store
        .with_writer_sync(|store| store.insert_turn(thread_id, &turn, next_seq, now_ms))
    {
        if initial_status == TurnStatus::Queued {
            if let Some((_, updates)) = state.write_leases.remove_queued(thread_id, Some(turn_id)) {
                state.publish_queue_updates(updates);
            }
        } else if input.permission_mode.requires_write_lease() {
            state.release_write_lease_and_promote(thread_id, Some(turn_id));
        }
        return Err(error);
    }
    state.publish_metadata_update(
        thread_id,
        next_seq,
        ThreadChange::TurnAdded { turn: turn.clone() },
    );
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&turn));
    state.emit_thread_activity(
        thread_id,
        crate::runtime::activity::WorkspaceHint::Known(record.workspace_id),
        Some(turn_id),
        ThreadActivityStatus::Running,
        None,
    );
    Ok(initial_status)
}

impl AgentRuntime {
    /// Captures any pre-turn checkpoint baseline and resolves session MCPs off-lock before dispatch.
    async fn run_started_turn_dispatch(
        &self,
        dispatch: StartedTurnDispatch,
    ) -> Result<(), RuntimeError> {
        let StartedTurnDispatch {
            thread_id,
            turn_id,
            record,
            runtime_launch,
            provider,
            input,
        } = dispatch;
        let should_capture_before = input.permission_mode.requires_write_lease()
            && provider.workspace_binding(&runtime_launch.spec) == WorkspaceBinding::Local
            && record.provider.server_url.is_none();
        let checkpoint_hook = should_capture_before
            .then(|| self.checkpoint_lifecycle_hook())
            .flatten();
        let mut pre_dispatch_guard = PreDispatchTurnGuard::new(
            Arc::downgrade(&self.inner),
            thread_id,
            turn_id,
            checkpoint_hook.clone(),
        );

        let captured_before = if let Some(hook) = checkpoint_hook.as_ref() {
            let workspace_id = record.workspace_id;
            let execution_root = record.execution_root().to_path_buf();
            hook.capture_before(thread_id, turn_id, workspace_id, execution_root)
                .await;
            pre_dispatch_guard.mark_captured_before();
            true
        } else {
            false
        };
        let prepared_mcps = self.prepare_session_mcp_servers(&record).await;
        let mut state = self.inner.state.lock().await;
        let still_starting = !state.shutting_down
            && !state.deleting_threads.contains(&thread_id)
            && state.live_turns.get(&thread_id).is_some_and(|live| {
                live.turn_id() == turn_id && live.status() == TurnStatus::Starting
            });
        if !still_starting {
            if state.write_leases.holds_lease(thread_id) {
                state.release_write_lease_and_promote(thread_id, Some(turn_id));
            }
            pre_dispatch_guard.disarm();
            drop(state);
            if captured_before && let Some(hook) = checkpoint_hook {
                hook.abort_before(thread_id, turn_id).await;
            }
            return Ok(());
        }
        pre_dispatch_guard.disarm();
        state.dispatch_turn_to_provider(
            thread_id,
            turn_id,
            record,
            runtime_launch,
            provider,
            input,
            prepared_mcps.servers,
            prepared_mcps.fingerprint,
        )?;
        for notice in prepared_mcps.notices {
            let _ = state.receive_provider_notice(thread_id, Some(turn_id), notice);
        }
        Ok(())
    }

    /// Submits one idempotent user prompt turn using the thread's persisted execution settings.
    pub async fn send(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: String,
    ) -> Result<(), RuntimeError> {
        let record = {
            {
                let state = self.inner.state.lock().await;
                state.ensure_thread_mutable(thread_id)?;
            }
            self.inner
                .store
                .read(move |store| store.thread(thread_id))
                .await?
        };
        let (permission_mode, model_id, reasoning_effort) = (
            record.permission_mode,
            record.model_id,
            record.reasoning_effort,
        );
        self.send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt,
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode,
                model_id,
                reasoning_effort,
            },
        )
        .await
    }

    /// Submits one idempotent structured turn input, claiming any staged attachments, enforcing per-physical-workspace
    /// FIFO write leases for mutating permission modes, and rolling back claimed files on persistence failure.
    pub async fn send_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        mut input: TurnInput,
    ) -> Result<(), RuntimeError> {
        if input.prompt.trim().is_empty()
            && input.attachments.is_empty()
            && input.references.is_empty()
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::EmptyMessage,
            ));
        }
        // Fetch the thread record and pre-validate idempotency/quota in a brief lock scope, then drop
        // the runtime mutex before calling `instance_resolver.resolve_for_turn` (which may read secret files).
        let Some(record) = ({
            let mut state = self.inner.state.lock().await;
            state.validate_send_turn_state(thread_id, turn_id, &input.prompt)?
        }) else {
            return Ok(());
        };
        let runtime_launch = self.inner.instance_resolver.resolve_for_turn(&record)?;
        let provider = self.provider(&runtime_launch.spec.provider)?;
        // Register in-flight turn startup with the synchronous worktree removal gate BEFORE checking disk/state.
        let _removal_guard = if provider.workspace_binding(&runtime_launch.spec)
            == WorkspaceBinding::Local
            && let Some(wt_path) = record.worktree_path.as_deref()
        {
            Some(self.worktree_removal_gate().enter_operation(wt_path)?)
        } else {
            None
        };

        let mut state = self.inner.state.lock().await;
        let Some(fresh_record) =
            state.validate_send_turn_state(thread_id, turn_id, &input.prompt)?
        else {
            return Ok(());
        };
        if fresh_record.instance_id != record.instance_id
            || fresh_record.worktree_path != record.worktree_path
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::CommandConflict,
            ));
        }
        let record = fresh_record;
        let queue_behind_compaction = state.compactions.is_dedicated_compaction_active(thread_id)
            && !state.write_leases.has_queued_turn(thread_id);
        if state.has_active_or_queued_turn(thread_id) && !queue_behind_compaction {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnInProgress,
            ));
        }
        validate_turn_execution_inputs(provider.as_ref(), &runtime_launch, &record, &input)?;

        let effective_caps =
            self.effective_thread_capabilities(&state, thread_id, &runtime_launch, &*provider);
        let claimed_batch =
            state
                .attachments
                .claim_for_turn(thread_id, &input.attachments, effective_caps)?;
        input.attachments = claimed_batch.attachments.clone();

        if queue_behind_compaction {
            if let Err(error) =
                state.enqueue_post_compaction_turn(thread_id, turn_id, &record, input)
            {
                state.attachments.rollback_claimed(&claimed_batch);
                return Err(error);
            }
            state.attachments.commit_claimed(&claimed_batch);
            return Ok(());
        }

        let initial_status =
            match persist_turn_with_lease_rollback(&mut state, thread_id, turn_id, &record, &input)
            {
                Ok(status) => status,
                Err(error) => {
                    // Roll back claimed attachment copies if SQLite turn insert failed.
                    state.attachments.rollback_claimed(&claimed_batch);
                    return Err(error);
                }
            };
        state.attachments.commit_claimed(&claimed_batch);
        drop(state);

        if initial_status == TurnStatus::Queued {
            return Ok(());
        }

        self.run_started_turn_dispatch(StartedTurnDispatch {
            thread_id,
            turn_id,
            record,
            runtime_launch,
            provider,
            input,
        })
        .await
    }

    /// Requests cancellation of an active or queued turn.
    /// Queued turns dequeue and settle immediately as `Interrupted` without waiting on a provider.
    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.remove_queued_post_compaction_turn(thread_id, turn_id)? {
            return Ok(());
        }
        if let Some((_, queue_updates)) = state.write_leases.remove_queued(thread_id, Some(turn_id))
        {
            let now_ms = now_epoch_millis();
            state.set_status(
                thread_id,
                turn_id,
                TurnStatus::Interrupted,
                None,
                None,
                None,
                Some(now_ms),
            )?;
            state.publish_queue_updates(queue_updates);
            state.advance_compaction_or_post_queue(thread_id);
            return Ok(());
        }
        let connection = match state.connections.get(&thread_id) {
            Some(connection) if connection.turn.is_some_and(|turn| turn.id == turn_id) => {
                connection
            }
            _ => {
                // Handle a promoted write-lease turn interrupted while its settings are resolving off-lock.
                if state.live_turns.get(&thread_id).is_some_and(|live| {
                    live.turn_id() == turn_id && live.status() == TurnStatus::Starting
                }) {
                    state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None)?;
                    return Ok(());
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
            return Ok(());
        }
        let generation = connection.generation;
        let commands = connection.commands.clone();
        state.flush_pending_deltas(thread_id)?;
        state.set_status(
            thread_id,
            turn_id,
            TurnStatus::Stopping,
            None,
            None,
            None,
            None,
        )?;
        state.close_requests(thread_id)?;
        let is_compaction_turn = state
            .compactions
            .active
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id);
        if commands
            .try_send(ProviderCommand::Interrupt { turn_id })
            .is_err()
        {
            state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None)?;
        } else if is_compaction_turn {
            tokio::spawn(stop_watchdog_after(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
                self.inner.options.compaction.interrupt_watchdog,
            ));
        } else {
            tokio::spawn(stop_watchdog(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
            ));
        }
        Ok(())
    }

    /// Delivers a validated reply to an open interaction request and closes it.
    pub async fn respond(
        &self,
        thread_id: Uuid,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        if state
            .store
            .with_reader_sync(|store| store.thread(thread_id))?
            .archived_at
            .is_some()
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        let connection = state.connections.get(&thread_id).ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::RequestClosed,
        ))?;
        let request = connection
            .requests
            .iter()
            .find(|request| request.id == request_id)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::RequestClosed,
            ))?;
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
        state.close_request(thread_id, request_id)
    }

    /// Cancels one active native subagent on `thread_id` without interrupting the parent turn.
    pub async fn cancel_subagent(
        &self,
        thread_id: Uuid,
        native_subagent_id: &str,
    ) -> Result<(), RuntimeError> {
        let target_id = native_subagent_id.trim();
        let (commands, target_id) = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            if state
                .store
                .with_reader_sync(|store| store.thread(thread_id))?
                .archived_at
                .is_some()
            {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
                ));
            }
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
