//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, bounded event streaming, and exact hub detach.

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{
    CommandFailureCode, TerminalManager, TerminalSubscription,
    diagnostics::stage,
    terminal::{CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot, TerminalStreamEvent},
};
use tauri::{State, ipc::Channel};
use tokio::sync::oneshot;
use uuid::Uuid;

use super::{
    HostCommandError, HostResult, MainWindow,
    runtime::{subscription_conflict, subscription_state_unavailable},
};
use crate::host_store::settings::SettingsStore;

/// Metadata linking one client terminal `subscription_id` to its cancel handle and `SubscriberHub` ID.
struct TerminalStreamEntry {
    cancel: oneshot::Sender<()>,
    terminal_id: Uuid,
    hub_subscription_id: Uuid,
}

/// Managed registry owning active terminal IPC stream cancellations and hub ID mappings.
#[derive(Clone, Default)]
pub struct TerminalSubscriptions {
    entries: Arc<Mutex<HashMap<Uuid, TerminalStreamEntry>>>,
}

impl TerminalSubscriptions {
    /// Registers a terminal stream cancellation alongside its real `SubscriberHub` ID.
    pub(super) fn insert(
        &self,
        subscription_id: Uuid,
        cancel: oneshot::Sender<()>,
        terminal_id: Uuid,
        hub_subscription_id: Uuid,
    ) -> HostResult<()> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| subscription_state_unavailable("终端订阅状态不可用"))?;
        let Entry::Vacant(slot) = entries.entry(subscription_id) else {
            return Err(subscription_conflict());
        };
        slot.insert(TerminalStreamEntry {
            cancel,
            terminal_id,
            hub_subscription_id,
        });
        Ok(())
    }

    /// Cancels and removes one terminal subscription, returning its registered `(terminal_id, hub_subscription_id)`.
    fn remove(&self, subscription_id: Uuid) -> HostResult<Option<(Uuid, Uuid)>> {
        let entry = {
            let mut entries = self
                .entries
                .lock()
                .map_err(|_| subscription_state_unavailable("终端订阅状态不可用"))?;
            entries.remove(&subscription_id)
        };
        if let Some(item) = entry {
            let _ = item.cancel.send(());
            Ok(Some((item.terminal_id, item.hub_subscription_id)))
        } else {
            Ok(None)
        }
    }

    /// Removes a finished terminal subscription entry without signalling cancellation.
    fn finish(&self, subscription_id: Uuid) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.remove(&subscription_id);
        }
    }

    /// Cancels all active terminal stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            for (_, entry) in entries.drain() {
                let _ = entry.cancel.send(());
            }
        }
    }
}

/// Creates and spawns a new interactive terminal session within a registered local workspace.
#[tauri::command]
pub async fn agent_terminal_create(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    settings: State<'_, Arc<SettingsStore>>,
    input: CreateTerminalInput,
) -> HostResult<TerminalSessionInfo> {
    let configured_shell = settings.current().terminal_shell;
    terminals
        .create(input, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all open terminal sessions (optionally filtered to a single workspace and/or worktree).
#[tauri::command]
pub fn agent_terminal_list(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    workspace_id: Option<Uuid>,
    worktree_path: Option<String>,
) -> HostResult<Vec<TerminalSessionInfo>> {
    Ok(terminals.list_for_execution_root(workspace_id, worktree_path.as_deref()))
}

/// Attaches a live channel stream to `terminal_id`, delivering the bounded initial tail snapshot first
/// and forwarding live output, state-change, and backpressure resync frames.
#[tauri::command]
pub async fn agent_terminal_attach(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    subscriptions: State<'_, TerminalSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
    events: Channel<TerminalStreamEvent>,
) -> HostResult<TerminalSnapshot> {
    let subscription = terminals
        .attach(terminal_id)
        .map_err(HostCommandError::from)?;
    let hub_subscription_id = subscription.subscription_id;
    let snapshot = subscription.snapshot.clone();
    let (cancel, cancelled) = oneshot::channel();

    // Register cancellation and real hub ID before sending the initial snapshot so duplicate IDs fail cleanly.
    subscriptions.insert(subscription_id, cancel, terminal_id, hub_subscription_id)?;
    if let Err(error) = events.send(TerminalStreamEvent::Snapshot {
        snapshot: snapshot.clone(),
    }) {
        subscriptions.finish(subscription_id);
        let _ = terminals.detach(terminal_id, hub_subscription_id);
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::HostCommandFailed,
            stage::HOST,
            "无法发送终端初始快照",
            error.to_string(),
        ));
    }

    let terminals_handle = terminals.inner().clone();
    let subscriptions_handle = subscriptions.inner().clone();
    tokio::spawn(async move {
        forward_terminal_stream(subscription, cancelled, |frame| {
            events.send(frame).map_err(|_| ())
        })
        .await;
        let _ = terminals_handle.detach(terminal_id, hub_subscription_id);
        subscriptions_handle.finish(subscription_id);
    });

    Ok(snapshot)
}

