//! Drives provider connections and settles their active turns when they end.
//! Connection tasks do not keep the runtime alive and perform all SQLite I/O outside `Mutex<State>`.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderNotice, ProviderSession,
    SessionContext, SubagentItemDelta, SubagentLifecycleUpdate, SubagentStatus, TurnStatus,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    checkpoints::{CheckpointStatus, TurnCheckpointSummary},
    model::ThreadChange,
    redaction::redact_secrets_with_values,
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
    support::now_epoch_millis,
    turn::{
        subagent::{
            merge_subagent_delta_item, merge_subagent_lifecycle_item, subagent_item_identity,
        },
        terminal::truncate_utf8_head,
    },
};

use super::{
    AgentRuntime,
    dispatch::DeferredReceiveAction,
    state::{ActiveTurn, RuntimeInner, State, TrackedSubagentState},
};

/// Maximum wait for the provider to acknowledge an interrupt before forced settlement.
pub const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

/// Bounded wait for a deleted thread's active provider session to terminate before deleting SQLite rows.
const THREAD_DELETE_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(5);

/// Maximum UTF-8 byte length retained on diagnostic notice detail strings broadcast to logs and UI.
pub(in crate::runtime) const MAX_PROVIDER_NOTICE_DETAIL_BYTES: usize = 512;

/// Maximum UTF-8 byte length retained on notice entity names (such as MCP server names).
const MAX_PROVIDER_NOTICE_NAME_BYTES: usize = 128;

/// Maximum UTF-8 byte length retained on sanitized server origin URLs in notices.
const MAX_PROVIDER_NOTICE_URL_BYTES: usize = 256;

/// Maximum unsynced server names included in a remote MCP isolation notice.
const MAX_PROVIDER_NOTICE_LIST_ITEMS: usize = 16;

/// Redacts secrets from `raw`, trims whitespace, and caps output to `max_bytes` UTF-8 bytes.
fn sanitize_notice_text(raw: &str, known_secrets: &[String], max_bytes: usize) -> String {
    let redacted = redact_secrets_with_values(raw.trim(), known_secrets);
    let (bounded, _) = truncate_utf8_head(&redacted, max_bytes);
    bounded
}

