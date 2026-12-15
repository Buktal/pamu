//! Provider event intake, coalesced streaming timer callbacks, and terminal turn settlement.
//! Consolidates all provider-driven state transitions (`receive`, `finish`, and live timers)
//! inside one runtime submodule.

use std::sync::Weak;

use pamu_provider_api::{ProviderEvent, ProviderFailure, ProviderNotice};
use uuid::Uuid;

use crate::{
    RuntimeError, diagnostics,
    model::{ThreadChange, TurnItem, TurnStatus},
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
    state::{ActiveTurn, RuntimeInner, State},
};

impl State {
    /// Handles the periodic ~90ms batch timer callback by broadcasting coalesced streaming deltas.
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
        let _ = self.flush_pending_deltas(thread_id);
    }

    /// Handles the periodic ~2s checkpoint timer callback by persisting dirty live turn state to SQLite.
    fn on_checkpoint_timer(&mut self, thread_id: Uuid, turn_id: Uuid) {
        let still_dirty = self
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
            .map(LiveTurnState::is_dirty_for_disk);
        let Some(dirty) = still_dirty else {
            return;
        };
        if let Some(timers) = self.live_turn_timers.get_mut(&thread_id) {
            timers.checkpoint = None;
        }
        if dirty && let Err(error) = self.persist_live_turn(thread_id) {
            diagnostics::failure(diagnostics::stage::STORAGE, error.summary());
        }
    }

    /// Schedules one-shot batch broadcast and periodic checkpoint timers for `thread_id` if not already armed.
    fn ensure_live_timers(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        turn_id: Uuid,
    ) {
        let Some(live) = self
            .live_turns
            .get(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
        else {
            return;
        };
        let (has_batch, has_checkpoint) = self
            .live_turn_timers
            .get(&thread_id)
            .map(|timers| (timers.batch.is_some(), timers.checkpoint.is_some()))
            .unwrap_or((false, false));
        let arm_batch = !has_batch && live.has_pending_deltas();
        let arm_checkpoint = !has_checkpoint && live.is_dirty_for_disk();

        if arm_batch {
            let weak = weak_inner.clone();
            let delay = streaming.batch_interval;
            let handle = tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Some(inner) = weak.upgrade() {
                    inner.state.lock().await.on_batch_timer(thread_id, turn_id);
                }
            })
            .abort_handle();
            self.live_turn_timers
                .entry(thread_id)
                .or_default()
                .set_batch(handle);
        }
        if arm_checkpoint {
            let weak = weak_inner.clone();
            let delay = streaming.checkpoint_interval;
            let handle = tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                if let Some(inner) = weak.upgrade() {
                    inner
                        .state
                        .lock()
                        .await
                        .on_checkpoint_timer(thread_id, turn_id);
                }
            })
            .abort_handle();
            self.live_turn_timers
                .entry(thread_id)
                .or_default()
                .set_checkpoint(handle);
        }
    }

    /// Flushes queued streaming deltas, broadcasts one `TurnItemUpserted` event, and checkpoints to SQLite.
    pub(super) fn upsert_turn_item_and_persist(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        item: TurnItem,
    ) -> Result<(), RuntimeError> {
        self.flush_pending_deltas(thread_id)?;
        self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
        self.persist_live_turn(thread_id)
    }

    /// Sanitizes, records, logs, and broadcasts one non-fatal `ProviderNotice` emitted by an adapter.
    fn receive_provider_notice(
        &mut self,
        thread_id: Uuid,
        turn_id: Option<Uuid>,
        notice: ProviderNotice,
    ) -> Result<(), RuntimeError> {
        let known_secrets = self
            .connections
            .get(&thread_id)
            .map(|conn| conn.active_secret_values.as_slice())
            .unwrap_or(&[]);
        let sanitized = sanitize_provider_notice(notice, known_secrets);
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
        )?;
        Ok(())
    }

    /// Handles connection-scoped metadata/telemetry events, returning `Some(event)` when turn-level routing is still needed.
    fn receive_connection_event(
        &mut self,
        thread_id: Uuid,
        event: ProviderEvent,
    ) -> Result<Option<ProviderEvent>, RuntimeError> {
        match event {
            ProviderEvent::CatalogUpdated {
                models,
                slash_commands,
            } => {
                if let Some(conn) = self.connections.get(&thread_id) {
                    let key = build_catalog_cache_key(&conn.provider_settings, &conn.workspace);
                    self.catalog_cache
                        .merge_live_update(&key, models, slash_commands);
                }
                Ok(None)
            }
            ProviderEvent::CapabilitiesUpdated { capabilities } => {
                if let Some(conn) = self.connections.get_mut(&thread_id) {
                    conn.negotiated_capabilities = Some(capabilities);
                    conn.supports_hot_switch_model = capabilities.hot_switch_model;
                    conn.supports_hot_switch_permission = capabilities.hot_switch_permission;
                    if let Some(inner) = self.weak_inner.upgrade() {
                        inner.record_negotiated_probe_capabilities(
                            &conn.provider_settings,
                            capabilities,
                        );
                    }
                }
                self.broadcast_change(
                    thread_id,
                    ThreadChange::CapabilitiesUpdated { capabilities },
                )?;
                Ok(None)
            }
            ProviderEvent::Notice { turn_id, notice } => {
                self.receive_provider_notice(thread_id, turn_id, notice)?;
                Ok(None)
            }
            ProviderEvent::ContextUsageUpdated { usage, .. } => {
                self.compactions.mark_usage_seen(thread_id);
                let next_seq = self.current_seq(thread_id)? + 1;
                self.store.with_writer_sync(|store| {
                    store.update_thread_context_usage(thread_id, Some(&usage), false, next_seq)
                })?;
                self.publish_metadata_update(
                    thread_id,
                    next_seq,
                    ThreadChange::ContextUsageUpdated {
                        usage: Some(usage),
                        pending: false,
                    },
                );
                Ok(None)
            }
            ProviderEvent::TurnUsageRecorded { turn_id, usage } => {
                self.record_live_turn_usage(thread_id, turn_id, usage, now_epoch_millis())?;
                Ok(None)
            }
            ProviderEvent::QuotaWindowsUpdated { windows } => {
                if !windows.is_empty()
                    && let Some(inner) = self.weak_inner.upgrade()
                    && let Ok(thread_record) =
                        self.store.with_reader_sync(|store| store.thread(thread_id))
                {
                    inner.record_instance_quota_windows(&thread_record.instance_id, windows, false);
                }
                Ok(None)
            }
            other => Ok(Some(other)),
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
    ) -> Result<(), RuntimeError> {
        if self
            .connections
            .get(&thread_id)
            .is_none_or(|c| c.generation != generation)
        {
            return Ok(());
        }
        let Some(event) = self.receive_connection_event(thread_id, event)? else {
            return Ok(());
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
                    return Ok(());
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
    ) -> Result<(), RuntimeError> {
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
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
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
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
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
                    self.flush_pending_deltas(thread_id)?;
                    self.broadcast_change(
                        thread_id,
                        ThreadChange::TurnItemUpserted { turn_id, item },
                    )?;
                    self.broadcast_change(thread_id, ThreadChange::PlanUpdated { plan })?;
                    self.persist_live_turn(thread_id)?;
                }
            }
            _ => {}
        }
        Ok(())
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
    ) -> Result<(), RuntimeError> {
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
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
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
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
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
                let completed = self.live_turns.get_mut(&thread_id).and_then(|live| {
                    live.complete_tool_call(
                        &call_id, status, output, result, exit_code, error, now_ms,
                    )
                });
                if let Some(item) = completed {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Applies session binding, turn lifecycle transitions, and interaction request events.
    fn receive_turn_lifecycle_event(
        &mut self,
        thread_id: Uuid,
        turn: ActiveTurn,
        event: ProviderEvent,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        match event {
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            } if turn_id == turn.id => {
                self.confirm_in_flight_handoff_delivered(thread_id, turn_id);
                self.store
                    .with_writer_sync(|store| store.bind_session(thread_id, &native_session))?;
                if let Ok(updated) = self.store.with_reader_sync(|store| store.thread(thread_id)) {
                    let _ = self.broadcast_change(
                        thread_id,
                        ThreadChange::ProviderBindingUpdated {
                            provider: updated.provider,
                            instance_id: updated.instance_id,
                            instance_display_name: updated.instance_display_name,
                            instance_accent_color: updated.instance_accent_color,
                            instance_deleted: false,
                            native_session: updated.native_session,
                        },
                    );
                }
            }
            ProviderEvent::TurnStarted { turn_id }
                if turn_id == turn.id && turn.status == TurnStatus::Starting =>
            {
                self.confirm_in_flight_handoff_delivered(thread_id, turn_id);
                self.flush_pending_deltas(thread_id)?;
                self.set_status(
                    thread_id,
                    turn_id,
                    TurnStatus::Running,
                    None,
                    None,
                    None,
                    None,
                )?;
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
                self.flush_pending_deltas(thread_id)?;
                let seq = self.broadcast_change(
                    thread_id,
                    ThreadChange::InteractionOpened {
                        request: request.clone(),
                    },
                )?;
                if self
                    .live_turns
                    .get(&thread_id)
                    .is_some_and(LiveTurnState::is_dirty_for_disk)
                {
                    self.persist_live_turn(thread_id)?;
                } else {
                    self.store
                        .with_writer_sync(|store| store.persist_seq_only(thread_id, seq, now_ms))?;
                }
                if let Some(connection) = self.connections.get_mut(&thread_id) {
                    connection.requests.push(request);
                }
            }
            ProviderEvent::InteractionClosed { request_id } => {
                self.close_request(thread_id, request_id)?;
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
                self.finish(thread_id, turn_id, status, resolved_error, failure)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Computes a redacted failure detail and numbered error string for failed turns.
    fn build_turn_failure_detail(
        &self,
        thread_id: Uuid,
        status: TurnStatus,
        error: &mut Option<String>,
        provider_failure: Option<ProviderFailure>,
    ) -> (Option<Uuid>, Option<crate::model::FailureDetail>) {
        let error_id = (status == TurnStatus::Failed).then(|| {
            diagnostics::failure(diagnostics::stage::PROVIDER, DEFAULT_TURN_FAILURE_SUMMARY)
        });
        let Some(id) = error_id else {
            return (None, None);
        };
        let known_secrets: Vec<String> = self
            .connections
            .get(&thread_id)
            .map(|conn| conn.active_secret_values.clone())
            .unwrap_or_default();
        let detail = build_failure_detail_with_secrets(
            provider_failure,
            error.as_deref(),
            DEFAULT_TURN_FAILURE_SUMMARY,
            id,
            &known_secrets,
        );
        *error = Some(diagnostics::numbered_message(&detail.summary, id));
        (Some(id), Some(detail))
    }

    /// Updates bounded per-instance passive failure diagnostics when a turn settles.
    fn record_instance_finish_failure(
        &self,
        thread_id: Uuid,
        status: TurnStatus,
        failure_detail: Option<&crate::model::FailureDetail>,
        now_ms: i64,
    ) {
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let Ok(thread_record) = self.store.with_reader_sync(|store| store.thread(thread_id)) else {
            return;
        };
        let mut failures = inner.instance_failures.write().expect("lock poisoned");
        if let Some(detail) = failure_detail {
            if !failures.contains_key(&thread_record.instance_id)
                && failures.len() >= crate::model::MAX_PROVIDER_INSTANCES
                && let Some(oldest_key) = failures
                    .iter()
                    .min_by_key(|(_, summary)| summary.occurred_at_ms)
                    .map(|(k, _)| k.clone())
            {
                failures.remove(&oldest_key);
            }
            failures.insert(
                thread_record.instance_id,
                crate::usage::RuntimeInstanceFailureSummary {
                    category: detail.category,
                    code: detail.code.clone(),
                    summary: detail.summary.clone(),
                    error_id: detail.error_id,
                    retryable: detail.retryable,
                    reset_at_ms: detail.reset_at_ms,
                    retry_after_ms: detail.retry_after_ms,
                    occurred_at_ms: now_ms,
                    thread_id: Some(thread_id),
                },
            );
        } else if status == TurnStatus::Completed {
            failures.remove(&thread_record.instance_id);
        }
    }

    /// Flushes queued deltas, settles open items, builds redacted failure detail when failed,
    /// links provider failures to the diagnostic stream, and persists final turn state.
    pub(super) fn finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        mut status: TurnStatus,
        mut error: Option<String>,
        provider_failure: Option<ProviderFailure>,
    ) -> Result<(), RuntimeError> {
        let now_ms = now_epoch_millis();
        self.flush_pending_deltas(thread_id)?;

        if status == TurnStatus::Interrupted && self.compactions.is_timed_out(thread_id, turn_id) {
            status = TurnStatus::Failed;
            if error.is_none() {
                error = Some("上下文压缩超时，已中止".into());
            }
        }
        let is_compaction_turn = self.live_turns.get(&thread_id).is_some_and(|live| {
            live.turn_id() == turn_id && live.kind() == crate::session_ops::TurnKind::Compaction
        });

        let (error_id, failure_detail) =
            self.build_turn_failure_detail(thread_id, status, &mut error, provider_failure);
        self.record_instance_finish_failure(thread_id, status, failure_detail.as_ref(), now_ms);

        let result = (|| {
            self.close_requests(thread_id)?;
            self.settle_turn_subagent_tracking(thread_id, turn_id, status);
            let settled_items = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id() == turn_id)
                .map(|live| live.settle_open_items(status, now_ms))
                .unwrap_or_default();
            for item in settled_items {
                self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
            }
            if !is_compaction_turn
                && let Some(detail) = failure_detail.clone()
                && let Some(item) = self
                    .live_turns
                    .get_mut(&thread_id)
                    .filter(|live| live.turn_id() == turn_id)
                    .map(|live| live.record_failure_item(detail, now_ms))
            {
                self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
            }
            self.set_status(
                thread_id,
                turn_id,
                status,
                None,
                error,
                failure_detail,
                Some(now_ms),
            )
        })();

        // Always release the workspace write lease synchronously when a turn settles so subscribers
        // observing terminal `TurnState` never race a lingering lease (post-turn checkpoint `after`
        // capture already ran off-lock in `connection.rs` prior to entering `finish`).
        self.settle_in_flight_handoff_on_finish(thread_id, turn_id, status);
        self.release_write_lease_and_promote(thread_id, Some(turn_id));
        self.on_turn_finished_compaction_hooks(thread_id, turn_id);

        // If a turn failed before `connection.rs` could run `capture_after` (e.g. disconnected channel
        // on `try_send`), clean up any orphaned `capturing` baseline ref in the background without
        // retaining the write lease.
        if let Some(hook) = self.orphaned_before_checkpoint_hook(thread_id, turn_id) {
            tokio::spawn(async move {
                hook.abort_before(thread_id, turn_id).await;
            });
        }

        result.inspect_err(|_| {
            diagnostics::failure_with_id(
                diagnostics::stage::RUNTIME,
                error_id.unwrap_or_else(Uuid::new_v4),
                "无法保存轮次终态",
            );
        })
    }

    /// Checks whether an active turn about to settle needs an off-lock post-turn `after` checkpoint
    /// capture (or timeout-backoff recovery probe) before terminal `TurnState` and write-lease release.
    pub(super) fn prepare_post_turn_checkpoint(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
    ) -> Option<std::sync::Arc<dyn super::hooks::CheckpointLifecycleHook>> {
        if !status.is_terminal() || self.shutting_down || self.deleting_threads.contains(&thread_id)
        {
            return None;
        }
        let inner = self.weak_inner.upgrade()?;
        let hook = inner
            .checkpoint_hook
            .read()
            .expect("lock poisoned")
            .clone()?;
        let record = self
            .store
            .with_reader_sync(|store| store.turn_checkpoint(thread_id, turn_id))
            .ok()
            .flatten()?;
        let should_run = match record.status {
            crate::checkpoints::CheckpointStatus::Capturing => true,
            crate::checkpoints::CheckpointStatus::SkippedTimeout => {
                hook.is_execution_root_in_timeout_backoff(&record.execution_root)
            }
            _ => false,
        };
        should_run.then_some(hook)
    }

    /// Returns the checkpoint hook when `turn_id` still holds an unfinalized `capturing` row after
    /// `finish` (e.g. immediate dispatch failure or shutdown) so its orphaned `before` ref can be cleaned.
    fn orphaned_before_checkpoint_hook(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Option<std::sync::Arc<dyn super::hooks::CheckpointLifecycleHook>> {
        if self.deleting_threads.contains(&thread_id) {
            return None;
        }
        let record = self
            .store
            .with_reader_sync(|store| store.turn_checkpoint(thread_id, turn_id))
            .ok()
            .flatten()?;
        if record.status != crate::checkpoints::CheckpointStatus::Capturing {
            return None;
        }
        let inner = self.weak_inner.upgrade()?;
        inner.checkpoint_hook.read().expect("lock poisoned").clone()
    }

    /// Broadcasts deferred post-turn `TurnCheckpointUpdated` summaries right after terminal `TurnState`
    /// and write-lease release so subscribers never see a checkpoint before the turn settles.
    pub(super) fn broadcast_turn_checkpoints(
        &mut self,
        thread_id: Uuid,
        updates: Vec<(Uuid, crate::checkpoints::TurnCheckpointSummary)>,
    ) {
        if updates.is_empty() || self.deleting_threads.contains(&thread_id) {
            return;
        }
        let now_ms = now_epoch_millis();
        for (turn_id, summary) in updates {
            if let Ok(seq) = self.broadcast_change(
                thread_id,
                ThreadChange::TurnCheckpointUpdated {
                    turn_id,
                    checkpoint: Some(Box::new(summary)),
                },
            ) {
                let _ = self
                    .store
                    .with_writer_sync(|store| store.persist_seq_only(thread_id, seq, now_ms));
            }
        }
    }
}
