//! Pure in-memory mutex-protected runtime state owning live connections, active turn buffers,
//! monotonic thread sequence counters, bounded hot thread metadata, pre-dispatch barriers,
//! live subscriptions, and ordered non-blocking SQLite write batching.
//!
//! Hard invariant: `State` intentionally holds neither `StoreHandle` nor `AttachmentManager` so
//! no code executing under `Mutex<State>` can perform synchronous SQLite or filesystem I/O.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex, OnceLock, Weak},
};

use pamu_provider_api::{
    ContextUsage, ExecutionPlan, FailureDetail, InteractionRequest, PermissionMode,
    ProviderAccentColor, ProviderAdapter, ProviderCapabilities, ProviderCommand,
    ProviderLaunchSpec, ProviderNotice, ResolvedProviderLaunch, SubagentStatus, TurnInput,
    TurnStatus, WorkspaceSessionTrustPolicy,
};
use tokio::{
    sync::{Mutex, broadcast, mpsc, watch},
    task::AbortHandle,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::AttachmentManager,
    extensions::ExtensionsCoordinator,
    model::{ReconciledTurn, Thread, ThreadChange, ThreadEvent, Turn, TurnItem, TurnQueueSummary},
    storage::{PendingStoreWrite, Store, StoreHandle, TurnFlushBatch},
    support::now_epoch_millis,
    turn::live::LiveTurnState,
    usage::UsageCoordinator,
    workspace::ManagedWorktreeRootsProvider,
    worktrees::WorktreeRemovalGate,
};

use super::{
    RuntimeOptions,
    catalog::ProviderCatalogCache,
    compaction::{CompactionRegistry, ConnectionExecution},
    hooks::{CheckpointLifecycleHook, SiblingBindings},
    resolver::{ProbePreemptionCoordinator, RuntimeInstanceResolver},
    session_ops::PendingHandoff,
    write_lease::WriteLeaseRegistry,
};

/// Upper bound on deduplicated diagnostic notices retained per live provider connection.
pub const MAX_CONNECTION_NOTICES: usize = 16;

/// Upper bound on cached hot thread metadata entries retained in `State::thread_meta`.
pub(in crate::runtime) const MAX_CACHED_THREAD_META: usize = 1024;

/// Shared immutable and mutex-guarded state backing cloned `AgentRuntime` handles.
pub(super) struct RuntimeInner {
    pub tokio_handle: OnceLock<tokio::runtime::Handle>,
    pub providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    pub instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    pub worktree_roots_provider: Arc<dyn ManagedWorktreeRootsProvider>,
    pub worktree_removal_gate: Arc<WorktreeRemovalGate>,
    pub sibling_bindings: OnceLock<SiblingBindings>,
    pub usage: Arc<UsageCoordinator>,
    pub extensions: Arc<ExtensionsCoordinator>,
    pub catalog_cache: StdMutex<ProviderCatalogCache>,
    pub reconciled_turns: Vec<ReconciledTurn>,
    pub options: RuntimeOptions,
    pub thread_activity_tx: broadcast::Sender<crate::host_contracts::ThreadActivityEvent>,
    pub store: StoreHandle,
    pub attachments: AttachmentManager,
    pub probe_coordinator: Arc<ProbePreemptionCoordinator>,
    pub shutdown_token: CancellationToken,
    pub task_tracker: TaskTracker,
    pub state: Mutex<State>,
}

impl Drop for RuntimeInner {
    /// Cancels tracked background tasks when the last runtime handle drops.
    fn drop(&mut self) {
        self.shutdown_token.cancel();
        self.task_tracker.close();
    }
}

impl RuntimeInner {
    /// Returns the sealed checkpoint lifecycle hook, if registered during runtime assembly.
    pub(in crate::runtime) fn checkpoint_hook(&self) -> Option<Arc<dyn CheckpointLifecycleHook>> {
        self.sibling_bindings
            .get()
            .and_then(|bindings| bindings.checkpoint_hook.clone())
    }

