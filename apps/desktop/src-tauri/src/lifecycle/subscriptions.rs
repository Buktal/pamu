//! Unified generic IPC stream subscription registry (`StreamSubscriptionRegistry<T>`) coordinated
//! with `ExitCoordinator`, plus lag-aware host broadcast forwarding utilities.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, RuntimeServices,
    diagnostics::stage,
    git::GitChangedEvent,
    host_contracts::{ThreadActivityEvent, ThreadActivityStatus},
    usage::RuntimeQuotaUpdatedEvent,
    workspace_files::WorkspaceDirectoriesChangedEvent,
    worktrees::WorktreeCreationProgressEvent,
};
use tauri::AppHandle;
use tauri_specta::Event;
use tokio::sync::{broadcast, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{exit::ExitCoordinator, window::MAIN_WINDOW};
use crate::{
    commands::{HostCommandError, HostResult},
    ipc::events::{
        GitChangedPushEvent, RuntimeQuotaUpdatedPushEvent, RuntimeThreadActivityPushEvent,
        WorkspaceDirsChangedPushEvent, WorktreeCreationProgressPushEvent,
    },
};

/// Upper bound on concurrent active IPC stream subscriptions per registry.
pub(crate) const MAX_STREAM_SUBSCRIPTIONS: usize = 128;

/// Builds the host error reported when a stream subscription registry hits its upper bound.
pub(crate) fn subscription_limit_reached(summary: &'static str) -> HostCommandError {
    HostCommandError::host(CommandFailureCode::HostCommandFailed, stage::HOST, summary)
}

/// Builds the host error reported when a stream subscription registry lock is poisoned.
pub(crate) fn subscription_state_unavailable(summary: &'static str) -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionStateUnavailable,
        stage::HOST,
        summary,
    )
}

/// Builds the host error reported when a stream subscription ID is already registered.
pub(crate) fn subscription_conflict() -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionConflict,
        stage::HOST,
        "订阅 ID 已存在",
    )
}

/// Builds the host error reported when a new stream subscription is rejected during shutdown.
pub(crate) fn subscription_shutting_down() -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::EXIT,
        "应用正在退出，无法建立新的订阅",
    )
}

/// Internal entry pairing one stream's cancellation handle with domain-specific metadata `T`.
struct StreamSubscriptionEntry<T> {
    cancel: oneshot::Sender<()>,
    metadata: T,
}

/// Metadata linking one client terminal `subscription_id` to its runtime `SubscriberHub` entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminalSubscriptionMeta {
    pub terminal_id: Uuid,
    pub hub_subscription_id: Uuid,
}

/// Generic thread-safe registry owning active IPC stream cancellation handles and metadata `T`,
/// rejecting new registrations once `ExitCoordinator` begins shutdown.
pub struct StreamSubscriptionRegistry<T = ()> {
    entries: Arc<Mutex<HashMap<Uuid, StreamSubscriptionEntry<T>>>>,
    limit_summary: &'static str,
    unavailable_summary: &'static str,
}

impl<T> Clone for StreamSubscriptionRegistry<T> {
    fn clone(&self) -> Self {
        Self {
            entries: Arc::clone(&self.entries),
            limit_summary: self.limit_summary,
            unavailable_summary: self.unavailable_summary,
        }
    }
}

/// Registry specialization for active thread event IPC streams.
pub type ThreadSubscriptions = StreamSubscriptionRegistry<()>;

/// Registry specialization for active terminal PTY IPC streams.
pub type TerminalSubscriptions = StreamSubscriptionRegistry<TerminalSubscriptionMeta>;

impl StreamSubscriptionRegistry<()> {
    /// Creates a registry configured for thread event IPC subscriptions.
    pub fn for_threads() -> Self {
        Self::new("会话订阅数量已达上限", "会话订阅状态不可用")
    }
}

impl StreamSubscriptionRegistry<TerminalSubscriptionMeta> {
    /// Creates a registry configured for terminal PTY IPC subscriptions.
    pub fn for_terminals() -> Self {
        Self::new("终端订阅数量已达上限", "终端订阅状态不可用")
    }
}

