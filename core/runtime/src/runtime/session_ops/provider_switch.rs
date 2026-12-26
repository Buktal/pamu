//! Same-thread provider switching and deterministic structural context handoff:
//! 4-state strategy preview (`same_identity_resume`, `delta_resume`, `fresh_start`, `full_summary`),
//! bounded parked session cursors, atomic commit tearing down the old connection, and one-shot
//! `TurnInput.handoff_context` delivery on the next substantive turn.

use std::sync::Arc;

use pamu_provider_api::{
    ProviderAdapter, ResolvedProviderInstance, ResolvedProviderLaunch, TurnInput, TurnStatus,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, ThreadChange, TurnItem},
    runtime::{
        AgentRuntime, catalog::build_catalog_cache_key, connection::teardown_provider_connection,
        state::State,
    },
    session_ops::{
        CommitProviderSwitchRequest, CommitProviderSwitchResult, ContextHandoffStatus,
        ContextHandoffStrategy, ProviderSwitchPreview, ProviderSwitchPreviewRequest,
        ThreadContextHandoffRecord,
    },
    storage::{ApplyProviderSwitchInput, NewContextHandoffInput},
    support::now_epoch_millis,
};

use super::handoff::{
    BuiltHandoffPayload, SwitchStrategySelection, SwitchStrategyTarget,
    build_deterministic_handoff, select_switch_strategy,
};

/// Pending cross-provider handoff staged by `commit_provider_switch` and consumed once by the
/// thread's next normal turn dispatch (never consumed by context compaction turns).
#[derive(Clone, Debug)]
pub(in crate::runtime) struct PendingHandoff {
    pub handoff_id: Uuid,
    pub from_instance_id: String,
    pub from_provider_id: String,
    pub to_instance_id: String,
    pub to_provider_id: String,
    pub strategy: ContextHandoffStrategy,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: String,
    pub created_at: i64,
}

impl PendingHandoff {
    /// Converts a persisted `ThreadContextHandoffRecord` into an in-memory `PendingHandoff`.
    pub(in crate::runtime) fn from_record(record: ThreadContextHandoffRecord) -> Self {
        Self {
            handoff_id: record.id,
            from_instance_id: record.from_instance_id,
            from_provider_id: record.from_provider_id,
            to_instance_id: record.to_instance_id,
            to_provider_id: record.to_provider_id,
            strategy: record.strategy,
            carried_turn_count: record.carried_turn_count,
            omitted_turn_count: record.omitted_turn_count,
            carried_text: record.carried_text,
            created_at: record.created_at,
        }
    }
}

/// Resolved routing strategy and deterministic handoff payload shared by preview and commit.
struct SwitchPlan {
    record: Thread,
    strategy: ContextHandoffStrategy,
    same_continuation_identity: bool,
    source_continuation_identity: Option<String>,
    target_continuation_identity: Option<String>,
    resumed_target_native_session_id: Option<String>,
    resumed_target_cursor_ordinal: u32,
    payload: BuiltHandoffPayload,
}

/// Returns whether a turn is a pure leading `/command [args]` control input that defers handoff delivery.
fn is_pure_leading_slash_command(input: &TurnInput) -> bool {
    if !input.attachments.is_empty() || !input.skills.is_empty() {
        return false;
    }
    let trimmed = input.prompt.trim();
    if !trimmed.starts_with('/') || trimmed.starts_with("//") || trimmed.contains('\n') {
        return false;
    }
    let token = trimmed
        .trim_start_matches('/')
        .split_whitespace()
        .next()
        .unwrap_or("");
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | ':'))
}

/// Resolves and validates an enabled target provider instance and its backing adapter.
fn resolve_target_instance(
    runtime: &AgentRuntime,
    target_instance_id: &str,
) -> Result<(ResolvedProviderInstance, Arc<dyn ProviderAdapter>), RuntimeError> {
    let resolved = runtime
        .inner
        .instance_resolver
        .resolve_instance(target_instance_id)
        .map_err(|_| RuntimeError::SessionOps(SessionOpsError::ProviderSwitchTargetUnavailable))?;
    if !resolved.enabled {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ProviderSwitchTargetUnavailable,
        ));
    }
    let adapter = runtime
        .inner
        .providers
        .get(resolved.runtime_launch.spec.provider.as_str())
        .cloned()
        .ok_or(RuntimeError::SessionOps(
            SessionOpsError::ProviderSwitchTargetUnavailable,
        ))?;
    Ok((resolved, adapter))
}

