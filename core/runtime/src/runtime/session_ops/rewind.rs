//! Runtime orchestration for unified non-destructive thread rewind:
//! pre-flight validation, turn-1 clean child creation vs turn-(N-1) native session forking,
//! safe-ordered checkpoint restore (preventing orphan threads and unintended root mutations),
//! and target-turn attachment cloning into staged storage for child composer pre-fill.

use std::path::PathBuf;

use pamu_provider_api::{
    ForkNativeSessionResult, ResolvedProviderInstance, TurnAttachmentMeta, TurnStatus,
    WorkspaceBinding,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::StagedAttachment,
    checkpoints::{RestoreCheckpointRequest, RestoreCheckpointResult, StagedCurrentRootRestore},
    error::{RuntimeCoreError, SessionOpsError},
    model::Thread,
    runtime::{AgentRuntime, RuntimeServices},
    session_ops::{
        ForkThreadRequest, ForkThreadTarget, RewindThreadMode, RewindThreadRequest,
        RewindThreadResult, TurnKind,
    },
    storage::normalize_and_validate_title,
    support::now_epoch_millis,
    worktrees::{CreateManagedWorktreeRequest, WorktreeBootstrapSummary},
};

use super::fork::{ForkWorktreeDestination, PreparedForkPlan, validate_fork_capabilities};

/// Pre-flight validated payload for a turn-1 clean child thread rewind.
struct CleanFirstTurnPlan {
    source_thread: Thread,
    target_instance: ResolvedProviderInstance,
    requested_title: Option<String>,
}

/// Pre-flight validated rewind plan covering either a turn-(N-1) native fork or a turn-1 clean child thread.
enum PreparedRewindKind {
    /// Rewind to turn N > 1 by forking the native session at preceding standard turn N-1.
    ForkPreviousTurn(Box<PreparedForkPlan>),
    /// Rewind to turn 1 by creating a fresh zero-turn child thread with `native_session_id = None`.
    CleanFirstTurn(Box<CleanFirstTurnPlan>),
}

/// Complete validated pre-flight plan produced before creating worktrees, forking, or restoring files.
struct PreparedRewindPlan {
    source_thread_id: Uuid,
    source_workspace_id: Option<Uuid>,
    source_workspace_path: PathBuf,
    target_turn_id: Uuid,
    target_attachments: Vec<TurnAttachmentMeta>,
    kind: PreparedRewindKind,
}

/// Allocated managed worktree destination plus cleanup metadata for rollback on failure.
struct CreatedRewindWorktree {
    workspace_path: PathBuf,
    destination: ForkWorktreeDestination,
    bootstrap: WorktreeBootstrapSummary,
}

/// Constructs a clean zero-turn child `Thread` for turn-1 conversation rewinds.
fn build_empty_rewound_child(
    source_thread: &Thread,
    target_instance: &ResolvedProviderInstance,
    requested_title: Option<String>,
    worktree_dest: Option<&ForkWorktreeDestination>,
    now_ms: i64,
) -> Thread {
    super::fork::build_child_thread_record(super::fork::ChildThreadSpec {
        source_thread,
        target_instance,
        requested_title,
        adapter_title: None,
        worktree_dest,
        native_session_id: None,
        source_turn_id: None,
        source_turn_ordinal: None,
        now_ms,
    })
}

/// Builds the optional `RestoreCheckpointRequest` when `ConversationAndFiles` carries selected paths.
fn build_checkpoint_restore_request(
    request: &RewindThreadRequest,
) -> Option<RestoreCheckpointRequest> {
    if request.mode != RewindThreadMode::ConversationAndFiles {
        return None;
    }
    let opts = request.checkpoint.as_ref()?;
    if opts.selected_paths.is_empty() {
        return None;
    }
    Some(RestoreCheckpointRequest {
        thread_id: request.source_thread_id,
        turn_id: opts.checkpoint_turn_id,
        scope: opts.scope,
        selected_paths: opts.selected_paths.clone(),
        allow_overwrite_conflicts: opts.allow_overwrite_conflicts,
    })
}

/// Resolves the start ref string from an optional `WorktreeStartHead`.
fn resolve_worktree_start_ref(request: &RewindThreadRequest) -> Option<String> {
    request.worktree_start_head.as_ref().and_then(|head| {
        head.branch
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                let oid = head.oid.trim();
                (!oid.is_empty()).then_some(oid)
            })
            .map(str::to_string)
    })
}