impl<T> StreamSubscriptionRegistry<T> {
    /// Creates an empty subscription registry with domain-specific error summaries.
    pub fn new(limit_summary: &'static str, unavailable_summary: &'static str) -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            limit_summary,
            unavailable_summary,
        }
    }

    /// Registers `subscription_id` with `metadata`, rejecting shutdown, duplicate IDs (prioritized),
    /// and capacity overflow (>= 128) before running `on_before_insert`, returning its cancel receiver.
    pub(crate) fn try_register<F>(
        &self,
        exit: &ExitCoordinator,
        subscription_id: Uuid,
        metadata: T,
        on_before_insert: F,
    ) -> HostResult<oneshot::Receiver<()>>
    where
        F: FnOnce() -> HostResult<()>,
    {
        if exit.is_shutting_down() {
            return Err(subscription_shutting_down());
        }
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| subscription_state_unavailable(self.unavailable_summary))?;
        if entries.contains_key(&subscription_id) {
            return Err(subscription_conflict());
        }
        if entries.len() >= MAX_STREAM_SUBSCRIPTIONS {
            return Err(subscription_limit_reached(self.limit_summary));
        }
        on_before_insert()?;
        let (cancel, cancelled) = oneshot::channel();
        entries.insert(
            subscription_id,
            StreamSubscriptionEntry { cancel, metadata },
        );
        Ok(cancelled)
    }

    /// Cancels and removes one subscription by `subscription_id`, returning its registered metadata.
    pub(crate) fn cancel(&self, subscription_id: Uuid) -> HostResult<Option<T>> {
        let entry = {
            let mut entries = self
                .entries
                .lock()
                .map_err(|_| subscription_state_unavailable(self.unavailable_summary))?;
            entries.remove(&subscription_id)
        };
        if let Some(item) = entry {
            let _ = item.cancel.send(());
            Ok(Some(item.metadata))
        } else {
            Ok(None)
        }
    }

    /// Removes a finished subscription entry without signalling cancellation.
    pub(crate) fn finish(&self, subscription_id: Uuid) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.remove(&subscription_id);
        }
    }

    /// Cancels all active stream subscriptions during desktop host shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            for (_, entry) in entries.drain() {
                let _ = entry.cancel.send(());
            }
        }
    }
}

/// Forwards a `tokio::sync::broadcast::Receiver<T>` until shutdown or channel closure, logging
/// a structured warning and invoking `on_lagged(skipped)` on `RecvError::Lagged` instead of silently dropping.
pub(crate) async fn forward_broadcast_stream<T, Emit, OnLagged, LagFut>(
    channel_name: &'static str,
    mut receiver: broadcast::Receiver<T>,
    shutdown: CancellationToken,
    mut emit: Emit,
    mut on_lagged: OnLagged,
) where
    T: Clone + Send + 'static,
    Emit: FnMut(T) + Send,
    OnLagged: FnMut(u64) -> LagFut + Send,
    LagFut: Future<Output = ()> + Send,
{
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            next = receiver.recv() => match next {
                Ok(event) => emit(event),
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    log::warn!(
                        target: "pamu::host",
                        "broadcast channel {channel_name} lagged by {skipped} events; triggering resync"
                    );
                    on_lagged(skipped).await;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }
}

/// Spawns all lag-aware host broadcast forwarders under `ExitCoordinator` for `MAIN_WINDOW`.
pub(super) fn spawn_runtime_event_forwarders(
    app: &AppHandle,
    exit: &ExitCoordinator,
    services: &RuntimeServices,
) {
    spawn_cached_resync_forwarder(
        app,
        exit,
        "workspace-dirs-changed",
        services.workspace_files.subscribe_directories_changed(),
        WorkspaceDirsChangedPushEvent,
        |mut last: WorkspaceDirectoriesChangedEvent| {
            last.relative_dirs = vec![String::new()];
            last
        },
    );
    spawn_cached_resync_forwarder(
        app,
        exit,
        "git-changed",
        services.git.subscribe_changed(),
        GitChangedPushEvent,
        |mut last: GitChangedEvent| {
            last.revision = last.revision.saturating_add(1);
            last
        },
    );
    spawn_cached_resync_forwarder(
        app,
        exit,
        "runtime-quota-updated",
        services.runtime.subscribe_quota_updates(),
        RuntimeQuotaUpdatedPushEvent,
        |last: RuntimeQuotaUpdatedEvent| last,
    );
    spawn_worktree_progress_forwarder(app, exit, services);
    spawn_thread_activity_forwarder(app, exit, services.runtime.clone());
}

/// Relays one broadcast stream and triggers a resync event derived from the last snapshot on lag.
fn spawn_cached_resync_forwarder<T, E>(
    app: &AppHandle,
    exit: &ExitCoordinator,
    channel_name: &'static str,
    receiver: broadcast::Receiver<T>,
    wrap: fn(T) -> E,
    resync_payload: fn(T) -> T,
) where
    T: Clone + Send + 'static,
    E: Event + serde::Serialize + Send + 'static,
{
    let shutdown = exit.shutdown_token();
    let host = app.clone();
    let last_event = Arc::new(Mutex::new(None::<T>));
    let last_for_emit = Arc::clone(&last_event);
    let host_for_resync = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            channel_name,
            receiver,
            shutdown,
            move |event| {
                if let Ok(mut guard) = last_for_emit.lock() {
                    *guard = Some(event.clone());
                }
                let _ = wrap(event).emit_to(&host, MAIN_WINDOW);
            },
            move |_skipped| {
                let resync_host = host_for_resync.clone();
                let snapshot = last_event.lock().ok().and_then(|guard| guard.clone());
                async move {
                    if let Some(event) = snapshot {
                        let _ = wrap(resync_payload(event)).emit_to(&resync_host, MAIN_WINDOW);
                    }
                }
            },
        )
        .await;
    });
}

