//! Provider event intake, coalesced streaming timer callbacks, and terminal turn settlement.
//! All methods on `State` are strictly in-memory and enqueue SQLite persistence onto the FIFO
//! writer lane so `Mutex<State>` is never held across blocking I/O.

use std::sync::Weak;

use pamu_provider_api::{
    FailureDetail, ProviderEvent, ProviderFailure, ProviderNotice, SubagentItemDelta,
    SubagentLifecycleUpdate, TurnStatus, TurnUsageReport,
};
use uuid::Uuid;

use crate::{
    diagnostics,
    model::{ThreadChange, TurnItem},
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
    support::now_epoch_millis,
    turn::{
        failure::{DEFAULT_TURN_FAILURE_SUMMARY, build_failure_detail_with_secrets},
        live::{LiveTurnState, StreamingConfig},
    },
};

use super::{
    catalog::build_catalog_cache_key,
    connection::sanitize_provider_notice,
    state::{ActiveTurn, PersistBatch, RuntimeInner, State, TurnStatusUpdate},
};

/// Off-lock async side effect returned by `State::receive` so `Mutex<State>` never blocks on SQLite.
pub(super) enum DeferredReceiveAction {
    None,
    RecordLiveTurnUsage {
        thread_id: Uuid,
        turn_id: Uuid,
        observed_model: Option<String>,
        live_started_at: Option<i64>,
        usage: TurnUsageReport,
        now_ms: i64,
    },
    UpsertDetachedSubagentLifecycle {
        thread_id: Uuid,
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
        known_secrets: Vec<String>,
        now_ms: i64,
    },
    UpsertDetachedSubagentDelta {
        thread_id: Uuid,
        turn_id: Uuid,
        delta: SubagentItemDelta,
        known_secrets: Vec<String>,
        now_ms: i64,
    },
}

/// Returns active secret values attached to `thread_id`'s live provider connection.
pub(in crate::runtime) fn active_secret_values_for_thread(
    connections: &std::collections::HashMap<Uuid, super::state::Connection>,
    thread_id: Uuid,
) -> &[String] {
    connections
        .get(&thread_id)
        .map_or(&[], |conn| conn.active_secret_values.as_slice())
}

/// Outcome of inspecting a connection-scoped provider event before turn-level routing.
enum ConnectionEventOutcome {
    PassToTurn(ProviderEvent),
    Handled(DeferredReceiveAction),
}

impl State {
    /// Handles the periodic 24ms batch timer callback by broadcasting coalesced streaming deltas.
    fn on_batch_timer(&mut self, thread_id: Uuid, turn_id: Uuid) {
        if self
            .live_turns
            .get(&thread_id)
            .is_none_or(|live| live.turn_id() != turn_id)
        {
            return;
        }
        if let Some(timers) = self.live_turn_timers.get_mut(&thread_id) {
            timers.batch = None;
        }
        self.flush_pending_deltas(thread_id);
    }

    /// Handles the periodic ~2s checkpoint timer callback by enqueuing dirty live turn state to SQLite.
    fn on_checkpoint_timer(&mut self, thread_id: Uuid, turn_id: Uuid) -> PersistBatch {
        let still_dirty = self
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(LiveTurnState::is_dirty_for_disk);
        let Some(dirty) = still_dirty else {
            return PersistBatch::default();
        };
        if let Some(timers) = self.live_turn_timers.get_mut(&thread_id) {
            timers.checkpoint = None;
        }
        if dirty {
            self.enqueue_persist_live_turn(thread_id);
        }
        self.take_persist_batch()
    }