impl AgentRuntime {
    /// Pre-flight validates a rewind request, distinguishing turn-1 clean child creation from
    /// turn-(N-1) native session forking without mutating disk, worktrees, or SQLite.
    async fn prepare_rewind_plan(
        &self,
        request: &RewindThreadRequest,
    ) -> Result<PreparedRewindPlan, RuntimeError> {
        let source_thread_id = request.source_thread_id;
        self.flush_committing_turns(source_thread_id).await?;
        let full = self
            .inner
            .store
            .read(move |store| store.load_full_thread_for_export(source_thread_id))
            .await?;
        let (source_thread, all_turns) = (full.thread, full.turns);

        let target_idx = all_turns
            .iter()
            .position(|turn| turn.id == request.target_turn_id)
            .ok_or(RuntimeError::Core(RuntimeCoreError::TurnNotFound))?;
        let target_turn = &all_turns[target_idx];
        if target_turn.kind == TurnKind::Compaction
            || !matches!(
                target_turn.status,
                TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted
            )
        {
            return Err(RuntimeError::SessionOps(
                SessionOpsError::ForkActiveTurnBlocked,
            ));
        }
        let target_attachments = target_turn.attachments.clone();
        let prev_standard_turn_id = all_turns[..target_idx]
            .iter()
            .rev()
            .find(|turn| turn.kind != TurnKind::Compaction)
            .map(|turn| turn.id);

        if let Some(prev_turn_id) = prev_standard_turn_id {
            let fork_req = ForkThreadRequest {
                source_thread_id,
                up_to_turn_id: Some(prev_turn_id),
                target: request.target,
                worktree_start_head: request.worktree_start_head.clone(),
                worktree_branch_name: request.worktree_branch_name.clone(),
                title: request.title.clone(),
            };
            let fork_plan = self.prepare_fork_plan(&fork_req).await?;
            return Ok(PreparedRewindPlan {
                source_thread_id,
                source_workspace_id: fork_plan.source_thread.workspace_id,
                source_workspace_path: fork_plan.source_thread.workspace.clone(),
                target_turn_id: request.target_turn_id,
                target_attachments,
                kind: PreparedRewindKind::ForkPreviousTurn(Box::new(fork_plan)),
            });
        }

        self.prepare_first_turn_rewind_plan(
            request,
            source_thread,
            target_turn.instance_id.as_deref(),
            target_attachments,
        )
        .await
    }

    /// Validates turn-1 rewind preconditions (mutability, idle/no-compaction, instance, capabilities).
    async fn prepare_first_turn_rewind_plan(
        &self,
        request: &RewindThreadRequest,
        source_thread: Thread,
        target_turn_instance_id: Option<&str>,
        target_attachments: Vec<TurnAttachmentMeta>,
    ) -> Result<PreparedRewindPlan, RuntimeError> {
        let requested_title = request
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_and_validate_title)
            .transpose()?;