    /// Ensures `State::thread_seqs` has been seeded from SQLite for `thread_id` without holding
    /// `Mutex<State>` across any blocking I/O.
    pub(in crate::runtime) async fn ensure_thread_seq(
        &self,
        thread_id: Uuid,
    ) -> Result<i64, RuntimeError> {
        {
            let state = self.state.lock().await;
            if let Some(&seq) = state.thread_seqs.get(&thread_id) {
                return Ok(seq);
            }
        }
        let db_seq = self
            .store
            .read(move |store| store.thread_seq(thread_id))
            .await?;
        let mut state = self.state.lock().await;
        Ok(state.seed_thread_seq(thread_id, db_seq))
    }
}

/// Bounded in-memory projection of hot thread metadata so state-locked emitters
/// (`activity`, `write_lease`, `dispatch`, `compaction`) never perform SQLite reads.
#[derive(Clone, Debug)]
pub(in crate::runtime) struct CachedThreadMeta {
    pub workspace_id: Option<Uuid>,
    pub title: Option<String>,
    pub instance_id: String,
    pub instance_display_name: Option<String>,
    pub instance_accent_color: Option<ProviderAccentColor>,
    pub provider: ProviderLaunchSpec,
    pub native_session: Option<String>,
    pub context_usage: Option<ContextUsage>,
}

impl CachedThreadMeta {
    /// Projects hot metadata fields from a persisted `Thread` record.
    pub(in crate::runtime) fn from_thread(thread: &Thread) -> Self {
        Self {
            workspace_id: thread.workspace_id,
            title: thread.title.clone(),
            instance_id: thread.instance_id.clone(),
            instance_display_name: thread.instance_display_name.clone(),
            instance_accent_color: thread.instance_accent_color,
            provider: thread.provider.clone(),
            native_session: thread.native_session.clone(),
            context_usage: thread.context_usage,
        }
    }
}

/// Tracks a `Starting` turn executing off-lock pre-dispatch (`capture_before`, MCP/trust resolution)
/// so `interrupt` defers write-lease release until pre-dispatch cleanup completes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) struct PreDispatchState {
    pub turn_id: Uuid,
    pub interrupt_requested: bool,
}

/// Ordered batch of non-blockingly enqueued SQLite writes collected while holding `Mutex<State>`
/// and awaited immediately after releasing the lock.
#[derive(Default)]
pub(in crate::runtime) struct PersistBatch {
    writes: Vec<PendingStoreWrite<()>>,
    committed_turns: Vec<(Uuid, Uuid)>,
}

impl PersistBatch {
    /// Appends one ordered SQLite write future to be awaited off-lock.
    pub(in crate::runtime) fn push(&mut self, write: PendingStoreWrite<()>) {
        self.writes.push(write);
    }

    /// Records a terminal `(thread_id, turn_id)` overlay to clear once persistence finishes.
    pub(in crate::runtime) fn track_committed_turn(&mut self, thread_id: Uuid, turn_id: Uuid) {
        self.committed_turns.push((thread_id, turn_id));
    }

    /// Returns whether this batch tracks terminal turn commit overlays that must be cleared on completion.
    pub(in crate::runtime) fn has_committed_turns(&self) -> bool {
        !self.committed_turns.is_empty()
    }

    /// Spawns a tracked background drainer for non-terminal FIFO writes so the connection
    /// forwarding loop never stalls on SQLite I/O while still logging any write errors.
    pub(in crate::runtime) fn detach_with_logging(self, inner: &RuntimeInner) {
        if self.writes.is_empty() {
            return;
        }
        let writes = self.writes;
        inner.task_tracker.spawn(async move {
            for write in writes {
                if let Err(err) = write.await {
                    log::warn!(target: "pamu::runtime", "detached runtime sqlite write failed: {err}");
                }
            }
        });
    }

    /// Extracts the last enqueued write handle when a caller tracks a single status transition directly.
    pub(in crate::runtime) fn into_single_write(mut self) -> Option<PendingStoreWrite<()>> {
        self.writes.pop()
    }

