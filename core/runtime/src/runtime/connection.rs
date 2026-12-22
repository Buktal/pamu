//! Drives provider connections and settles their active turns when they end.
//! Connection tasks do not keep the runtime alive.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex, Weak},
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
    checkpoints::TurnCheckpointSummary,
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

/// Per-instance coordination state ensuring foreground session startups preempt and suppress
/// background probes for the same provider instance (preventing duplicate slow CLI spawns).
struct InstanceProbeSlot {
    active_foreground: usize,
    preempt_tx: watch::Sender<u64>,
}

/// Lightweight per-`instanceId` coordinator: foreground session opens acquire a RAII guard that
/// cancels in-flight background probes and suppresses new ones until foreground startup settles.
#[derive(Default)]
pub(super) struct ProbePreemptionCoordinator {
    slots: StdMutex<HashMap<String, InstanceProbeSlot>>,
}

/// RAII lease held across a foreground session open or authentication flow.
pub(super) struct ForegroundStartupGuard {
    coordinator: Arc<ProbePreemptionCoordinator>,
    instance_id: String,
}

impl Drop for ForegroundStartupGuard {
    fn drop(&mut self) {
        let mut slots = self.coordinator.slots.lock().expect("lock poisoned");
        if let Some(slot) = slots.get_mut(&self.instance_id) {
            slot.active_foreground = slot.active_foreground.saturating_sub(1);
            if slot.active_foreground == 0 && slot.preempt_tx.receiver_count() == 0 {
                slots.remove(&self.instance_id);
            }
        }
    }
}

/// Subscription handle held by one background probe so it aborts immediately on foreground preemption.
pub(super) struct BackgroundProbeTicket {
    rx: watch::Receiver<u64>,
}

impl BackgroundProbeTicket {
    /// Resolves immediately when a foreground startup preempts this background probe.
    pub(super) async fn preempted(&mut self) {
        let _ = self.rx.changed().await;
    }
}

impl ProbePreemptionCoordinator {
    /// Marks a foreground startup active for `instance_id` and immediately signals any in-flight
    /// background probe on the same instance to yield.
    pub(super) fn begin_foreground(self: &Arc<Self>, instance_id: &str) -> ForegroundStartupGuard {
        let key = instance_id.trim().to_string();
        {
            let mut slots = self.slots.lock().expect("lock poisoned");
            let slot = slots.entry(key.clone()).or_insert_with(|| {
                let (tx, _) = watch::channel(0u64);
                InstanceProbeSlot {
                    active_foreground: 0,
                    preempt_tx: tx,
                }
            });
            slot.active_foreground += 1;
            let next_gen = slot.preempt_tx.borrow().wrapping_add(1);
            let _ = slot.preempt_tx.send(next_gen);
        }
        ForegroundStartupGuard {
            coordinator: Arc::clone(self),
            instance_id: key,
        }
    }

