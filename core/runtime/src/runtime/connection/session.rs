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
use uuid::Uuid;

use crate::{
    RuntimeError,
    checkpoints::CheckpointStatus,
    runtime::{
        dispatch::DeferredReceiveAction,
        hooks::{CheckpointLifecycleHook, PostTurnAfterGuard},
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

/// Registers a per-thread post-turn `after` barrier slot synchronously under `Mutex<State>`.
fn begin_post_turn_checkpoint_if_eligible(
    runtime: &Arc<RuntimeInner>,
    state: &crate::runtime::state::State,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
) -> Option<(Arc<dyn CheckpointLifecycleHook>, PostTurnAfterGuard)> {
    if !status.is_terminal() || state.shutting_down || state.deleting_threads.contains(&thread_id) {
        return None;
    }
    let matches_turn = state
        .connections
        .get(&thread_id)
        .filter(|connection| connection.generation == generation)
        .and_then(|connection| connection.turn)
        .is_some_and(|turn| turn.id == turn_id);
    if !matches_turn {
        return None;
    }
    let hook = runtime.checkpoint_hook()?;
    let guard = hook.begin_post_turn_after(thread_id, turn_id);
    Some((hook, guard))
}

/// Executes an already-registered post-turn `after` checkpoint capture off-lock after
/// `TurnFinished` has settled the turn and released UI/queues.
fn spawn_post_turn_checkpoint_task(
    runtime: &Arc<RuntimeInner>,
    registered: Option<(Arc<dyn CheckpointLifecycleHook>, PostTurnAfterGuard)>,
    thread_id: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
) {
    let Some((hook, after_guard)) = registered else {
        return;
    };
    let runtime_for_task = Arc::clone(runtime);
    let _ = runtime.spawn_tracked(async move {
        let record = runtime_for_task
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
            drop(after_guard);
            return;
        }
        let updates = hook
            .capture_after(thread_id, turn_id, status, after_guard.cancel_token())
            .await;
        if !updates.is_empty() {
            let persist = {
                let mut state = runtime_for_task.state.lock().await;
                state.broadcast_turn_checkpoints(thread_id, updates);
                state.take_persist_batch()
            };
            let _ = persist.finish(&runtime_for_task).await;
        }
        drop(after_guard);
    });
}

/// Executes any off-lock SQLite / `UsageCoordinator` side effect produced by `State::receive`.
async fn run_deferred_receive_action(
    runtime: &Arc<RuntimeInner>,
    action: DeferredReceiveAction,
) -> Result<(), RuntimeError> {
    match action {
        DeferredReceiveAction::None | DeferredReceiveAction::AutoRespondInteraction { .. } => {
            Ok(())
        }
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
            known_secrets,
            now_ms,
        } => {
            let (_, item_id) = subagent_item_identity(turn_id, &update.native_subagent_id);
            let existing = runtime
                .store
                .read(move |store| store.load_turn_item(thread_id, turn_id, &item_id))
                .await?;
            let item =
                merge_subagent_lifecycle_item(existing, turn_id, &update, &known_secrets, now_ms);
            persist_detached_subagent_item(runtime, thread_id, turn_id, item, now_ms).await
        }
        DeferredReceiveAction::UpsertDetachedSubagentDelta {
            thread_id,
            turn_id,
            delta,
            known_secrets,
            now_ms,
        } => {
            let (_, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
            let existing = runtime
                .store
                .read(move |store| store.load_turn_item(thread_id, turn_id, &item_id))
                .await?;
            let item = merge_subagent_delta_item(existing, turn_id, &delta, &known_secrets, now_ms);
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
    let (reason, closing) = match outcome {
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
    finish_closed_connection(&runtime, thread_id, generation, reason, closing).await;
}

/// Finalizes in-flight turn state, schedules async post-turn checkpoint capture when eligible,
/// removes the dead connection entry, and settles detached subagents.
async fn finish_closed_connection(
    runtime: &Arc<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    reason: String,
    closing: bool,
) {
    let (persist, drained_subagents, scheduled_cp) = {
        let mut state = runtime.state.lock().await;
        let Some(connection) = state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
        else {
            return;
        };
        let mut scheduled_cp = None;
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
            let reg = if !closing {
                begin_post_turn_checkpoint_if_eligible(
                    runtime, &state, thread_id, generation, turn.id, status,
                )
            } else {
                None
            };
            let has_cp = reg.is_some();
            if let Some(cp) = reg {
                scheduled_cp = Some((turn.id, status, cp));
            }
            state.finish_with_checkpoint_mode(thread_id, turn.id, status, error, None, has_cp);
        }
        let drained = state.drain_connection_subagents(thread_id);
        state.connections.remove(&thread_id);
        (state.take_persist_batch(), drained, scheduled_cp)
    };
    runtime.revoke_internal_mcp_token(thread_id);
    if let Some((turn_id, status, reg)) = scheduled_cp {
        spawn_post_turn_checkpoint_task(runtime, Some(reg), thread_id, turn_id, status);
    }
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
                    let streaming = runtime_arc.options.streaming;
                    let (deferred, persist, scheduled_cp) = {
                        let mut state = runtime_arc.state.lock().await;
                        let reg = match &event {
                            ProviderEvent::TurnFinished { turn_id, status, .. }
                                if status.is_terminal() =>
                            {
                                begin_post_turn_checkpoint_if_eligible(
                                    &runtime_arc,
                                    &state,
                                    thread_id,
                                    generation,
                                    *turn_id,
                                    *status,
                                )
                                .map(|cp| (*turn_id, *status, cp))
                            }
                            _ => None,
                        };
                        let deferred = state.receive_with_checkpoint_mode(
                            runtime,
                            streaming,
                            thread_id,
                            generation,
                            event,
                            reg.is_some(),
                        );
                        (deferred, state.take_persist_batch(), reg)
                    };
                    if let Some((turn_id, status, cp)) = scheduled_cp {
                        spawn_post_turn_checkpoint_task(&runtime_arc, Some(cp), thread_id, turn_id, status);
                    }
                    if persist.has_committed_turns() {
                        if let Err(error) = persist.finish(&runtime_arc).await {
                            break error.to_string();
                        }
                    } else {
                        persist.detach_with_logging(&runtime_arc);
                    }
                    if let DeferredReceiveAction::AutoRespondInteraction { request_id, reply } =
                        deferred
                    {
                        pending_commands.push_back(ProviderCommand::Respond { request_id, reply });
                    } else if let Err(error) =
                        run_deferred_receive_action(&runtime_arc, deferred).await
                    {
                        log::warn!(
                            target: "pamu::runtime",
                            "deferred receive action failed on thread {thread_id}: {error}"
                        );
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
    let Some(shutdown) = inner.upgrade().map(|i| i.shutdown_token.clone()) else {
        return;
    };
    tokio::select! {
        _ = shutdown.cancelled() => return,
        _ = sleep_until(Instant::now() + deadline) => {}
    }
    let Some(inner) = inner.upgrade() else {
        return;
    };
    let (persist, drained_subagents, scheduled_cp) = {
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
        let reg = begin_post_turn_checkpoint_if_eligible(
            &inner,
            &state,
            thread_id,
            generation,
            turn_id,
            TurnStatus::Interrupted,
        );
        state.finish_with_checkpoint_mode(
            thread_id,
            turn_id,
            TurnStatus::Interrupted,
            None,
            None,
            reg.is_some(),
        );
        let drained = state.drain_connection_subagents(thread_id);
        state.connections.remove(&thread_id);
        (state.take_persist_batch(), drained, reg)
    };
    inner.revoke_internal_mcp_token(thread_id);
    spawn_post_turn_checkpoint_task(
        &inner,
        scheduled_cp,
        thread_id,
        turn_id,
        TurnStatus::Interrupted,
    );
    let _ = persist.finish(&inner).await;
    settle_drained_connection_subagents(&inner, thread_id, drained_subagents, now_epoch_millis())
        .await;
}