/// Scrubs known credentials and bounds verbose upstream detail strings on a `ProviderNotice`.
pub(in crate::runtime) fn sanitize_provider_notice(
    notice: ProviderNotice,
    known_secrets: &[String],
) -> ProviderNotice {
    match notice {
        ProviderNotice::ModelCatalogRefreshFailed { detail } => {
            ProviderNotice::ModelCatalogRefreshFailed {
                detail: sanitize_notice_text(
                    &detail,
                    known_secrets,
                    MAX_PROVIDER_NOTICE_DETAIL_BYTES,
                ),
            }
        }
        ProviderNotice::ExternalMcpRegistrationFailed {
            server_name,
            detail,
        } => ProviderNotice::ExternalMcpRegistrationFailed {
            server_name: sanitize_notice_text(
                &server_name,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
            detail: sanitize_notice_text(&detail, known_secrets, MAX_PROVIDER_NOTICE_DETAIL_BYTES),
        },
        ProviderNotice::ExternalMcpTransportUnsupported {
            server_name,
            transport,
        } => ProviderNotice::ExternalMcpTransportUnsupported {
            server_name: sanitize_notice_text(
                &server_name,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
            transport: sanitize_notice_text(
                &transport,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
        },
        ProviderNotice::RemoteMcpIsolationNotice {
            server_url,
            unsynced_servers,
        } => ProviderNotice::RemoteMcpIsolationNotice {
            server_url: sanitize_notice_text(
                &server_url,
                known_secrets,
                MAX_PROVIDER_NOTICE_URL_BYTES,
            ),
            unsynced_servers: unsynced_servers
                .into_iter()
                .take(MAX_PROVIDER_NOTICE_LIST_ITEMS)
                .map(|name| {
                    sanitize_notice_text(&name, known_secrets, MAX_PROVIDER_NOTICE_NAME_BYTES)
                })
                .filter(|name| !name.is_empty())
                .collect(),
        },
        other => other,
    }
}

/// Interrupts an optional active turn, sends `Shutdown`, and waits up to the bounded deadline for exit.
pub(super) async fn teardown_provider_connection(
    active_turn: Option<ActiveTurn>,
    commands: mpsc::Sender<ProviderCommand>,
    mut closed: watch::Receiver<()>,
) {
    if let Some(turn) = active_turn {
        let _ = commands.try_send(ProviderCommand::Interrupt { turn_id: turn.id });
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        commands.send(ProviderCommand::Shutdown),
    )
    .await;
    let _ = tokio::time::timeout(THREAD_DELETE_SHUTDOWN_DEADLINE, closed.changed()).await;
}

/// Owns one provider connection and signals the runtime when it closes.
pub(super) struct ConnectionTask {
    pub runtime: Weak<RuntimeInner>,
    pub thread_id: Uuid,
    pub generation: Uuid,
    pub provider: Arc<dyn ProviderAdapter>,
    pub context: SessionContext,
    pub input: mpsc::Receiver<ProviderCommand>,
    pub _close_signal: watch::Sender<()>,
}

/// Captures a turn's post-turn `after` checkpoint off-lock while the turn still legitimately holds
/// its write lease, returning deferred `TurnCheckpointUpdated` summaries for synchronous broadcast
/// immediately after terminal `TurnState` and write-lease release.
async fn capture_post_turn_checkpoint_if_needed(
    runtime: &Arc<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
) -> Vec<(Uuid, TurnCheckpointSummary)> {
    if !status.is_terminal() {
        return Vec::new();
    }
    let Some(hook) = runtime.checkpoint_hook() else {
        return Vec::new();
    };
    let eligible = {
        let state = runtime.state.lock().await;
        !state.shutting_down
            && !state.deleting_threads.contains(&thread_id)
            && state
                .connections
                .get(&thread_id)
                .filter(|connection| connection.generation == generation)
                .and_then(|connection| connection.turn)
                .is_some_and(|turn| turn.id == turn_id)
    };
    if !eligible {
        return Vec::new();
    }
    let record = runtime
        .store
        .read(move |store| store.turn_checkpoint(thread_id, turn_id))
        .await
        .ok()
        .flatten();
    let should_run = record.is_some_and(|row| match row.status {
        CheckpointStatus::Capturing => true,
        CheckpointStatus::SkippedTimeout => {
            hook.is_execution_root_in_timeout_backoff(&row.execution_root)
        }
        _ => false,
    });
    if !should_run {
        return Vec::new();
    }
    hook.capture_after(thread_id, turn_id, status).await
}

/// Executes any off-lock SQLite / `UsageCoordinator` side effect produced by `State::receive`.
async fn run_deferred_receive_action(
    runtime: &Arc<RuntimeInner>,
    action: DeferredReceiveAction,
) -> Result<(), RuntimeError> {
    match action {
        DeferredReceiveAction::None => Ok(()),
        DeferredReceiveAction::RecordLiveTurnUsage {
            thread_id,
            turn_id,
            observed_model,
            live_started_at,
            usage,
            now_ms,
        } => {
            let (thread, db_started_at) = runtime
                .store
                .read(move |store| {
                    let thread = store.thread(thread_id)?;
                    let started_at = if live_started_at.is_some() {
                        None
                    } else {
                        store.turn(thread_id, turn_id)?.map(|turn| turn.started_at)
                    };
                    Ok((thread, started_at))
                })
                .await?;
            let final_model = observed_model.or_else(|| thread.model_id.clone());
            if let Some(model_id) = final_model.clone() {
                let _ = runtime
                    .store
                    .write(move |store| store.set_turn_model_id(thread_id, turn_id, &model_id))
                    .await;
            }
            let started_at = live_started_at.or(db_started_at).unwrap_or(now_ms);
            runtime
                .usage
                .record_live_turn_usage(thread, turn_id, final_model, started_at, usage, now_ms)
                .await
        }
        DeferredReceiveAction::UpsertDetachedSubagentLifecycle {
            thread_id,
            turn_id,
            update,
            now_ms,
        } => {
            let (_, item_id) = subagent_item_identity(turn_id, &update.native_subagent_id);
            let existing = runtime
                .store
                .read(move |store| store.load_turn_item(thread_id, turn_id, &item_id))
                .await?;
            let item = merge_subagent_lifecycle_item(existing.as_ref(), turn_id, &update, now_ms);
            persist_detached_subagent_item(runtime, thread_id, turn_id, item, now_ms).await
        }
        DeferredReceiveAction::UpsertDetachedSubagentDelta {
            thread_id,
            turn_id,
            delta,
            now_ms,
        } => {
            let (_, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
            let existing = runtime
                .store
                .read(move |store| store.load_turn_item(thread_id, turn_id, &item_id))
                .await?;
            let item = merge_subagent_delta_item(existing.as_ref(), turn_id, &delta, now_ms);
            persist_detached_subagent_item(runtime, thread_id, turn_id, item, now_ms).await
        }
    }
}

/// Broadcasts and persists one detached subagent summary item after off-lock SQLite merge.
async fn persist_detached_subagent_item(
    runtime: &RuntimeInner,
    thread_id: Uuid,
    turn_id: Uuid,
    item: crate::model::TurnItem,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let persist = {
        let mut state = runtime.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Ok(());
        }
        state.flush_pending_deltas(thread_id);
        let seq = state.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id,
                item: item.clone(),
            },
        );
        state.enqueue_store_write(move |store| {
            store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
        });
        state.take_persist_batch()
    };
    persist.finish(runtime).await
}

/// Settles any non-terminal subagent items drained from a disconnecting or torn-down connection
/// without holding `Mutex<State>` across SQLite I/O.
pub(in crate::runtime) async fn settle_drained_connection_subagents(
    runtime: &RuntimeInner,
    thread_id: Uuid,
    entries: Vec<(Uuid, String, SubagentStatus)>,
    now_ms: i64,
) {
    if entries.is_empty() {
        return;
    }
    let loaded = runtime
        .store
        .read(move |store| {
            let mut updated = Vec::new();
            for (turn_id, native_subagent_id, tracked_status) in entries {
                let (_, item_id) = subagent_item_identity(turn_id, &native_subagent_id);
                let Some(mut item) = store.load_turn_item(thread_id, turn_id, &item_id)? else {
                    continue;
                };
                if let crate::model::TurnItem::SubagentSummary {
                    status,
                    can_cancel,
                    ended_at,
                    ..
                } = &mut item
                {
                    if status.is_terminal() {
                        continue;
                    }
                    *status = if tracked_status == SubagentStatus::Idle {
                        SubagentStatus::Completed
                    } else {
                        SubagentStatus::Interrupted
                    };
                    *can_cancel = false;
                    if ended_at.is_none() {
                        *ended_at = Some(now_ms);
                    }
                }
                updated.push((turn_id, item));
            }
            Ok(updated)
        })
        .await;
    let Ok(items) = loaded else {
        return;
    };
    if items.is_empty() {
        return;
    }
    let persist = {
        let mut state = runtime.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        for (turn_id, item) in items {
            let seq = state.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id,
                    item: item.clone(),
                },
            );
            state.enqueue_store_write(move |store| {
                store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
            });
        }
        state.take_persist_batch()
    };
    let _ = persist.finish(runtime).await;
}

