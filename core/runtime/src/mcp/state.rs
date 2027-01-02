//! Shared host-independent `McpCore` state owning `RuntimeServices`, live policy resolution,
//! monotonic task-transition cursor tracking, bounded `idempotency_key` deduplication LRU,
//! ephemeral managed worktree auto-reclamation, and the under-lock TOCTOU policy dispatch gate.

use std::{
    num::NonZeroUsize,
    path::PathBuf,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
};

use lru::LruCache;
use pamu_provider_api::{PermissionMode, TurnStatus};
use tokio::sync::{Mutex as TokioMutex, Semaphore, watch};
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

/// Shared host-independent Pamu MCP protocol engine mounted behind local pipes, HTTP listeners,
/// and in-memory test transports via `McpCore::session_for_scope`.
pub struct McpCore {
    pub(crate) services: RuntimeServices,
    pub(crate) data_dir: PathBuf,
    pub(crate) policy_provider: Arc<dyn LocalMcpPolicyProvider>,
    pub(crate) host_toolkit: Arc<dyn HostToolkitProvider>,
    pub(crate) timing: McpCoreTiming,
    /// Serializes policy TOCTOU rechecks immediately prior to thread/turn dispatch.
    pub(crate) policy_dispatch_lock: TokioMutex<()>,
    /// Bounded LRU deduplicating retried `pamu_delegate` calls carrying `idempotency_key`.
    pub(crate) idempotency_cache: StdMutex<LruCache<String, IdempotencyRecord>>,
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
            policy_dispatch_lock: TokioMutex::new(()),
            idempotency_cache: StdMutex::new(LruCache::new(idempotency_cap)),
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
