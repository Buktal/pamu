//! Unified off-lock pre-dispatch pipeline shared by immediate turns and promoted post-compaction turns.
//!
//! Enforces two hard invariants:
//! 1. Checkpoint `capture_before` and session external MCP preparation execute strictly outside
//!    `Mutex<State>`.
//! 2. If `interrupt` arrives while `capture_before` is in flight, the turn settles as `Interrupted`
//!    after `capture_before` exits and `abort_before` finishes cleanup.

use std::sync::{Arc, Weak};

use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ResolvedProviderLaunch, SessionMcpPolicy, TurnInput,
    TurnStatus, WorkspaceBinding, compute_external_mcp_fingerprint,
};
use uuid::Uuid;

use crate::{
    extensions::PreparedSessionMcps,
    mcp::{INTERNAL_PAMU_MCP_SERVER_ID, McpInvocationScope, is_pamu_self_mcp_server},
    model::{Thread, ThreadOrigin},
    runtime::{
        hooks::CheckpointLifecycleHook,
        state::{ProviderTurnDispatch, RuntimeInner},
    },
};

/// Pre-resolved provider launch payload supplied to `dispatch_prepared_turn`.
pub(in crate::runtime) struct PreDispatchLaunch {
    pub runtime_launch: Box<ResolvedProviderLaunch>,
    pub provider: Arc<dyn ProviderAdapter>,
}

/// Unified inputs for off-lock pre-dispatch and provider handoff.
pub(in crate::runtime) struct PreparedTurnDispatch {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub record: Thread,
    pub input: TurnInput,
    pub launch: PreDispatchLaunch,
    pub pre_armed_guard: Option<PreDispatchTurnGuard>,
}

/// RAII guard settling a pre-dispatch `Starting` turn (aborting any unfinalized baseline
/// checkpoint) if the async off-lock future is cancelled.
pub(in crate::runtime) struct PreDispatchTurnGuard {
    weak_inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    turn_id: Uuid,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    captured_before: bool,
    armed: bool,
}

impl PreDispatchTurnGuard {
    /// Creates an armed guard for `(thread_id, turn_id)` covering off-lock pre-dispatch work.
    pub(in crate::runtime) fn new(
        weak_inner: Weak<RuntimeInner>,
        thread_id: Uuid,
        turn_id: Uuid,
        checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    ) -> Self {
        if let Some(inner) = weak_inner.upgrade() {
            let _ = inner.resolve_tokio_handle();
        }
        Self {
            weak_inner,
            thread_id,
            turn_id,
            checkpoint_hook,
            captured_before: false,
            armed: true,
        }
    }

    /// Marks that a pre-turn baseline checkpoint was captured and requires `abort_before` on abort.
    pub(in crate::runtime) fn mark_captured_before(&mut self) {
        self.captured_before = true;
    }

    /// Disarms the guard once the turn is explicitly dispatched or settled cleanly.
    pub(in crate::runtime) fn disarm(&mut self) {
        self.armed = false;
    }
}

/// Clears `pre_dispatch_turns`, settles unattached starting turns as interrupted, and advances
/// waiting compaction or post-compaction queues.
fn cleanup_aborted_pre_dispatch_state(
    state: &mut crate::runtime::state::State,
    thread_id: Uuid,
    turn_id: Uuid,
) {
    if state
        .pre_dispatch_turns
        .get(&thread_id)
        .is_some_and(|entry| entry.turn_id == turn_id)
    {
        state.pre_dispatch_turns.remove(&thread_id);
    }
    let still_unattached = state.live_turns.get(&thread_id).is_some_and(|live| {
        live.turn_id() == turn_id
            && matches!(live.status(), TurnStatus::Starting | TurnStatus::Stopping)
    });
    if still_unattached {
        state.finish(
            thread_id,
            turn_id,
            TurnStatus::Interrupted,
            Some("Turn dispatch aborted".into()),
            None,
        );
    }
    state.advance_thread_queues(thread_id, None);
}

impl Drop for PreDispatchTurnGuard {
    /// Runs `abort_before` asynchronously when a Tokio handle is available, falling back to
    /// synchronous cleanup outside Tokio.
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let thread_id = self.thread_id;
        let turn_id = self.turn_id;
        let checkpoint_hook = self.checkpoint_hook.take();
        let captured_before = self.captured_before;
        if captured_before
            && let Some(hook) = checkpoint_hook
            && let Some(handle) = inner.resolve_tokio_handle()
        {
            let inner_for_task = Arc::clone(&inner);
            inner.task_tracker.spawn_on(
                async move {
                    hook.abort_before(thread_id, turn_id).await;
                    let persist = {
                        let mut state = inner_for_task.state.lock().await;
                        cleanup_aborted_pre_dispatch_state(&mut state, thread_id, turn_id);
                        state.take_persist_batch()
                    };
                    let _ = persist.finish(&inner_for_task).await;
                },
                &handle,
            );
            return;
        }
        inner.run_drop_state_cleanup(move |state| {
            cleanup_aborted_pre_dispatch_state(state, thread_id, turn_id);
        });
    }
}