/// Opens the provider and settles an active turn if the connection ends.
pub(super) async fn run_connection(task: ConnectionTask) {
    let ConnectionTask {
        runtime,
        thread_id,
        generation,
        provider,
        context,
        input,
        _close_signal,
    } = task;
    let fg_guard = runtime.upgrade().map(|inner| {
        inner
            .probe_coordinator
            .begin_foreground(context.launch.effective_instance_id())
    });
    let connected = provider.connect(context).await;
    drop(fg_guard);
    let (reason, closing) = match connected {
        Ok(session) => forward_messages(session, input, &runtime, thread_id, generation).await,
        Err(error) => (error.to_string(), false),
    };
    let Some(runtime) = runtime.upgrade() else {
        return;
    };
    let pending_turn = {
        let state = runtime.state.lock().await;
        state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
    };
    let checkpoint_updates = if let Some(turn) = pending_turn
        && !closing
    {
        let status = if turn.status == TurnStatus::Stopping {
            TurnStatus::Interrupted
        } else {
            TurnStatus::Failed
        };
        capture_post_turn_checkpoint_if_needed(&runtime, thread_id, generation, turn.id, status)
            .await
    } else {
        Vec::new()
    };
    let (persist, drained_subagents) = {
        let mut state = runtime.state.lock().await;
        let Some(connection) = state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
        else {
            return;
        };
        if let Some(turn) = connection.turn {
            let (status, error) = if closing {
                let reason = if turn.status == TurnStatus::Starting {
                    INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                } else {
                    INTERRUPTED_BY_EXIT_REASON
                };
                (TurnStatus::Interrupted, Some(reason.into()))
            } else if turn.status == TurnStatus::Stopping {
                (TurnStatus::Interrupted, None)
            } else {
                (TurnStatus::Failed, Some(reason))
            };
            state.finish(thread_id, turn.id, status, error, None);
            state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
        }
        let drained = state.drain_connection_subagents(thread_id);
        state.connections.remove(&thread_id);
        (state.take_persist_batch(), drained)
    };
    let _ = persist.finish(&runtime).await;
    settle_drained_connection_subagents(&runtime, thread_id, drained_subagents, now_epoch_millis())
        .await;
}

