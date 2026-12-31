//! Public compaction command entry points (`compact_thread`, `cancel_thread_compaction`),
//! off-lock precondition validation, and compaction turn persistence helpers.

use std::sync::Arc;

use pamu_provider_api::{CompactionTrigger, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    host_contracts::ThreadActivityStatus,
    model::{Thread, ThreadChange, Turn, TurnItem},
    runtime::{
        AgentRuntime, commands::pre_dispatch::enter_local_worktree_guard, state::State,
        work_status::ThreadSlotGuard,
    },
    session_ops::{CompactThreadRequest, CompactThreadResult, CompactionStatus, TurnKind},
    storage::TurnFlushBatch,
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use tokio_util::sync::CancellationToken;

use super::{CompactionDispatchContext, PendingCompactionOp, QueuedCompaction};

/// Builds the initial structured `TurnItem::Compaction` divider item for a compaction turn.
fn build_compaction_item(
    turn_id: Uuid,
    trigger: CompactionTrigger,
    status: CompactionStatus,
    tokens_before: Option<u32>,
    custom_instructions: Option<String>,
    now_ms: i64,
) -> TurnItem {
    TurnItem::Compaction {
        id: format!("compaction-{turn_id}-0"),
        trigger,
        status,
        summary: None,
        tokens_before,
        tokens_after: None,
        custom_instructions,
        error: None,
        created_at: now_ms,
        completed_at: None,
    }
}

/// Normalizes optional compaction instructions according to provider capability support.
fn normalize_custom_instructions(
    raw: Option<String>,
    supports_custom_instructions: bool,
) -> Option<String> {
    if !supports_custom_instructions {
        return None;
    }
    raw.map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// Inputs for staging and broadcasting a newly created compaction turn.
struct CompactionTurnStaging<'a> {
    thread_id: Uuid,
    turn_id: Uuid,
    next_ordinal: u32,
    record: &'a Thread,
    status: TurnStatus,
    item: TurnItem,
    now_ms: i64,
}

/// Builds a `TurnKind::Compaction` row with its initial `TurnItem::Compaction`.
fn build_compaction_turn(staging: &CompactionTurnStaging<'_>) -> Turn {
    Turn {
        id: staging.turn_id,
        kind: TurnKind::Compaction,
        ordinal: staging.next_ordinal,
        instance_id: Some(staging.record.instance_id.clone()),
        provider: Some(staging.record.provider.provider.clone()),
        model_id: staging.record.model_id.clone(),
        prompt: String::new(),
        response: String::new(),
        status: staging.status,
        permission_mode: staging.record.permission_mode,
        attachments: Vec::new(),
        references: Vec::new(),
        skills: Vec::new(),
        error: None,
        items: vec![staging.item.clone()],
        failure: None,
        checkpoint: None,
        started_at: staging.now_ms,
        completed_at: None,
    }
}

/// Publishes an already-persisted compaction turn, syncs its authoritative status/item + `seq`
/// onto the FIFO writer lane, broadcasts `TurnAdded`, and emits `Running` thread activity.
fn publish_persisted_compaction_turn(
    state: &mut State,
    staging: CompactionTurnStaging<'_>,
) -> Turn {
    let turn = build_compaction_turn(&staging);
    let CompactionTurnStaging {
        thread_id,
        turn_id,
        record,
        status,
        item,
        now_ms,
        ..
    } = staging;
    let next_seq = state.current_seq(thread_id) + 1;
    let persisted_items = vec![(0_i64, item)];
    state.enqueue_store_write(move |store| {
        let checkpoint = TurnFlushBatch {
            turn_id,
            status,
            error: None,
            failure: None,
            completed_at: None,
            items: &persisted_items,
            plan: None,
        };
        store.persist_turn_checkpoint(thread_id, &checkpoint, next_seq, now_ms)
    });
    state.publish_metadata_update(
        thread_id,
        next_seq,
        ThreadChange::TurnAdded { turn: turn.clone() },
    );
    state.emit_thread_activity(
        thread_id,
        crate::runtime::activity::WorkspaceHint::Known(record.workspace_id),
        Some(turn_id),
        ThreadActivityStatus::Running,
        None,
    );
    turn
}

/// Queues an already-persisted compaction behind an active turn under `State` lock.
fn enqueue_compaction_turn(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    fresh: &CompactStoreSnapshot,
    trigger: CompactionTrigger,
    custom_instructions: Option<String>,
    now_ms: i64,
) -> CompactThreadResult {
    let tokens_before = fresh
        .record
        .context_usage
        .and_then(|u| u32::try_from(u.used_tokens).ok());
    let item = build_compaction_item(
        turn_id,
        trigger,
        CompactionStatus::Queued,
        tokens_before,
        custom_instructions.clone(),
        now_ms,
    );
    let item_id = item.id().to_string();
    publish_persisted_compaction_turn(
        state,
        CompactionTurnStaging {
            thread_id,
            turn_id,
            next_ordinal: fresh.next_ordinal,
            record: &fresh.record,
            status: TurnStatus::Starting,
            item,
            now_ms,
        },
    );
    state.compactions.queued.insert(
        thread_id,
        QueuedCompaction {
            turn_id,
            trigger,
            custom_instructions,
            item_id,
            created_at: now_ms,
            tokens_before,
        },
    );
    CompactThreadResult {
        thread_id,
        turn_id: Some(turn_id),
        status: CompactionStatus::Queued,
        queued: true,
    }
}

/// Starts an already-persisted compaction immediately on an idle thread under `State` lock.
fn start_compaction_turn_now(
    state: &mut State,
    turn_id: Uuid,
    next_ordinal: u32,
    ctx: CompactionDispatchContext,
    notices: Vec<pamu_provider_api::ProviderNotice>,
    now_ms: i64,
) -> CompactThreadResult {
    let thread_id = ctx.thread_id;
    let tokens_before = ctx
        .record
        .context_usage
        .and_then(|u| u32::try_from(u.used_tokens).ok());
    let item = build_compaction_item(
        turn_id,
        ctx.trigger,
        CompactionStatus::Running,
        tokens_before,
        ctx.custom_instructions.clone(),
        now_ms,
    );
    let turn = publish_persisted_compaction_turn(
        state,
        CompactionTurnStaging {
            thread_id,
            turn_id,
            next_ordinal,
            record: &ctx.record,
            status: TurnStatus::Starting,
            item,
            now_ms,
        },
    );
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&turn));
    let dispatched = state.dispatch_compaction_to_provider(turn_id, ctx);
    for notice in notices {
        state.receive_provider_notice(thread_id, Some(turn_id), notice);
    }
    CompactThreadResult {
        thread_id,
        turn_id: Some(turn_id),
        status: if dispatched {
            CompactionStatus::Running
        } else {
            CompactionStatus::Failed
        },
        queued: false,
    }
}