/// Rejects starting or promoting a turn while a checkpoint restore actively mutates `record`'s execution root.
pub(in crate::runtime) fn ensure_no_active_restore(
    inner: &RuntimeInner,
    record: &Thread,
) -> Result<(), crate::RuntimeError> {
    let Some(hook) = inner.checkpoint_hook() else {
        return Ok(());
    };
    let exec_key =
        crate::workspace::normalize_identity_key(&record.execution_root().to_string_lossy());
    if hook.has_active_restore_for_execution_root(&exec_key) {
        return Err(crate::RuntimeError::Checkpoint(
            crate::error::CheckpointError::RestoreBlocked,
        ));
    }
    Ok(())
}

/// Acquires `WorktreeRemovalGate` for local managed-worktree threads before off-lock pre-dispatch
/// or promoted compaction execution so removal can never race under the task.
pub(in crate::runtime) fn enter_local_worktree_guard(
    inner: &RuntimeInner,
    record: &Thread,
    launch: &ResolvedProviderLaunch,
) -> Result<Option<crate::worktrees::RemovalOperationGuard>, crate::RuntimeError> {
    let Some(provider) = inner.providers.get(launch.spec.provider.as_str()) else {
        return Ok(None);
    };
    if provider.workspace_binding(&launch.spec) == pamu_provider_api::WorkspaceBinding::Local
        && let Some(wt_path) = record.worktree_path.as_deref()
    {
        return inner
            .worktree_removal_gate
            .enter_operation(wt_path)
            .map(Some);
    }
    Ok(None)
}

/// Resolves session external MCP servers, enforces internal subagent anti-recursion stripping,
/// and provisions Pamu's internal loopback MCP binding strictly outside `Mutex<State>`.
pub(crate) async fn prepare_session_mcps(
    inner: &RuntimeInner,
    record: &Thread,
    permission_mode: PermissionMode,
) -> (PreparedSessionMcps, SessionMcpPolicy) {
    let requires_strict_mcp_schema = inner
        .providers
        .get(record.provider.provider.as_str())
        .is_some_and(|provider| provider.requires_strict_mcp_tool_schema());
    let mut prepared_mcps = inner
        .extensions
        .prepare_session_mcp_servers(
            record,
            inner.internal_mcp_bridge.get(),
            requires_strict_mcp_schema,
        )
        .await;
    let servers = std::mem::take(&mut prepared_mcps.servers);
    let fingerprint = std::mem::take(&mut prepared_mcps.fingerprint);
    let enabled_user_names = std::mem::take(&mut prepared_mcps.enabled_user_names);
    let mut session_mcp = inner
        .extensions
        .resolve_session_mcp_policy(
            record.workspace_id,
            record.execution_root().to_path_buf(),
            servers,
            fingerprint,
            enabled_user_names,
        )
        .await;
    apply_internal_mcp_session_policy(inner, record, permission_mode, &mut session_mcp).await;
    (prepared_mcps, session_mcp)
}

