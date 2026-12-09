//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, credit-gated streaming, and exact hub detach.
//! Owns terminal stream backpressure accounting (`TerminalAckCredit`) and `TerminalSubscriptions`.

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use pamu_agent_runtime::{
    CommandFailureCode, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalManager,
    TerminalSubscription,
    diagnostics::stage,
    terminal::{CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot, TerminalStreamEvent},
};
use tauri::{State, ipc::Channel};
use tokio::sync::{Notify, oneshot};
use uuid::Uuid;

use super::{
    HostCommandError, HostResult, MainWindow,
    runtime::{subscription_conflict, subscription_state_unavailable},
};
use crate::host_store::settings::SettingsStore;

/// Tracks unacknowledged output bytes in flight over one Tauri terminal IPC channel.
/// Pauses forwarding `Output` frames once unacked bytes hit `TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES`
/// so a stalled WebView triggers Rust's 256 KiB `SubscriberHub` backpressure resync.
#[derive(Default)]
pub(crate) struct TerminalAckCredit {
    unacked_bytes: AtomicUsize,
    notify: Notify,
}

impl TerminalAckCredit {
    /// Adds newly forwarded output byte count to the in-flight unacked window.
    pub(crate) fn record_sent(&self, bytes: usize) -> usize {
        self.unacked_bytes.fetch_add(bytes, Ordering::AcqRel) + bytes
    }

    /// Credits acknowledged output bytes consumed by the renderer and wakes a paused forwarder.
    pub(crate) fn ack(&self, acked_bytes: usize) {
        if acked_bytes == 0 {
            return;
        }
        let mut current = self.unacked_bytes.load(Ordering::Acquire);
        loop {
            let next = current.saturating_sub(acked_bytes);
            match self.unacked_bytes.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        self.notify.notify_waiters();
    }

    /// Resets unacked accounting to zero (used after forwarding a `ResyncRequired` control frame).
    pub(crate) fn reset(&self) {
        self.unacked_bytes.store(0, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Returns the current count of unacknowledged output bytes in flight.
    pub(crate) fn unacked(&self) -> usize {
        self.unacked_bytes.load(Ordering::Acquire)
    }

    /// Reports whether output forwarding must pause until the renderer acknowledges prior chunks.
    pub(crate) fn is_paused(&self, limit: usize) -> bool {
        self.unacked() >= limit
    }

    /// Waits asynchronously until `unacked_bytes` drops strictly below `limit`.
    pub(crate) async fn wait_below_limit(&self, limit: usize) {
        loop {
            let notified = self.notify.notified();
            if self.unacked() < limit {
                return;
            }
            notified.await;
        }
    }
}

/// Metadata linking one client terminal `subscription_id` to its cancel handle, `SubscriberHub` ID, and ack credit.
struct TerminalStreamEntry {
    cancel: oneshot::Sender<()>,
    terminal_id: Uuid,
    hub_subscription_id: Uuid,
    credit: Arc<TerminalAckCredit>,
}

/// Managed registry owning active terminal IPC stream cancellations, hub ID mappings, and ack credit windows.
#[derive(Clone, Default)]
pub struct TerminalSubscriptions {
    entries: Arc<Mutex<HashMap<Uuid, TerminalStreamEntry>>>,
}

impl TerminalSubscriptions {
    /// Registers a terminal stream cancellation alongside its real `SubscriberHub` ID and ack credit.
    pub(super) fn insert(
        &self,
        subscription_id: Uuid,
        cancel: oneshot::Sender<()>,
        terminal_id: Uuid,
        hub_subscription_id: Uuid,
        credit: Arc<TerminalAckCredit>,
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
            credit,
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

    /// Credits acknowledged renderer bytes to an active terminal subscription if still registered.
    pub(super) fn ack(&self, subscription_id: Uuid, acked_bytes: usize) {
        let credit = self
            .entries
            .lock()
            .ok()
            .and_then(|entries| entries.get(&subscription_id).map(|e| Arc::clone(&e.credit)));
        if let Some(credit) = credit {
            credit.ack(acked_bytes);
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

/// Attaches a live credit-gated channel stream to `terminal_id`, delivering the initial snapshot first
/// and forwarding bounded output, state-change, and backpressure resync frames without WebView flooding.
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
    let credit = Arc::new(TerminalAckCredit::default());
    let (cancel, cancelled) = oneshot::channel();

    // Register cancellation and real hub ID before sending the initial snapshot so duplicate IDs fail cleanly.
    subscriptions.insert(
        subscription_id,
        cancel,
        terminal_id,
        hub_subscription_id,
        Arc::clone(&credit),
    )?;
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
        forward_terminal_stream(
            subscription,
            cancelled,
            credit,
            TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
            |frame| events.send(frame).map_err(|_| ()),
        )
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

/// Acknowledges consumed output bytes from the WebView renderer to release IPC backpressure credit.
#[tauri::command]
pub fn agent_terminal_ack(
    _main: MainWindow,
    subscriptions: State<'_, TerminalSubscriptions>,
    subscription_id: Uuid,
    acked_bytes: usize,
) -> HostResult<()> {
    subscriptions.ack(subscription_id, acked_bytes);
    Ok(())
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

/// Forwards terminal stream events into `send_frame` with credit-based output backpressure.
/// Pauses popping `Output` chunks once `credit.unacked() >= max_unacked_bytes`, while still delivering
/// urgent `ResyncRequired` and `Closed` control frames immediately without deadlocking.
pub(super) async fn forward_terminal_stream<F>(
    mut subscription: TerminalSubscription,
    mut cancelled: oneshot::Receiver<()>,
    credit: Arc<TerminalAckCredit>,
    max_unacked_bytes: usize,
    mut send_frame: F,
) where
    F: FnMut(TerminalStreamEvent) -> Result<(), ()>,
{
    loop {
        let next = if credit.is_paused(max_unacked_bytes) {
            tokio::select! {
                _ = &mut cancelled => break,
                _ = credit.wait_below_limit(max_unacked_bytes) => continue,
                event = subscription.recv_control_only() => event,
            }
        } else {
            tokio::select! {
                _ = &mut cancelled => break,
                event = subscription.recv() => event,
            }
        };

        let Some(frame) = next else {
            break;
        };

        match &frame {
            TerminalStreamEvent::Output { data, .. } => {
                credit.record_sent(data.len());
            }
            TerminalStreamEvent::ResyncRequired { .. } => {
                credit.reset();
            }
            _ => {}
        }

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
        agent_terminal_ack,
        agent_terminal_write,
        agent_terminal_resize,
        agent_terminal_stop,
        agent_terminal_restart,
        agent_terminal_clear,
        agent_terminal_close,
    ]
);
