//! Public compaction command entry points (`compact_thread_impl`, `cancel_thread_compaction_impl`),
//! precondition validation, and compaction turn persistence helpers.

use pamu_provider_api::CompactionTrigger;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, ThreadChange, Turn, TurnItem, TurnStatus},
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

/// Creates, broadcasts, and persists a new compaction turn plus its initial `TurnItem::Compaction`.
fn insert_compaction_turn(
    state: &mut State,
    thread_id: Uuid,
    turn_id: Uuid,
    record: &Thread,
    status: TurnStatus,
    item: TurnItem,
    now_ms: i64,
) -> Result<Turn, RuntimeError> {
    let next_ordinal = state
        .store
        .with_reader_sync(|store| store.next_turn_ordinal(thread_id))?;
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
    let next_seq = state.current_seq(thread_id)? + 1;
    state
        .store
        .with_writer_sync(|store| store.insert_turn(thread_id, &turn, next_seq, now_ms))?;
    let persisted_items = vec![(0_i64, item)];
    let checkpoint = TurnCheckpoint {
        turn_id,
        response: "",
        status,
        error: None,
        failure: None,
        completed_at: None,
        items: &persisted_items,
        plan: None,
    };
    state.store.with_writer_sync(|store| {
        store.persist_turn_checkpoint(thread_id, &checkpoint, next_seq, now_ms)
    })?;
    state.publish_metadata_update(
        thread_id,
        next_seq,
        ThreadChange::TurnAdded { turn: turn.clone() },
    );
    state.emit_thread_activity(
        thread_id,
        crate::runtime::activity::WorkspaceHint::Known(record.workspace_id),
        Some(turn_id),
        crate::ThreadActivityStatus::Running,
        None,
    );
    Ok(turn)
}

/// Validates thread mutability, archive flag, quota, and absence of concurrent/queued compactions.
fn validate_compact_preconditions(
    state: &mut State,
    thread_id: Uuid,
) -> Result<Thread, RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    let record = state
        .store
        .with_reader_sync(|store| store.thread(thread_id))?;
    if record.archived_at.is_some() {
        return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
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
    Ok(record)
}

/// Enqueues a single compaction turn behind a busy turn on `thread_id`.
fn enqueue_compaction_turn(
    state: &mut State,
    thread_id: Uuid,
    record: &Thread,
    trigger: CompactionTrigger,
    custom_instructions: Option<String>,
    tokens_before: Option<u32>,
) -> Result<CompactThreadResult, RuntimeError> {
    let turn_id = Uuid::new_v4();
    let now_ms = now_epoch_millis();
    let item = build_compaction_item(
        turn_id,
        trigger,
        CompactionStatus::Queued,
        tokens_before,
        custom_instructions.clone(),
        now_ms,
    );
    let item_id = item.id().to_string();
    insert_compaction_turn(
        state,
        thread_id,
        turn_id,
        record,
        TurnStatus::Queued,
        item,
        now_ms,
    )?;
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
    Ok(CompactThreadResult {
        thread_id,
        turn_id: Some(turn_id),
        status: CompactionStatus::Queued,
        queued: true,
    })
}

/// Starts and dispatches an immediate dedicated compaction turn on an idle thread.
fn start_immediate_compaction_turn(
    state: &mut State,
    dispatch: CompactionDispatchContext,
    tokens_before: Option<u32>,
) -> Result<CompactThreadResult, RuntimeError> {
    let thread_id = dispatch.thread_id;
    let turn_id = Uuid::new_v4();
    let now_ms = now_epoch_millis();
    let item = build_compaction_item(
        turn_id,
        dispatch.trigger,
        CompactionStatus::Running,
        tokens_before,
        dispatch.custom_instructions.clone(),
        now_ms,
    );
    let turn = insert_compaction_turn(
        state,
        thread_id,
        turn_id,
        &dispatch.record,
        TurnStatus::Starting,
        item,
        now_ms,
    )?;
    state
        .live_turns
        .insert(thread_id, LiveTurnState::new(&turn));
    state.dispatch_compaction_to_provider(turn_id, dispatch)?;
    Ok(CompactThreadResult {
        thread_id,
        turn_id: Some(turn_id),
        status: CompactionStatus::Running,
        queued: false,
    })
}

