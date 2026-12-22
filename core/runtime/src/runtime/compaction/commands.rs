//! Public compaction command entry points (`compact_thread`, `cancel_thread_compaction`),
//! off-lock precondition validation, and compaction turn persistence helpers.

use pamu_provider_api::{CompactionTrigger, TurnStatus};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    host_contracts::ThreadActivityStatus,
    model::{Thread, ThreadChange, Turn, TurnItem},
    runtime::{AgentRuntime, state::State},
    session_ops::{CompactThreadRequest, CompactThreadResult, CompactionStatus, TurnKind},
    storage::TurnCheckpoint,
    support::now_epoch_millis,
    turn::live::LiveTurnState,
};

use super::{CompactionDispatchContext, QueuedCompaction};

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

/// Enqueues atomic SQLite insertion of a compaction turn plus its initial `TurnItem::Compaction`
/// onto the FIFO writer lane, publishes `TurnAdded`, and emits `Running` thread activity.
fn stage_compaction_turn(state: &mut State, staging: CompactionTurnStaging<'_>) -> Turn {
    let CompactionTurnStaging {
        thread_id,
        turn_id,
        next_ordinal,
        record,
        status,
        item,
        now_ms,
    } = staging;
    let turn = Turn {
        id: turn_id,
        kind: TurnKind::Compaction,
        ordinal: next_ordinal,
        instance_id: Some(record.instance_id.clone()),
        provider: Some(record.provider.provider.clone()),
        model_id: record.model_id.clone(),
        prompt: String::new(),
        response: String::new(),
        status,
        permission_mode: record.permission_mode,
        attachments: Vec::new(),
        references: Vec::new(),
        queue: None,
        error: None,
        items: vec![item.clone()],
        failure: None,
        checkpoint: None,
        started_at: now_ms,
        completed_at: None,
    };
    let next_seq = state.current_seq(thread_id) + 1;
    let turn_for_db = turn.clone();
    let persisted_items = vec![(0_i64, item)];
    state.enqueue_store_write(move |store| {
        store.insert_turn(thread_id, &turn_for_db, next_seq, now_ms)?;
        let checkpoint = TurnCheckpoint {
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

/// Queues a compaction behind an active turn under `State` lock and returns the API response.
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
    stage_compaction_turn(
        state,
        CompactionTurnStaging {
            thread_id,
            turn_id,
            next_ordinal: fresh.next_ordinal,
            record: &fresh.record,
            status: TurnStatus::Queued,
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

/// Starts a compaction immediately on an idle thread under `State` lock and returns the API response.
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
    let turn = stage_compaction_turn(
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
    state.dispatch_compaction_to_provider(turn_id, ctx);
    for notice in notices {
        state.receive_provider_notice(thread_id, Some(turn_id), notice);
    }
    CompactThreadResult {
        thread_id,
        turn_id: Some(turn_id),
        status: CompactionStatus::Running,
        queued: false,
    }
}

/// Validates thread mutability and absence of active/queued compactions under `State` lock.
fn validate_compact_state_gates(state: &State, thread_id: Uuid) -> Result<(), RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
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

/// Snapshot loaded off-lock before starting or queuing a context compaction turn.
struct CompactStoreSnapshot {
    record: Thread,
    completed_turns: u64,
    next_ordinal: u32,
    db_seq: i64,
    pending_handoff_id: Option<Uuid>,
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

    /// Triggers manual or queued context compaction on an existing thread without blocking `State`.
    pub async fn compact_thread(
        &self,
        request: CompactThreadRequest,
    ) -> Result<CompactThreadResult, RuntimeError> {
        let thread_id = request.thread_id;
        {
            let state = self.inner.state.lock().await;
            validate_compact_state_gates(&state, thread_id)?;
        }
        let initial = self.load_compact_snapshot(thread_id).await?;
        let record = initial.record;
        let runtime_launch = self.inner.instance_resolver.resolve_for_turn(&record)?;
        let provider = self.provider(&runtime_launch.spec.provider)?;
        let mut prepared_mcps = self.prepare_session_mcp_servers(&record).await;
        let servers = std::mem::take(&mut prepared_mcps.servers);
        let fingerprint = std::mem::take(&mut prepared_mcps.fingerprint);
        let workspace_trust = self
            .inner
            .extensions
            .resolve_workspace_trust_policy_with_mcps(
                record.workspace_id,
                record.execution_root().to_path_buf(),
                servers,
                fingerprint,
            )
            .await;
        let fresh = self.load_compact_snapshot(thread_id).await?;
        if fresh.record.instance_id != record.instance_id
            || fresh.record.worktree_path != record.worktree_path
        {
            return Err(RuntimeError::Core(RuntimeCoreError::CommandConflict));
        }

        let (result, persist) = {
            let mut state = self.inner.state.lock().await;
            validate_compact_state_gates(&state, thread_id)?;
            state.seed_thread_seq(thread_id, fresh.db_seq);
            state.cache_thread_meta(&fresh.record);

            let effective_caps =
                self.effective_thread_capabilities(&state, thread_id, &runtime_launch, &*provider);
            if !effective_caps.compact {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::CompactionUnsupported,
                ));
            }
            let has_busy_turn = state.has_active_or_queued_turn(thread_id);
            if !has_busy_turn && fresh.completed_turns == 0 {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::CompactionEmptyThread,
                ));
            }
            if state.has_pending_handoff(thread_id, fresh.pending_handoff_id)
                && fresh.record.native_session.is_none()
            {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::CompactionEmptyThread,
                ));
            }
            let custom_instructions = normalize_custom_instructions(
                request.custom_instructions,
                effective_caps.compact_custom_instructions,
            );
            let turn_id = Uuid::new_v4();
            let now_ms = now_epoch_millis();

            let result = if has_busy_turn {
                enqueue_compaction_turn(
                    &mut state,
                    thread_id,
                    turn_id,
                    &fresh,
                    request.trigger,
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
                        trigger: request.trigger,
                        custom_instructions,
                        timeout: self.inner.options.compaction.timeout,
                    },
                    prepared_mcps.notices,
                    now_ms,
                )
            };
            (result, state.take_persist_batch())
        };
        persist.finish(&self.inner).await?;
        Ok(result)
    }

    /// Cancels an active or queued context compaction on `thread_id`.
    pub async fn cancel_thread_compaction(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let (active_turn_id, persist) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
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