/// Resolves the source thread's continuation identity via its active instance or stored provider config.
fn resolve_source_continuation_identity(runtime: &AgentRuntime, record: &Thread) -> Option<String> {
    if let Ok(src_resolved) = runtime
        .inner
        .instance_resolver
        .resolve_instance(&record.instance_id)
        && let Some(src_adapter) = runtime
            .inner
            .providers
            .get(src_resolved.runtime_launch.spec.provider.as_str())
        && let Some(identity) = src_adapter.continuation_identity(&src_resolved.runtime_launch)
    {
        return Some(identity);
    }
    let fallback_launch = ResolvedProviderLaunch::from_spec(record.provider.clone());
    runtime
        .inner
        .providers
        .get(record.provider.provider.as_str())
        .and_then(|adapter| adapter.continuation_identity(&fallback_launch))
}

impl State {
    /// Returns whether `thread_id` currently has any active/queued turn, active/queued compaction,
    /// queued post-compaction turn, active subagent, or unresolved interactive request that blocks
    /// fork or provider-switch mutations.
    pub(in crate::runtime) fn has_blocking_thread_work(&self, thread_id: Uuid) -> bool {
        self.thread_work_status(thread_id).has_any_blocking_work()
    }
}

/// Validates thread mutability/idleness and computes the deterministic 4-state switch plan off-lock.
async fn compute_switch_plan(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    target_resolved: &ResolvedProviderInstance,
    target_adapter: &Arc<dyn ProviderAdapter>,
    target_model_id: Option<&str>,
    carry_context: bool,
) -> Result<SwitchPlan, RuntimeError> {
    {
        let state = runtime.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        if state.has_blocking_thread_work(thread_id) {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ProviderSwitchActiveTurnBlocked,
            ));
        }
    }
    let record = runtime
        .inner
        .store
        .read(move |store| store.thread(thread_id))
        .await?;
    if record.archived_at.is_some() {
        return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
    }

    let target_caps = target_adapter.description().capabilities;
    let cursors = runtime
        .inner
        .store
        .read(move |store| store.list_thread_session_cursors(thread_id))
        .await?;
    let active_cursor_identity = record.native_session_id.as_deref().and_then(|session| {
        cursors
            .iter()
            .find(|c| c.instance_id == record.instance_id && c.native_session_id == session)
            .map(|c| c.continuation_identity.clone())
    });
    let source_identity = match active_cursor_identity {
        Some(bound_identity) => bound_identity,
        None => resolve_source_continuation_identity(runtime, &record),
    };
    let target_identity = target_adapter.continuation_identity(&target_resolved.runtime_launch);
    let SwitchStrategySelection {
        strategy,
        can_same_identity_resume,
        should_carry,
        min_ordinal_exclusive,
        resumed_target_native_session_id,
        resumed_target_cursor_ordinal,
    } = select_switch_strategy(
        &record,
        &cursors,
        SwitchStrategyTarget {
            instance_id: &target_resolved.instance_id,
            provider_id: target_resolved.runtime_launch.spec.provider.as_str(),
            resume_supported: target_caps.resume,
            continuation_identity: target_identity.as_deref(),
        },
        source_identity.as_deref(),
        carry_context,
    );

    let payload = if should_carry {
        let export = runtime
            .inner
            .store
            .read(move |store| store.load_full_thread_for_export(thread_id))
            .await?;
        let catalog_key =
            build_catalog_cache_key(&target_resolved.runtime_launch, &record.workspace);
        let target_context_window = runtime
            .inner
            .catalog_cache
            .lock()
            .expect("lock poisoned")
            .lookup_model_context_window(&catalog_key, target_model_id)
            .and_then(|window| u32::try_from(window).ok());
        build_deterministic_handoff(&export.turns, min_ordinal_exclusive, target_context_window)
    } else {
        BuiltHandoffPayload {
            carried_turn_count: 0,
            omitted_turn_count: 0,
            carried_text: String::new(),
        }
    };

    Ok(SwitchPlan {
        record,
        strategy,
        same_continuation_identity: can_same_identity_resume,
        source_continuation_identity: source_identity,
        target_continuation_identity: target_identity,
        resumed_target_native_session_id,
        resumed_target_cursor_ordinal,
        payload,
    })
}

