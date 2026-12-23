//! Drives provider connections and settles their active turns when they end.
//! Connection tasks do not keep the runtime alive and perform all SQLite I/O outside `Mutex<State>`.

use std::{
    collections::VecDeque,
    sync::{Arc, Weak},
    time::Duration,
};

use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderSession, SessionContext, TurnStatus,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    checkpoints::{CheckpointStatus, TurnCheckpointSummary},
    runtime::{
        AgentRuntime,
        dispatch::DeferredReceiveAction,
        state::{ActiveTurn, RuntimeInner},
    },
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
    support::now_epoch_millis,
    turn::subagent::{
        merge_subagent_delta_item, merge_subagent_lifecycle_item, subagent_item_identity,
    },
};

use super::subagents::{persist_detached_subagent_item, settle_drained_connection_subagents};

/// Maximum wait for the provider to acknowledge an interrupt before forced settlement.
pub const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

/// Bounded wait for a deleted thread's active provider session to terminate before deleting SQLite rows.
const THREAD_DELETE_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(5);

/// Interrupts an optional active turn, sends `Shutdown`, and waits up to the bounded deadline for exit.
pub(in crate::runtime) async fn teardown_provider_connection(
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
pub(in crate::runtime) struct ConnectionTask {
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
    cancel: CancellationToken,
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
    hook.capture_after(thread_id, turn_id, status, cancel).await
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
            let item = merge_subagent_lifecycle_item(existing, turn_id, &update, now_ms);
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
            let item = merge_subagent_delta_item(existing, turn_id, &delta, now_ms);
            persist_detached_subagent_item(runtime, thread_id, turn_id, item, now_ms).await
        }
    }
}

/// Outcome of opening a provider session while staying responsive to shutdown or interrupt commands.
enum ConnectOutcome {
    Connected {
        session: ProviderSession,
        buffered: VecDeque<ProviderCommand>,
    },
    Aborted {
        reason: String,
        closing: bool,
    },
}

