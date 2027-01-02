//! Unified generic IPC stream subscription registry (`StreamSubscriptionRegistry<T>`) coordinated
//! with `ExitCoordinator`, plus lag-aware host broadcast forwarding utilities.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    num::NonZeroUsize,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use lru::LruCache;

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, RuntimeServices, ScheduledTaskService,
    diagnostics::stage,
    git::GitChangedEvent,
    host_contracts::{ScheduledTasksChangedEvent, ThreadActivityEvent, ThreadActivityStatus},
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
        ScheduledTasksChangedPushEvent, WorkspaceDirsChangedPushEvent,
        WorktreeCreationProgressPushEvent,
    },
};

/// Upper bound on concurrent active IPC stream subscriptions per registry.
pub(crate) const MAX_STREAM_SUBSCRIPTIONS: usize = 128;

/// Upper bound on running thread entries tracked for lag-resync idle reconciliation.
pub(crate) const MAX_TRACKED_ACTIVE_THREADS: usize = 256;

/// Workspace and optional side-chat parent metadata tracked for one running thread.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct TrackedThreadContext {
    pub workspace_id: Option<Uuid>,
    pub side_chat_parent_thread_id: Option<Uuid>,
}

/// Stale thread entry drained during lag-resync idle reconciliation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StaleTrackedThread {
    pub thread_id: Uuid,
    pub context: TrackedThreadContext,
}

/// Bounded LRU tracker mapping running `thread_id` values to their `TrackedThreadContext`.
pub(crate) struct BoundedActiveThreadTracker {
    entries: LruCache<Uuid, TrackedThreadContext>,
}

impl BoundedActiveThreadTracker {
    /// Creates a bounded tracker retaining at most `capacity` active thread entries.
    pub(crate) fn new(capacity: usize) -> Self {
        let cap = NonZeroUsize::new(capacity.max(1)).expect("active thread cap must be non-zero");
        Self {
            entries: LruCache::new(cap),
        }
    }

    /// Inserts or refreshes a running thread entry, evicting the oldest entry at capacity.
    pub(crate) fn mark_running(
        &mut self,
        thread_id: Uuid,
        workspace_id: Option<Uuid>,
        side_chat_parent_thread_id: Option<Uuid>,
    ) {
        self.entries.put(
            thread_id,
            TrackedThreadContext {
                workspace_id,
                side_chat_parent_thread_id,
            },
        );
    }

    /// Removes a thread entry once it leaves the running state.
    pub(crate) fn mark_idle(&mut self, thread_id: &Uuid) {
        self.entries.pop(thread_id);
    }

    /// Returns the full tracked context for a running thread without mutating eviction order.
    pub(crate) fn context(&self, thread_id: &Uuid) -> TrackedThreadContext {
        self.entries.peek(thread_id).copied().unwrap_or_default()
    }

    /// Removes and returns all tracked entries no longer present in `active_ids`.
    pub(crate) fn drain_stale(&mut self, active_ids: &HashSet<Uuid>) -> Vec<StaleTrackedThread> {
        let stale_entries: Vec<StaleTrackedThread> = self
            .entries
            .iter()
            .filter(|(id, _)| !active_ids.contains(id))
            .map(|(id, context)| StaleTrackedThread {
                thread_id: *id,
                context: *context,
            })
            .collect();
        for entry in &stale_entries {
            self.entries.pop(&entry.thread_id);
        }
        stale_entries
    }
}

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

/// Internal entry pairing one stream's cancellation handle with domain-specific metadata `T`
/// and a monotonic reservation token so failed rollbacks never evict a newer re-registration.
struct StreamSubscriptionEntry<T> {
    cancel: oneshot::Sender<()>,
    metadata: T,
    token: u64,
}

/// RAII guard rolling back a reserved subscription slot if lock-free snapshot delivery fails or panics.
struct ReservedSlotGuard<'a, T> {
    entries: &'a Mutex<HashMap<Uuid, StreamSubscriptionEntry<T>>>,
    subscription_id: Uuid,
    slot_token: u64,
    armed: bool,
}

impl<T> Drop for ReservedSlotGuard<'_, T> {
    /// Removes the reserved slot strictly if it still carries `slot_token`.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut guard) = self.entries.lock()
            && guard
                .get(&self.subscription_id)
                .is_some_and(|entry| entry.token == self.slot_token)
        {
            guard.remove(&self.subscription_id);
        }
    }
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
    next_token: Arc<AtomicU64>,
    limit_summary: &'static str,
    unavailable_summary: &'static str,
}

