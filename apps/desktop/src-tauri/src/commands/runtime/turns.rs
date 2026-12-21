//! Runtime Tauri IPC command handlers for turn submission, interruption, blocking interaction
//! replies, snapshots, history paging, item detail fetching, and live thread stream subscriptions.

use std::collections::hash_map::Entry;

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode,
    diagnostics::stage,
    model::{
        HistoryPageDirection, InteractionReply, StreamMessage, ThreadHistoryPage, ThreadSnapshot,
        TurnInput, TurnItemDetail,
    },
};
use tauri::{State, ipc::Channel};
use tokio::sync::{broadcast, oneshot};
use uuid::Uuid;

use super::{
    IpcSubscriptions, MAX_IPC_SUBSCRIPTIONS, subscription_conflict, subscription_limit_reached,
    subscription_state_unavailable,
};
use crate::commands::{HostCommandError, HostResult, MainWindow};

/// Submits a user prompt or structured `TurnInput` to start a new turn on `thread_id`.
#[tauri::command]
pub async fn agent_send(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: String,
    input: Option<TurnInput>,
) -> HostResult<()> {
    match input {
        Some(turn_input) => runtime
            .send_turn(thread_id, turn_id, turn_input)
            .await
            .map_err(HostCommandError::from),
        None => runtime
            .send(thread_id, turn_id, prompt)
            .await
            .map_err(HostCommandError::from),
    }
}

/// Interrupts an in-progress turn on `thread_id`.
#[tauri::command]
pub async fn agent_interrupt(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<()> {
    runtime
        .interrupt(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels one active native subagent on `thread_id` without interrupting the parent turn.
#[tauri::command]
pub async fn agent_cancel_subagent(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    native_subagent_id: String,
) -> HostResult<()> {
    runtime
        .cancel_subagent(thread_id, &native_subagent_id)
        .await
        .map_err(HostCommandError::from)
}

/// Delivers a user reply to a pending blocking interaction request on `thread_id`.
#[tauri::command]
pub async fn agent_respond(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    request_id: Uuid,
    reply: InteractionReply,
) -> HostResult<()> {
    runtime
        .respond(thread_id, request_id, reply)
        .await
        .map_err(HostCommandError::from)
}

/// Returns the latest projected snapshot for `thread_id`.
#[tauri::command]
pub async fn agent_snapshot(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<ThreadSnapshot> {
    runtime
        .snapshot(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches one bounded historical turn page strictly older or newer than `cursor`.
#[tauri::command]
pub async fn agent_get_thread_history_page(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    cursor: String,
    direction: Option<HistoryPageDirection>,
) -> HostResult<ThreadHistoryPage> {
    runtime
        .get_thread_history_page(thread_id, cursor, direction.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Fetches a bounded contiguous history window centered on `turn_id` for cross-page search jumps.
#[tauri::command]
pub async fn agent_get_thread_history_around_turn(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<ThreadHistoryPage> {
    runtime
        .get_thread_history_around_turn(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
#[tauri::command]
pub async fn agent_get_turn_item_detail(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    item_id: String,
) -> HostResult<TurnItemDetail> {
    runtime
        .get_turn_item_detail(thread_id, turn_id, &item_id)
        .await
        .map_err(HostCommandError::from)
}

/// Subscribes a Tauri IPC channel to live thread updates after sending the initial snapshot.
#[tauri::command]
pub async fn agent_subscribe(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    thread_id: Uuid,
    subscription_id: Uuid,
    events: Channel<StreamMessage>,
) -> HostResult<()> {
    let subscription = runtime
        .subscribe(thread_id)
        .await
        .map_err(HostCommandError::from)?;
    let (cancel, mut cancelled) = oneshot::channel();
    {
        let mut cancellations = subscriptions
            .cancellations
            .lock()
            .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
        if cancellations.len() >= MAX_IPC_SUBSCRIPTIONS {
            return Err(subscription_limit_reached("会话订阅数量已达上限"));
        }
        let Entry::Vacant(entry) = cancellations.entry(subscription_id) else {
            return Err(subscription_conflict());
        };
        events
            .send(StreamMessage::Snapshot {
                snapshot: subscription.snapshot,
            })
            .map_err(|error| {
                HostCommandError::host_with_message(
                    CommandFailureCode::HostCommandFailed,
                    stage::HOST,
                    "无法发送会话初始快照",
                    error.to_string(),
                )
            })?;
        entry.insert(cancel);
    }

    let runtime = runtime.inner().clone();
    let subscriptions = subscriptions.inner().clone();
    let mut receiver = subscription.events;
    tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                _ = &mut cancelled => break,
                event = receiver.recv() => match event {
                    Ok(event) => StreamMessage::Event(event),
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        match runtime.subscribe(thread_id).await {
                            Ok(subscription) => {
                                receiver = subscription.events;
                                StreamMessage::Snapshot { snapshot: subscription.snapshot }
                            }
                            Err(_) => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            };
            if events.send(message).is_err() {
                break;
            }
        }
        if let Ok(mut cancellations) = subscriptions.cancellations.lock() {
            cancellations.remove(&subscription_id);
        }
    });
    Ok(())
}

/// Cancels an active thread stream subscription by `subscription_id`.
#[tauri::command]
pub fn agent_unsubscribe(
    _main: MainWindow,
    subscriptions: State<'_, IpcSubscriptions>,
    subscription_id: Uuid,
) -> HostResult<()> {
    let mut cancellations = subscriptions
        .cancellations
        .lock()
        .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
    if let Some(cancel) = cancellations.remove(&subscription_id) {
        let _ = cancel.send(());
    }
    Ok(())
}