/// Detaches one terminal stream subscription using its mapped `SubscriberHub` ID without stopping the PTY.
#[tauri::command]
pub fn agent_terminal_detach(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    subscriptions: State<'_, TerminalSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
) -> HostResult<()> {
    detach_registered_terminal(&terminals, &subscriptions, terminal_id, subscription_id)
}

/// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
#[tauri::command]
pub async fn agent_terminal_write(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    terminal_id: Uuid,
    data: String,
) -> HostResult<()> {
    terminals
        .write(terminal_id, data)
        .await
        .map_err(HostCommandError::from)
}

/// Resizes an open terminal session's PTY grid dimensions.
#[tauri::command]
pub async fn agent_terminal_resize(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    terminal_id: Uuid,
    cols: u16,
    rows: u16,
) -> HostResult<TerminalSessionInfo> {
    terminals
        .resize(terminal_id, cols, rows)
        .await
        .map_err(HostCommandError::from)
}

/// Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
#[tauri::command]
pub async fn agent_terminal_stop(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    terminals
        .stop(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Restarts a terminal session in place using the latest configured/resolved shell.
#[tauri::command]
pub async fn agent_terminal_restart(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    settings: State<'_, Arc<SettingsStore>>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    let configured_shell = settings.current().terminal_shell;
    terminals
        .restart(terminal_id, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Clears the retained in-memory scrollback history for one terminal session.
#[tauri::command]
pub fn agent_terminal_clear(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    terminal_id: Uuid,
) -> HostResult<()> {
    terminals.clear(terminal_id).map_err(HostCommandError::from)
}

/// Terminates and removes one terminal session, reclaiming its entire OS process tree.
#[tauri::command]
pub async fn agent_terminal_close(
    _main: MainWindow,
    terminals: State<'_, TerminalManager>,
    terminal_id: Uuid,
) -> HostResult<()> {
    terminals
        .close(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels a client subscription and detaches its exact `SubscriberHub` subscription ID from `TerminalManager`.
pub(super) fn detach_registered_terminal(
    terminals: &TerminalManager,
    subscriptions: &TerminalSubscriptions,
    fallback_terminal_id: Uuid,
    subscription_id: Uuid,
) -> HostResult<()> {
    if let Some((registered_terminal_id, hub_subscription_id)) =
        subscriptions.remove(subscription_id)?
    {
        let _ = terminals.detach(registered_terminal_id, hub_subscription_id);
    } else {
        let _ = terminals.detach(fallback_terminal_id, subscription_id);
    }
    Ok(())
}

/// Forwards terminal stream events into `send_frame` until cancelled, closed, or channel send fails.
pub(super) async fn forward_terminal_stream<F>(
    mut subscription: TerminalSubscription,
    mut cancelled: oneshot::Receiver<()>,
    mut send_frame: F,
) where
    F: FnMut(TerminalStreamEvent) -> Result<(), ()>,
{
    loop {
        let next = tokio::select! {
            _ = &mut cancelled => break,
            event = subscription.recv() => event,
        };

        let Some(frame) = next else {
            break;
        };

        let is_closed = matches!(frame, TerminalStreamEvent::Closed { .. });
        if send_frame(frame).is_err() || is_closed {
            break;
        }
    }
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_terminal_create,
        agent_terminal_list,
        agent_terminal_attach,
        agent_terminal_detach,
        agent_terminal_write,
        agent_terminal_resize,
        agent_terminal_stop,
        agent_terminal_restart,
        agent_terminal_clear,
        agent_terminal_close,
    ]
);