/// Relays commands and provider events until either end closes or fails.
async fn forward_messages(
    mut session: ProviderSession,
    mut input: mpsc::Receiver<ProviderCommand>,
    runtime: &Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
) -> (String, bool) {
    let mut closing = false;
    let reason = loop {
        tokio::select! {
            command = input.recv(), if !closing => {
                let command = command.unwrap_or(ProviderCommand::Shutdown);
                closing = matches!(command, ProviderCommand::Shutdown);
                if session.commands.send_timeout(command, Duration::from_secs(5)).await.is_err() {
                    break "Provider 无法接收命令".into();
                }
            }
            event = session.events.recv() => match event {
                Some(ProviderEvent::Disconnected { reason }) => break reason,
                Some(event) => {
                    let Some(runtime_arc) = runtime.upgrade() else {
                        break "Pamu 会话已关闭".into();
                    };
                    let checkpoint_updates = match &event {
                        ProviderEvent::TurnFinished {
                            turn_id, status, ..
                        } if status.is_terminal() => {
                            capture_post_turn_checkpoint_if_needed(
                                &runtime_arc,
                                thread_id,
                                generation,
                                *turn_id,
                                *status,
                            )
                            .await
                        }
                        _ => Vec::new(),
                    };
                    let streaming = runtime_arc.options.streaming;
                    let (deferred, persist) = {
                        let mut state = runtime_arc.state.lock().await;
                        let deferred = state.receive(runtime, streaming, thread_id, generation, event);
                        state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
                        (deferred, state.take_persist_batch())
                    };
                    if persist.has_committed_turns() {
                        if let Err(error) = persist.finish(&runtime_arc).await {
                            break error.to_string();
                        }
                    } else {
                        persist.detach_with_logging();
                    }
                    if let Err(error) = run_deferred_receive_action(&runtime_arc, deferred).await {
                        break error.to_string();
                    }
                }
                None => break "Provider 连接已关闭".into(),
            }
        }
    };
    (reason, closing)
}

/// Settles a turn and reclaims its connection when the default 15-second interrupt deadline expires.
pub(super) async fn stop_watchdog(
    inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
) {
    stop_watchdog_after(inner, thread_id, generation, turn_id, INTERRUPT_DEADLINE).await;
}

/// Settles a turn and reclaims its connection when a custom interrupt watchdog `deadline` expires.
pub(super) async fn stop_watchdog_after(
    inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    deadline: Duration,
) {
    sleep_until(Instant::now() + deadline).await;
    let Some(inner) = inner.upgrade() else {
        return;
    };
    let still_stopping = {
        let state = inner.state.lock().await;
        state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
            .is_some_and(|turn| turn.id == turn_id && turn.status == TurnStatus::Stopping)
    };
    if !still_stopping {
        return;
    }
    let checkpoint_updates = capture_post_turn_checkpoint_if_needed(
        &inner,
        thread_id,
        generation,
        turn_id,
        TurnStatus::Interrupted,
    )
    .await;
    let (persist, drained_subagents) = {
        let mut state = inner.state.lock().await;
        let Some(connection) = state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
        else {
            return;
        };
        if !connection
            .turn
            .is_some_and(|turn| turn.id == turn_id && turn.status == TurnStatus::Stopping)
        {
            return;
        }
        state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None);
        state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
        let drained = state.drain_connection_subagents(thread_id);
        state.connections.remove(&thread_id);
        (state.take_persist_batch(), drained)
    };
    let _ = persist.finish(&inner).await;
    settle_drained_connection_subagents(&inner, thread_id, drained_subagents, now_epoch_millis())
        .await;
}

