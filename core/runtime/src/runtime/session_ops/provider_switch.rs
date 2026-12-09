//! Same-thread provider switching and deterministic context handoff orchestration:
//! 5-state strategy preview (`same_identity_resume`, `delta_since_last_seen`, `fresh_start`,
//! `full_summary`), atomic commit with subagent cancellation guard, two-phase native history
//! injection (`pending -> injected | inline | failed`), and inline prompt prepend on next turn.

use std::sync::Arc;

use pamu_provider_api::{
    HistoryInjectionItem, HistoryInjectionOutcome, ProviderAdapter, ResolvedProviderInstance,
    TurnInput,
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
        CommitProviderSwitchRequest, CommitProviderSwitchResult, ContextHandoffDeliveryMode,
        ContextHandoffDeliveryStatus, ContextHandoffStrategy, ProviderSwitchPreview,
        ProviderSwitchPreviewRequest,
    },
    storage::{ApplyProviderSwitchInput, NewContextHandoffInput},
    support::now_epoch_millis,
};

use super::handoff::{BuiltHandoffPayload, build_deterministic_handoff, prepend_handoff_to_prompt};

/// Pending cross-provider handoff staged by `commit_provider_switch` and consumed once by the
/// thread's next normal turn dispatch (never consumed by context compaction turns).
#[derive(Clone, Debug)]
pub(in crate::runtime) struct PendingHandoff {
    pub handoff_id: Uuid,
    pub from_instance_id: String,
    pub from_provider: String,
    pub to_instance_id: String,
    pub to_provider: String,
    pub strategy: ContextHandoffStrategy,
    pub delivery_mode: ContextHandoffDeliveryMode,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: String,
    pub injection_items: Vec<HistoryInjectionItem>,
    pub created_at: i64,
}

/// Native `ProviderCommand::InjectHistory` payload queued immediately before `ProviderCommand::Start`.
pub(in crate::runtime) struct NativeInjectDispatch {
    pub handoff_id: Uuid,
    pub items: Vec<HistoryInjectionItem>,
    pub fallback_inline_text: String,
}

/// Resolved routing strategy and deterministic handoff payload shared by preview and commit.
struct SwitchPlan {
    record: Thread,
    strategy: ContextHandoffStrategy,
    will_reuse_existing_binding: bool,
    same_continuation_identity: bool,
    target_continuation_identity: Option<String>,
    active_subagent_count: u32,
    payload: BuiltHandoffPayload,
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
        .get(resolved.runtime_settings.provider.as_str())
        .cloned()
        .ok_or(RuntimeError::SessionOps(
            SessionOpsError::ProviderSwitchTargetUnavailable,
        ))?;
    Ok((resolved, adapter))
}

/// Resolves the source thread's continuation identity via its live instance or persisted active binding.
fn resolve_source_continuation_identity(
    runtime: &AgentRuntime,
    state: &State,
    record: &Thread,
) -> Option<String> {
    if let Ok(src_resolved) = runtime
        .inner
        .instance_resolver
        .resolve_instance(&record.instance_id)
        && let Some(src_adapter) = runtime
            .inner
            .providers
            .get(src_resolved.runtime_settings.provider.as_str())
        && let Some(identity) = src_adapter.continuation_identity(&src_resolved.runtime_settings)
    {
        return Some(identity);
    }
    if let Some(binding_id) = record.active_binding_id
        && let Ok(Some(binding)) = state.store.find_thread_binding_by_id(record.id, binding_id)
        && binding.continuation_identity.is_some()
    {
        return binding.continuation_identity;
    }
    runtime
        .inner
        .providers
        .get(record.provider.provider.as_str())
        .and_then(|adapter| adapter.continuation_identity(&record.provider))
}

impl State {
    /// Returns whether `thread_id` currently has any active/queued turn, active/queued compaction,
    /// or unresolved interactive request that blocks fork or provider-switch mutations.
    pub(in crate::runtime) fn has_blocking_thread_work(&self, thread_id: Uuid) -> bool {
        let has_pending_interaction = self
            .connections
            .get(&thread_id)
            .is_some_and(|conn| !conn.requests.is_empty());
        self.has_active_or_queued_turn(thread_id)
            || self.compactions.is_any_active(thread_id)
            || self.compactions.has_queued(thread_id)
            || has_pending_interaction
    }
}

