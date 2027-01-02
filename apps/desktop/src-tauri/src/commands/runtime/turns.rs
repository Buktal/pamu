//! Runtime Tauri IPC command handlers for turn submission, interruption, blocking interaction
//! replies, snapshots, history paging, item detail fetching, and live thread stream subscriptions.

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    model::{
        HistoryPageDirection, RegenerateTurnInput, RegenerateTurnResult, SteerTurnInput,
        SteerTurnResult, StreamCloseReason, StreamMessage, ThreadHistoryPage, ThreadSnapshot,
        ThreadTraceSnapshot, TurnItemDetail,
    },
};
use pamu_provider_api::{InteractionReply, TurnInput};
use tauri::{State, ipc::Channel};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Submits a structured `TurnInput` with client-generated idempotency key `turn_id` on `thread_id`.
#[tauri::command]
pub async fn agent_send(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    turn_id: Uuid,
    input: TurnInput,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .send_turn(thread_id, turn_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Interrupts an in-progress turn on `thread_id`.
#[tauri::command]
pub async fn agent_interrupt(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .interrupt(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Injects mid-turn user guidance into a running steer-capable turn on `thread_id`.
#[tauri::command]
pub async fn agent_steer_turn(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    input: SteerTurnInput,
) -> HostResult<SteerTurnResult> {
    host.require_services()?
        .runtime
        .steer_turn(thread_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Regenerates or retries the latest settled standard turn on `thread_id` with current execution settings.
#[tauri::command]
pub async fn agent_regenerate_turn(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    input: RegenerateTurnInput,
) -> HostResult<RegenerateTurnResult> {
    host.require_services()?
        .runtime
        .regenerate_turn(thread_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels one active native subagent on `thread_id` without interrupting the parent turn.
#[tauri::command]
pub async fn agent_cancel_subagent(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    native_subagent_id: String,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .cancel_subagent(thread_id, &native_subagent_id)
        .await
        .map_err(HostCommandError::from)
}

/// Delivers a user reply to a pending blocking interaction request on `thread_id`, verifying
/// optional `generation_id` and `action_id` guards to safely ignore stale replies.
#[tauri::command]
pub async fn agent_respond(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    request_id: Uuid,
    reply: InteractionReply,
    generation_id: Option<Uuid>,
    action_id: Option<Uuid>,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .respond_guarded(thread_id, request_id, reply, generation_id, action_id)
        .await
        .map_err(HostCommandError::from)
}

/// Returns the latest projected snapshot for `thread_id`.
#[tauri::command]
pub async fn agent_snapshot(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<ThreadSnapshot> {
    host.require_services()?
        .runtime
        .snapshot(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches one bounded historical turn page strictly older or newer than `cursor`.
#[tauri::command]
pub async fn agent_get_thread_history_page(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    cursor: String,
    direction: Option<HistoryPageDirection>,
) -> HostResult<ThreadHistoryPage> {
    host.require_services()?
        .runtime
        .get_thread_history_page(thread_id, cursor, direction.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Fetches a bounded contiguous history window centered on `turn_id` for cross-page search jumps.
#[tauri::command]
pub async fn agent_get_thread_history_around_turn(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<ThreadHistoryPage> {
    host.require_services()?
        .runtime
        .get_thread_history_around_turn(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches the complete unpaginated call trace (preview-capped items plus per-turn usage) for `thread_id`.
#[tauri::command]
pub async fn agent_get_thread_trace(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<ThreadTraceSnapshot> {
    host.require_services()?
        .runtime
        .get_thread_trace(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches the full retained payload (up to 64 KiB terminal tail / 2 MiB structured head) of one historical reasoning or tool item on demand.
#[tauri::command]
pub async fn agent_get_turn_item_detail(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    turn_id: Uuid,
    item_id: String,
) -> HostResult<TurnItemDetail> {
    host.require_services()?
        .runtime
        .get_turn_item_detail(thread_id, turn_id, &item_id)
        .await
        .map_err(HostCommandError::from)
}

/// Subscribes a Tauri IPC channel to live thread updates after sending the initial snapshot.
#[tauri::command]
pub async fn agent_subscribe(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    subscription_id: Uuid,
    events: Channel<StreamMessage>,
) -> HostResult<()> {
    let services = host.require_services()?;
    let subscription = services
        .runtime
        .subscribe(thread_id)
        .await
        .map_err(HostCommandError::from)?;
    let mut cancelled =
        services
            .thread_subscriptions
            .try_register(&host.exit, subscription_id, (), || {
                events
                    .send(StreamMessage::Snapshot {
                        snapshot: subscription.snapshot,
                    })
                    .map_err(|error| {
                        HostCommandError::host_with_detail(
                            CommandFailureCode::HostCommandFailed,
                            stage::HOST,
                            "无法发送线程初始快照",
                            error.to_string(),
                        )
                    })
            })?;

    let runtime = services.runtime.clone();
    let subscriptions = services.thread_subscriptions.clone();
    let shutdown = host.exit.shutdown_token();
    let mut receiver = subscription.events;
    host.exit.track_background_task(async move {
        loop {
            let message = tokio::select! {
                _ = &mut cancelled => break,
                _ = shutdown.cancelled() => {
                    let _ = events.send(StreamMessage::Closed {
                        reason: StreamCloseReason::Shutdown,
                    });
                    break;
                }
                event = receiver.recv() => match event {
                    Ok(event) => StreamMessage::Event(event),
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        log::warn!(
                            target: "pamu::host",
                            "thread stream {thread_id} lagged by {skipped} events; resyncing snapshot"
                        );
                        match runtime.subscribe(thread_id).await {
                            Ok(subscription) => {
                                receiver = subscription.events;
                                StreamMessage::Snapshot { snapshot: subscription.snapshot }
                            }
                            Err(err) => {
                                let reason = match err.code() {
                                    CommandFailureCode::ThreadNotFound => StreamCloseReason::ThreadDeleted,
                                    CommandFailureCode::ShuttingDown => StreamCloseReason::Shutdown,
                                    _ => StreamCloseReason::LaggedResyncFailed,
                                };
                                let _ = events.send(StreamMessage::Closed { reason });
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        let reason = runtime.classify_stream_close_reason(thread_id).await;
                        let _ = events.send(StreamMessage::Closed { reason });
                        break;
                    }
                },
            };
            if events.send(message).is_err() {
                break;
            }
        }
        drop(receiver);
        subscriptions.finish(subscription_id);
        runtime.on_stream_subscription_closed(thread_id).await;
    });
    Ok(())
}

/// Cancels an active thread stream subscription by `subscription_id`.
#[tauri::command]
pub fn agent_unsubscribe(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    subscription_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .thread_subscriptions
        .cancel(subscription_id)?;
    Ok(())
}