/// Normalizes an optional string field by trimming whitespace and dropping empty values.
fn normalize_optional_field(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// Bundled parameters for persisting a provider switch + handoff row off-lock.
struct ProviderSwitchPersistArgs<'a> {
    thread_id: Uuid,
    handoff_id: Uuid,
    target_resolved: &'a ResolvedProviderInstance,
    plan: &'a SwitchPlan,
    target_model_id: Option<String>,
    target_effort: Option<String>,
    now_ms: i64,
}

/// Persists a provider switch + handoff row in one off-lock SQLite write transaction.
async fn persist_provider_switch_tx(
    store: &crate::storage::StoreHandle,
    args: ProviderSwitchPersistArgs<'_>,
) -> Result<(Thread, ThreadContextHandoffRecord), RuntimeError> {
    let ProviderSwitchPersistArgs {
        thread_id,
        handoff_id,
        target_resolved,
        plan,
        target_model_id,
        target_effort,
        now_ms,
    } = args;
    let (handoff_status, handoff_completed_at) = (ContextHandoffStatus::Pending, None);
    let target_instance_id = target_resolved.instance_id.clone();
    let target_display_name = target_resolved.display_name.clone();
    let target_accent_color = target_resolved.accent_color;
    let target_settings = target_resolved.sanitized_spec.clone();
    let from_instance_id = plan.record.instance_id.clone();
    let from_provider_id = plan.record.provider.provider.clone();
    let from_model_id = plan.record.model_id.clone();
    let source_native_session_id = plan.record.native_session_id.clone();
    let source_continuation_identity = plan.source_continuation_identity.clone();
    let target_continuation_identity = plan.target_continuation_identity.clone();
    let resumed_target_native_session_id = plan.resumed_target_native_session_id.clone();
    let resumed_target_cursor_ordinal = plan.resumed_target_cursor_ordinal;
    let strategy = plan.strategy;
    let carried_turn_count = plan.payload.carried_turn_count;
    let omitted_turn_count = plan.payload.omitted_turn_count;
    let carried_text = plan.payload.carried_text.clone();

    store
        .write(move |store| {
            let switch_input = ApplyProviderSwitchInput {
                thread_id,
                source_instance_id: &from_instance_id,
                source_provider_id: &from_provider_id,
                source_continuation_identity: source_continuation_identity.as_deref(),
                source_native_session_id: source_native_session_id.as_deref(),
                target_instance_id: &target_instance_id,
                target_display_name: &target_display_name,
                target_accent_color,
                target_settings: &target_settings,
                target_continuation_identity: target_continuation_identity.as_deref(),
                target_model_id: target_model_id.as_deref(),
                target_reasoning_effort: target_effort.as_deref(),
                strategy,
                resumed_target_native_session_id: resumed_target_native_session_id.as_deref(),
                resumed_target_cursor_ordinal,
                seq: 0,
            };
            let handoff_input = NewContextHandoffInput {
                id: handoff_id,
                thread_id,
                turn_id: None,
                from_instance_id: &from_instance_id,
                from_provider_id: &from_provider_id,
                from_model_id: from_model_id.as_deref(),
                to_instance_id: &target_instance_id,
                to_provider_id: &target_settings.provider,
                to_model_id: target_model_id.as_deref(),
                strategy,
                status: handoff_status,
                carried_turn_count,
                omitted_turn_count,
                carried_text: &carried_text,
                created_at: now_ms,
                completed_at: handoff_completed_at,
            };
            store.apply_provider_switch(&switch_input, &handoff_input)
        })
        .await
}