/// Validates thread mutability and absence of active or queued compactions under `State` lock.
fn validate_compact_gates_excluding_starting(
    state: &State,
    thread_id: Uuid,
) -> Result<(), RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    if state.reconfiguring_threads.contains(&thread_id) {
        return Err(RuntimeError::Core(RuntimeCoreError::TurnInProgress));
    }
    if state.compactions.is_any_active(thread_id) {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::CompactionInProgress,
        ));
    }
    if state.compactions.has_queued(thread_id) {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::CompactionAlreadyQueued,
        ));
    }
    Ok(())
}

/// Validates thread mutability and absence of active, starting, promoting, or queued compactions.
fn validate_compact_state_gates(state: &State, thread_id: Uuid) -> Result<(), RuntimeError> {
    validate_compact_gates_excluding_starting(state, thread_id)?;
    if state.compactions.is_starting(thread_id) || state.compactions.is_promoting(thread_id) {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::CompactionInProgress,
        ));
    }
    Ok(())
}

/// Validates empty-thread and pending-handoff preconditions against current busy-turn status.
fn validate_compact_thread_eligibility(
    state: &State,
    thread_id: Uuid,
    fresh: &CompactStoreSnapshot,
    has_busy_turn: bool,
) -> Result<(), RuntimeError> {
    if !has_busy_turn && fresh.completed_turns == 0 {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::CompactionEmptyThread,
        ));
    }
    if state.has_pending_handoff(thread_id, fresh.pending_handoff_id)
        && fresh.record.native_session_id.is_none()
    {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::CompactionEmptyThread,
        ));
    }
    Ok(())
}

/// Snapshot loaded off-lock before starting or queuing a context compaction turn.
struct CompactStoreSnapshot {
    record: Thread,
    completed_turns: u64,
    next_ordinal: u32,
    db_seq: i64,
    pending_handoff_id: Option<Uuid>,
}

