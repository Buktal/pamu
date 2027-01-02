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
    ProviderLaunchSpec, ProviderNotice, ResolvedProviderLaunch, SessionMcpPolicy, SubagentStatus,
    TurnInput, TurnStatus,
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
    model::{ReconciledTurn, Thread, ThreadEvent, Turn, TurnItem},
    runtime::{
        RuntimeOptions,
        catalog::ProviderCatalogCache,
        command_rules::WorkspaceCommandRulesProvider,
        compaction::CompactionRegistry,
        followups::FollowupRuntimeRegistry,
        hooks::{CheckpointLifecycleHook, SiblingBindings},
        resolver::{ProbePreemptionCoordinator, RuntimeInstanceResolver},
        session_ops::PendingHandoff,
    },
    storage::{PendingStoreWrite, StoreHandle, TurnFlushBatch},
    turn::live::LiveTurnState,
    usage::UsageCoordinator,
    workspace::ManagedWorktreeRootsProvider,
    worktrees::WorktreeRemovalGate,
};

/// Upper bound on cached hot thread metadata entries retained in `State::thread_meta`.
pub(in crate::runtime) const MAX_CACHED_THREAD_META: usize = 1024;

/// Upper bound on in-memory pending provider-switch handoffs retained in `State::pending_handoffs`
/// (evicted entries remain persisted in SQLite `thread_context_handoffs` and rehydrate on dispatch).
pub(in crate::runtime) const MAX_PENDING_HANDOFFS: usize = 128;

/// Shared immutable and mutex-guarded state backing cloned `AgentRuntime` handles.
pub(in crate::runtime) struct RuntimeInner {
    pub tokio_handle: OnceLock<tokio::runtime::Handle>,
    pub providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    pub instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    pub disabled_user_skills_provider: Arc<dyn crate::extensions::DisabledUserSkillsProvider>,
    pub workspace_command_rules_provider: Arc<dyn WorkspaceCommandRulesProvider>,
    pub worktree_roots_provider: Arc<dyn ManagedWorktreeRootsProvider>,
    pub worktree_removal_gate: Arc<WorktreeRemovalGate>,
    pub sibling_bindings: OnceLock<SiblingBindings>,
    pub internal_mcp_bridge: OnceLock<Arc<dyn crate::mcp::InternalMcpBridge>>,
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