/// Awaits `provider.connect(context)` while immediately cancelling on `Shutdown`/`Interrupt` commands
/// or runtime shutdown cancellation, buffering any earlier commands (e.g. `Start`) for replay.
async fn connect_with_cancellation(
    provider: Arc<dyn ProviderAdapter>,
    context: SessionContext,
    input: &mut mpsc::Receiver<ProviderCommand>,
    shutdown_token: Option<tokio_util::sync::CancellationToken>,
) -> ConnectOutcome {
    let mut buffered = VecDeque::new();
    let mut connect_fut = std::pin::pin!(provider.connect(context));
    loop {
        tokio::select! {
            biased;
            _ = async {
                if let Some(ref token) = shutdown_token {
                    token.cancelled().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                return ConnectOutcome::Aborted {
                    reason: "Pamu 线程已关闭".into(),
                    closing: true,
                };
            }
            command = input.recv() => match command {
                Some(ProviderCommand::Shutdown) | None => {
                    return ConnectOutcome::Aborted {
                        reason: "Provider 连接已关闭".into(),
                        closing: true,
                    };
                }
                Some(ProviderCommand::Interrupt { .. }) => {
                    return ConnectOutcome::Aborted {
                        reason: "Provider 连接已中断".into(),
                        closing: false,
                    };
                }
                Some(other) => buffered.push_back(other),
            },
            result = &mut connect_fut => match result {
                Ok(session) => return ConnectOutcome::Connected { session, buffered },
                Err(error) => {
                    return ConnectOutcome::Aborted {
                        reason: error.to_string(),
                        closing: false,
                    };
                }
            },
        }
    }
}

/// Parameters identifying a settled turn eligible for post-turn checkpoint capture.
struct PostTurnCheckpointTarget {
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
}

/// Runs post-turn checkpoint capture while remaining cancellable on `Shutdown`/`Interrupt`,
/// actively signalling the blocking Git capture to kill its child tree and waiting for it
/// to exit cleanly before returning so the write lease is never released while Git still runs.
async fn capture_post_turn_checkpoint_cancellable(
    runtime: &Arc<RuntimeInner>,
    target: PostTurnCheckpointTarget,
    input: &mut mpsc::Receiver<ProviderCommand>,
    closing: &mut bool,
    pending_commands: &mut VecDeque<ProviderCommand>,
) -> Vec<(Uuid, TurnCheckpointSummary)> {
    let capture_cancel = CancellationToken::new();
    let mut capture_fut = std::pin::pin!(capture_post_turn_checkpoint_if_needed(
        runtime,
        target.thread_id,
        target.generation,
        target.turn_id,
        target.status,
        capture_cancel.clone(),
    ));
    let shutdown_token = runtime.shutdown_token.clone();
    loop {
        tokio::select! {
            biased;
            _ = shutdown_token.cancelled() => {
                *closing = true;
                capture_cancel.cancel();
                return capture_fut.await;
            }
            command = input.recv(), if !*closing => match command {
                Some(ProviderCommand::Shutdown) | None => {
                    *closing = true;
                    pending_commands.push_back(ProviderCommand::Shutdown);
                    capture_cancel.cancel();
                    return capture_fut.await;
                }
                Some(ProviderCommand::Interrupt { .. }) => {
                    capture_cancel.cancel();
                    return capture_fut.await;
                }
                Some(other) => pending_commands.push_back(other),
            },
            updates = &mut capture_fut => return updates,
        }
    }
}

/// Opens the provider and settles an active turn if the connection ends.
pub(in crate::runtime) async fn run_connection(task: ConnectionTask) {
    let ConnectionTask {
        runtime,
        thread_id,
        generation,
        provider,
        context,
        mut input,
        _close_signal,
    } = task;
    let (fg_guard, shutdown_token) = match runtime.upgrade() {
        Some(inner) => (
            Some(
                inner
                    .probe_coordinator
                    .begin_foreground(context.launch.effective_instance_id()),
            ),
            Some(inner.shutdown_token.clone()),
        ),
        None => (None, None),
    };
    let outcome = connect_with_cancellation(provider, context, &mut input, shutdown_token).await;
    drop(fg_guard);
    let (reason, mut closing) = match outcome {
        ConnectOutcome::Connected { session, buffered } => {
            forward_messages(
                session, &mut input, buffered, &runtime, thread_id, generation,
            )
            .await
        }
        ConnectOutcome::Aborted { reason, closing } => (reason, closing),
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
        let mut ignored = VecDeque::new();
        capture_post_turn_checkpoint_cancellable(
            &runtime,
            PostTurnCheckpointTarget {
                thread_id,
                generation,
                turn_id: turn.id,
                status,
            },
            &mut input,
            &mut closing,
            &mut ignored,
        )
        .await
    } else {
        Vec::new()
    };
    finish_closed_connection(
        &runtime,
        thread_id,
        generation,
        reason,
        closing,
        checkpoint_updates,
    )
    .await;
}

/// Finalizes in-flight turn state, removes the dead connection entry, and settles detached subagents.
async fn finish_closed_connection(
    runtime: &Arc<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    reason: String,
    closing: bool,
    checkpoint_updates: Vec<(Uuid, TurnCheckpointSummary)>,
) {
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
    let _ = persist.finish(runtime).await;
    settle_drained_connection_subagents(runtime, thread_id, drained_subagents, now_epoch_millis())
        .await;
}

/// Relays commands and provider events until either end closes or fails.
async fn forward_messages(
    mut session: ProviderSession,
    input: &mut mpsc::Receiver<ProviderCommand>,
    mut pending_commands: VecDeque<ProviderCommand>,
    runtime: &Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
) -> (String, bool) {
    let mut closing = false;
    let reason = loop {
        while let Some(command) = pending_commands.pop_front() {
            if matches!(command, ProviderCommand::Shutdown) {
                closing = true;
            }
            if session
                .commands
                .send_timeout(command, Duration::from_secs(5))
                .await
                .is_err()
            {
                return ("Provider 无法接收命令".into(), closing);
            }
        }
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
                        break "Pamu 线程已关闭".into();
                    };
                    let checkpoint_updates = match &event {
                        ProviderEvent::TurnFinished {
                            turn_id, status, ..
                        } if status.is_terminal() => {
                            capture_post_turn_checkpoint_cancellable(
                                &runtime_arc,
                                PostTurnCheckpointTarget {
                                    thread_id,
                                    generation,
                                    turn_id: *turn_id,
                                    status: *status,
                                },
                                input,
                                &mut closing,
                                &mut pending_commands,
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
pub(in crate::runtime) async fn stop_watchdog(
    inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
) {
    stop_watchdog_after(inner, thread_id, generation, turn_id, INTERRUPT_DEADLINE).await;
}

/// Settles a turn and reclaims its connection when a custom interrupt watchdog `deadline` expires.
pub(in crate::runtime) async fn stop_watchdog_after(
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
        inner.shutdown_token.clone(),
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