/// Parameter bundle passed to `finalize_compaction_turn` after off-lock persistence completes.
struct CompactionFinalization {
    thread_id: Uuid,
    turn_id: Uuid,
    now_ms: i64,
    trigger: CompactionTrigger,
    custom_instructions: Option<String>,
    fresh: CompactStoreSnapshot,
    runtime_launch: pamu_provider_api::ResolvedProviderLaunch,
    provider: Arc<dyn pamu_provider_api::ProviderAdapter>,
    workspace_trust: pamu_provider_api::SessionMcpPolicy,
    repo_root_key: String,
    notices: Vec<pamu_provider_api::ProviderNotice>,
}

/// Builds the standardized cancelled outcome when compaction is aborted before dispatch.
fn cancelled_compaction_result(thread_id: Uuid) -> CompactThreadResult {
    CompactThreadResult {
        thread_id,
        turn_id: None,
        status: CompactionStatus::Cancelled,
        queued: false,
    }
}

impl AgentRuntime {
    /// Loads thread metadata, completed turn count, next ordinal, sequence, and pending handoff off-lock.
    async fn load_compact_snapshot(
        &self,
        thread_id: Uuid,
    ) -> Result<CompactStoreSnapshot, RuntimeError> {
        self.inner
            .store
            .read(move |store| {
                let record = store.thread(thread_id)?;
                if record.archived_at.is_some() {
                    return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
                }
                let completed_turns = store.count_completed_conversation_turns(thread_id)?;
                let next_ordinal = store.next_turn_ordinal(thread_id)?;
                let db_seq = store.thread_seq(thread_id)?;
                let pending_handoff_id = store
                    .load_latest_pending_context_handoff(thread_id)?
                    .map(|row| row.id);
                Ok(CompactStoreSnapshot {
                    record,
                    completed_turns,
                    next_ordinal,
                    db_seq,
                    pending_handoff_id,
                })
            })
            .await
    }