    /// Awaits all enqueued SQLite writes off-lock in submission order and clears staged commit overlays.
    pub(in crate::runtime) async fn finish(self, inner: &RuntimeInner) -> Result<(), RuntimeError> {
        let mut first_err = None;
        for write in self.writes {
            if let Err(err) = write.await
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        if !self.committed_turns.is_empty() {
            let mut state = inner.state.lock().await;
            for (thread_id, turn_id) in self.committed_turns {
                state.clear_committing_turn(thread_id, turn_id);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }
}

/// Owned turn flush batch payload moved into the dedicated FIFO SQLite writer lane.
struct OwnedTurnFlushBatch {
    turn_id: Uuid,
    status: TurnStatus,
    error: Option<String>,
    failure: Option<FailureDetail>,
    completed_at: Option<i64>,
    items: Vec<(i64, TurnItem)>,
    plan: Option<ExecutionPlan>,
}

impl OwnedTurnFlushBatch {
    /// Borrows this owned payload as a storage `TurnFlushBatch`.
    fn as_flush_batch(&self) -> TurnFlushBatch<'_> {
        TurnFlushBatch {
            turn_id: self.turn_id,
            status: self.status,
            error: self.error.as_deref(),
            failure: self.failure.as_ref(),
            completed_at: self.completed_at,
            items: &self.items,
            plan: self.plan.as_ref(),
        }
    }
}

/// Parameters for transitioning a turn's status and persisting its checkpoint.
pub(in crate::runtime) struct TurnStatusUpdate {
    pub status: TurnStatus,
    pub queue: Option<TurnQueueSummary>,
    pub error: Option<String>,
    pub failure: Option<FailureDetail>,
    pub completed_at: Option<i64>,
}

/// Pre-resolved parameters for dispatching a `Starting` turn to its provider connection.
pub(in crate::runtime) struct ProviderTurnDispatch {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub record: Thread,
    pub runtime_launch: ResolvedProviderLaunch,
    pub provider: Arc<dyn ProviderAdapter>,
    pub input: TurnInput,
    pub workspace_trust: WorkspaceSessionTrustPolicy,
    pub db_pending_handoff: Option<PendingHandoff>,
}

/// Completed turn snapshot and latest execution plan retained briefly while its final SQLite write commits.
#[derive(Clone)]
pub(in crate::runtime) struct CommittingTurnOverlay {
    pub turn: Turn,
    pub plan: Option<ExecutionPlan>,
}

/// Mutable in-memory runtime state guarded by `RuntimeInner::state`.
pub(super) struct State {
    pub weak_inner: Weak<RuntimeInner>,
    pub connections: HashMap<Uuid, Connection>,
    pub live_turns: HashMap<Uuid, LiveTurnState>,
    pub live_turn_timers: HashMap<Uuid, LiveTurnTimers>,
    pub pre_dispatch_turns: HashMap<Uuid, PreDispatchState>,
    pub committing_turns: HashMap<Uuid, Vec<CommittingTurnOverlay>>,
    pub starting_send_turns: HashSet<Uuid>,
    pub write_leases: WriteLeaseRegistry,
    pub compactions: CompactionRegistry,
    pub pending_handoffs: HashMap<Uuid, PendingHandoff>,
    pub in_flight_handoffs: HashMap<Uuid, (Uuid, PendingHandoff)>,
    pub confirmed_handoff_ids: lru::LruCache<Uuid, ()>,
    pub thread_seqs: HashMap<Uuid, i64>,
    pub thread_meta: lru::LruCache<Uuid, CachedThreadMeta>,
    pub subscriptions: HashMap<Uuid, broadcast::Sender<ThreadEvent>>,
    pub deleting_threads: HashSet<Uuid>,
    pub pending_persist: PersistBatch,
    pub shutting_down: bool,
}

/// Tracks live native subagent ownership and individual-cancel support on a provider connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::runtime) struct TrackedSubagentState {
    pub turn_id: Uuid,
    pub status: SubagentStatus,
    pub can_cancel: bool,
}

/// Active provider connection bookkeeping for one thread.
pub(super) struct Connection {
    pub generation: Uuid,
    pub commands: mpsc::Sender<ProviderCommand>,
    pub closed: watch::Receiver<()>,
    pub task_abort: AbortHandle,
    pub turn: Option<ActiveTurn>,
    // Preserves FIFO arrival order so snapshots and live deltas present the same queue head.
    pub requests: Vec<InteractionRequest>,
    pub provider_launch: ResolvedProviderLaunch,
    pub workspace: PathBuf,
    pub negotiated_capabilities: Option<ProviderCapabilities>,
    pub active_secret_values: Vec<String>,
    pub supports_hot_switch_model: bool,
    pub supports_hot_switch_permission: bool,
    pub applied_permission_mode: PermissionMode,
    pub applied_model_id: Option<String>,
    pub applied_reasoning_effort: Option<String>,
    pub applied_workspace_trust: WorkspaceSessionTrustPolicy,
    pub needs_restart: bool,
    pub last_activity_at: std::time::Instant,
    pub subagent_states: HashMap<String, TrackedSubagentState>,
    pub notices: Vec<ProviderNotice>,
}

impl Connection {
    /// Returns whether any trust policy fields affecting connection isolation differ from `next`.
    pub(in crate::runtime) fn workspace_trust_differs(
        &self,
        next: &WorkspaceSessionTrustPolicy,
    ) -> bool {
        self.applied_workspace_trust.workspace_extensions_trusted
            != next.workspace_extensions_trusted
            || self.applied_workspace_trust.disabled_workspace_mcp_names
                != next.disabled_workspace_mcp_names
            || self.applied_workspace_trust.external_mcp_fingerprint
                != next.external_mcp_fingerprint
    }