impl<T> Clone for StreamSubscriptionRegistry<T> {
    fn clone(&self) -> Self {
        Self {
            entries: Arc::clone(&self.entries),
            next_token: Arc::clone(&self.next_token),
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
        Self::new("线程订阅数量已达上限", "线程订阅状态不可用")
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
            next_token: Arc::new(AtomicU64::new(1)),
            limit_summary,
            unavailable_summary,
        }
    }

    /// Reserves a slot for `subscription_id` with `metadata`, drops the mutex before executing
    /// `on_reserved` (such as `Channel::send(Snapshot)`), and rolls back the reserved slot if
    /// `on_reserved` returns an error or panics.
    pub(crate) fn try_register<F>(
        &self,
        exit: &ExitCoordinator,
        subscription_id: Uuid,
        metadata: T,
        on_reserved: F,
    ) -> HostResult<oneshot::Receiver<()>>
    where
        F: FnOnce() -> HostResult<()>,
    {
        if exit.is_shutting_down() {
            return Err(subscription_shutting_down());
        }
        let (cancelled, slot_token) = {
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
            let (cancel, cancelled) = oneshot::channel();
            let slot_token = self.next_token.fetch_add(1, Ordering::Relaxed);
            entries.insert(
                subscription_id,
                StreamSubscriptionEntry {
                    cancel,
                    metadata,
                    token: slot_token,
                },
            );
            (cancelled, slot_token)
        };

        let mut rollback = ReservedSlotGuard {
            entries: &self.entries,
            subscription_id,
            slot_token,
            armed: true,
        };
        on_reserved()?;
        rollback.armed = false;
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
        let mut entries = self
            .entries
            .lock()
            .expect("stream subscription mutex poisoned");
        entries.remove(&subscription_id);
    }

    /// Cancels all active stream subscriptions during desktop host shutdown.
    pub fn cancel_all(&self) {
        let mut entries = self
            .entries
            .lock()
            .expect("stream subscription mutex poisoned");
        for (_, entry) in entries.drain() {
            let _ = entry.cancel.send(());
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

/// Upper bound on distinct execution-root/instance keys cached for broadcast lag resync.
pub(super) const MAX_CACHED_RESYNC_KEYS: usize = 64;

/// Bounded per-key LRU snapshot cache so `RecvError::Lagged` replays resyncs for all active targets.
pub(super) struct BoundedResyncCache<T> {
    entries: LruCache<String, T>,
}

impl<T: Clone> BoundedResyncCache<T> {
    /// Creates an empty bounded resync cache capped at `capacity` keys (minimum 1).
    pub(super) fn new(capacity: usize) -> Self {
        let cap = NonZeroUsize::new(capacity.max(1)).expect("resync cache capacity must be > 0");
        Self {
            entries: LruCache::new(cap),
        }
    }

    /// Records the latest broadcast event snapshot for `key`, refreshing LRU recency.
    pub(super) fn record(&mut self, key: String, event: T) {
        self.entries.put(key, event);
    }

    /// Returns resync events for every cached key while advancing each stored snapshot in place.
    pub(super) fn collect_resync_events(&mut self, mut transform: impl FnMut(T) -> T) -> Vec<T> {
        let mut out = Vec::with_capacity(self.entries.len());
        for (_, value) in self.entries.iter_mut() {
            let next = transform(value.clone());
            *value = next.clone();
            out.push(next);
        }
        out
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
        |event: &WorkspaceDirectoriesChangedEvent| event.execution_root_key.clone(),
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
        |event: &GitChangedEvent| event.execution_root_key.clone(),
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
        |event: &RuntimeQuotaUpdatedEvent| event.instance_id.clone(),
        |last: RuntimeQuotaUpdatedEvent| last,
    );
    spawn_worktree_progress_forwarder(app, exit, services);
    spawn_thread_activity_forwarder(app, exit, services.runtime.clone());
    spawn_scheduled_tasks_changed_forwarder(app, exit, services.scheduled_tasks.clone());
}

/// Forwards lightweight scheduled-task change events and emits a full refresh on broadcast lag.
fn spawn_scheduled_tasks_changed_forwarder(
    app: &AppHandle,
    exit: &ExitCoordinator,
    scheduled_tasks: ScheduledTaskService,
) {
    let shutdown = exit.shutdown_token();
    let receiver = scheduled_tasks.subscribe_changed();
    let emit_host = app.clone();
    let resync_host = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            "scheduled-tasks-changed",
            receiver,
            shutdown,
            move |event| {
                let _ = ScheduledTasksChangedPushEvent(event).emit_to(&emit_host, MAIN_WINDOW);
            },
            move |_skipped| {
                let host = resync_host.clone();
                async move {
                    let _ = ScheduledTasksChangedPushEvent(ScheduledTasksChangedEvent {
                        task_id: None,
                    })
                    .emit_to(&host, MAIN_WINDOW);
                }
            },
        )
        .await;
    });
}