        let negotiated_caps = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(request.source_thread_id)?;
            let work = state.thread_work_status(request.source_thread_id);
            if work.has_compaction_work() || work.pending_interaction {
                return Err(RuntimeError::SessionOps(
                    SessionOpsError::ForkActiveTurnBlocked,
                ));
            }
            state
                .connections
                .get(&request.source_thread_id)
                .and_then(|conn| conn.negotiated_capabilities)
        };

        let target_instance_id = target_turn_instance_id
            .unwrap_or(&source_thread.instance_id)
            .to_string();
        let target_instance = self
            .inner
            .instance_resolver
            .resolve_for_fork(&target_instance_id, &source_thread)?;
        let target_adapter = self.provider(&target_instance.runtime_launch.spec.provider)?;
        if request.target == ForkThreadTarget::NewWorktree
            && target_adapter.workspace_binding(&target_instance.runtime_launch.spec)
                == WorkspaceBinding::Remote
        {
            return Err(RuntimeError::Core(RuntimeCoreError::InvalidExecutionRoot));
        }
        let effective_negotiated = (target_instance_id == source_thread.instance_id)
            .then_some(negotiated_caps)
            .flatten()
            .or_else(|| self.cached_probe_capabilities(&target_instance.runtime_launch));
        validate_fork_capabilities(target_adapter.as_ref(), effective_negotiated, true)?;

        Ok(PreparedRewindPlan {
            source_thread_id: source_thread.id,
            source_workspace_id: source_thread.workspace_id,
            source_workspace_path: source_thread.workspace.clone(),
            target_turn_id: request.target_turn_id,
            target_attachments,
            kind: PreparedRewindKind::CleanFirstTurn(Box::new(CleanFirstTurnPlan {
                source_thread,
                target_instance,
                requested_title,
            })),
        })
    }

    /// Persists a clean zero-turn child thread for turn-1 rewind, seeding runtime caches.
    async fn persist_empty_rewound_child_thread(
        &self,
        source_thread: &Thread,
        target_instance: &ResolvedProviderInstance,
        requested_title: Option<String>,
        worktree_dest: Option<&ForkWorktreeDestination>,
    ) -> Result<Thread, RuntimeError> {
        let now_ms = now_epoch_millis();
        let child = build_empty_rewound_child(
            source_thread,
            target_instance,
            requested_title,
            worktree_dest,
            now_ms,
        );
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(source_thread.id)?;
        }
        let mut persisted = self
            .inner
            .store
            .write(move |store| store.persist_empty_rewound_thread(&child, now_ms))
            .await?;
        {
            let mut state = self.inner.state.lock().await;
            state.seed_thread_seq(persisted.id, 0);
            state.cache_thread_meta(&persisted);
        }
        self.annotate_thread_instance_status(&mut persisted).await;
        Ok(persisted)
    }

    /// Removes a newly persisted rewind child thread when committing a staged checkpoint restore fails.
    async fn rollback_persisted_rewind_child(&self, child_thread_id: Uuid) {
        if let Err(err) = self
            .inner
            .store
            .write(move |store| store.delete_thread(child_thread_id))
            .await
        {
            log::warn!(
                target: "pamu::runtime",
                "failed to delete rewind child thread {child_thread_id} during rollback: {err}"
            );
            return;
        }
        {
            let mut state = self.inner.state.lock().await;
            state.thread_seqs.remove(&child_thread_id);
            state.thread_meta.pop(&child_thread_id);
        }
        let attachments = self.inner.attachments.clone();
        let _ = tokio::task::spawn_blocking(move || {
            attachments.delete_thread_dir(child_thread_id);
        })
        .await;
    }

    /// Clones target turn N's historical attachments into fresh staged files for child composer pre-fill.
    async fn stage_target_turn_attachments(
        &self,
        source_thread_id: Uuid,
        attachments: Vec<TurnAttachmentMeta>,
    ) -> (Vec<StagedAttachment>, u32) {
        if attachments.is_empty() {
            return (Vec::new(), 0);
        }
        let mgr = self.inner.attachments.clone();
        tokio::task::spawn_blocking(move || {
            mgr.stage_claimed_attachments(source_thread_id, &attachments)
        })
        .await
        .unwrap_or_else(|err| {
            log::warn!(
                target: "pamu::runtime",
                "attachment staging task panicked during rewind of thread {source_thread_id}: {err}"
            );
            (Vec::new(), 0)
        })
    }
}

/// Cancellation-safe RAII guard rolling back a newly created rewind worktree if the future drops
/// before persistence commits.
struct RewindWorktreeGuard {
    worktrees: crate::worktrees::ManagedWorktreeService,
    handle: tokio::runtime::Handle,
    created: Option<CreatedRewindWorktree>,
}

impl RewindWorktreeGuard {
    fn new(
        worktrees: crate::worktrees::ManagedWorktreeService,
        created: Option<CreatedRewindWorktree>,
    ) -> Self {
        Self {
            worktrees,
            handle: tokio::runtime::Handle::current(),
            created,
        }
    }

    fn disarm(&mut self) -> Option<CreatedRewindWorktree> {
        self.created.take()
    }

    async fn rollback_now(&mut self) {
        if let Some(wt) = self.created.take() {
            let wt_path = wt.destination.worktree_toplevel.to_string_lossy();
            self.worktrees
                .rollback_new_worktree(
                    &wt.workspace_path,
                    &wt_path,
                    wt.destination.branch.as_deref(),
                )
                .await;
        }
    }
}

impl Drop for RewindWorktreeGuard {
    fn drop(&mut self) {
        if let Some(wt) = self.created.take() {
            let worktrees = self.worktrees.clone();
            self.handle.spawn(async move {
                let wt_path = wt.destination.worktree_toplevel.to_string_lossy();
                worktrees
                    .rollback_new_worktree(
                        &wt.workspace_path,
                        &wt_path,
                        wt.destination.branch.as_deref(),
                    )
                    .await;
            });
        }
    }
}