    /// Records one deduplicated diagnostic notice, evicting the oldest entry past `MAX_CONNECTION_NOTICES`.
    pub(in crate::runtime) fn record_notice(&mut self, notice: ProviderNotice) {
        if self.notices.contains(&notice) {
            return;
        }
        while self.notices.len() >= MAX_CONNECTION_NOTICES {
            self.notices.remove(0);
        }
        self.notices.push(notice);
    }
}

/// Bounded two-slot abort handle tracker for one thread's active streaming batch and checkpoint timers.
#[derive(Default)]
pub(super) struct LiveTurnTimers {
    pub batch: Option<AbortHandle>,
    pub checkpoint: Option<AbortHandle>,
}

impl LiveTurnTimers {
    /// Replaces and aborts any previously armed batch timer handle.
    pub(super) fn set_batch(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.batch.replace(handle) {
            previous.abort();
        }
    }

    /// Replaces and aborts any previously armed checkpoint timer handle.
    pub(super) fn set_checkpoint(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.checkpoint.replace(handle) {
            previous.abort();
        }
    }

    /// Aborts both active timer handles when a turn settles, is deleted, or shuts down.
    pub(super) fn abort_all(&mut self) {
        if let Some(handle) = self.batch.take() {
            handle.abort();
        }
        if let Some(handle) = self.checkpoint.take() {
            handle.abort();
        }
    }
}

impl Drop for State {
    /// Aborts any pending streaming timers when runtime state drops so detached tasks do not outlive the store lock.
    fn drop(&mut self) {
        self.abort_all_live_turn_timers();
    }
}

/// Active turn identifier and lifecycle state tracked on a live connection.
#[derive(Clone, Copy)]
pub(super) struct ActiveTurn {
    pub id: Uuid,
    pub status: TurnStatus,
}

impl State {
    /// Takes all non-blockingly enqueued SQLite writes so the caller can await them after unlocking `State`.
    pub(in crate::runtime) fn take_persist_batch(&mut self) -> PersistBatch {
        std::mem::take(&mut self.pending_persist)
    }