/// Broadcasts binding, context-usage reset, and metadata updates after committing a provider switch,
/// returning the highest published sequence number for monotonic SQLite watermark persistence.
fn broadcast_provider_switch_updates(state: &mut State, updated_thread: &Thread) -> i64 {
    let _ = state.broadcast_change(
        updated_thread.id,
        ThreadChange::ProviderBindingUpdated {
            provider: updated_thread.provider.clone(),
            instance_id: updated_thread.instance_id.clone(),
            instance_display_name: updated_thread.instance_display_name.clone(),
            instance_accent_color: updated_thread.instance_accent_color,
            instance_deleted: false,
            native_session_id: updated_thread.native_session_id.clone(),
        },
    );
    let _ = state.broadcast_change(
        updated_thread.id,
        ThreadChange::ContextUsageUpdated {
            usage: None,
            pending: false,
        },
    );
    state.broadcast_change(
        updated_thread.id,
        ThreadChange::ThreadMetadataUpdated {
            title: updated_thread.title.clone(),
            is_title_locked: updated_thread.is_title_locked,
            pinned_at: updated_thread.pinned_at,
            archived_at: updated_thread.archived_at,
            permission_mode: updated_thread.permission_mode,
            model_id: updated_thread.model_id.clone(),
            reasoning_effort: updated_thread.reasoning_effort.clone(),
        },
    )
}

/// Stages an in-memory `PendingHandoff` after a single-transaction provider switch commits.
fn stage_pending_handoff(
    state: &mut State,
    plan: SwitchPlan,
    updated_thread: &Thread,
    handoff_id: Uuid,
    now_ms: i64,
) {
    state.pending_handoffs.put(
        updated_thread.id,
        PendingHandoff {
            handoff_id,
            from_instance_id: plan.record.instance_id,
            from_provider_id: plan.record.provider.provider,
            to_instance_id: updated_thread.instance_id.clone(),
            to_provider_id: updated_thread.provider.provider.clone(),
            strategy: plan.strategy,
            carried_turn_count: plan.payload.carried_turn_count,
            omitted_turn_count: plan.payload.omitted_turn_count,
            carried_text: plan.payload.carried_text,
            created_at: now_ms,
        },
    );
}

/// Builds the `TurnItem::Handoff` timeline divider record for a pending handoff.
fn build_handoff_turn_item(pending: &PendingHandoff) -> TurnItem {
    TurnItem::Handoff {
        id: format!("handoff-{}", pending.handoff_id),
        handoff_id: pending.handoff_id,
        from_instance_id: pending.from_instance_id.clone(),
        from_provider_id: pending.from_provider_id.clone(),
        to_instance_id: pending.to_instance_id.clone(),
        to_provider_id: pending.to_provider_id.clone(),
        strategy: pending.strategy,
        carried_turn_count: pending.carried_turn_count,
        omitted_turn_count: pending.omitted_turn_count,
        created_at: pending.created_at,
    }
}

