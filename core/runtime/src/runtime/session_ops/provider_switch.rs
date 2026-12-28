//! Same-thread provider switching and deterministic structural context handoff:
//! 4-state strategy preview (`same_identity_resume`, `delta_resume`, `fresh_start`, `full_summary`),
//! bounded parked session cursors, atomic commit tearing down the old connection, and one-shot
//! `TurnInput.handoff_context` delivery on the next substantive turn.

use std::sync::Arc;

use pamu_provider_api::{ProviderAdapter, ResolvedProviderInstance, ResolvedProviderLaunch};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, SessionOpsError},
    model::{Thread, ThreadChange},
    runtime::{AgentRuntime, catalog::build_catalog_cache_key, state::State},
    session_ops::{
        CommitProviderSwitchRequest, CommitProviderSwitchResult, ContextHandoffStatus,
        ProviderSwitchPreview, ProviderSwitchPreviewRequest, ThreadContextHandoffRecord,
    },
    storage::{ApplyProviderSwitchInput, NewContextHandoffInput},
    support::now_epoch_millis,
};

use super::handoff::{
    BuiltHandoffPayload, SwitchStrategySelection, SwitchStrategyTarget,
    build_deterministic_handoff, select_switch_strategy,
};

/// Resolved routing strategy and deterministic handoff payload shared by preview and commit.
struct SwitchPlan {
    record: Thread,
    strategy: crate::session_ops::ContextHandoffStrategy,
    same_continuation_identity: bool,
    source_continuation_identity: Option<String>,
    target_continuation_identity: Option<String>,
    resumed_target_native_session_id: Option<String>,
    resumed_target_cursor_ordinal: u32,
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
    check_idle: bool,
) -> Result<SwitchPlan, RuntimeError> {
    if check_idle {
        let state = runtime.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        if state.has_blocking_thread_work(thread_id) {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ProviderSwitchActiveTurnBlocked,
            ));
        }
    }
    runtime.flush_committing_turns(thread_id).await?;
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
        super::handoff_delivery::PendingHandoff {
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
        self.flush_committing_turns(thread_id).await?;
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
        self.flush_committing_turns(thread_id).await?;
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
            true,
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
        let thread_id = request.thread_id;
        let mut reconfig_guard = self
            .try_acquire_idle_reconfiguration(
                thread_id,
                RuntimeError::SessionOps(SessionOpsError::ProviderSwitchActiveTurnBlocked),
            )
            .await?;
        let plan = compute_switch_plan(
            self,
            thread_id,
            &target_resolved,
            &target_adapter,
            request.target_model_id.as_deref(),
            request.carry_context,
            false,
        )
        .await?;
        self.inner.ensure_thread_seq(thread_id).await?;
        let now_ms = now_epoch_millis();
        let target_model_id = normalize_optional_field(request.target_model_id.as_deref());
        let target_effort = normalize_optional_field(request.target_reasoning_effort.as_deref());
        let handoff_id = Uuid::new_v4();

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

        let detached = {
            let mut state = self.inner.state.lock().await;
            let detached = state.detach_connection(thread_id);
            state.cache_thread_meta(&updated_thread);
            stage_pending_handoff(&mut state, plan, &updated_thread, handoff_id, now_ms);
            let next_seq = broadcast_provider_switch_updates(&mut state, &updated_thread);
            self.inner
                .store
                .enqueue_write_detached("advance thread seq", move |store| {
                    store.advance_thread_seq(thread_id, next_seq)
                });
            reconfig_guard.release_locked(&mut state);
            detached
        };
        detached
            .settle_and_teardown(&self.inner, now_ms, true)
            .await;

        Ok(CommitProviderSwitchResult {
            thread: updated_thread,
            handoff: Some(handoff_record),
        })
    }
}