impl State {
    /// Projects one incoming `SubagentLifecycleUpdate` directly onto `TurnItem::SubagentSummary`
    /// and tracks live non-terminal subagent activity on the owning connection for keep-alive.
    pub(in crate::runtime) fn receive_subagent_lifecycle(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
        now_ms: i64,
    ) -> DeferredReceiveAction {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            if update.status.is_terminal() {
                conn.subagent_states.remove(&update.native_subagent_id);
            } else {
                conn.subagent_states.insert(
                    update.native_subagent_id.clone(),
                    TrackedSubagentState {
                        turn_id,
                        status: update.status,
                        can_cancel: update.status.is_active() && update.can_cancel,
                    },
                );
            }
        }
        if let Some(live) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
        {
            let item = live.upsert_subagent_summary(&update, now_ms);
            self.upsert_turn_item_and_persist(thread_id, turn_id, item);
            return DeferredReceiveAction::None;
        }
        DeferredReceiveAction::UpsertDetachedSubagentLifecycle {
            thread_id,
            turn_id,
            update,
            now_ms,
        }
    }

    /// Projects one incoming `SubagentItemDelta` onto its parent `TurnItem::SubagentSummary` card.
    pub(in crate::runtime) fn receive_subagent_item_delta(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        delta: SubagentItemDelta,
        now_ms: i64,
    ) -> DeferredReceiveAction {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.subagent_states
                .entry(delta.native_subagent_id.clone())
                .or_insert(TrackedSubagentState {
                    turn_id,
                    status: SubagentStatus::Running,
                    can_cancel: false,
                });
        }
        if let Some(live) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
        {
            let item = live.update_subagent_step_summary(&delta, now_ms);
            self.upsert_turn_item_and_persist(thread_id, turn_id, item);
            return DeferredReceiveAction::None;
        }
        DeferredReceiveAction::UpsertDetachedSubagentDelta {
            thread_id,
            turn_id,
            delta,
            now_ms,
        }
    }

    /// Synchronizes connection subagent keep-alive entries after a parent turn settles.
    pub(in crate::runtime) fn settle_turn_subagent_tracking(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        terminal_status: TurnStatus,
    ) {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.subagent_states.retain(|_, state| {
                state.turn_id != turn_id
                    || (state.status == SubagentStatus::Idle
                        && terminal_status == TurnStatus::Completed)
            });
        }
    }

    /// Drains tracked non-terminal subagent entries from `thread_id`'s connection for off-lock settlement.
    pub(in crate::runtime) fn drain_connection_subagents(
        &mut self,
        thread_id: Uuid,
    ) -> Vec<(Uuid, String, SubagentStatus)> {
        self.connections
            .get_mut(&thread_id)
            .map(|conn| {
                conn.subagent_states
                    .drain()
                    .map(|(native_id, state)| (state.turn_id, native_id, state.status))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Returns whether `thread_id` has an active (`pending`/`running`/`waiting`) native subagent.
    pub(in crate::runtime) fn has_active_subagents(&self, thread_id: Uuid) -> bool {
        self.connections.get(&thread_id).is_some_and(|conn| {
            conn.subagent_states
                .values()
                .any(|state| state.status.is_active())
        })
    }
}

impl AgentRuntime {
    /// Returns whether `thread_id` currently owns a live provider connection handle.
    #[doc(hidden)]
    pub async fn has_live_connection(&self, thread_id: Uuid) -> bool {
        self.inner
            .state
            .lock()
            .await
            .connections
            .contains_key(&thread_id)
    }

    /// Reclaims idle provider connections older than `max_idle`, preserving any connection with
    /// an active turn, pending interaction, or active native subagent, and returns the count.
    #[doc(hidden)]
    pub async fn reclaim_idle_connections(&self, max_idle: Duration) -> usize {
        let now = std::time::Instant::now();
        let stale = {
            let mut state = self.inner.state.lock().await;
            let candidate_ids: Vec<Uuid> = state
                .connections
                .iter()
                .filter(|(thread_id, conn)| {
                    conn.turn.is_none()
                        && conn.requests.is_empty()
                        && now.saturating_duration_since(conn.last_activity_at) >= max_idle
                        && !state.has_active_subagents(**thread_id)
                })
                .map(|(&thread_id, _)| thread_id)
                .collect();
            let mut removed = Vec::with_capacity(candidate_ids.len());
            for thread_id in candidate_ids {
                let drained = state.drain_connection_subagents(thread_id);
                if let Some(conn) = state.connections.remove(&thread_id) {
                    removed.push((thread_id, conn.commands, conn.closed, drained));
                }
            }
            state.subscriptions.retain(|_, tx| tx.receiver_count() > 0);
            let s = &mut *state;
            s.thread_seqs.retain(|id, _| {
                s.connections.contains_key(id)
                    || s.live_turns.contains_key(id)
                    || s.pre_dispatch_turns.contains_key(id)
                    || s.committing_turns.contains_key(id)
                    || s.subscriptions.contains_key(id)
            });
            removed
        };
        let count = stale.len();
        let now_ms = now_epoch_millis();
        for (thread_id, commands, closed, drained) in stale {
            settle_drained_connection_subagents(&self.inner, thread_id, drained, now_ms).await;
            tokio::spawn(teardown_provider_connection(None, commands, closed));
        }
        count
    }
}