impl AgentRuntime {
    /// Lists all persisted cross-provider context handoff audit records for a thread, newest first.
    pub async fn list_thread_context_handoffs(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadContextHandoffRecord>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.list_thread_context_handoffs(thread_id))
            .await
    }

    /// Loads one persisted cross-provider context handoff record including its verbatim carried text.
    pub async fn get_thread_context_handoff(
        &self,
        thread_id: Uuid,
        handoff_id: Uuid,
    ) -> Result<ThreadContextHandoffRecord, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.get_thread_context_handoff(thread_id, handoff_id))
            .await
    }

    /// Non-destructively previews routing strategy and carried/omitted turn counts before switching providers.
    pub async fn preview_provider_switch(
        &self,
        request: ProviderSwitchPreviewRequest,
    ) -> Result<ProviderSwitchPreview, RuntimeError> {
        let (target_resolved, target_adapter) =
            resolve_target_instance(self, &request.target_instance_id)?;
        let plan = compute_switch_plan(
            self,
            request.thread_id,
            &target_resolved,
            &target_adapter,
            request.target_model_id.as_deref(),
            request.carry_context,
        )
        .await?;
        Ok(ProviderSwitchPreview {
            thread_id: request.thread_id,
            from_instance_id: plan.record.instance_id,
            from_provider_id: plan.record.provider.provider,
            to_instance_id: target_resolved.instance_id,
            to_provider_id: target_resolved.runtime_launch.spec.provider,
            strategy: plan.strategy,
            estimated_carried_turns: plan.payload.carried_turn_count,
            estimated_omitted_turns: plan.payload.omitted_turn_count,
            same_continuation_identity: plan.same_continuation_identity,
        })
    }

    /// Atomically commits a provider switch + handoff row in one transaction off-lock, then tears down the old connection.
    pub async fn commit_provider_switch(
        &self,
        request: CommitProviderSwitchRequest,
    ) -> Result<CommitProviderSwitchResult, RuntimeError> {
        let (target_resolved, target_adapter) =
            resolve_target_instance(self, &request.target_instance_id)?;
        let plan = compute_switch_plan(
            self,
            request.thread_id,
            &target_resolved,
            &target_adapter,
            request.target_model_id.as_deref(),
            request.carry_context,
        )
        .await?;
        let thread_id = request.thread_id;
        self.inner.ensure_thread_seq(thread_id).await?;
        let now_ms = now_epoch_millis();
        let target_model_id = normalize_optional_field(request.target_model_id.as_deref());
        let target_effort = normalize_optional_field(request.target_reasoning_effort.as_deref());
        let handoff_id = Uuid::new_v4();

        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            if state.has_blocking_thread_work(thread_id) {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::ProviderSwitchActiveTurnBlocked,
                ));
            }
        }

        let (mut updated_thread, handoff_record) = persist_provider_switch_tx(
            &self.inner.store,
            ProviderSwitchPersistArgs {
                thread_id,
                handoff_id,
                target_resolved: &target_resolved,
                plan: &plan,
                target_model_id,
                target_effort,
                now_ms,
            },
        )
        .await?;
        updated_thread.instance_deleted = false;

        let (drained_subagents, old_conn) = {
            let mut state = self.inner.state.lock().await;
            let drained = state.drain_connection_subagents(thread_id);
            let old = state
                .connections
                .remove(&thread_id)
                .map(|conn| (conn.commands, conn.closed));
            state.cache_thread_meta(&updated_thread);
            stage_pending_handoff(&mut state, plan, &updated_thread, handoff_id, now_ms);
            let next_seq = broadcast_provider_switch_updates(&mut state, &updated_thread);
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
            (drained, old)
        };
        crate::runtime::connection::settle_drained_connection_subagents(
            &self.inner,
            thread_id,
            drained_subagents,
            now_ms,
        )
        .await;
        if let Some((commands, closed)) = old_conn {
            self.inner
                .task_tracker
                .spawn(teardown_provider_connection(None, commands, closed));
        }

        Ok(CommitProviderSwitchResult {
            thread: updated_thread,
            handoff: Some(handoff_record),
        })
    }
}

impl State {
    /// Returns whether `thread_id` has an unconfirmed pending/in-flight handoff, considering an
    /// optional pre-loaded persisted pending handoff ID from SQLite.
    pub(in crate::runtime) fn has_pending_handoff(
        &self,
        thread_id: Uuid,
        db_pending_handoff_id: Option<Uuid>,
    ) -> bool {
        self.pending_handoffs.contains(&thread_id)
            || self.in_flight_handoffs.contains_key(&thread_id)
            || db_pending_handoff_id.is_some_and(|id| !self.confirmed_handoff_ids.contains(&id))
    }