/// Validates thread mutability/idleness and computes the deterministic 5-state switch plan.
fn compute_switch_plan(
    runtime: &AgentRuntime,
    state: &State,
    thread_id: Uuid,
    target_resolved: &ResolvedProviderInstance,
    target_adapter: &Arc<dyn ProviderAdapter>,
    target_model_id: Option<&str>,
    carry_context: bool,
) -> Result<SwitchPlan, RuntimeError> {
    state.ensure_thread_mutable(thread_id)?;
    let record = state.store.thread(thread_id)?;
    if record.archived_at.is_some() {
        return Err(RuntimeError::Core(RuntimeCoreError::ArchivedThreadReadOnly));
    }
    if state.has_blocking_thread_work(thread_id) {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ProviderSwitchActiveTurnBlocked,
        ));
    }

    let source_identity = resolve_source_continuation_identity(runtime, state, &record);
    let target_identity = target_adapter.continuation_identity(&target_resolved.runtime_settings);
    let same_continuation_identity = record.provider.provider
        == target_resolved.runtime_settings.provider
        && source_identity.is_some()
        && source_identity == target_identity
        && record.native_session.is_some();

    let existing_target_binding = if target_resolved.instance_id != record.instance_id {
        state
            .store
            .find_thread_binding_for_instance(thread_id, &target_resolved.instance_id)?
    } else {
        None
    };

    let (strategy, will_reuse_existing_binding, min_ordinal_exclusive) =
        if target_resolved.instance_id == record.instance_id {
            (
                ContextHandoffStrategy::SameIdentityResume,
                record.native_session.is_some(),
                None,
            )
        } else if same_continuation_identity {
            (ContextHandoffStrategy::SameIdentityResume, true, None)
        } else if let Some(binding) = existing_target_binding
            && carry_context
        {
            (
                ContextHandoffStrategy::DeltaSinceLastSeen,
                true,
                Some(binding.last_seen_turn_ordinal),
            )
        } else if !carry_context {
            (ContextHandoffStrategy::FreshStart, false, None)
        } else {
            (ContextHandoffStrategy::FullSummary, false, Some(0))
        };

    let payload = if let Some(min_ordinal) = min_ordinal_exclusive {
        let export = state.store.load_full_thread_for_export(thread_id)?;
        let catalog_key =
            build_catalog_cache_key(&target_resolved.runtime_settings, &record.workspace);
        let target_context_window = state
            .catalog_cache
            .lookup_model_context_window(&catalog_key, target_model_id)
            .and_then(|window| u32::try_from(window).ok());
        build_deterministic_handoff(&export.turns, min_ordinal, target_context_window)
    } else {
        BuiltHandoffPayload {
            carried_turn_count: 0,
            omitted_turn_count: 0,
            carried_text: String::new(),
            injection_items: Vec::new(),
        }
    };
    let active_subagent_count = state.store.count_active_subagents(thread_id)?;

    Ok(SwitchPlan {
        record,
        strategy,
        will_reuse_existing_binding,
        same_continuation_identity,
        target_continuation_identity: target_identity,
        active_subagent_count,
        payload,
    })
}

