//! Unified off-lock pre-dispatch pipeline shared by immediate turns, promoted write-lease turns,
//! and promoted post-compaction turns.
//!
//! Enforces two hard invariants:
//! 1. Checkpoint `capture_before`, session external MCP preparation, and workspace trust hashing
//!    execute strictly outside `Mutex<State>`.
//! 2. If `interrupt` arrives while `capture_before` is in flight, the workspace write lease stays
//!    held until `capture_before` exits and `abort_before` finishes cleanup; only then is the turn
//!    settled as `Interrupted` and the next queued writer promoted.

use std::sync::{Arc, Weak};

use pamu_provider_api::{
    ProviderAdapter, ResolvedProviderLaunch, TurnInput, TurnStatus, WorkspaceBinding,
    WorkspaceSessionTrustPolicy,
};
use uuid::Uuid;

use crate::{
    extensions::PreparedSessionMcps,
    model::Thread,
    runtime::{
        hooks::CheckpointLifecycleHook,
        state::{ProviderTurnDispatch, RuntimeInner},
    },
};

/// Pre-resolved or deferred provider launch payload supplied to `dispatch_prepared_turn`.
pub(in crate::runtime) enum PreDispatchLaunch {
    Resolved {
        runtime_launch: Box<ResolvedProviderLaunch>,
        provider: Arc<dyn ProviderAdapter>,
    },
    ResolveDeferred,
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
/// checkpoint BEFORE releasing its write lease) if the async off-lock future is cancelled.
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

/// Clears `pre_dispatch_turns`, settles unattached starting turns as interrupted, releases any
/// held write lease, and advances waiting compaction or post-compaction queues.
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
    } else if state.write_leases.holds_lease(thread_id) {
        state.release_write_lease_and_promote(thread_id, Some(turn_id));
    }
    state.advance_compaction_or_post_queue(thread_id);
}