/// Coordinates a unified non-destructive thread rewind across `AgentRuntime`,
/// `ManagedWorktreeService`, and `CheckpointService` without leaving orphan child threads or
/// mutating the current root on native fork failure.
pub async fn rewind_thread_with_services(
    runtime: &AgentRuntime,
    worktrees: &crate::worktrees::ManagedWorktreeService,
    checkpoints: &crate::checkpoints::CheckpointService,
    request: RewindThreadRequest,
) -> Result<RewindThreadResult, RuntimeError> {
    let plan = runtime.prepare_rewind_plan(&request).await?;
    let checkpoint_req = build_checkpoint_restore_request(&request);
    let for_new_worktree = request.target == ForkThreadTarget::NewWorktree;
    if let Some(ref cp_req) = checkpoint_req {
        checkpoints
            .validate_restore_preflight(cp_req, for_new_worktree)
            .await?;
    }

    let created_wt = if for_new_worktree {
        Some(create_rewind_worktree(runtime, worktrees, &plan, &request).await?)
    } else {
        None
    };
    let wt_guard = RewindWorktreeGuard::new(worktrees.clone(), created_wt);

    execute_rewind_steps(runtime, checkpoints, plan, checkpoint_req, wt_guard).await
}

/// Allocates a managed Git worktree for `ForkThreadTarget::NewWorktree` rewinds.
async fn create_rewind_worktree(
    runtime: &AgentRuntime,
    worktrees: &crate::worktrees::ManagedWorktreeService,
    plan: &PreparedRewindPlan,
    request: &RewindThreadRequest,
) -> Result<CreatedRewindWorktree, RuntimeError> {
    let (workspace_id, workspace_path) = match plan.source_workspace_id {
        Some(id) => (id, runtime.workspace_path(id).await?),
        None => {
            let registered = runtime
                .register_workspace(plan.source_workspace_path.clone())
                .await?;
            (registered.id, registered.path)
        }
    };
    let created = worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id,
            operation_id: None,
            start_ref: resolve_worktree_start_ref(request),
            branch_name: request.worktree_branch_name.clone(),
        })
        .await?;
    Ok(CreatedRewindWorktree {
        workspace_path,
        destination: ForkWorktreeDestination {
            worktree_toplevel: PathBuf::from(&created.worktree.path),
            execution_path: PathBuf::from(&created.worktree.execution_path),
            branch: created.worktree.branch,
        },
        bootstrap: created.bootstrap,
    })
}

/// Inputs owned by the non-cancellable rewind persistence transaction task.
struct RewindPersistenceTx {
    runtime: AgentRuntime,
    checkpoints: crate::checkpoints::CheckpointService,
    plan_kind: PreparedRewindKind,
    native_fork_result: Option<ForkNativeSessionResult>,
    worktree_dest: Option<ForkWorktreeDestination>,
    staged_current_root: Option<StagedCurrentRootRestore>,
    worktree_restore_result: Option<RestoreCheckpointResult>,
    wt_guard: RewindWorktreeGuard,
}

/// Persists the rewound child thread, commits (or rolls back) any staged current-root restore,
/// and owns `wt_guard` through commit so caller cancellation cannot delete a committed worktree.
async fn run_rewind_persistence_tx(
    tx: RewindPersistenceTx,
) -> Result<
    (
        Thread,
        Option<Uuid>,
        Option<u32>,
        Option<RestoreCheckpointResult>,
        Option<crate::worktrees::WorktreeBootstrapSummary>,
    ),
    RuntimeError,
> {
    let RewindPersistenceTx {
        runtime,
        checkpoints,
        plan_kind,
        native_fork_result,
        worktree_dest,
        staged_current_root,
        worktree_restore_result,
        mut wt_guard,
    } = tx;
    let persist_outcome = match (plan_kind, native_fork_result) {
        (PreparedRewindKind::ForkPreviousTurn(fork_plan), Some(native_res)) => runtime
            .persist_forked_plan_result(*fork_plan, worktree_dest, native_res)
            .await
            .map(|forked| {
                (
                    forked.thread,
                    forked.source_turn_id,
                    forked.source_turn_ordinal,
                )
            }),
        (PreparedRewindKind::CleanFirstTurn(clean), _) => runtime
            .persist_empty_rewound_child_thread(
                &clean.source_thread,
                &clean.target_instance,
                clean.requested_title,
                worktree_dest.as_ref(),
            )
            .await
            .map(|thread| (thread, None, None)),
        _ => unreachable!("ForkPreviousTurn always produces a native fork result"),
    };

    let (thread, source_turn_id, source_turn_ordinal) = match persist_outcome {
        Ok(tuple) => tuple,
        Err(err) => {
            let final_err = match staged_current_root {
                Some(staged) => checkpoints.rollback_staged_restore(staged, err).await,
                None => err,
            };
            wt_guard.rollback_now().await;
            return Err(final_err);
        }
    };

    let restore_result = match staged_current_root {
        Some(staged) => match checkpoints.commit_staged_restore(staged).await {
            Ok(result) => Some(result),
            Err(err) => {
                runtime.rollback_persisted_rewind_child(thread.id).await;
                wt_guard.rollback_now().await;
                return Err(err);
            }
        },
        None => worktree_restore_result,
    };
    // Disarm immediately inside the spawned critical section once SQLite persistence commits.
    let worktree_bootstrap = wt_guard.disarm().map(|wt| wt.bootstrap);
    Ok((
        thread,
        source_turn_id,
        source_turn_ordinal,
        restore_result,
        worktree_bootstrap,
    ))
}