    /// Immediately revokes any internal MCP Bearer token and associated sessions for `thread_id`.
    pub(in crate::runtime) fn revoke_internal_mcp_token(&self, thread_id: Uuid) {
        if let Some(bridge) = self.internal_mcp_bridge.get() {
            bridge.revoke_for_thread(thread_id);
        }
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
/// (`activity`, `dispatch`, `compaction`) never perform SQLite reads.
#[derive(Clone, Debug)]
pub(in crate::runtime) struct CachedThreadMeta {
    pub workspace_id: Option<Uuid>,
    pub side_chat_parent_thread_id: Option<Uuid>,
    pub instance_id: String,
    pub instance_display_name: Option<String>,
    pub instance_accent_color: Option<ProviderAccentColor>,
    pub provider: ProviderLaunchSpec,
    pub native_session_id: Option<String>,
    pub context_usage: Option<ContextUsage>,
}

impl CachedThreadMeta {
    /// Projects hot metadata fields from a persisted `Thread` record.
    pub(in crate::runtime) fn from_thread(thread: &Thread) -> Self {
        Self {
            workspace_id: thread.workspace_id,
            side_chat_parent_thread_id: thread.side_chat_parent_thread_id,
            instance_id: thread.instance_id.clone(),
            instance_display_name: thread.instance_display_name.clone(),
            instance_accent_color: thread.instance_accent_color,
            provider: thread.provider.clone(),
            native_session_id: thread.native_session_id.clone(),
            context_usage: thread.context_usage,
        }
    }
}

/// Tracks a `Starting` turn executing off-lock pre-dispatch (`capture_before`, MCP/trust resolution).
#[derive(Clone, Debug)]
pub(in crate::runtime) struct PreDispatchState {
    pub turn_id: Uuid,
    pub interrupt_requested: bool,
    pub cancel: CancellationToken,
    pub finished: watch::Receiver<bool>,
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

    /// Returns whether this batch has neither queued writes nor committed turn overlays.
    pub(in crate::runtime) fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.committed_turns.is_empty()
    }

    /// Returns whether this batch tracks terminal turn commit overlays that must be cleared on completion.
    pub(in crate::runtime) fn has_committed_turns(&self) -> bool {
        !self.committed_turns.is_empty()
    }

    /// Spawns a tracked background drainer for non-terminal FIFO writes so the connection
    /// forwarding loop never stalls on SQLite I/O while still logging any write errors.
    pub(in crate::runtime) fn detach_with_logging(self, inner: &RuntimeInner) {
        debug_assert!(
            self.committed_turns.is_empty(),
            "detach_with_logging cannot clear committing_turns overlays"
        );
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

    /// Clears staged terminal turn commit overlays synchronously when dropped outside a Tokio runtime.
    pub(in crate::runtime) fn clear_overlays_sync(self, state: &mut State) {
        for (thread_id, turn_id) in self.committed_turns {
            state.clear_committing_turn(thread_id, turn_id);
        }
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
pub(super) struct OwnedTurnFlushBatch {
    pub(super) turn_id: Uuid,
    pub(super) status: TurnStatus,
    pub(super) error: Option<String>,
    pub(super) failure: Option<FailureDetail>,
    pub(super) completed_at: Option<i64>,
    pub(super) items: Vec<(i64, TurnItem)>,
    pub(super) plan: Option<ExecutionPlan>,
}

impl OwnedTurnFlushBatch {
    /// Borrows this owned payload as a storage `TurnFlushBatch`.
    pub(super) fn as_flush_batch(&self) -> TurnFlushBatch<'_> {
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
    pub workspace_trust: SessionMcpPolicy,
    pub repo_root_key: String,
    pub db_pending_handoff: Option<PendingHandoff>,
}

/// Completed turn snapshot and latest execution plan retained briefly while its final SQLite write commits.
#[derive(Clone)]
pub(in crate::runtime) struct CommittingTurnOverlay {
    pub turn: Turn,
    pub plan: Option<ExecutionPlan>,
}

/// Mutable in-memory runtime state guarded by `RuntimeInner::state`.
pub(in crate::runtime) struct State {
    pub weak_inner: Weak<RuntimeInner>,
    pub connections: HashMap<Uuid, Connection>,
    pub live_turns: HashMap<Uuid, LiveTurnState>,
    pub live_turn_timers: HashMap<Uuid, LiveTurnTimers>,
    pub pre_dispatch_turns: HashMap<Uuid, PreDispatchState>,
    pub committing_turns: HashMap<Uuid, Vec<CommittingTurnOverlay>>,
    pub starting_send_turns: HashSet<Uuid>,
    pub reconfiguring_threads: HashSet<Uuid>,
    pub compactions: CompactionRegistry,
    pub followups: FollowupRuntimeRegistry,
    pub pending_handoffs: lru::LruCache<Uuid, PendingHandoff>,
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
pub(in crate::runtime) struct Connection {
    pub generation: Uuid,
    pub commands: mpsc::Sender<ProviderCommand>,
    pub closed: watch::Receiver<()>,
    pub task_abort: Option<AbortHandle>,
    pub turn: Option<ActiveTurn>,
    // Preserves FIFO arrival order so snapshots and live deltas present the same queue head.
    pub requests: Vec<InteractionRequest>,
    pub provider_launch: ResolvedProviderLaunch,
    pub workspace: PathBuf,
    pub repo_root_key: String,
    pub thread_origin: crate::model::ThreadOrigin,
    pub negotiated_capabilities: Option<ProviderCapabilities>,
    pub active_secret_values: Vec<String>,
    pub supports_hot_switch_model: bool,
    pub supports_hot_switch_permission: bool,
    pub applied_permission_mode: PermissionMode,
    pub applied_model_id: Option<String>,
    pub applied_reasoning_effort: Option<String>,
    pub applied_workspace_trust: SessionMcpPolicy,
    pub needs_restart: bool,
    pub last_activity_at: std::time::Instant,
    pub subagent_states: HashMap<String, TrackedSubagentState>,
    pub notices: Vec<ProviderNotice>,
}

impl Connection {
    /// Returns whether any session MCP policy fields affecting connection isolation differ from `next`.
    pub(in crate::runtime) fn workspace_trust_differs(&self, next: &SessionMcpPolicy) -> bool {
        self.applied_workspace_trust.disabled_workspace_mcp_names
            != next.disabled_workspace_mcp_names
            || self.applied_workspace_trust.external_mcp_fingerprint
                != next.external_mcp_fingerprint
    }

    /// Records one deduplicated diagnostic notice, evicting the oldest entry past `MAX_CONNECTION_NOTICES`.
    pub(in crate::runtime) fn record_notice(&mut self, notice: ProviderNotice) {
        if self.notices.contains(&notice) {
            return;
        }
        while self.notices.len() >= super::MAX_CONNECTION_NOTICES {
            self.notices.remove(0);
        }
        self.notices.push(notice);
    }
}

/// Bounded two-slot abort handle tracker for one thread's active streaming batch and checkpoint timers.
#[derive(Default)]
pub(in crate::runtime) struct LiveTurnTimers {
    pub batch: Option<AbortHandle>,
    pub checkpoint: Option<AbortHandle>,
}

impl LiveTurnTimers {
    /// Replaces and aborts any previously armed batch timer handle.
    pub(in crate::runtime) fn set_batch(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.batch.replace(handle) {
            previous.abort();
        }
    }

    /// Replaces and aborts any previously armed checkpoint timer handle.
    pub(in crate::runtime) fn set_checkpoint(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.checkpoint.replace(handle) {
            previous.abort();
        }
    }

    /// Aborts both active timer handles when a turn settles, is deleted, or shuts down.
    pub(in crate::runtime) fn abort_all(&mut self) {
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
pub(in crate::runtime) struct ActiveTurn {
    pub id: Uuid,
    pub status: TurnStatus,
}