/// Normalizes an optional string field by trimming whitespace and dropping empty values.
fn normalize_optional_field(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

/// Resolves the initial `(delivery_mode, delivery_status, completed_at)` for a committed switch.
fn resolve_handoff_delivery_plan(
    plan: &SwitchPlan,
    supports_inject_history: bool,
    now_ms: i64,
) -> (
    ContextHandoffDeliveryMode,
    ContextHandoffDeliveryStatus,
    Option<i64>,
) {
    let needs_payload = plan.payload.carried_turn_count > 0
        && matches!(
            plan.strategy,
            ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::DeltaSinceLastSeen
        );
    if !needs_payload {
        (
            ContextHandoffDeliveryMode::None,
            ContextHandoffDeliveryStatus::Inline,
            Some(now_ms),
        )
    } else if supports_inject_history && !plan.payload.injection_items.is_empty() {
        (
            ContextHandoffDeliveryMode::NativeInject,
            ContextHandoffDeliveryStatus::Pending,
            None,
        )
    } else {
        (
            ContextHandoffDeliveryMode::InlinePrepend,
            ContextHandoffDeliveryStatus::Pending,
            None,
        )
    }
}

/// Broadcasts binding, context-usage reset, and metadata updates after committing a provider switch.
fn broadcast_provider_switch_updates(state: &mut State, updated_thread: &Thread, next_seq: i64) {
    state.publish_metadata_update(
        updated_thread.id,
        next_seq,
        ThreadChange::ProviderBindingUpdated {
            provider: updated_thread.provider.clone(),
            instance_id: updated_thread.instance_id.clone(),
            instance_display_name: updated_thread.instance_display_name.clone(),
            instance_accent_color: updated_thread.instance_accent_color,
            instance_deleted: false,
            native_session: updated_thread.native_session.clone(),
            active_binding_id: updated_thread.active_binding_id,
            binding_count: updated_thread.binding_count,
        },
    );
    let _ = state.broadcast_change(
        updated_thread.id,
        ThreadChange::ContextUsageUpdated {
            usage: None,
            pending: false,
        },
    );
    let _ = state.broadcast_change(
        updated_thread.id,
        ThreadChange::ThreadMetadataUpdated {
            title: updated_thread.title.clone(),
            title_locked: updated_thread.title_locked,
            pinned_at: updated_thread.pinned_at,
            archived_at: updated_thread.archived_at,
            permission_mode: updated_thread.permission_mode,
            model_id: updated_thread.model_id.clone(),
            reasoning_effort: updated_thread.reasoning_effort.clone(),
        },
    );
    state.publish_quota_if_changed();
}

/// Persists a committed switch's audit handoff row and stages `PendingHandoff` for the next turn.
fn persist_and_stage_handoff(
    state: &mut State,
    plan: SwitchPlan,
    updated_thread: &Thread,
    supports_inject_history: bool,
    now_ms: i64,
) -> Result<crate::session_ops::ThreadContextHandoffRecord, RuntimeError> {
    let (delivery_mode, delivery_status, completed_at) =
        resolve_handoff_delivery_plan(&plan, supports_inject_history, now_ms);
    let handoff_id = Uuid::new_v4();
    let handoff_record = state
        .store
        .insert_context_handoff(&NewContextHandoffInput {
            id: handoff_id,
            thread_id: updated_thread.id,
            turn_id: None,
            from_instance_id: &plan.record.instance_id,
            from_provider: &plan.record.provider.provider,
            from_model_id: plan.record.model_id.as_deref(),
            to_instance_id: &updated_thread.instance_id,
            to_provider: &updated_thread.provider.provider,
            to_model_id: updated_thread.model_id.as_deref(),
            strategy: plan.strategy,
            delivery_mode,
            delivery_status,
            carried_turn_count: plan.payload.carried_turn_count,
            omitted_turn_count: plan.payload.omitted_turn_count,
            carried_text: &plan.payload.carried_text,
            created_at: now_ms,
            completed_at,
        })?;
    state.pending_handoffs.insert(
        updated_thread.id,
        PendingHandoff {
            handoff_id,
            from_instance_id: plan.record.instance_id,
            from_provider: plan.record.provider.provider,
            to_instance_id: updated_thread.instance_id.clone(),
            to_provider: updated_thread.provider.provider.clone(),
            strategy: plan.strategy,
            delivery_mode,
            carried_turn_count: plan.payload.carried_turn_count,
            omitted_turn_count: plan.payload.omitted_turn_count,
            carried_text: plan.payload.carried_text,
            injection_items: plan.payload.injection_items,
            created_at: now_ms,
        },
    );
    Ok(handoff_record)
}

/// Builds the `TurnItem::Handoff` timeline divider record for a pending handoff.
fn build_handoff_turn_item(pending: &PendingHandoff) -> TurnItem {
    TurnItem::Handoff {
        id: format!("handoff-{}", pending.handoff_id),
        handoff_id: pending.handoff_id,
        from_instance_id: pending.from_instance_id.clone(),
        from_provider: pending.from_provider.clone(),
        to_instance_id: pending.to_instance_id.clone(),
        to_provider: pending.to_provider.clone(),
        strategy: pending.strategy,
        delivery_mode: pending.delivery_mode,
        carried_turn_count: pending.carried_turn_count,
        omitted_turn_count: pending.omitted_turn_count,
        created_at: pending.created_at,
    }
}

impl AgentRuntime {
    /// Non-destructively previews routing strategy, binding reuse, active subagents, and exact
    /// carried/omitted turn counts for switching a thread to another provider instance.
    pub(in crate::runtime) async fn preview_provider_switch_impl(
        &self,
        request: ProviderSwitchPreviewRequest,
    ) -> Result<ProviderSwitchPreview, RuntimeError> {
        let (target_resolved, target_adapter) =
            resolve_target_instance(self, &request.target_instance_id)?;
        let state = self.inner.state.lock().await;
        let plan = compute_switch_plan(
            self,
            &state,
            request.thread_id,
            &target_resolved,
            &target_adapter,
            request.target_model_id.as_deref(),
            request.carry_context,
        )?;
        Ok(ProviderSwitchPreview {
            thread_id: request.thread_id,
            from_instance_id: plan.record.instance_id,
            from_provider: plan.record.provider.provider,
            to_instance_id: target_resolved.instance_id,
            to_provider: target_resolved.runtime_settings.provider,
            strategy: plan.strategy,
            will_reuse_existing_binding: plan.will_reuse_existing_binding,
            active_subagent_count: plan.active_subagent_count,
            estimated_carried_turns: plan.payload.carried_turn_count,
            estimated_omitted_turns: plan.payload.omitted_turn_count,
            same_continuation_identity: plan.same_continuation_identity,
        })
    }

    /// Atomically commits a provider instance switch on `request.thread_id`, updating active/historical
    /// bindings, cancelling active subagents if confirmed, tearing down the old connection, persisting
    /// the deterministic handoff audit record, and staging context delivery for the next turn.
    pub(in crate::runtime) async fn commit_provider_switch_impl(
        &self,
        request: CommitProviderSwitchRequest,
    ) -> Result<CommitProviderSwitchResult, RuntimeError> {
        let (target_resolved, target_adapter) =
            resolve_target_instance(self, &request.target_instance_id)?;
        let target_caps = target_adapter.description().capabilities;
        let mut state = self.inner.state.lock().await;
        state.ensure_writable_quota()?;

        let plan = compute_switch_plan(
            self,
            &state,
            request.thread_id,
            &target_resolved,
            &target_adapter,
            request.target_model_id.as_deref(),
            request.carry_context,
        )?;
        let now_ms = now_epoch_millis();

        if plan.active_subagent_count > 0 {
            if !request.force_cancel_subagents {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::ProviderSwitchActiveTurnBlocked,
                ));
            }
            state.cancel_and_settle_active_subagents(request.thread_id, now_ms)?;
        }

        state.fail_in_flight_native_handoff(request.thread_id);
        if let Some(old_conn) = state.connections.remove(&request.thread_id) {
            tokio::spawn(teardown_provider_connection(
                None,
                old_conn.commands,
                old_conn.closed,
            ));
        }

        let target_model_id = normalize_optional_field(request.target_model_id.as_deref());
        let target_effort = normalize_optional_field(request.target_reasoning_effort.as_deref());
        let next_seq = state.current_seq(request.thread_id)? + 1;
        let (mut updated_thread, active_binding) =
            state
                .store
                .apply_provider_switch(&ApplyProviderSwitchInput {
                    thread_id: request.thread_id,
                    target_instance_id: &target_resolved.instance_id,
                    target_display_name: &target_resolved.display_name,
                    target_accent_color: target_resolved.accent_color,
                    target_settings: &target_resolved.sanitized_settings,
                    target_continuation_identity: plan.target_continuation_identity.as_deref(),
                    target_model_id: target_model_id.as_deref(),
                    target_reasoning_effort: target_effort.as_deref(),
                    strategy: plan.strategy,
                    source_native_session: plan.record.native_session.as_deref(),
                    seq: next_seq,
                    now_ms,
                })?;
        updated_thread.instance_deleted = false;

        let handoff_record = persist_and_stage_handoff(
            &mut state,
            plan,
            &updated_thread,
            target_caps.inject_history,
            now_ms,
        )?;
        broadcast_provider_switch_updates(&mut state, &updated_thread, next_seq);

        Ok(CommitProviderSwitchResult {
            thread: updated_thread,
            binding: active_binding,
            handoff: Some(handoff_record),
        })
    }
}