/// Relays one broadcast stream and triggers per-key resync events for all cached targets on lag.
fn spawn_cached_resync_forwarder<T, E>(
    app: &AppHandle,
    exit: &ExitCoordinator,
    channel_name: &'static str,
    receiver: broadcast::Receiver<T>,
    wrap: fn(T) -> E,
    key_of: fn(&T) -> String,
    resync_payload: fn(T) -> T,
) where
    T: Clone + Send + 'static,
    E: Event + serde::Serialize + Send + 'static,
{
    let shutdown = exit.shutdown_token();
    let host = app.clone();
    let cached_events = Arc::new(Mutex::new(BoundedResyncCache::new(MAX_CACHED_RESYNC_KEYS)));
    let cache_for_emit = Arc::clone(&cached_events);
    let host_for_resync = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            channel_name,
            receiver,
            shutdown,
            move |event| {
                cache_for_emit
                    .lock()
                    .expect("resync cache mutex poisoned")
                    .record(key_of(&event), event.clone());
                let _ = wrap(event).emit_to(&host, MAIN_WINDOW);
            },
            move |_skipped| {
                let resync_host = host_for_resync.clone();
                let snapshots = cached_events
                    .lock()
                    .expect("resync cache mutex poisoned")
                    .collect_resync_events(resync_payload);
                async move {
                    for event in snapshots {
                        let _ = wrap(event).emit_to(&resync_host, MAIN_WINDOW);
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
    tracked: Arc<Mutex<BoundedActiveThreadTracker>>,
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
    let stale = tracked
        .lock()
        .expect("thread activity tracker mutex poisoned")
        .drain_stale(&active_ids);
    for turn in summary.active_turns {
        let context = {
            let mut tracker = tracked
                .lock()
                .expect("thread activity tracker mutex poisoned");
            let existing = tracker.context(&turn.thread_id);
            let workspace_id = existing.workspace_id.or(turn.workspace_id);
            let side_chat_parent_thread_id = existing
                .side_chat_parent_thread_id
                .or(turn.side_chat_parent_thread_id);
            if existing.workspace_id != workspace_id
                || existing.side_chat_parent_thread_id != side_chat_parent_thread_id
                || (workspace_id.is_some() || side_chat_parent_thread_id.is_some())
            {
                tracker.mark_running(turn.thread_id, workspace_id, side_chat_parent_thread_id);
            }
            TrackedThreadContext {
                workspace_id,
                side_chat_parent_thread_id,
            }
        };
        let _ = RuntimeThreadActivityPushEvent(ThreadActivityEvent {
            thread_id: turn.thread_id,
            workspace_id: context.workspace_id,
            side_chat_parent_thread_id: context.side_chat_parent_thread_id,
            turn_id: Some(turn.turn_id),
            status: ThreadActivityStatus::Running,
            has_pending_interaction: pending_threads.contains(&turn.thread_id),
            completed_at: None,
        })
        .emit_to(&host, MAIN_WINDOW);
    }
    for entry in stale {
        let _ = RuntimeThreadActivityPushEvent(ThreadActivityEvent {
            thread_id: entry.thread_id,
            workspace_id: entry.context.workspace_id,
            side_chat_parent_thread_id: entry.context.side_chat_parent_thread_id,
            turn_id: None,
            status: ThreadActivityStatus::Idle,
            has_pending_interaction: pending_threads.contains(&entry.thread_id),
            completed_at: None,
        })
        .emit_to(&host, MAIN_WINDOW);
    }
}

/// Forwards global thread activity events and reconciles active vs. idle thread dots on broadcast lag.
fn spawn_thread_activity_forwarder(app: &AppHandle, exit: &ExitCoordinator, runtime: AgentRuntime) {
    let shutdown = exit.shutdown_token();
    let receiver = runtime.subscribe_thread_activity();
    let tracked_running = Arc::new(Mutex::new(BoundedActiveThreadTracker::new(
        MAX_TRACKED_ACTIVE_THREADS,
    )));
    let tracked_emit = Arc::clone(&tracked_running);
    let emit_host = app.clone();
    let resync_host = app.clone();
    exit.track_background_task(async move {
        forward_broadcast_stream(
            "runtime-thread-activity",
            receiver,
            shutdown,
            move |event: ThreadActivityEvent| {
                let mut tracker = tracked_emit
                    .lock()
                    .expect("thread activity tracker mutex poisoned");
                if event.status == ThreadActivityStatus::Running {
                    tracker.mark_running(
                        event.thread_id,
                        event.workspace_id,
                        event.side_chat_parent_thread_id,
                    );
                } else {
                    tracker.mark_idle(&event.thread_id);
                }
                drop(tracker);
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