impl AgentRuntime {
    /// Triggers manual or queued context compaction on an existing thread.
    pub(in crate::runtime) async fn compact_thread_impl(
        &self,
        request: CompactThreadRequest,
    ) -> Result<CompactThreadResult, RuntimeError> {
        let thread_id = request.thread_id;
        let record = {
            let mut state = self.inner.state.lock().await;
            validate_compact_preconditions(&mut state, thread_id)?
        };
        let runtime_settings = self.inner.instance_resolver.resolve_for_turn(&record)?;
        let provider = self.provider(&runtime_settings.provider)?;
        let prepared_mcps = self.prepare_session_mcp_servers(&record).await;

        let mut state = self.inner.state.lock().await;
        let fresh_record = validate_compact_preconditions(&mut state, thread_id)?;
        if fresh_record.instance_id != record.instance_id
            || fresh_record.worktree_path != record.worktree_path
        {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::CommandConflict,
            ));
        }
        let record = fresh_record;
        let effective_caps =
            self.effective_thread_capabilities(&state, thread_id, &runtime_settings, &*provider);
        if !effective_caps.compact {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::CompactionUnsupported,
            ));
        }

        let has_busy_turn = state.has_active_or_queued_turn(thread_id);
        let completed_turns = state
            .store
            .with_reader_sync(|store| store.count_completed_conversation_turns(thread_id))?;
        if !has_busy_turn && completed_turns == 0 {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::CompactionEmptyThread,
            ));
        }
        // Interlock with pending provider switch handoffs (`deferInline`): refuse compacting a
        // brand-new unbound native session before its first turn delivers the handoff payload.
        if state.has_pending_handoff(thread_id) && record.native_session.is_none() {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::CompactionEmptyThread,
            ));
        }

        let custom_instructions = normalize_custom_instructions(
            request.custom_instructions,
            effective_caps.compact_custom_instructions,
        );
        let tokens_before = record
            .context_usage
            .and_then(|u| u32::try_from(u.used_tokens).ok());

        if has_busy_turn {
            return enqueue_compaction_turn(
                &mut state,
                thread_id,
                &record,
                request.trigger,
                custom_instructions,
                tokens_before,
            );
        }

        let result = start_immediate_compaction_turn(
            &mut state,
            CompactionDispatchContext {
                thread_id,
                record,
                runtime_settings,
                provider,
                external_mcp_servers: prepared_mcps.servers,
                external_mcp_fingerprint: prepared_mcps.fingerprint,
                trigger: request.trigger,
                custom_instructions,
                timeout: self.inner.compaction.timeout,
            },
            tokens_before,
        )?;
        for notice in prepared_mcps.notices {
            let _ = state.receive_provider_notice(thread_id, result.turn_id, notice);
        }
        Ok(result)
    }

    /// Cancels an active or queued context compaction on `thread_id`.
    pub(in crate::runtime) async fn cancel_thread_compaction_impl(
        &self,
        thread_id: Uuid,
    ) -> Result<(), RuntimeError> {
        let active_turn_id = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            if let Some(queued) = state.compactions.queued.remove(&thread_id) {
                state.settle_queued_compaction_cancelled(thread_id, queued, None)?;
                return Ok(());
            }
            state
                .compactions
                .active
                .get(&thread_id)
                .map(|entry| entry.turn_id)
        };
        let Some(turn_id) = active_turn_id else {
            return Err(RuntimeError::Core(RuntimeCoreError::TurnNotActive));
        };
        self.interrupt(thread_id, turn_id).await
    }
}