impl Drop for PreDispatchTurnGuard {
    /// Runs `abort_before` asynchronously BEFORE releasing any held write lease when a Tokio
    /// handle is available, falling back to synchronous cleanup outside Tokio.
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

/// Resolves the provider launch and adapter off-lock when deferred from a queue promotion.
fn resolve_launch_and_provider(
    inner: &RuntimeInner,
    record: &Thread,
    launch: PreDispatchLaunch,
) -> Result<(ResolvedProviderLaunch, Arc<dyn ProviderAdapter>), String> {
    match launch {
        PreDispatchLaunch::Resolved {
            runtime_launch,
            provider,
        } => Ok((*runtime_launch, provider)),
        PreDispatchLaunch::ResolveDeferred => {
            let runtime_launch = inner
                .instance_resolver
                .resolve_for_turn(record)
                .map_err(|error| error.to_string())?;
            let provider = inner
                .providers
                .get(runtime_launch.spec.provider.as_str())
                .cloned()
                .ok_or_else(|| "Provider 未接入".to_string())?;
            Ok((runtime_launch, provider))
        }
    }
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

/// Resolves session external MCP servers and workspace trust policy strictly outside `Mutex<State>`.
async fn prepare_mcps_and_trust(
    inner: &RuntimeInner,
    record: &Thread,
    launch_ok: bool,
) -> (PreparedSessionMcps, WorkspaceSessionTrustPolicy) {
    if !launch_ok {
        return (
            PreparedSessionMcps::default(),
            WorkspaceSessionTrustPolicy::default(),
        );
    }
    let mut prepared_mcps = inner.extensions.prepare_session_mcp_servers(record).await;
    let servers = std::mem::take(&mut prepared_mcps.servers);
    let fingerprint = std::mem::take(&mut prepared_mcps.fingerprint);
    let workspace_trust = inner
        .extensions
        .resolve_workspace_trust_policy_with_mcps(
            record.workspace_id,
            record.execution_root().to_path_buf(),
            servers,
            fingerprint,
        )
        .await;
    (prepared_mcps, workspace_trust)
}

/// Runs `abort_before` while retaining the write lease, then clears `pre_dispatch_turns`, settles
/// the turn if not yet settled, and releases the write lease to promote the next queued writer.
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
            } else if state.write_leases.holds_lease(thread_id) {
                state.release_write_lease_and_promote(thread_id, Some(turn_id));
            }
        } else if state.write_leases.holds_lease(thread_id) {
            state.release_write_lease_and_promote(thread_id, Some(turn_id));
        }
        state.advance_compaction_or_post_queue(thread_id);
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
    enabled: bool,
) -> Option<crate::runtime::session_ops::PendingHandoff> {
    if !enabled {
        return None;
    }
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
    resolved: &Result<(ResolvedProviderLaunch, Arc<dyn ProviderAdapter>), String>,
) -> bool {
    let should_capture = resolved.as_ref().ok().is_some_and(|(launch, provider)| {
        permission_mode.requires_write_lease()
            && provider.workspace_binding(&launch.spec) == WorkspaceBinding::Local
            && record.provider.server_url.is_none()
    });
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

/// Executes the unified off-lock pre-dispatch pipeline (`capture_before`, session MCPs, workspace
/// trust digest) and dispatches the turn to its provider connection under a short lock acquisition.
///
/// Precondition: the caller has already transitioned `(thread_id, turn_id)` to `TurnStatus::Starting`
/// and registered `State::pre_dispatch_turns[thread_id] = PreDispatchState { turn_id, .. }`.
type ResolvedProviderPair = (ResolvedProviderLaunch, Arc<dyn ProviderAdapter>);

/// Outcome of resolving a turn's provider launch paired with an optional local worktree guard.
struct GuardedLaunchResolution {
    removal_guard: Option<crate::worktrees::RemovalOperationGuard>,
    resolved: Result<ResolvedProviderPair, String>,
}

/// Resolves provider launch and acquires `WorktreeRemovalGate` when launch resolution was deferred.
fn resolve_launch_with_worktree_guard(
    inner: &RuntimeInner,
    record: &Thread,
    launch: PreDispatchLaunch,
) -> GuardedLaunchResolution {
    let launch_was_deferred = matches!(launch, PreDispatchLaunch::ResolveDeferred);
    let resolved = resolve_launch_and_provider(inner, record, launch);
    if !launch_was_deferred {
        return GuardedLaunchResolution {
            removal_guard: None,
            resolved,
        };
    }
    match resolved {
        Ok((runtime_launch, provider)) => {
            match enter_local_worktree_guard(inner, record, &runtime_launch) {
                Ok(guard) => GuardedLaunchResolution {
                    removal_guard: guard,
                    resolved: Ok((runtime_launch, provider)),
                },
                Err(err) => GuardedLaunchResolution {
                    removal_guard: None,
                    resolved: Err(err.to_string()),
                },
            }
        }
        Err(err) => GuardedLaunchResolution {
            removal_guard: None,
            resolved: Err(err),
        },
    }
}

pub(in crate::runtime) async fn dispatch_prepared_turn(
    inner: Arc<RuntimeInner>,
    request: PreparedTurnDispatch,
) {
    let PreparedTurnDispatch {
        thread_id,
        turn_id,
        record,
        input,
        launch,
        pre_armed_guard,
    } = request;
    let checkpoint_hook = inner.checkpoint_hook();
    let mut guard = pre_armed_guard.unwrap_or_else(|| {
        PreDispatchTurnGuard::new(
            Arc::downgrade(&inner),
            thread_id,
            turn_id,
            checkpoint_hook.clone(),
        )
    });

    let GuardedLaunchResolution {
        removal_guard: _removal_guard,
        resolved,
    } = resolve_launch_with_worktree_guard(&inner, &record, launch);
    let captured_before = capture_before_if_eligible(
        checkpoint_hook.as_ref(),
        &mut guard,
        &record,
        turn_id,
        input.permission_mode,
        &resolved,
    )
    .await;
    let (prepared_mcps, workspace_trust) =
        prepare_mcps_and_trust(&inner, &record, resolved.is_ok()).await;
    let db_pending_handoff =
        load_pending_handoff_off_lock(&inner, thread_id, resolved.is_ok()).await;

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
        } else if let Err(error_message) = resolved {
            PostPreDispatch::Abort {
                settle_as: Some((TurnStatus::Failed, Some(error_message))),
            }
        } else if let Ok((runtime_launch, provider)) = resolved {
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
                db_pending_handoff,
            });
            for notice in prepared_mcps.notices {
                state.receive_provider_notice(thread_id, Some(turn_id), notice);
            }
            PostPreDispatch::Dispatched(state.take_persist_batch())
        } else {
            unreachable!()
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