    /// Validates compaction preconditions under `State` lock and persists the compaction turn + item
    /// off-lock before any in-memory compaction queue or broadcast state is mutated.
    async fn persist_compaction_turn_off_lock(
        &self,
        request: &CompactThreadRequest,
        fresh: &CompactStoreSnapshot,
        runtime_launch: &pamu_provider_api::ResolvedProviderLaunch,
        provider: &dyn pamu_provider_api::ProviderAdapter,
        starting_guard: &mut ThreadSlotGuard,
    ) -> Result<(Uuid, i64, Option<String>), RuntimeError> {
        let thread_id = request.thread_id;
        let (turn_id, now_ms, custom_instructions, write) = {
            let mut state = self.inner.state.lock().await;
            validate_compact_gates_excluding_starting(&state, thread_id)?;
            state.seed_thread_seq(thread_id, fresh.db_seq);
            state.cache_thread_meta(&fresh.record);

            let effective_caps =
                self.effective_thread_capabilities(&state, thread_id, runtime_launch, provider);
            if !effective_caps.compact {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::CompactionUnsupported,
                ));
            }
            let has_busy_turn = state
                .thread_work_status(thread_id)
                .has_busy_turn_excluding_compaction_starting();
            validate_compact_thread_eligibility(&state, thread_id, fresh, has_busy_turn)?;
            let custom_instructions = normalize_custom_instructions(
                request.custom_instructions.clone(),
                effective_caps.compact_custom_instructions,
            );
            let turn_id = Uuid::new_v4();
            let now_ms = now_epoch_millis();
            let tokens_before = fresh
                .record
                .context_usage
                .and_then(|u| u32::try_from(u.used_tokens).ok());
            let (initial_status, initial_compaction_status) = if has_busy_turn {
                (TurnStatus::Starting, CompactionStatus::Queued)
            } else {
                (TurnStatus::Starting, CompactionStatus::Running)
            };
            let initial_item = build_compaction_item(
                turn_id,
                request.trigger,
                initial_compaction_status,
                tokens_before,
                custom_instructions.clone(),
                now_ms,
            );
            let turn_for_db = build_compaction_turn(&CompactionTurnStaging {
                thread_id,
                turn_id,
                next_ordinal: fresh.next_ordinal,
                record: &fresh.record,
                status: initial_status,
                item: initial_item.clone(),
                now_ms,
            });
            let persisted_items = vec![(0_i64, initial_item)];
            let write = self.inner.store.enqueue_write(move |store| {
                store.insert_turn(thread_id, &turn_for_db, 0, now_ms)?;
                let checkpoint = TurnFlushBatch {
                    turn_id,
                    status: initial_status,
                    error: None,
                    failure: None,
                    completed_at: None,
                    items: &persisted_items,
                    plan: None,
                };
                store.persist_turn_checkpoint(thread_id, &checkpoint, 0, now_ms)
            });
            starting_guard.mark_turn_persisted(turn_id);
            (turn_id, now_ms, custom_instructions, write)
        };
        if let Err(error) = write.await {
            starting_guard.clear_turn_persisted();
            return Err(error);
        }
        Ok((turn_id, now_ms, custom_instructions))
    }

    /// Clears starting-slot bookkeeping and deletes an unstarted persisted compaction row.
    async fn cleanup_aborted_compaction_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        starting_guard: &mut ThreadSlotGuard,
    ) {
        starting_guard.clear_turn_persisted();
        starting_guard.disarm();
        let _ = self
            .inner
            .store
            .write(move |store| store.delete_unstarted_turn(thread_id, turn_id))
            .await;
    }

    /// Re-checks gates after off-lock persistence, rolling back the unstarted row on conflict
    /// or publishing into live state and detaching redundant seq/item sync writes.
    async fn finalize_compaction_turn(
        &self,
        input: CompactionFinalization,
        starting_guard: &mut ThreadSlotGuard,
    ) -> Result<CompactThreadResult, RuntimeError> {
        let CompactionFinalization {
            thread_id,
            turn_id,
            now_ms,
            trigger,
            custom_instructions,
            fresh,
            runtime_launch,
            provider,
            workspace_trust,
            repo_root_key,
            notices,
        } = input;
        let mut state = self.inner.state.lock().await;
        let cancelled = state
            .compactions
            .starting
            .get(&thread_id)
            .is_some_and(|op| op.cancel.is_cancelled());
        state.compactions.starting.remove(&thread_id);
        if cancelled {
            state.broadcast_compaction_starting_if_changed(thread_id, true);
            state.advance_thread_queues(thread_id, None);
            drop(state);
            self.cleanup_aborted_compaction_turn(thread_id, turn_id, starting_guard)
                .await;
            return Ok(cancelled_compaction_result(thread_id));
        }
        state.broadcast_compaction_starting_if_changed(thread_id, true);
        let gate_result =
            validate_compact_gates_excluding_starting(&state, thread_id).and_then(|()| {
                let has_busy_turn = state
                    .thread_work_status(thread_id)
                    .has_busy_turn_excluding_compaction_starting();
                validate_compact_thread_eligibility(&state, thread_id, &fresh, has_busy_turn)
                    .map(|()| has_busy_turn)
            });
        let has_busy_turn = match gate_result {
            Ok(busy) => busy,
            Err(error) => {
                state.advance_thread_queues(thread_id, None);
                drop(state);
                self.cleanup_aborted_compaction_turn(thread_id, turn_id, starting_guard)
                    .await;
                return Err(error);
            }
        };
        starting_guard.clear_turn_persisted();
        starting_guard.disarm();
        let result = if has_busy_turn {
            enqueue_compaction_turn(
                &mut state,
                thread_id,
                turn_id,
                &fresh,
                trigger,
                custom_instructions,
                now_ms,
            )
        } else {
            start_compaction_turn_now(
                &mut state,
                turn_id,
                fresh.next_ordinal,
                CompactionDispatchContext {
                    thread_id,
                    record: fresh.record,
                    runtime_launch,
                    provider,
                    workspace_trust,
                    repo_root_key,
                    trigger,
                    custom_instructions,
                    timeout: self.inner.options.compaction.timeout,
                },
                notices,
                now_ms,
            )
        };
        let persist = state.take_persist_batch();
        drop(state);
        if persist.has_committed_turns() {
            // Immediate dispatch failure staged terminal commit overlays that must be awaited to clear.
            let _ = persist.finish(&self.inner).await;
        } else {
            // The compaction turn and initial item are already durably committed off-lock, so detach
            // trailing seq/status sync writes instead of returning Err after live dispatch.
            persist.detach_with_logging(&self.inner);
        }
        Ok(result)
    }

    /// Triggers manual or queued context compaction on an existing thread without blocking `State`.
    pub async fn compact_thread(
        &self,
        request: CompactThreadRequest,
    ) -> Result<CompactThreadResult, RuntimeError> {
        let thread_id = request.thread_id;
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let cancel = CancellationToken::new();
        {
            let mut state = self.inner.state.lock().await;
            validate_compact_state_gates(&state, thread_id)?;
            let was_starting = state.compactions.is_starting(thread_id)
                || state.compactions.is_promoting(thread_id);
            state.compactions.starting.insert(
                thread_id,
                PendingCompactionOp {
                    cancel: cancel.clone(),
                },
            );
            state.broadcast_compaction_starting_if_changed(thread_id, was_starting);
        }
        let mut starting_guard =
            ThreadSlotGuard::starting_compaction(Arc::downgrade(&self.inner), thread_id);
        let initial = self.load_compact_snapshot(thread_id).await?;
        if cancel.is_cancelled() {
            return Ok(cancelled_compaction_result(thread_id));
        }
        let record = initial.record;
        let runtime_launch = self.inner.instance_resolver.resolve_for_turn(&record)?;
        let provider = self.provider(&runtime_launch.spec.provider)?;
        let _removal_guard = enter_local_worktree_guard(&self.inner, &record, &runtime_launch)?;
        let mut prepared_mcps = self.prepare_session_mcp_servers(&record).await;
        if cancel.is_cancelled() {
            return Ok(cancelled_compaction_result(thread_id));
        }
        let servers = std::mem::take(&mut prepared_mcps.servers);
        let fingerprint = std::mem::take(&mut prepared_mcps.fingerprint);
        let enabled_user_names = std::mem::take(&mut prepared_mcps.enabled_user_names);
        let workspace_trust = self
            .inner
            .extensions
            .resolve_session_mcp_policy(
                record.workspace_id,
                record.execution_root().to_path_buf(),
                servers,
                fingerprint,
                enabled_user_names,
            )
            .await;
        if cancel.is_cancelled() {
            return Ok(cancelled_compaction_result(thread_id));
        }
        let fresh = self.load_compact_snapshot(thread_id).await?;
        if cancel.is_cancelled() {
            return Ok(cancelled_compaction_result(thread_id));
        }
        let workspace_for_key = fresh.record.execution_root().to_path_buf();
        let repo_root_key =
            crate::runtime::connection::resolve_repo_root_key_off_lock(workspace_for_key).await;
        if fresh.record.instance_id != record.instance_id
            || fresh.record.worktree_path != record.worktree_path
        {
            return Err(RuntimeError::Core(RuntimeCoreError::CommandConflict));
        }

        let (turn_id, now_ms, custom_instructions) = self
            .persist_compaction_turn_off_lock(
                &request,
                &fresh,
                &runtime_launch,
                &*provider,
                &mut starting_guard,
            )
            .await?;

        self.finalize_compaction_turn(
            CompactionFinalization {
                thread_id,
                turn_id,
                now_ms,
                trigger: request.trigger,
                custom_instructions,
                fresh,
                runtime_launch,
                provider,
                workspace_trust,
                repo_root_key,
                notices: prepared_mcps.notices,
            },
            &mut starting_guard,
        )
        .await
    }

    /// Cancels a starting, promoting, queued, or active context compaction on `thread_id`.
    pub async fn cancel_thread_compaction(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let (active_turn_id, persist) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            if let Some(op) = state.compactions.starting.get(&thread_id) {
                op.cancel.cancel();
                return Ok(());
            }
            if let Some(op) = state.compactions.promoting.get(&thread_id) {
                op.cancel.cancel();
                return Ok(());
            }
            if let Some(queued) = state.compactions.queued.remove(&thread_id) {
                state.settle_queued_compaction_cancelled(thread_id, queued, None);
                (None, Some(state.take_persist_batch()))
            } else {
                let active = state
                    .compactions
                    .active
                    .get(&thread_id)
                    .map(|entry| entry.turn_id);
                (active, None)
            }
        };
        if let Some(persist) = persist {
            return persist.finish(&self.inner).await;
        }
        let Some(turn_id) = active_turn_id else {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        };
        self.interrupt(thread_id, turn_id).await
    }
}