/// Applies internal anti-recursion (`is_subagent = true` + Pamu self-MCP stripping) or injects
/// Pamu's per-thread internal loopback MCP binding when internal collaboration is enabled.
async fn apply_internal_mcp_session_policy(
    inner: &RuntimeInner,
    record: &Thread,
    permission_mode: PermissionMode,
    session_mcp: &mut SessionMcpPolicy,
) {
    let is_subagent = matches!(
        record.origin,
        ThreadOrigin::McpInternal | ThreadOrigin::McpExternal
    ) || record.mcp_parent_thread_id.is_some();
    session_mcp.is_subagent = is_subagent;
    let bridge = inner.internal_mcp_bridge.get();

    if is_subagent {
        let before = session_mcp.external_mcp_servers.len();
        let mut stripped_workspace_names = Vec::new();
        session_mcp.external_mcp_servers.retain(|server| {
            let is_pamu = is_pamu_self_mcp_server(server)
                || bridge.is_some_and(|b| b.matches_local_mcp_endpoint(server));
            if is_pamu
                && (server.id.starts_with("workspace:")
                    || session_mcp.native_mcp_json_names.contains(&server.name))
            {
                stripped_workspace_names.push(server.name.clone());
            }
            !is_pamu
        });
        for name in stripped_workspace_names {
            if !session_mcp.disabled_workspace_mcp_names.contains(&name) {
                session_mcp.disabled_workspace_mcp_names.push(name);
            }
        }
        if session_mcp.external_mcp_servers.len() != before {
            session_mcp.external_mcp_fingerprint =
                compute_external_mcp_fingerprint(&session_mcp.external_mcp_servers);
        }
        return;
    }

    let Some(bridge) = bridge else {
        return;
    };
    if !bridge.is_internal_bridge_enabled() {
        return;
    }
    if let Some(reused) =
        reuse_active_internal_mcp_server(inner, record.id, permission_mode, bridge.as_ref()).await
    {
        session_mcp
            .external_mcp_servers
            .retain(|s| s.id != INTERNAL_PAMU_MCP_SERVER_ID);
        session_mcp.external_mcp_servers.push(reused);
        session_mcp.external_mcp_fingerprint =
            compute_external_mcp_fingerprint(&session_mcp.external_mcp_servers);
        return;
    }

    let scope = McpInvocationScope::InternalThread {
        thread_id: record.id,
        caller_label: Some(record.instance_id.clone()),
        ceiling: permission_mode,
    };
    match bridge.provision_for_thread(scope).await {
        Ok(Some(server)) => {
            session_mcp
                .external_mcp_servers
                .retain(|s| s.id != INTERNAL_PAMU_MCP_SERVER_ID);
            session_mcp.external_mcp_servers.push(server);
            session_mcp.external_mcp_fingerprint =
                compute_external_mcp_fingerprint(&session_mcp.external_mcp_servers);
        }
        Ok(None) => {}
        Err(err) => {
            log::warn!(
                target: "pamu::mcp",
                "Failed to provision internal loopback MCP binding for thread {}: {}",
                record.id,
                err
            );
        }
    }
}

/// Reuses a warm connection's existing internal Pamu MCP server entry when its per-thread token
/// is still valid and matches `permission_mode`, avoiding needless provider restarts.
async fn reuse_active_internal_mcp_server(
    inner: &RuntimeInner,
    thread_id: Uuid,
    permission_mode: PermissionMode,
    bridge: &dyn crate::mcp::InternalMcpBridge,
) -> Option<pamu_provider_api::ResolvedExternalMcpServer> {
    if !bridge.has_active_token(thread_id, permission_mode) {
        return None;
    }
    let state = inner.state.lock().await;
    state
        .connections
        .get(&thread_id)?
        .applied_workspace_trust
        .external_mcp_servers
        .iter()
        .find(|server| server.id == INTERNAL_PAMU_MCP_SERVER_ID)
        .cloned()
}

/// Runs `abort_before`, then clears `pre_dispatch_turns`, settles the turn if still live,
/// and advances any waiting compaction or post-compaction queue.
async fn abort_and_settle_pre_dispatch(
    inner: &Arc<RuntimeInner>,
    thread_id: Uuid,
    turn_id: Uuid,
    captured_before: bool,
    checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    settle_as: Option<(TurnStatus, Option<String>)>,
) {
    if captured_before && let Some(hook) = checkpoint_hook {
        hook.abort_before(thread_id, turn_id).await;
    }
    let persist = {
        let mut state = inner.state.lock().await;
        if state
            .pre_dispatch_turns
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id)
        {
            state.pre_dispatch_turns.remove(&thread_id);
        }
        if let Some((status, error)) = settle_as {
            let still_live = state
                .live_turns
                .get(&thread_id)
                .is_some_and(|live| live.turn_id() == turn_id && !live.status().is_terminal());
            if still_live {
                state.finish(thread_id, turn_id, status, error, None);
            }
        }
        state.advance_thread_queues(thread_id, None);
        state.take_persist_batch()
    };
    let _ = persist.finish(inner).await;
}

/// Result of inspecting live runtime state after off-lock pre-dispatch completes.
enum PostPreDispatch {
    Abort {
        settle_as: Option<(TurnStatus, Option<String>)>,
    },
    Dispatched(crate::runtime::state::PersistBatch),
}

/// Loads any latest pending cross-provider handoff record off-lock before dispatching a turn.
async fn load_pending_handoff_off_lock(
    inner: &RuntimeInner,
    thread_id: Uuid,
) -> Option<crate::runtime::session_ops::PendingHandoff> {
    inner
        .store
        .read(move |store| store.load_latest_pending_context_handoff(thread_id))
        .await
        .ok()
        .flatten()
        .map(crate::runtime::session_ops::PendingHandoff::from_record)
}

/// Captures the pre-turn baseline checkpoint off-lock when eligible and arms `guard` accordingly.
async fn capture_before_if_eligible(
    checkpoint_hook: Option<&Arc<dyn CheckpointLifecycleHook>>,
    guard: &mut PreDispatchTurnGuard,
    record: &Thread,
    turn_id: Uuid,
    permission_mode: pamu_provider_api::PermissionMode,
    launch: &ResolvedProviderLaunch,
    provider: &Arc<dyn ProviderAdapter>,
) -> bool {
    let should_capture = permission_mode.allows_writes()
        && provider.workspace_binding(&launch.spec) == WorkspaceBinding::Local
        && record.provider.server_url.is_none();
    if should_capture && let Some(hook) = checkpoint_hook {
        hook.capture_before(
            record.id,
            turn_id,
            record.workspace_id,
            record.execution_root().to_path_buf(),
        )
        .await;
        guard.mark_captured_before();
        true
    } else {
        false
    }
}