    /// Upserts one `TurnItem::Handoff` onto the active live turn, broadcasts `TurnItemUpserted`,
    /// and enqueues SQLite persistence.
    fn upsert_and_persist_handoff_item(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
        pending: &PendingHandoff,
    ) {
        let handoff_item = build_handoff_turn_item(pending);
        let recorded = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| expected_turn_id.is_none_or(|id| live.turn_id() == id))
            .map(|live| (live.turn_id(), live.upsert_handoff_item(handoff_item)));
        if let Some((turn_id, item)) = recorded {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            self.enqueue_persist_live_turn(thread_id);
        }
    }

    /// Stages any pending handoff onto a dispatched normal turn (using a pre-loaded SQLite fallback
    /// after restart) and tracks it in-flight until `SessionBound` or `TurnStarted` confirms delivery.
    pub(in crate::runtime) fn consume_pending_handoff_for_dispatch(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        input: &mut TurnInput,
        db_pending_handoff: Option<PendingHandoff>,
    ) {
        if self.compactions.is_any_active(thread_id) || self.compactions.has_queued(thread_id) {
            return;
        }
        let pending = self.pending_handoffs.pop(&thread_id).or_else(|| {
            db_pending_handoff
                .filter(|record| !self.confirmed_handoff_ids.contains(&record.handoff_id))
        });
        let Some(pending) = pending else {
            return;
        };
        if pending.carried_turn_count > 0 && is_pure_leading_slash_command(input) {
            self.pending_handoffs.put(thread_id, pending);
            return;
        }
        self.upsert_and_persist_handoff_item(thread_id, Some(turn_id), &pending);
        if matches!(
            pending.strategy,
            ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::DeltaResume
        ) && !pending.carried_text.is_empty()
        {
            input.handoff_context = Some(pending.carried_text.clone());
        }
        self.in_flight_handoffs
            .insert(thread_id, (turn_id, pending));
    }

    /// Removes and returns an in-flight handoff only when it belongs to `turn_id`.
    fn take_matching_in_flight_handoff(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Option<PendingHandoff> {
        if self
            .in_flight_handoffs
            .get(&thread_id)
            .is_some_and(|(id, _)| *id == turn_id)
        {
            self.in_flight_handoffs
                .remove(&thread_id)
                .map(|(_, pending)| pending)
        } else {
            None
        }
    }

    /// Marks `handoff_id` delivered in SQLite and advances the active session cursor watermark.
    fn enqueue_cursor_watermark_advance(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        handoff_id: Uuid,
    ) {
        let now_ms = now_epoch_millis();
        self.confirmed_handoff_ids.put(handoff_id, ());
        self.enqueue_store_write(move |store| {
            if let Err(err) = store.update_context_handoff_status(
                thread_id,
                handoff_id,
                ContextHandoffStatus::Delivered,
                Some(turn_id),
                Some(now_ms),
            ) {
                log::warn!(
                    target: "pamu::runtime",
                    "Failed to persist delivered handoff {}: {}",
                    handoff_id,
                    err.summary()
                );
            }
            if let Err(err) =
                store.advance_thread_session_cursor_ordinal(thread_id, turn_id, now_ms)
            {
                log::warn!(
                    target: "pamu::runtime",
                    "Failed to advance session cursor for handoff {}: {}",
                    handoff_id,
                    err.summary()
                );
            }
            Ok(())
        });
    }

    /// Marks an in-flight handoff `Delivered` once the provider binds a session or starts the turn.
    pub(in crate::runtime) fn confirm_in_flight_handoff_delivered(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) {
        let Some(pending) = self.take_matching_in_flight_handoff(thread_id, turn_id) else {
            return;
        };
        self.enqueue_cursor_watermark_advance(thread_id, turn_id, pending.handoff_id);
    }

    /// Settles an unconfirmed handoff on turn completion or re-stages it for retry if pre-start failed.
    pub(in crate::runtime) fn settle_in_flight_handoff_on_finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
    ) {
        let Some(pending) = self.take_matching_in_flight_handoff(thread_id, turn_id) else {
            return;
        };
        if status == TurnStatus::Completed {
            self.enqueue_cursor_watermark_advance(thread_id, turn_id, pending.handoff_id);
        } else if !self.pending_handoffs.contains(&thread_id) {
            self.pending_handoffs.put(thread_id, pending);
        }
    }
}