    /// Enqueues a single ordered SQLite write onto `RuntimeInner::store`'s FIFO writer lane without blocking.
    pub(in crate::runtime) fn enqueue_store_write<F>(&mut self, f: F)
    where
        F: FnOnce(&mut Store) -> Result<(), RuntimeError> + Send + 'static,
    {
        if let Some(inner) = self.weak_inner.upgrade() {
            self.pending_persist.push(inner.store.enqueue_write(f));
        }
    }

    /// Caches hot metadata for `thread` in the bounded `thread_meta` LRU without touching SQLite.
    pub(in crate::runtime) fn cache_thread_meta(&mut self, thread: &Thread) {
        self.thread_meta
            .put(thread.id, CachedThreadMeta::from_thread(thread));
    }

    /// Seeds `thread_seqs` with `db_seq` while never regressing an already higher in-memory sequence.
    pub(in crate::runtime) fn seed_thread_seq(&mut self, thread_id: Uuid, db_seq: i64) -> i64 {
        let entry = self.thread_seqs.entry(thread_id).or_insert(db_seq);
        if db_seq > *entry {
            *entry = db_seq;
        }
        *entry
    }

    /// Removes one committed turn snapshot from `committing_turns` once its SQLite write finishes.
    pub(in crate::runtime) fn clear_committing_turn(&mut self, thread_id: Uuid, turn_id: Uuid) {
        if let Some(entries) = self.committing_turns.get_mut(&thread_id) {
            entries.retain(|entry| entry.turn.id != turn_id);
            if entries.is_empty() {
                self.committing_turns.remove(&thread_id);
            }
        }
    }

    /// Aborts and removes any pending streaming timers armed for `thread_id`.
    pub(super) fn abort_live_turn_timers(&mut self, thread_id: Uuid) {
        if let Some(mut timers) = self.live_turn_timers.remove(&thread_id) {
            timers.abort_all();
        }
    }

    /// Aborts and clears all pending streaming timers across all threads.
    pub(super) fn abort_all_live_turn_timers(&mut self) {
        for (_, mut timers) in self.live_turn_timers.drain() {
            timers.abort_all();
        }
    }