impl State {
    /// Upserts one `TurnItem::Handoff` onto the active live turn, broadcasts `TurnItemUpserted`,
    /// and checkpoints the turn to SQLite.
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
            let _ =
                self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            let _ = self.persist_live_turn(thread_id);
        }
    }

    /// Consumes any staged `PendingHandoff` when dispatching a standard user turn, attaching the
    /// `TurnItem::Handoff` divider, rewriting the outgoing prompt for inline handoffs, or returning
    /// a `NativeInjectDispatch` for providers supporting `thread/inject_items`.
    pub(in crate::runtime) fn consume_pending_handoff_for_dispatch(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        input: &mut TurnInput,
    ) -> Result<Option<NativeInjectDispatch>, RuntimeError> {
        if self.compactions.is_any_active(thread_id) || self.compactions.has_queued(thread_id) {
            return Ok(None);
        }
        let Some(pending) = self.pending_handoffs.remove(&thread_id) else {
            return Ok(None);
        };
        let now_ms = now_epoch_millis();
        self.upsert_and_persist_handoff_item(thread_id, Some(turn_id), &pending);

        match pending.delivery_mode {
            ContextHandoffDeliveryMode::NativeInject if !pending.injection_items.is_empty() => {
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    pending.handoff_id,
                    ContextHandoffDeliveryStatus::Pending,
                    None,
                    Some(turn_id),
                    None,
                );
                self.in_flight_native_handoffs
                    .insert(thread_id, (pending.handoff_id, pending.clone()));
                Ok(Some(NativeInjectDispatch {
                    handoff_id: pending.handoff_id,
                    items: pending.injection_items,
                    fallback_inline_text: pending.carried_text,
                }))
            }
            ContextHandoffDeliveryMode::InlinePrepend if !pending.carried_text.is_empty() => {
                input.prompt = prepend_handoff_to_prompt(&pending.carried_text, &input.prompt);
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    pending.handoff_id,
                    ContextHandoffDeliveryStatus::Inline,
                    None,
                    Some(turn_id),
                    Some(now_ms),
                );
                Ok(None)
            }
            _ => {
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    pending.handoff_id,
                    ContextHandoffDeliveryStatus::Inline,
                    None,
                    Some(turn_id),
                    Some(now_ms),
                );
                Ok(None)
            }
        }
    }

    /// Processes a provider's `HistoryInjectionResult`, advancing the audit row from `pending`
    /// to `injected`, `inline` (on explicit RPC rejection downgrade), or `failed` (never re-injecting).
    pub(in crate::runtime) fn receive_history_injection_result(
        &mut self,
        thread_id: Uuid,
        handoff_id: Uuid,
        outcome: HistoryInjectionOutcome,
    ) -> Result<(), RuntimeError> {
        let now_ms = now_epoch_millis();
        let entry = self
            .in_flight_native_handoffs
            .remove(&thread_id)
            .filter(|(id, _)| *id == handoff_id);
        match outcome {
            HistoryInjectionOutcome::Injected => {
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    handoff_id,
                    ContextHandoffDeliveryStatus::Injected,
                    None,
                    None,
                    Some(now_ms),
                );
            }
            HistoryInjectionOutcome::DowngradedInline => {
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    handoff_id,
                    ContextHandoffDeliveryStatus::Inline,
                    Some(ContextHandoffDeliveryMode::InlinePrepend),
                    None,
                    Some(now_ms),
                );
                if let Some((_, mut pending)) = entry {
                    pending.delivery_mode = ContextHandoffDeliveryMode::InlinePrepend;
                    self.upsert_and_persist_handoff_item(thread_id, None, &pending);
                }
            }
            HistoryInjectionOutcome::Failed { .. } => {
                let _ = self.store.update_context_handoff_delivery(
                    thread_id,
                    handoff_id,
                    ContextHandoffDeliveryStatus::Failed,
                    None,
                    None,
                    Some(now_ms),
                );
            }
        }
        Ok(())
    }

    /// Marks any in-flight `pending` native history injection on `thread_id` as `failed` on
    /// disconnect or send error so uncertain deliveries are never automatically re-injected.
    pub(in crate::runtime) fn fail_in_flight_native_handoff(&mut self, thread_id: Uuid) {
        if let Some((handoff_id, _)) = self.in_flight_native_handoffs.remove(&thread_id) {
            let _ = self.store.update_context_handoff_delivery(
                thread_id,
                handoff_id,
                ContextHandoffDeliveryStatus::Failed,
                None,
                None,
                Some(now_epoch_millis()),
            );
        }
    }
}
