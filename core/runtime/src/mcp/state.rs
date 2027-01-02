//! Shared host-independent `McpCore` state owning `RuntimeServices`, live policy resolution,
//! monotonic task-transition cursor tracking, bounded `idempotency_key` deduplication LRU with
//! pre-worktree `InFlight` reservation, per-thread continuation locks, and ephemeral managed
//! worktree auto-reclamation.

use std::{
    collections::HashMap,
    num::NonZeroUsize,
    path::PathBuf,
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use lru::LruCache;
use pamu_provider_api::{PermissionMode, TurnStatus};
use tokio::sync::{Mutex as TokioMutex, Notify, Semaphore, watch};
use uuid::Uuid;

use crate::{
    RuntimeServices,
    mcp::{
        config::{
            LocalMcpPolicyProvider, MCP_CURSOR_TRACKER_CAPACITY,
            MCP_EPHEMERAL_WORKTREE_TRACK_CAPACITY, MCP_IDEMPOTENCY_LRU_CAPACITY, McpCoreTiming,
            McpInvocationScope,
        },
        host_toolkit::{HostToolkitProvider, NoopHostToolkitProvider},
        server::McpServerSession,
    },
    model::ThreadChange,
};

/// Cached receipt for an idempotent `pamu_delegate` call stored inside the bounded LRU.
#[derive(Clone, Debug)]
pub(crate) struct IdempotencyRecord {
    pub fingerprint: String,
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub workspace_id: Uuid,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub worktree_isolated: bool,
    pub permission_mode: PermissionMode,
    pub permission_clamped: bool,
    pub isolation_note: Option<String>,
}

/// Bookkeeping for an ephemeral managed worktree created by `pamu_delegate`.
#[derive(Clone, Debug)]
pub(crate) struct EphemeralWorktreeState {
    pub workspace_id: Uuid,
    pub workspace_root: PathBuf,
    pub worktree_path: PathBuf,
    pub initial_head_oid: String,
    pub reclaimed: bool,
}

/// Monotonic cursor state tracking the latest observed transition cursor per thread.
struct CursorTracker {
    next_cursor: AtomicU64,
    tx: watch::Sender<u64>,
    thread_cursors: StdMutex<LruCache<Uuid, u64>>,
}

impl CursorTracker {
    /// Initializes the global cursor at 1 with a bounded per-thread cursor map.
    fn new() -> Self {
        let (tx, _) = watch::channel(1u64);
        let cap = NonZeroUsize::new(MCP_CURSOR_TRACKER_CAPACITY)
            .expect("cursor cache capacity must be non-zero");
        Self {
            next_cursor: AtomicU64::new(1),
            tx,
            thread_cursors: StdMutex::new(LruCache::new(cap)),
        }
    }

    /// Returns the latest global monotonic cursor.
    fn current(&self) -> u64 {
        self.next_cursor.load(Ordering::Acquire)
    }

    /// Subscribes to global cursor updates for zero-polling `pamu_wait_tasks` wakeups.
    fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    /// Advances the global monotonic cursor, records it for `thread_id`, and wakes waiters.
    fn bump(&self, thread_id: Uuid) -> u64 {
        let cursor = self.next_cursor.fetch_add(1, Ordering::AcqRel) + 1;
        {
            let mut map = self.thread_cursors.lock().expect("lock poisoned");
            map.put(thread_id, cursor);
        }
        let _ = self.tx.send(cursor);
        cursor
    }

    /// Returns the latest recorded transition cursor for `thread_id`, if any.
    fn thread_cursor(&self, thread_id: Uuid) -> Option<u64> {
        self.thread_cursors
            .lock()
            .expect("lock poisoned")
            .peek(&thread_id)
            .copied()
    }
}

/// Active in-flight `idempotency_key` reservation preventing concurrent duplicate worktree creation.
struct IdempotencyInFlight {
    fingerprint: String,
    notify: Arc<Notify>,
}

/// Synchronized idempotency state holding both completed receipts (bounded LRU) and active reservations.
pub(crate) struct IdempotencyTable {
    completed: LruCache<String, IdempotencyRecord>,
    inflight: HashMap<String, IdempotencyInFlight>,
}

impl IdempotencyTable {
    /// Initializes a bounded LRU of completed records paired with an empty in-flight map.
    fn new(capacity: NonZeroUsize) -> Self {
        Self {
            completed: LruCache::new(capacity),
            inflight: HashMap::new(),
        }
    }
}

/// Outcome returned by [`McpCore::acquire_idempotency_slot`].
pub(crate) enum IdempotencySlot {
    Claimed(IdempotencyInFlightGuard),
    Deduplicated(IdempotencyRecord),
    Conflict,
}

/// RAII guard owning an in-flight `idempotency_key` slot until committed or aborted on drop.
pub(crate) struct IdempotencyInFlightGuard {
    table: Arc<StdMutex<IdempotencyTable>>,
    key: String,
    notify: Arc<Notify>,
    committed: bool,
}

impl IdempotencyInFlightGuard {
    /// Stores the completed `record`, removes the in-flight entry, and wakes all waiting duplicates.
    pub(crate) fn commit(mut self, record: IdempotencyRecord) {
        {
            let mut table = self.table.lock().expect("lock poisoned");
            table.completed.put(self.key.clone(), record);
            table.inflight.remove(&self.key);
        }
        self.committed = true;
        self.notify.notify_waiters();
    }
}

impl Drop for IdempotencyInFlightGuard {
    /// Releases an uncommitted in-flight reservation and wakes waiting callers to retry.
    fn drop(&mut self) {
        if !self.committed {
            {
                let mut table = self.table.lock().expect("lock poisoned");
                table.inflight.remove(&self.key);
            }
            self.notify.notify_waiters();
        }
    }
}

/// Shared host-independent Pamu MCP protocol engine mounted behind local pipes, HTTP listeners,
/// and in-memory test transports via `McpCore::session_for_scope`.
pub struct McpCore {
    pub(crate) services: RuntimeServices,
    pub(crate) data_dir: PathBuf,
    pub(crate) policy_provider: Arc<dyn LocalMcpPolicyProvider>,
    pub(crate) host_toolkit: Arc<dyn HostToolkitProvider>,
    pub(crate) timing: McpCoreTiming,
    /// Bounded LRU + in-flight reservation table deduplicating `pamu_delegate` calls before worktree creation.
    pub(crate) idempotency: Arc<StdMutex<IdempotencyTable>>,
    /// Lightweight per-thread continuation locks serializing concurrent delegates onto one existing thread.
    thread_continuation_locks: StdMutex<HashMap<Uuid, Weak<TokioMutex<()>>>>,
    /// Bounded LRU tracking ephemeral MCP worktrees eligible for clean auto-reclamation.
    pub(crate) ephemeral_worktrees: StdMutex<LruCache<Uuid, EphemeralWorktreeState>>,
    cursors: CursorTracker,
}

impl McpCore {
    /// Creates a new `McpCore` with production timing defaults (`15 s` progress heartbeat) and a
    /// default headless `NoopHostToolkitProvider`.
    pub fn new(
        services: RuntimeServices,
        data_dir: PathBuf,
        policy_provider: Arc<dyn LocalMcpPolicyProvider>,
    ) -> Arc<Self> {
        Self::new_with_toolkit(
            services,
            data_dir,
            policy_provider,
            Arc::new(NoopHostToolkitProvider),
        )
    }

    /// Creates a new `McpCore` with production timing defaults and a host-injected `HostToolkitProvider`.
    pub fn new_with_toolkit(
        services: RuntimeServices,
        data_dir: PathBuf,
        policy_provider: Arc<dyn LocalMcpPolicyProvider>,
        host_toolkit: Arc<dyn HostToolkitProvider>,
    ) -> Arc<Self> {
        Self::with_timing_and_toolkit(
            services,
            data_dir,
            policy_provider,
            host_toolkit,
            McpCoreTiming::default(),
        )
    }

    /// Creates a new `McpCore` with explicit timing parameters and a headless toolkit seam.
    pub fn with_timing(
        services: RuntimeServices,
        data_dir: PathBuf,
        policy_provider: Arc<dyn LocalMcpPolicyProvider>,
        timing: McpCoreTiming,
    ) -> Arc<Self> {
        Self::with_timing_and_toolkit(
            services,
            data_dir,
            policy_provider,
            Arc::new(NoopHostToolkitProvider),
            timing,
        )
    }

    /// Creates a new `McpCore` with explicit timing parameters and host toolkit seam, spawning its
    /// runtime activity bridge.
    pub fn with_timing_and_toolkit(
        services: RuntimeServices,
        data_dir: PathBuf,
        policy_provider: Arc<dyn LocalMcpPolicyProvider>,
        host_toolkit: Arc<dyn HostToolkitProvider>,
        timing: McpCoreTiming,
    ) -> Arc<Self> {
        let idempotency_cap = NonZeroUsize::new(MCP_IDEMPOTENCY_LRU_CAPACITY)
            .expect("idempotency cache capacity must be non-zero");
        let worktree_cap = NonZeroUsize::new(MCP_EPHEMERAL_WORKTREE_TRACK_CAPACITY)
            .expect("worktree tracker capacity must be non-zero");
        let core = Arc::new(Self {
            services,
            data_dir,
            policy_provider,
            host_toolkit,
            timing,
            idempotency: Arc::new(StdMutex::new(IdempotencyTable::new(idempotency_cap))),
            thread_continuation_locks: StdMutex::new(HashMap::new()),
            ephemeral_worktrees: StdMutex::new(LruCache::new(worktree_cap)),
            cursors: CursorTracker::new(),
        });
        core.spawn_activity_cursor_bridge();
        core
    }

    /// Creates a lightweight `rmcp::ServerHandler` session bound to `scope`.
    pub fn session_for_scope(self: &Arc<Self>, scope: McpInvocationScope) -> McpServerSession {
        McpServerSession::new(Arc::clone(self), scope)
    }

    /// Returns the shared `Semaphore(2)` guarding SQLite's 4-connection read pool during heavy reads.
    pub fn history_read_semaphore(&self) -> Arc<Semaphore> {
        self.services.runtime.heavy_history_read_semaphore()
    }

    /// Claims an in-flight `idempotency_key` slot before Managed Worktree creation, awaiting any
    /// matching concurrent in-flight caller or rejecting mismatched parameters immediately.
    pub(crate) async fn acquire_idempotency_slot(
        &self,
        cache_key: &str,
        fingerprint: &str,
    ) -> IdempotencySlot {
        loop {
            let waiter = {
                let mut table = self.idempotency.lock().expect("lock poisoned");
                if let Some(existing) = table.completed.get(cache_key) {
                    return if existing.fingerprint == fingerprint {
                        IdempotencySlot::Deduplicated(existing.clone())
                    } else {
                        IdempotencySlot::Conflict
                    };
                }
                if let Some(inflight) = table.inflight.get(cache_key) {
                    if inflight.fingerprint != fingerprint {
                        return IdempotencySlot::Conflict;
                    }
                    // Register on the `Notify` waiter queue BEFORE releasing the table lock to
                    // guarantee zero lost wakeups if the owner finishes concurrently.
                    let mut notified = Box::pin(Arc::clone(&inflight.notify).notified_owned());
                    notified.as_mut().enable();
                    notified
                } else {
                    let notify = Arc::new(Notify::new());
                    table.inflight.insert(
                        cache_key.to_string(),
                        IdempotencyInFlight {
                            fingerprint: fingerprint.to_string(),
                            notify: Arc::clone(&notify),
                        },
                    );
                    return IdempotencySlot::Claimed(IdempotencyInFlightGuard {
                        table: Arc::clone(&self.idempotency),
                        key: cache_key.to_string(),
                        notify,
                        committed: false,
                    });
                }
            };
            waiter.await;
        }
    }

    /// Returns a lightweight per-thread continuation mutex for `thread_id`, pruning dead weak entries.
    pub(crate) fn thread_continuation_lock(&self, thread_id: Uuid) -> Arc<TokioMutex<()>> {
        let mut map = self
            .thread_continuation_locks
            .lock()
            .expect("lock poisoned");
        if map.len() > 64 {
            map.retain(|_, weak| weak.strong_count() > 0);
        }
        if let Some(existing) = map.get(&thread_id).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(TokioMutex::new(()));
        map.insert(thread_id, Arc::downgrade(&lock));
        lock
    }

    /// Returns the current global monotonic transition cursor.
    pub(crate) fn current_cursor(&self) -> u64 {
        self.cursors.current()
    }

    /// Subscribes to global monotonic cursor changes for `pamu_wait_tasks`.
    pub(crate) fn subscribe_cursor(&self) -> watch::Receiver<u64> {
        self.cursors.subscribe()
    }

    /// Bumps the monotonic cursor for `thread_id` and returns the new cursor value.
    pub(crate) fn bump_thread_cursor(&self, thread_id: Uuid) -> u64 {
        self.cursors.bump(thread_id)
    }

    /// Returns the last recorded cursor value for `thread_id`, if observed by this core.
    pub(crate) fn thread_cursor(&self, thread_id: Uuid) -> Option<u64> {
        self.cursors.thread_cursor(thread_id)
    }

    /// Registers an ephemeral managed worktree created by `pamu_delegate` for post-turn cleanup.
    pub(crate) fn register_ephemeral_worktree(
        &self,
        thread_id: Uuid,
        state: EphemeralWorktreeState,
    ) {
        self.ephemeral_worktrees
            .lock()
            .expect("lock poisoned")
            .put(thread_id, state);
    }

    /// Reports whether `thread_id`'s ephemeral managed worktree was already auto-reclaimed.
    pub(crate) fn is_worktree_reclaimed(&self, thread_id: Uuid) -> bool {
        self.ephemeral_worktrees
            .lock()
            .expect("lock poisoned")
            .peek(&thread_id)
            .is_some_and(|entry| entry.reclaimed)
    }

    /// Attempts to reclaim an untouched ephemeral managed worktree for `thread_id` once its turn settles.
    pub(crate) async fn maybe_reclaim_ephemeral_for_thread(&self, thread_id: Uuid) -> bool {
        let entry = {
            let guard = self.ephemeral_worktrees.lock().expect("lock poisoned");
            guard.peek(&thread_id).cloned()
        };
        let Some(entry) = entry else {
            return false;
        };
        if entry.reclaimed {
            return true;
        }
        let reclaimed = self
            .services
            .worktrees
            .maybe_reclaim_ephemeral_worktree(
                entry.workspace_id,
                &entry.worktree_path,
                &entry.initial_head_oid,
                Some((thread_id, entry.workspace_root.as_path())),
            )
            .await;
        if reclaimed {
            if let Some(slot) = self
                .ephemeral_worktrees
                .lock()
                .expect("lock poisoned")
                .get_mut(&thread_id)
            {
                slot.reclaimed = true;
            }
            self.bump_thread_cursor(thread_id);
        }
        reclaimed
    }

    /// Spawns the single tracked watcher that auto-reclaims an untouched ephemeral worktree once
    /// `turn_id` settles, notifying `handle_delegate` via a oneshot channel.
    pub(crate) fn spawn_ephemeral_worktree_reclaimer(
        self: &Arc<Self>,
        thread_id: Uuid,
        turn_id: Uuid,
        mut events: tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
    ) -> tokio::sync::oneshot::Receiver<bool> {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let weak_core = Arc::downgrade(self);
        let shutdown = self.services.runtime.shutdown_token();
        self.services.runtime.spawn_mcp_background(async move {
            let settled = wait_for_turn_terminal_event(
                &weak_core,
                &shutdown,
                thread_id,
                turn_id,
                &mut events,
            )
            .await;
            if !settled || shutdown.is_cancelled() {
                let _ = done_tx.send(false);
                return;
            }
            let reclaimed = if let Some(core) = weak_core.upgrade() {
                core.maybe_reclaim_ephemeral_for_thread(thread_id).await
            } else {
                false
            };
            let _ = done_tx.send(reclaimed);
        });
        done_rx
    }

    /// Spawns the single tracked watcher that auto-archives a single-shot `pamu_ask` thread once
    /// `turn_id` settles, notifying `handle_ask` of the archive result via a oneshot channel.
    pub(crate) fn spawn_ask_auto_archiver(
        self: &Arc<Self>,
        thread_id: Uuid,
        turn_id: Uuid,
        mut events: tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
    ) -> tokio::sync::oneshot::Receiver<bool> {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let weak_core = Arc::downgrade(self);
        let shutdown = self.services.runtime.shutdown_token();
        self.services.runtime.spawn_mcp_background(async move {
            let settled = wait_for_turn_terminal_event(
                &weak_core,
                &shutdown,
                thread_id,
                turn_id,
                &mut events,
            )
            .await;
            if !settled || shutdown.is_cancelled() {
                let _ = done_tx.send(false);
                return;
            }
            let archived = if let Some(core) = weak_core.upgrade() {
                let ok = core
                    .services
                    .runtime
                    .archive_thread(thread_id)
                    .await
                    .is_ok();
                if ok {
                    core.bump_thread_cursor(thread_id);
                }
                ok
            } else {
                false
            };
            let _ = done_tx.send(archived);
        });
        done_rx
    }

    /// Bridges runtime-wide `ThreadActivityEvent` notifications into the monotonic cursor tracker.
    fn spawn_activity_cursor_bridge(self: &Arc<Self>) {
        let weak_core = Arc::downgrade(self);
        let mut rx = self.services.runtime.subscribe_thread_activity();
        let shutdown = self.services.runtime.shutdown_token();
        self.services.runtime.spawn_mcp_background(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => break,
                    received = rx.recv() => match received {
                        Ok(event) => {
                            let Some(core) = weak_core.upgrade() else {
                                break;
                            };
                            core.bump_thread_cursor(event.thread_id);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            if let Some(core) = weak_core.upgrade() {
                                let cursor = core.cursors.next_cursor.fetch_add(1, Ordering::AcqRel) + 1;
                                let _ = core.cursors.tx.send(cursor);
                            } else {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        });
    }
}

/// Awaits `turn_id` reaching a terminal status on `events`, resyncing from a snapshot on lag.
async fn wait_for_turn_terminal_event(
    weak_core: &std::sync::Weak<McpCore>,
    shutdown: &tokio_util::sync::CancellationToken,
    thread_id: Uuid,
    turn_id: Uuid,
    events: &mut tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
) -> bool {
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return false,
            next = events.recv() => match next {
                Ok(event) => {
                    if let ThreadChange::TurnState { turn_id: ev_turn, status, .. } = event.change
                        && ev_turn == turn_id
                        && status.is_terminal()
                    {
                        return true;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    if check_turn_terminal_snapshot(weak_core, thread_id, turn_id).await {
                        return true;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    return check_turn_terminal_snapshot(weak_core, thread_id, turn_id).await;
                }
            }
        }
    }
}

/// Inspects a snapshot to check whether `turn_id` has already settled to a terminal `TurnStatus`.
async fn check_turn_terminal_snapshot(
    weak_core: &std::sync::Weak<McpCore>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> bool {
    let Some(core) = weak_core.upgrade() else {
        return false;
    };
    core.services
        .runtime
        .snapshot(thread_id)
        .await
        .ok()
        .is_some_and(|snap| {
            snap.turns
                .iter()
                .find(|turn| turn.id == turn_id)
                .is_some_and(|turn| {
                    matches!(
                        turn.status,
                        TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted
                    )
                })
        })
}