    /// Rejects mutating operations once runtime shutdown has begun.
    pub(super) fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.shutting_down {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ShuttingDown,
            ));
        }
        Ok(())
    }

    /// Rejects reads or mutations against a thread currently undergoing hard deletion.
    pub(super) fn ensure_thread_visible(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        if self.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
        }
        Ok(())
    }

    /// Rejects mutating operations when the runtime is shutting down or the thread is being deleted.
    pub(super) fn ensure_thread_mutable(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down()?;
        self.ensure_thread_visible(thread_id)
    }

    /// Returns the authoritative in-memory monotonic sequence number for `thread_id`.
    pub(super) fn current_seq(&self, thread_id: Uuid) -> i64 {
        self.thread_seqs.get(&thread_id).copied().unwrap_or(0)
    }

    /// Commits a pre-persisted metadata sequence update into memory and broadcasts it to live subscribers.
    pub(super) fn publish_metadata_update(
        &mut self,
        thread_id: Uuid,
        next_seq: i64,
        change: ThreadChange,
    ) {
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
    }

    /// Advances the thread's in-memory `seq` and broadcasts one change to live subscribers without writing SQLite.
    pub(super) fn broadcast_change(&mut self, thread_id: Uuid, change: ThreadChange) -> i64 {
        let next_seq = self.current_seq(thread_id) + 1;
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
        next_seq
    }

    /// Flushes all coalesced in-memory deltas for `thread_id` to live subscribers without committing SQLite.
    pub(super) fn flush_pending_deltas(&mut self, thread_id: Uuid) {
        let changes = match self.live_turns.get_mut(&thread_id) {
            Some(live) if live.has_pending_deltas() => live.drain_pending_changes(),
            _ => return,
        };
        for change in changes {
            self.broadcast_change(thread_id, change);
        }
    }

    /// Enqueues persistence of the live turn's dirty response, items, optional plan, and current `seq`.
    pub(super) fn enqueue_persist_live_turn(&mut self, thread_id: Uuid) {
        let seq = self.current_seq(thread_id);
        let now_ms = now_epoch_millis();
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return;
        };
        if !live.is_dirty_for_disk() {
            return;
        }
        let dirty_items = live.collect_dirty_items();
        let owned = {
            let cp = live.as_checkpoint(&dirty_items);
            let turn_id = cp.turn_id;
            let status = cp.status;
            let error = cp.error.map(str::to_string);
            let failure = cp.failure.cloned();
            let completed_at = cp.completed_at;
            let plan = cp.plan.cloned();
            OwnedTurnFlushBatch {
                turn_id,
                status,
                error,
                failure,
                completed_at,
                items: dirty_items,
                plan,
            }
        };
        live.mark_persisted();
        self.enqueue_store_write(move |store| {
            let batch = owned.as_flush_batch();
            store.persist_turn_checkpoint(thread_id, &batch, seq, now_ms)
        });
    }

    /// Updates a turn's status, queue summary, and terminal metadata, broadcasting `TurnState` and
    /// enqueuing its atomic SQLite checkpoint onto the FIFO writer lane.
    pub(super) fn set_status(&mut self, thread_id: Uuid, turn_id: Uuid, update: TurnStatusUpdate) {
        let TurnStatusUpdate {
            status,
            queue,
            error,
            failure,
            completed_at,
        } = update;
        let matches_live = self
            .live_turns
            .get(&thread_id)
            .is_some_and(|live| live.turn_id() == turn_id);
        if matches_live && let Some(live) = self.live_turns.get_mut(&thread_id) {
            live.apply_status(
                status,
                queue.clone(),
                error.clone(),
                failure.clone(),
                completed_at,
            );
        }
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status,
                queue,
                error: error.clone(),
                failure: failure.clone(),
                completed_at,
            },
        );
        if matches_live {
            self.enqueue_persist_live_turn(thread_id);
        } else {
            let now_ms = now_epoch_millis();
            let owned = OwnedTurnFlushBatch {
                turn_id,
                status,
                error,
                failure,
                completed_at,
                items: Vec::new(),
                plan: None,
            };
            self.enqueue_store_write(move |store| {
                let batch = owned.as_flush_batch();
                store.persist_turn_checkpoint(thread_id, &batch, seq, now_ms)
            });
        }
        if status.is_terminal() && matches_live {
            if let Some(removed) = self.live_turns.remove(&thread_id) {
                let plan = removed.latest_plan().cloned();
                self.committing_turns
                    .entry(thread_id)
                    .or_default()
                    .push(CommittingTurnOverlay {
                        turn: removed.to_snapshot_turn(),
                        plan,
                    });
                self.pending_persist
                    .track_committed_turn(thread_id, turn_id);
            }
            self.abort_live_turn_timers(thread_id);
        }
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            if status.is_terminal() || status == TurnStatus::Queued {
                if connection.turn.is_some_and(|turn| turn.id == turn_id) {
                    connection.turn = None;
                }
            } else {
                connection.turn = Some(ActiveTurn {
                    id: turn_id,
                    status,
                });
            }
        }
        let mapped_activity = super::activity::map_turn_status_to_activity(status);
        if status.is_terminal() {
            self.emit_thread_settled_or_running(
                thread_id,
                Some(turn_id),
                mapped_activity,
                completed_at,
            );
        } else {
            self.emit_thread_activity(
                thread_id,
                super::activity::WorkspaceHint::Unknown,
                Some(turn_id),
                mapped_activity,
                completed_at,
            );
        }
    }

    /// Returns whether `thread_id` has an actively running, staging, pre-dispatch, or promoting turn/compaction (excluding queued-only waits).
    pub(super) fn has_active_turn(&self, thread_id: Uuid) -> bool {
        self.connections
            .get(&thread_id)
            .is_some_and(|connection| connection.turn.is_some())
            || self.live_turns.contains_key(&thread_id)
            || self.pre_dispatch_turns.contains_key(&thread_id)
            || self.starting_send_turns.contains(&thread_id)
            || self.compactions.is_promoting(thread_id)
            || self.compactions.starting.contains(&thread_id)
    }

    /// Returns whether `thread_id` already has an executing, staging, pre-dispatch, promoting, or queued turn.
    pub(super) fn has_active_or_queued_turn(&self, thread_id: Uuid) -> bool {
        self.has_active_turn(thread_id) || self.write_leases.has_queued_turn(thread_id)
    }

    /// Sends a `Starting` turn to its thread's provider connection, spawning or restarting the
    /// connection using pre-resolved `workspace_trust` (zero blocking I/O under `Mutex<State>`).
    /// Returns `false` if dispatching failed immediately and the turn was settled as `Failed`.
    pub(super) fn dispatch_turn_to_provider(&mut self, dispatch: ProviderTurnDispatch) -> bool {
        let ProviderTurnDispatch {
            thread_id,
            turn_id,
            record,
            runtime_launch,
            provider,
            mut input,
            workspace_trust,
            db_pending_handoff,
        } = dispatch;
        self.cache_thread_meta(&record);
        self.consume_pending_handoff_for_dispatch(
            thread_id,
            turn_id,
            &mut input,
            db_pending_handoff,
        );
        let execution = ConnectionExecution {
            permission_mode: input.permission_mode,
            model_id: input.model_id.clone(),
            reasoning_effort: input.reasoning_effort.clone(),
            allow_hot_switch: true,
        };
        let connection = self.ensure_ready_provider_connection(
            thread_id,
            &record,
            execution,
            runtime_launch,
            provider,
            workspace_trust,
        );
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        let commands = connection.commands.clone();
        if commands
            .try_send(ProviderCommand::Start { turn_id, input })
            .is_err()
        {
            self.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some("Provider 连接已断开".into()),
                None,
            );
            return false;
        }
        true
    }

    /// Closes one pending interaction request, broadcasts `InteractionClosed`, and enqueues persistence.
    pub(super) fn close_request(&mut self, thread_id: Uuid, request_id: Uuid) {
        if let Some(connection) = self.connections.get_mut(&thread_id)
            && let Some(index) = connection
                .requests
                .iter()
                .position(|request| request.id == request_id)
        {
            connection.requests.remove(index);
            self.flush_pending_deltas(thread_id);
            let seq =
                self.broadcast_change(thread_id, ThreadChange::InteractionClosed { request_id });
            if self
                .live_turns
                .get(&thread_id)
                .is_some_and(LiveTurnState::is_dirty_for_disk)
            {
                self.enqueue_persist_live_turn(thread_id);
            } else {
                let now_ms = now_epoch_millis();
                self.enqueue_store_write(move |store| {
                    store.persist_seq_only(thread_id, seq, now_ms)
                });
            }
            let active_turn_id = self
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.turn)
                .map(|turn| turn.id)
                .or_else(|| self.live_turns.get(&thread_id).map(|live| live.turn_id()));
            let next_status = if self.has_active_or_queued_turn(thread_id) {
                crate::host_contracts::ThreadActivityStatus::Running
            } else {
                crate::host_contracts::ThreadActivityStatus::Idle
            };
            self.emit_thread_activity(
                thread_id,
                super::activity::WorkspaceHint::Unknown,
                active_turn_id,
                next_status,
                None,
            );
        }
    }

    /// Closes all pending interaction requests currently open on `thread_id`.
    pub(super) fn close_requests(&mut self, thread_id: Uuid) {
        let request_ids = self
            .connections
            .get(&thread_id)
            .map(|connection| {
                connection
                    .requests
                    .iter()
                    .map(|request| request.id)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for request_id in request_ids {
            self.close_request(thread_id, request_id);
        }
    }
}