    /// Attempts to register a background probe for `instance_id`; returns `None` if suppressed
    /// because a foreground startup is already in flight for the same instance.
    pub(super) fn try_begin_background_probe(
        &self,
        instance_id: &str,
    ) -> Option<BackgroundProbeTicket> {
        let key = instance_id.trim().to_string();
        let mut slots = self.slots.lock().expect("lock poisoned");
        let slot = slots.entry(key).or_insert_with(|| {
            let (tx, _) = watch::channel(0u64);
            InstanceProbeSlot {
                active_foreground: 0,
                preempt_tx: tx,
            }
        });
        if slot.active_foreground > 0 {
            return None;
        }
        let mut rx = slot.preempt_tx.subscribe();
        rx.borrow_and_update();
        Some(BackgroundProbeTicket { rx })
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
    let hook = {
        let state = runtime.state.lock().await;
        let matching_turn = state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
            .is_some_and(|turn| turn.id == turn_id);
        if !matching_turn {
            return Vec::new();
        }
        state.prepare_post_turn_checkpoint(thread_id, turn_id, status)
    };
    let Some(hook) = hook else {
        return Vec::new();
    };
    hook.capture_after(thread_id, turn_id, status).await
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
        let _ = state.finish(thread_id, turn.id, status, error, None);
        state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
    }
    let _ = state.settle_connection_subagents(thread_id, now_epoch_millis());
    state.connections.remove(&thread_id);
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
                    let mut state = runtime_arc.state.lock().await;
                    if let Err(error) =
                        state.receive(runtime, streaming, thread_id, generation, event)
                    {
                        break error.to_string();
                    }
                    state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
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
    let _ = state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None);
    state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
    let _ = state.settle_connection_subagents(thread_id, now_epoch_millis());
    state.connections.remove(&thread_id);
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
    ) -> Result<(), RuntimeError> {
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
            return self.upsert_turn_item_and_persist(thread_id, turn_id, item);
        }
        let (_, item_id) = subagent_item_identity(turn_id, &update.native_subagent_id);
        let existing = self
            .store
            .with_reader_sync(|store| store.load_turn_item(thread_id, turn_id, &item_id))?;
        let item = merge_subagent_lifecycle_item(existing.as_ref(), turn_id, &update, now_ms);
        self.flush_pending_deltas(thread_id)?;
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id,
                item: item.clone(),
            },
        )?;
        self.store.with_writer_sync(|store| {
            store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
        })
    }

    /// Projects one incoming `SubagentItemDelta` onto its parent `TurnItem::SubagentSummary` card.
    pub(in crate::runtime) fn receive_subagent_item_delta(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        delta: SubagentItemDelta,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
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
            return self.upsert_turn_item_and_persist(thread_id, turn_id, item);
        }
        let (_, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
        let existing = self
            .store
            .with_reader_sync(|store| store.load_turn_item(thread_id, turn_id, &item_id))?;
        let item = merge_subagent_delta_item(existing.as_ref(), turn_id, &delta, now_ms);
        self.flush_pending_deltas(thread_id)?;
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id,
                item: item.clone(),
            },
        )?;
        self.store.with_writer_sync(|store| {
            store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
        })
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

    /// Settles any non-terminal subagent items tracked on an idle disconnecting connection.
    pub(in crate::runtime) fn settle_connection_subagents(
        &mut self,
        thread_id: Uuid,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let entries: Vec<(Uuid, String, SubagentStatus)> = self
            .connections
            .get_mut(&thread_id)
            .map(|conn| {
                conn.subagent_states
                    .drain()
                    .map(|(native_id, state)| (state.turn_id, native_id, state.status))
                    .collect()
            })
            .unwrap_or_default();
        for (turn_id, native_subagent_id, tracked_status) in entries {
            let (_, item_id) = subagent_item_identity(turn_id, &native_subagent_id);
            let Some(mut item) = self
                .store
                .with_reader_sync(|store| store.load_turn_item(thread_id, turn_id, &item_id))?
            else {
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
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id,
                    item: item.clone(),
                },
            )?;
            self.store.with_writer_sync(|store| {
                store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
            })?;
        }
        Ok(())
    }

    /// Returns whether `thread_id` has an active (`pending`/`running`/`waiting`) native subagent.
    pub(in crate::runtime) fn has_active_subagents(&self, thread_id: Uuid) -> bool {
        self.connections.get(&thread_id).is_some_and(|conn| {
            conn.subagent_states
                .values()
                .any(|state| state.status.is_active())
        })
    }

    /// Reclaims idle provider connections older than `max_idle`, strictly preserving any connection
    /// with an active turn, pending interaction request, or active native subagent.
    pub(in crate::runtime) fn reclaim_idle_connections_locked(
        &mut self,
        max_idle: Duration,
    ) -> Vec<Uuid> {
        let now = std::time::Instant::now();
        let candidates: Vec<Uuid> = self
            .connections
            .iter()
            .filter(|(thread_id, conn)| {
                conn.turn.is_none()
                    && conn.requests.is_empty()
                    && now.saturating_duration_since(conn.last_activity_at) >= max_idle
                    && !self.has_active_subagents(**thread_id)
            })
            .map(|(thread_id, _)| *thread_id)
            .collect();
        let now_ms = now_epoch_millis();
        for &thread_id in &candidates {
            let _ = self.settle_connection_subagents(thread_id, now_ms);
            if let Some(stale) = self.connections.remove(&thread_id) {
                tokio::spawn(teardown_provider_connection(
                    None,
                    stale.commands,
                    stale.closed,
                ));
            }
        }
        self.subscriptions.retain(|_, tx| tx.receiver_count() > 0);
        self.thread_seqs.retain(|id, _| {
            self.connections.contains_key(id)
                || self.live_turns.contains_key(id)
                || self.subscriptions.contains_key(id)
        });
        candidates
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

    /// Reclaims idle provider connections older than `max_idle` and returns the reclaimed count.
    #[doc(hidden)]
    pub async fn reclaim_idle_connections(&self, max_idle: Duration) -> usize {
        self.inner
            .state
            .lock()
            .await
            .reclaim_idle_connections_locked(max_idle)
            .len()
    }
}