/// Runs native fork (if N > 1) -> disk checkpoint restore (if requested) -> SQLite child persistence
/// -> target-turn attachment staging so failures never leave orphan threads or unintended root edits.
async fn execute_rewind_steps(
    runtime: &AgentRuntime,
    checkpoints: &crate::checkpoints::CheckpointService,
    plan: PreparedRewindPlan,
    checkpoint_req: Option<RestoreCheckpointRequest>,
    mut wt_guard: RewindWorktreeGuard,
) -> Result<RewindThreadResult, RuntimeError> {
    let worktree_dest = wt_guard.created.as_ref().map(|wt| wt.destination.clone());
    let created_worktree = worktree_dest.is_some();
    let source_thread_id = plan.source_thread_id;
    let target_turn_id = plan.target_turn_id;
    let target_attachments = plan.target_attachments;

    let native_fork_result = match &plan.kind {
        PreparedRewindKind::ForkPreviousTurn(fork_plan) => match runtime
            .run_native_fork_step(fork_plan, worktree_dest.as_ref())
            .await
        {
            Ok(result) => Some(result),
            Err(err) => {
                wt_guard.rollback_now().await;
                return Err(err);
            }
        },
        PreparedRewindKind::CleanFirstTurn(_) => None,
    };

    let mut staged_current_root = None;
    let worktree_restore_result = match checkpoint_req {
        Some(cp_req) => match worktree_dest.as_ref() {
            Some(dest) => match checkpoints
                .restore_checkpoint_into_worktree(
                    &cp_req,
                    &dest.worktree_toplevel,
                    &dest.execution_path,
                )
                .await
            {
                Ok(result) => Some(result),
                Err(err) => {
                    wt_guard.rollback_now().await;
                    return Err(err);
                }
            },
            None => match checkpoints.begin_staged_restore(&cp_req).await {
                Ok(staged) => {
                    staged_current_root = Some(staged);
                    None
                }
                Err(err) => {
                    wt_guard.rollback_now().await;
                    return Err(err);
                }
            },
        },
        None => None,
    };

    let (thread, source_turn_id, source_turn_ordinal, restore_result, worktree_bootstrap) =
        tokio::spawn(run_rewind_persistence_tx(RewindPersistenceTx {
            runtime: runtime.clone(),
            checkpoints: checkpoints.clone(),
            plan_kind: plan.kind,
            native_fork_result,
            worktree_dest,
            staged_current_root,
            worktree_restore_result,
            wt_guard,
        }))
        .await
        .map_err(|err| {
            RuntimeError::from(std::io::Error::other(format!(
                "rewind transaction aborted: {err}"
            )))
        })??;

    let (staged_attachments, skipped_attachment_count) = runtime
        .stage_target_turn_attachments(source_thread_id, target_attachments)
        .await;

    Ok(RewindThreadResult {
        thread,
        source_thread_id,
        target_turn_id,
        source_turn_id,
        source_turn_ordinal,
        created_worktree,
        worktree_bootstrap,
        restore_result,
        staged_attachments,
        skipped_attachment_count,
    })
}

impl RuntimeServices {
    /// Executes a unified non-destructive rewind creating a child thread before `target_turn_id`
    /// and optionally restoring workspace files in a safe order that prevents orphan threads and
    /// avoids mutating the current root on native fork failure.
    pub async fn rewind_thread(
        &self,
        request: RewindThreadRequest,
    ) -> Result<RewindThreadResult, RuntimeError> {
        rewind_thread_with_services(&self.runtime, &self.worktrees, &self.checkpoints, request)
            .await
    }
}