/// Forwards live worktree creation progress and replays current creation records on broadcast lag.
fn spawn_worktree_progress_forwarder(
    app: &AppHandle,
    exit: &ExitCoordinator,
    services: &RuntimeServices,
) {
    let shutdown = exit.shutdown_token();
    let receiver = services.worktrees.subscribe_creation_progress();
    let worktrees = services.worktrees.clone();
    let emit_host = app.clone();
    let resync_host = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            "worktree-creation-progress",
            receiver,
            shutdown,
            move |event| {
                let _ = WorktreeCreationProgressPushEvent(event).emit_to(&emit_host, MAIN_WINDOW);
            },
            move |_skipped| {
                let worktrees = worktrees.clone();
                let host = resync_host.clone();
                async move {
                    for record in worktrees.list_creations(None) {
                        let _ = WorktreeCreationProgressPushEvent(WorktreeCreationProgressEvent {
                            record,
                        })
                        .emit_to(&host, MAIN_WINDOW);
                    }
                }
            },
        )
        .await;
    });
}

/// Reconciles active and stale thread activity indicators against live `AgentRuntime` state after lag.
async fn resync_thread_activity(
    runtime: AgentRuntime,
    tracked: Arc<Mutex<HashMap<Uuid, Option<Uuid>>>>,
    host: AppHandle,
) {
    let summary = runtime.exit_summary().await;
    let pending_threads: HashSet<Uuid> = summary
        .pending_interactions
        .iter()
        .map(|item| item.thread_id)
        .collect();
    let active_ids: HashSet<Uuid> = summary
        .active_turns
        .iter()
        .map(|item| item.thread_id)
        .collect();
    let stale: Vec<(Uuid, Option<Uuid>)> = tracked
        .lock()
        .ok()
        .map(|mut map| {
            let stale_entries: Vec<_> = map
                .iter()
                .filter(|(id, _)| !active_ids.contains(id))
                .map(|(id, ws)| (*id, *ws))
                .collect();
            for (id, _) in &stale_entries {
                map.remove(id);
            }
            stale_entries
        })
        .unwrap_or_default();
    for turn in summary.active_turns {
        let workspace_id = tracked
            .lock()
            .ok()
            .and_then(|map| map.get(&turn.thread_id).copied().flatten());
        let _ = RuntimeThreadActivityPushEvent(ThreadActivityEvent {
            thread_id: turn.thread_id,
            workspace_id,
            turn_id: Some(turn.turn_id),
            status: ThreadActivityStatus::Running,
            has_pending_interaction: pending_threads.contains(&turn.thread_id),
            completed_at: None,
        })
        .emit_to(&host, MAIN_WINDOW);
    }
    for (thread_id, workspace_id) in stale {
        let _ = RuntimeThreadActivityPushEvent(ThreadActivityEvent {
            thread_id,
            workspace_id,
            turn_id: None,
            status: ThreadActivityStatus::Idle,
            has_pending_interaction: pending_threads.contains(&thread_id),
            completed_at: None,
        })
        .emit_to(&host, MAIN_WINDOW);
    }
}

/// Forwards global thread activity events and reconciles active vs. idle thread dots on broadcast lag.
fn spawn_thread_activity_forwarder(app: &AppHandle, exit: &ExitCoordinator, runtime: AgentRuntime) {
    let shutdown = exit.shutdown_token();
    let receiver = runtime.subscribe_thread_activity();
    let tracked_running = Arc::new(Mutex::new(HashMap::<Uuid, Option<Uuid>>::new()));
    let tracked_emit = Arc::clone(&tracked_running);
    let emit_host = app.clone();
    let resync_host = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            "runtime-thread-activity",
            receiver,
            shutdown,
            move |event: ThreadActivityEvent| {
                if let Ok(mut map) = tracked_emit.lock() {
                    if event.status == ThreadActivityStatus::Running {
                        map.insert(event.thread_id, event.workspace_id);
                    } else {
                        map.remove(&event.thread_id);
                    }
                }
                let _ = RuntimeThreadActivityPushEvent(event).emit_to(&emit_host, MAIN_WINDOW);
            },
            move |_skipped| {
                resync_thread_activity(
                    runtime.clone(),
                    Arc::clone(&tracked_running),
                    resync_host.clone(),
                )
            },
        )
        .await;
    });
}