    /// Flushes leading-edge deltas immediately when outside a 24 ms batch window, otherwise arms
    /// the remaining batch window timer alongside the periodic 2 s checkpoint timer.
    fn ensure_live_timers(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        turn_id: Uuid,
    ) {
        let now = tokio::time::Instant::now();
        let (has_batch, has_checkpoint) = self
            .live_turn_timers
            .get(&thread_id)
            .map(|timers| (timers.batch.is_some(), timers.checkpoint.is_some()))
            .unwrap_or((false, false));
        let (leading_flush, batch_delay, arm_checkpoint) = {
            let Some(live) = self
                .live_turns
                .get(&thread_id)
                .filter(|live| live.turn_id() == turn_id)
            else {
                return;
            };
            let leading =
                !has_batch && live.should_flush_leading_edge(streaming.batch_interval, now);
            let delay = (!has_batch && !leading && live.has_pending_deltas())
                .then(|| live.remaining_batch_delay(streaming.batch_interval, now));
            let checkpoint = !has_checkpoint && live.is_dirty_for_disk();
            (leading, delay, checkpoint)
        };

        let timer_controls = weak_inner
            .upgrade()
            .map(|inner| (inner.shutdown_token.clone(), inner.task_tracker.clone()));
        if leading_flush {
            self.flush_pending_deltas(thread_id);
        } else if let Some(delay) = batch_delay {
            let weak = weak_inner.clone();
            let token = timer_controls.as_ref().map(|(token, _)| token.clone());
            let fut = async move {
                match token {
                    Some(token) => tokio::select! {
                        biased;
                        _ = token.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    },
                    None => tokio::time::sleep(delay).await,
                }
                if let Some(inner) = weak.upgrade() {
                    inner.state.lock().await.on_batch_timer(thread_id, turn_id);
                }
            };
            let handle = match timer_controls.as_ref() {
                Some((_, tracker)) => tokio::spawn(tracker.track_future(fut)).abort_handle(),
                None => tokio::spawn(fut).abort_handle(),
            };
            self.live_turn_timers
                .entry(thread_id)
                .or_default()
                .set_batch(handle);
        }
        if arm_checkpoint {
            let weak = weak_inner.clone();
            let delay = streaming.checkpoint_interval;
            let token = timer_controls.as_ref().map(|(token, _)| token.clone());
            let fut = async move {
                match token {
                    Some(token) => tokio::select! {
                        biased;
                        _ = token.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    },
                    None => tokio::time::sleep(delay).await,
                }
                if let Some(inner) = weak.upgrade() {
                    let persist = inner
                        .state
                        .lock()
                        .await
                        .on_checkpoint_timer(thread_id, turn_id);
                    if let Err(error) = persist.finish(&inner).await {
                        diagnostics::failure(diagnostics::stage::STORAGE, error.summary());
                    }
                }
            };
            let handle = match timer_controls.as_ref() {
                Some((_, tracker)) => tokio::spawn(tracker.track_future(fut)).abort_handle(),
                None => tokio::spawn(fut).abort_handle(),
            };
            self.live_turn_timers
                .entry(thread_id)
                .or_default()
                .set_checkpoint(handle);
        }
    }

    /// Flushes queued streaming deltas, broadcasts one `TurnItemUpserted` event, and enqueues SQLite persistence.
    pub(super) fn upsert_turn_item_and_persist(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        item: TurnItem,
    ) {
        self.flush_pending_deltas(thread_id);
        self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
        self.enqueue_persist_live_turn(thread_id);
    }

    /// Returns active secret values attached to `thread_id`'s live provider connection.
    pub(in crate::runtime) fn active_secret_values(&self, thread_id: Uuid) -> &[String] {
        active_secret_values_for_thread(&self.connections, thread_id)
    }

