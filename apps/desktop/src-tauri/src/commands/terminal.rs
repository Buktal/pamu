//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, bounded event streaming, and exact hub detach.

use pamu_agent_runtime::{
    CommandFailureCode, TerminalManager, TerminalSubscription,
    diagnostics::stage,
    terminal::{
        CreateSetupTerminalInput, CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot,
        TerminalStreamEvent,
    },
};
use tauri::{State, ipc::Channel};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};
use crate::{
    host::DesktopHost,
    lifecycle::subscriptions::{TerminalSubscriptionMeta, TerminalSubscriptions},
    providers::marketplace::{TargetPlatform, resolve_builtin_setup_command},
};

/// Creates and spawns a new interactive terminal session within a registered local workspace.
#[tauri::command]
pub async fn agent_terminal_create(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateTerminalInput,
) -> HostResult<TerminalSessionInfo> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .terminals
        .create(input, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Spawns a workspace-free setup PTY in the user home directory executing a host-resolved official
/// install, upgrade, or login command for a built-in provider (never accepting arbitrary shell strings).
#[tauri::command]
pub async fn agent_terminal_create_setup(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateSetupTerminalInput,
) -> HostResult<TerminalSessionInfo> {
    let resolved =
        resolve_builtin_setup_command(input.provider, input.action, TargetPlatform::current())
            .map_err(|detail| {
                HostCommandError::host_with_detail(
                    CommandFailureCode::TerminalSpawnFailed,
                    stage::PROVIDER,
                    "Failed to resolve official setup command",
                    detail,
                )
            })?;
    let services = host.require_services()?;
    let configured_shell = resolve_setup_shell(
        services.settings.current().terminal_shell,
        resolved.requires_powershell,
    );
    services
        .terminals
        .create_setup_session(
            &resolved.command,
            input.label,
            input.cols,
            input.rows,
            configured_shell,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Drops a `cmd.exe` override on Windows when an official installer requires PowerShell (`irm | iex`).
fn resolve_setup_shell(
    configured_shell: Option<String>,
    requires_powershell: bool,
) -> Option<String> {
    if !requires_powershell || !cfg!(windows) {
        return configured_shell;
    }
    configured_shell.filter(|shell| {
        let lower = std::path::Path::new(shell)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(shell)
            .to_ascii_lowercase();
        lower != "cmd" && lower != "cmd.exe"
    })
}

/// Lists all open terminal sessions (optionally filtered to a single workspace and/or worktree).
#[tauri::command]
pub fn agent_terminal_list(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
    worktree_path: Option<String>,
) -> HostResult<Vec<TerminalSessionInfo>> {
    Ok(host
        .require_services()?
        .terminals
        .list_for_execution_root(workspace_id, worktree_path.as_deref()))
}

/// Attaches a live channel stream to `terminal_id`, delivering the bounded initial tail snapshot first
/// and forwarding live output, state-change, and backpressure resync frames.
#[tauri::command]
pub async fn agent_terminal_attach(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
    subscription_id: Uuid,
    events: Channel<TerminalStreamEvent>,
) -> HostResult<TerminalSnapshot> {
    let services = host.require_services()?;
    let subscription = services
        .terminals
        .attach(terminal_id)
        .map_err(HostCommandError::from)?;
    let hub_subscription_id = subscription.subscription_id;
    let snapshot = subscription.snapshot.clone();
    let metadata = TerminalSubscriptionMeta {
        terminal_id,
        hub_subscription_id,
    };

    // Register cancellation and real hub ID while delivering the initial snapshot atomically;
    // detach from the hub on any rejection (shutdown, duplicate ID, cap overflow, or send failure).
    let cancelled = match services.terminal_subscriptions.try_register(
        &host.exit,
        subscription_id,
        metadata,
        || {
            events
                .send(TerminalStreamEvent::Snapshot {
                    snapshot: snapshot.clone(),
                })
                .map_err(|error| {
                    HostCommandError::host_with_detail(
                        CommandFailureCode::HostCommandFailed,
                        stage::HOST,
                        "无法发送终端初始快照",
                        error.to_string(),
                    )
                })
        },
    ) {
        Ok(cancelled) => cancelled,
        Err(error) => {
            let _ = services.terminals.detach(terminal_id, hub_subscription_id);
            return Err(error);
        }
    };

    let terminals_handle = services.terminals.clone();
    let subscriptions_handle = services.terminal_subscriptions.clone();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(async move {
        forward_terminal_stream(subscription, cancelled, shutdown, |frame| {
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
    host: State<'_, DesktopHost>,
    subscription_id: Uuid,
) -> HostResult<()> {
    let services = host.require_services()?;
    detach_registered_terminal(
        &services.terminals,
        &services.terminal_subscriptions,
        subscription_id,
    )
}

/// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
#[tauri::command]
pub async fn agent_terminal_write(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
    data: String,
) -> HostResult<()> {
    host.require_services()?
        .terminals
        .write(terminal_id, data)
        .await
        .map_err(HostCommandError::from)
}

/// Resizes an open terminal session's PTY grid dimensions.
#[tauri::command]
pub async fn agent_terminal_resize(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
    cols: u16,
    rows: u16,
) -> HostResult<TerminalSessionInfo> {
    host.require_services()?
        .terminals
        .resize(terminal_id, cols, rows)
        .await
        .map_err(HostCommandError::from)
}

/// Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
#[tauri::command]
pub async fn agent_terminal_stop(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    host.require_services()?
        .terminals
        .stop(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Restarts a terminal session in place using the latest configured/resolved shell.
#[tauri::command]
pub async fn agent_terminal_restart(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    let services = host.require_services()?;
    let configured_shell = services.settings.current().terminal_shell;
    services
        .terminals
        .restart(terminal_id, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Clears the retained in-memory scrollback history for one terminal session.
#[tauri::command]
pub fn agent_terminal_clear(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .terminals
        .clear(terminal_id)
        .map_err(HostCommandError::from)
}

/// Terminates and removes one terminal session, reclaiming its entire OS process tree.
#[tauri::command]
pub async fn agent_terminal_close(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    terminal_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .terminals
        .close(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels a client subscription and detaches its exact `SubscriberHub` subscription ID from `TerminalManager`.
pub(super) fn detach_registered_terminal(
    terminals: &TerminalManager,
    subscriptions: &TerminalSubscriptions,
    subscription_id: Uuid,
) -> HostResult<()> {
    if let Some(meta) = subscriptions.cancel(subscription_id)? {
        let _ = terminals.detach(meta.terminal_id, meta.hub_subscription_id);
    }
    Ok(())
}

/// Forwards terminal stream events into `send_frame` until cancelled, shutdown, closed, or send failure.
pub(super) async fn forward_terminal_stream<F>(
    mut subscription: TerminalSubscription,
    mut cancelled: oneshot::Receiver<()>,
    shutdown: CancellationToken,
    mut send_frame: F,
) where
    F: FnMut(TerminalStreamEvent) -> Result<(), ()>,
{
    loop {
        let next = tokio::select! {
            _ = &mut cancelled => break,
            _ = shutdown.cancelled() => break,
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