/// Loads session MCP policy, pending handoff, and canonical repo root key strictly outside `Mutex<State>`.
async fn load_off_lock_dispatch_context(
    inner: &RuntimeInner,
    record: &Thread,
    permission_mode: PermissionMode,
) -> (
    PreparedSessionMcps,
    SessionMcpPolicy,
    Option<crate::runtime::session_ops::PendingHandoff>,
    String,
) {
    let (prepared_mcps, workspace_trust) =
        prepare_session_mcps(inner, record, permission_mode).await;
    let db_pending_handoff = load_pending_handoff_off_lock(inner, record.id).await;
    let repo_root_key = crate::runtime::connection::resolve_repo_root_key_off_lock(
        record.execution_root().to_path_buf(),
    )
    .await;
    (
        prepared_mcps,
        workspace_trust,
        db_pending_handoff,
        repo_root_key,
    )
}

/// Executes the unified off-lock pre-dispatch pipeline (`capture_before`, session MCPs, and
/// pending handoff) and dispatches the turn to its provider connection under a short lock.
///
/// Precondition: the caller has already transitioned `(thread_id, turn_id)` to `TurnStatus::Starting`
/// and registered `State::pre_dispatch_turns[thread_id] = PreDispatchState { turn_id, .. }`.
pub(in crate::runtime) async fn dispatch_prepared_turn(
    inner: Arc<RuntimeInner>,
    request: PreparedTurnDispatch,
) {
    let PreparedTurnDispatch {
        thread_id,
        turn_id,
        record,
        input,
        launch: PreDispatchLaunch {
            runtime_launch,
            provider,
        },
        pre_armed_guard,
    } = request;
    let runtime_launch = *runtime_launch;
    let checkpoint_hook = inner.checkpoint_hook();
    let mut guard = pre_armed_guard.unwrap_or_else(|| {
        PreDispatchTurnGuard::new(
            Arc::downgrade(&inner),
            thread_id,
            turn_id,
            checkpoint_hook.clone(),
        )
    });
    let captured_before = capture_before_if_eligible(
        checkpoint_hook.as_ref(),
        &mut guard,
        &record,
        turn_id,
        input.permission_mode,
        &runtime_launch,
        &provider,
    )
    .await;
    let (prepared_mcps, workspace_trust, db_pending_handoff, repo_root_key) =
        load_off_lock_dispatch_context(&inner, &record, input.permission_mode).await;

    let action = {
        let mut state = inner.state.lock().await;
        let interrupted = state
            .pre_dispatch_turns
            .get(&thread_id)
            .is_some_and(|entry| entry.turn_id == turn_id && entry.interrupt_requested);
        let still_starting = !state.shutting_down
            && !state.deleting_threads.contains(&thread_id)
            && !interrupted
            && state.live_turns.get(&thread_id).is_some_and(|live| {
                live.turn_id() == turn_id && live.status() == TurnStatus::Starting
            });
        guard.disarm();

        if !still_starting {
            PostPreDispatch::Abort {
                settle_as: interrupted.then_some((TurnStatus::Interrupted, None)),
            }
        } else if let Err(err) = ensure_no_active_restore(&inner, &record) {
            PostPreDispatch::Abort {
                settle_as: Some((TurnStatus::Failed, Some(err.to_string()))),
            }
        } else {
            if state
                .pre_dispatch_turns
                .get(&thread_id)
                .is_some_and(|entry| entry.turn_id == turn_id)
            {
                state.pre_dispatch_turns.remove(&thread_id);
            }
            state.dispatch_turn_to_provider(ProviderTurnDispatch {
                thread_id,
                turn_id,
                record,
                runtime_launch,
                provider,
                input,
                workspace_trust,
                repo_root_key,
                db_pending_handoff,
            });
            for notice in prepared_mcps.notices {
                state.receive_provider_notice(thread_id, Some(turn_id), notice);
            }
            PostPreDispatch::Dispatched(state.take_persist_batch())
        }
    };

    match action {
        PostPreDispatch::Abort { settle_as } => {
            abort_and_settle_pre_dispatch(
                &inner,
                thread_id,
                turn_id,
                captured_before,
                checkpoint_hook,
                settle_as,
            )
            .await;
        }
        PostPreDispatch::Dispatched(persist) => {
            let _ = persist.finish(&inner).await;
        }
    }
}