    /// Sanitizes, records, logs, and broadcasts one non-fatal `ProviderNotice` emitted by an adapter or runtime guard.
    pub(in crate::runtime) fn receive_provider_notice(
        &mut self,
        thread_id: Uuid,
        turn_id: Option<Uuid>,
        notice: ProviderNotice,
    ) {
        let sanitized = sanitize_provider_notice(notice, self.active_secret_values(thread_id));
        log::warn!(
            "Provider emitted diagnostic notice on thread {thread_id} (turn={turn_id:?}): {sanitized:?}"
        );
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.record_notice(sanitized.clone());
        }
        self.broadcast_change(
            thread_id,
            ThreadChange::ProviderNotice {
                turn_id,
                notice: sanitized,
            },
        );
    }

    /// Resolves the cached or connection-scoped `instance_id` for `thread_id` without touching SQLite.
    fn known_instance_id(&self, thread_id: Uuid) -> Option<String> {
        self.thread_meta
            .peek(&thread_id)
            .map(|meta| meta.instance_id.clone())
            .or_else(|| {
                self.connections
                    .get(&thread_id)
                    .map(|conn| conn.provider_launch.effective_instance_id().to_string())
            })
    }

    /// Handles connection-scoped metadata/telemetry events, returning `PassToTurn(event)` when
    /// turn-level routing is still needed or `Handled(deferred)` when already handled.
    fn receive_connection_event(
        &mut self,
        thread_id: Uuid,
        event: ProviderEvent,
    ) -> ConnectionEventOutcome {
        match event {
            ProviderEvent::CatalogUpdated {
                models,
                slash_commands,
            } => {
                if let Some(conn) = self.connections.get(&thread_id)
                    && let Some(inner) = self.weak_inner.upgrade()
                {
                    let key = build_catalog_cache_key(&conn.provider_launch, &conn.workspace);
                    inner
                        .catalog_cache
                        .lock()
                        .expect("lock poisoned")
                        .merge_live_update(&key, models, slash_commands);
                }
                ConnectionEventOutcome::Handled(DeferredReceiveAction::None)
            }
            ProviderEvent::CapabilitiesUpdated { capabilities } => {
                if let Some(conn) = self.connections.get_mut(&thread_id) {
                    conn.negotiated_capabilities = Some(capabilities);
                    conn.supports_hot_switch_model = capabilities.hot_switch_model;
                    conn.supports_hot_switch_permission = capabilities.hot_switch_permission;
                    if let Some(inner) = self.weak_inner.upgrade() {
                        let instance_key = conn.provider_launch.effective_instance_id().to_string();
                        let fingerprint =
                            super::catalog::effective_config_fingerprint(&conn.provider_launch);
                        inner.usage.record_negotiated_probe_capabilities(
                            instance_key,
                            capabilities,
                            fingerprint,
                        );
                    }
                }
                self.broadcast_change(
                    thread_id,
                    ThreadChange::CapabilitiesUpdated { capabilities },
                );
                ConnectionEventOutcome::Handled(DeferredReceiveAction::None)
            }
            ProviderEvent::Notice { turn_id, notice } => {
                self.receive_provider_notice(thread_id, turn_id, notice);
                ConnectionEventOutcome::Handled(DeferredReceiveAction::None)
            }
            ProviderEvent::ContextUsageUpdated { usage, .. } => {
                self.compactions.mark_usage_seen(thread_id);
                if let Some(meta) = self.thread_meta.get_mut(&thread_id) {
                    meta.context_usage = Some(usage);
                }
                let next_seq = self.current_seq(thread_id) + 1;
                self.enqueue_store_write(move |store| {
                    store.update_thread_context_usage(thread_id, Some(&usage), false, next_seq)
                });
                self.publish_metadata_update(
                    thread_id,
                    next_seq,
                    ThreadChange::ContextUsageUpdated {
                        usage: Some(usage),
                        pending: false,
                    },
                );
                ConnectionEventOutcome::Handled(DeferredReceiveAction::None)
            }
            ProviderEvent::TurnUsageRecorded { turn_id, usage } => ConnectionEventOutcome::Handled(
                self.prepare_live_turn_usage_event(thread_id, turn_id, usage, now_epoch_millis()),
            ),
            ProviderEvent::QuotaWindowsUpdated { windows } => {
                if !windows.is_empty()
                    && let Some(inner) = self.weak_inner.upgrade()
                    && let Some(instance_id) = self.known_instance_id(thread_id)
                {
                    inner
                        .usage
                        .record_instance_quota_windows(&instance_id, windows, false);
                }
                ConnectionEventOutcome::Handled(DeferredReceiveAction::None)
            }
            other => ConnectionEventOutcome::PassToTurn(other),
        }
    }

    /// Processes one incoming provider event for the active turn of the matching connection generation.
    pub(super) fn receive(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        generation: Uuid,
        event: ProviderEvent,
    ) -> DeferredReceiveAction {
        if self
            .connections
            .get(&thread_id)
            .is_none_or(|c| c.generation != generation)
        {
            return DeferredReceiveAction::None;
        }
        let event = match self.receive_connection_event(thread_id, event) {
            ConnectionEventOutcome::PassToTurn(event) => event,
            ConnectionEventOutcome::Handled(deferred) => return deferred,
        };
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.last_activity_at = std::time::Instant::now();
        }
        let now_ms = now_epoch_millis();
        match event {
            ProviderEvent::SubagentLifecycle { turn_id, update } => {
                self.receive_subagent_lifecycle(thread_id, turn_id, update, now_ms)
            }
            ProviderEvent::SubagentItemDelta { turn_id, delta } => {
                self.receive_subagent_item_delta(thread_id, turn_id, delta, now_ms)
            }
            other => {
                let Some(turn) = self.connections.get(&thread_id).and_then(|c| c.turn) else {
                    return DeferredReceiveAction::None;
                };
                match other {
                    ProviderEvent::TextDelta { .. }
                    | ProviderEvent::ReasoningDelta { .. }
                    | ProviderEvent::ReasoningCompleted { .. }
                    | ProviderEvent::PlanUpdated { .. } => self.receive_stream_content_event(
                        weak_inner, streaming, thread_id, turn, other, now_ms,
                    ),
                    ProviderEvent::ToolCallStarted { .. }
                    | ProviderEvent::ToolCallUpdated { .. }
                    | ProviderEvent::ToolCallOutputDelta { .. }
                    | ProviderEvent::ToolCallCompleted { .. } => self.receive_tool_call_event(
                        weak_inner, streaming, thread_id, turn, other, now_ms,
                    ),
                    ProviderEvent::CompactionStarted { .. }
                    | ProviderEvent::CompactionCompleted { .. }
                    | ProviderEvent::CompactionFailed { .. } => {
                        self.receive_compaction_event(thread_id, turn, other, now_ms)
                    }
                    rest => self.receive_turn_lifecycle_event(thread_id, turn, rest, now_ms),
                }
                DeferredReceiveAction::None
            }
        }
    }

    /// Applies assistant text, reasoning, and execution-plan update events onto the active live turn.
    fn receive_stream_content_event(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        turn: ActiveTurn,
        event: ProviderEvent,
        now_ms: i64,
    ) {
        match event {
            ProviderEvent::TextDelta { turn_id, text }
                if turn_id == turn.id && !text.is_empty() =>
            {
                if let Some(live) = self.live_turns.get_mut(&thread_id) {
                    live.push_text_delta(&text, now_ms);
                }
                self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
            }
            ProviderEvent::ReasoningDelta {
                turn_id,
                item_id,
                text,
            } if turn_id == turn.id && !text.is_empty() => {
                let created = self
                    .live_turns
                    .get_mut(&thread_id)
                    .and_then(|live| live.push_reasoning_delta(&item_id, &text, now_ms));
                if let Some(item) = created {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item);
                } else {
                    self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
                }
            }
            ProviderEvent::ReasoningCompleted { turn_id, item_id } if turn_id == turn.id => {
                let completed = self
                    .live_turns
                    .get_mut(&thread_id)
                    .and_then(|live| live.complete_reasoning(&item_id, now_ms));
                if let Some(item) = completed {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item);
                }
            }
            ProviderEvent::PlanUpdated {
                turn_id,
                explanation,
                steps,
            } if turn_id == turn.id => {
                let recorded = self
                    .live_turns
                    .get_mut(&thread_id)
                    .map(|live| live.record_plan_update(explanation, steps, now_ms));
                if let Some((plan, item)) = recorded {
                    self.flush_pending_deltas(thread_id);
                    self.broadcast_change(
                        thread_id,
                        ThreadChange::TurnItemUpserted { turn_id, item },
                    );
                    self.broadcast_change(thread_id, ThreadChange::PlanUpdated { plan });
                    self.enqueue_persist_live_turn(thread_id);
                }
            }
            _ => {}
        }
    }

    /// Applies structured tool-call lifecycle and output-delta events onto the active live turn.
    fn receive_tool_call_event(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        turn: ActiveTurn,
        event: ProviderEvent,
        now_ms: i64,
    ) {
        match event {
            ProviderEvent::ToolCallStarted {
                turn_id,
                call_id,
                kind,
                tool_name,
                title,
                command,
                input,
            } if turn_id == turn.id => {
                let started = self.live_turns.get_mut(&thread_id).map(|live| {
                    live.start_tool_call(call_id, kind, tool_name, title, command, input, now_ms)
                });
                if let Some(item) = started {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item);
                }
            }
            ProviderEvent::ToolCallUpdated {
                turn_id,
                call_id,
                kind,
                title,
                command,
                input,
                status,
            } if turn_id == turn.id => {
                let updated = self.live_turns.get_mut(&thread_id).and_then(|live| {
                    live.update_tool_call(&call_id, kind, title, command, input, status, now_ms)
                });
                if let Some(item) = updated {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item);
                }
            }
            ProviderEvent::ToolCallOutputDelta {
                turn_id,
                call_id,
                chunk,
            } if turn_id == turn.id && !chunk.is_empty() => {
                let changed = self
                    .live_turns
                    .get_mut(&thread_id)
                    .is_some_and(|live| live.push_tool_output_delta(&call_id, &chunk));
                if changed {
                    self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
                }
            }
            ProviderEvent::ToolCallCompleted {
                turn_id,
                call_id,
                status,
                output,
                result,
                exit_code,
                error,
            } if turn_id == turn.id => {
                let secrets = active_secret_values_for_thread(&self.connections, thread_id);
                if let Some(item) = self.live_turns.get_mut(&thread_id).and_then(|live| {
                    live.complete_tool_call(
                        &call_id, status, output, result, exit_code, error, secrets, now_ms,
                    )
                }) {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item);
                }
            }
            _ => {}
        }
    }

    /// Applies session binding, turn lifecycle transitions, and interaction request events.
    fn receive_turn_lifecycle_event(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        event: ProviderEvent,
        now_ms: i64,
    ) {
        match event {
            ProviderEvent::SessionBound {
                turn_id,
                native_session_id,
            } if turn_id == turn.id => {
                self.confirm_in_flight_handoff_delivered(thread_id, turn_id);
                let bound_session = native_session_id.clone();
                self.enqueue_store_write(move |store| {
                    store.bind_session(thread_id, &bound_session)
                });
                if let Some(meta) = self.thread_meta.get_mut(&thread_id) {
                    meta.native_session_id = Some(native_session_id);
                    let change = ThreadChange::ProviderBindingUpdated {
                        provider: meta.provider.clone(),
                        instance_id: meta.instance_id.clone(),
                        instance_display_name: meta.instance_display_name.clone(),
                        instance_accent_color: meta.instance_accent_color,
                        instance_deleted: false,
                        native_session_id: meta.native_session_id.clone(),
                    };
                    self.broadcast_change(thread_id, change);
                }
            }
            ProviderEvent::TurnStarted { turn_id }
                if turn_id == turn.id && turn.status == TurnStatus::Starting =>
            {
                self.confirm_in_flight_handoff_delivered(thread_id, turn_id);
                self.flush_pending_deltas(thread_id);
                self.set_status(
                    thread_id,
                    turn_id,
                    TurnStatusUpdate {
                        status: TurnStatus::Running,
                        queue: None,
                        error: None,
                        failure: None,
                        completed_at: None,
                    },
                );
            }
            ProviderEvent::InteractionOpened { request }
                if request.turn_id == turn.id
                    && !self.shutting_down
                    && turn.status != TurnStatus::Stopping
                    && self.connections.get(&thread_id).is_some_and(|conn| {
                        !conn
                            .requests
                            .iter()
                            .any(|existing| existing.id == request.id)
                    }) =>
            {
                self.handle_interaction_opened(thread_id, request, now_ms);
            }
            ProviderEvent::InteractionClosed { request_id } => {
                self.close_request(thread_id, request_id);
            }
            ProviderEvent::TurnFinished {
                turn_id,
                status,
                error,
                failure,
            } if turn_id == turn.id && status.is_terminal() => {
                let resolved_error =
                    if self.shutting_down && status == TurnStatus::Interrupted && error.is_none() {
                        Some(
                            if turn.status == TurnStatus::Starting {
                                INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                            } else {
                                INTERRUPTED_BY_EXIT_REASON
                            }
                            .into(),
                        )
                    } else {
                        error
                    };
                self.finish(thread_id, turn_id, status, resolved_error, failure);
            }
            _ => {}
        }
    }

    /// Computes a redacted failure detail and numbered error string for failed turns.
    fn build_turn_failure_detail(
        &self,
        thread_id: Uuid,
        status: TurnStatus,
        error: &mut Option<String>,
        provider_failure: Option<ProviderFailure>,
    ) -> Option<FailureDetail> {
        let error_id = (status == TurnStatus::Failed).then(|| {
            diagnostics::failure(diagnostics::stage::PROVIDER, DEFAULT_TURN_FAILURE_SUMMARY)
        })?;
        let detail = build_failure_detail_with_secrets(
            provider_failure,
            error.as_deref(),
            DEFAULT_TURN_FAILURE_SUMMARY,
            error_id,
            self.active_secret_values(thread_id),
        );
        *error = Some(diagnostics::numbered_message(&detail.summary, error_id));
        Some(detail)
    }

    /// Captures in-memory model and start timestamp for a live turn usage event and defers
    /// SQLite + `UsageCoordinator` persistence off-lock.
    fn prepare_live_turn_usage_event(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        usage: TurnUsageReport,
        now_ms: i64,
    ) -> DeferredReceiveAction {
        if usage.is_empty() || self.deleting_threads.contains(&thread_id) {
            return DeferredReceiveAction::None;
        }
        let observed_model = usage
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                self.live_turns
                    .get(&thread_id)
                    .filter(|live| live.turn_id() == turn_id)
                    .and_then(|live| live.model_id().map(str::to_string))
            });
        if let Some(model_id) = observed_model.as_deref()
            && let Some(live) = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id() == turn_id)
        {
            live.set_model_id(Some(model_id.to_string()));
        }
        let live_started_at = self
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(LiveTurnState::started_at);
        DeferredReceiveAction::RecordLiveTurnUsage {
            thread_id,
            turn_id,
            observed_model,
            live_started_at,
            usage,
            now_ms,
        }
    }

    /// Updates bounded per-instance passive failure diagnostics when a turn settles.
    fn record_instance_finish_failure(
        &self,
        thread_id: Uuid,
        status: TurnStatus,
        failure_detail: Option<&FailureDetail>,
        now_ms: i64,
    ) {
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let Some(instance_id) = self.known_instance_id(thread_id) else {
            return;
        };
        inner.usage.record_instance_finish_failure(
            instance_id,
            thread_id,
            status,
            failure_detail,
            now_ms,
        );
    }

    /// Flushes queued deltas, settles open items, builds redacted failure detail when failed,
    /// enqueues terminal persistence, releases write leases, and triggers compaction hooks.
    pub(super) fn finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        mut status: TurnStatus,
        mut error: Option<String>,
        provider_failure: Option<ProviderFailure>,
    ) {
        let now_ms = now_epoch_millis();

        if status == TurnStatus::Interrupted && self.compactions.is_timed_out(thread_id, turn_id) {
            status = TurnStatus::Failed;
            if error.is_none() {
                error = Some("上下文压缩超时，已中止".into());
            }
        }
        let is_compaction_turn = self.live_turns.get(&thread_id).is_some_and(|live| {
            live.turn_id() == turn_id && live.kind() == crate::session_ops::TurnKind::Compaction
        });

        let failure_detail =
            self.build_turn_failure_detail(thread_id, status, &mut error, provider_failure);
        self.record_instance_finish_failure(thread_id, status, failure_detail.as_ref(), now_ms);

        self.flush_pending_deltas(thread_id);
        self.close_requests(thread_id);
        self.settle_turn_subagent_tracking(thread_id, turn_id, status);
        let settled_items = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(|live| live.settle_open_items(status, now_ms))
            .unwrap_or_default();
        for item in settled_items {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
        }
        if !is_compaction_turn
            && let Some(detail) = failure_detail.clone()
            && let Some(item) = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id() == turn_id)
                .map(|live| live.record_failure_item(detail, now_ms))
        {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
        }
        self.set_status(
            thread_id,
            turn_id,
            TurnStatusUpdate {
                status,
                queue: None,
                error,
                failure: failure_detail,
                completed_at: Some(now_ms),
            },
        );

        // Always release the workspace write lease synchronously when a turn settles so subscribers
        // observing terminal `TurnState` never race a lingering lease (post-turn checkpoint `after`
        // capture already ran off-lock in `connection/session.rs` prior to entering `finish`).
        self.settle_in_flight_handoff_on_finish(thread_id, turn_id, status);
        self.release_write_lease_and_promote(thread_id, Some(turn_id));
        self.on_turn_finished_compaction_hooks(thread_id, turn_id);

        // Clean up any orphaned `capturing` baseline ref off-lock without retaining the write lease.
        self.spawn_orphaned_before_checkpoint_cleanup(thread_id, turn_id);
    }
}
