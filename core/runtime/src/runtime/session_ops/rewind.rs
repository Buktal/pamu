//! Runtime orchestration for unified non-destructive thread rewind:
//! pre-flight validation, turn-1 clean child creation vs turn-(N-1) native session forking,
//! safe-ordered checkpoint restore (preventing orphan threads and unintended root mutations),
//! and target-turn attachment cloning into staged storage for child composer pre-fill.

use std::path::PathBuf;

use pamu_provider_api::{ResolvedProviderInstance, TurnAttachmentMeta};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::StagedAttachment,
    checkpoints::RestoreCheckpointRequest,
    model::Thread,
    runtime::{AgentRuntime, RuntimeServices},
    session_ops::{
        ForkThreadRequest, ForkThreadTarget, RewindThreadMode, RewindThreadRequest,
        RewindThreadResult, TurnKind,
    },
    support::now_epoch_millis,
};

use super::fork::{
    ForkWorktreeDestination, PreparedForkPlan, build_child_thread, check_fork_turn_state,
    find_terminal_standard_turn, normalize_optional_title,
};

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

        let (target_idx, target_turn) =
            find_terminal_standard_turn(&all_turns, request.target_turn_id)?;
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
        let requested_title = normalize_optional_title(request.title.as_deref())?;
        let (negotiated_caps, _) =
            check_fork_turn_state(self, request.source_thread_id, false).await?;

        let target_instance_id = target_turn_instance_id
            .unwrap_or(&source_thread.instance_id)
            .to_string();
        let (target_instance, target_adapter) =
            self.resolve_fork_target_instance(&source_thread, &target_instance_id, request.target)?;
        self.validate_effective_fork_capabilities(
            &source_thread.instance_id,
            &target_instance_id,
            &target_instance,
            target_adapter.as_ref(),
            negotiated_caps,
            true,
        )?;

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
        let child = build_child_thread(
            source_thread,
            target_instance,
            requested_title,
            worktree_dest,
            None,
            None,
            None,
            None,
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
        .unwrap_or_else(|_| (Vec::new(), 0))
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
    if let Some(ref cp_req) = checkpoint_req {
        checkpoints.validate_restore_preflight(cp_req).await?;
    }

    match request.target {
        ForkThreadTarget::CurrentRoot => {
            execute_rewind_steps(runtime, checkpoints, plan, checkpoint_req, None).await
        }
        ForkThreadTarget::NewWorktree => {
            let source_workspace_id = plan.source_workspace_id;
            let source_workspace_path = plan.source_workspace_path.clone();
            let (mut result, bootstrap) = worktrees
                .run_in_new_worktree(
                    source_workspace_id,
                    source_workspace_path,
                    request.worktree_start_head.as_ref(),
                    request.worktree_branch_name.clone(),
                    |destination| {
                        execute_rewind_steps(
                            runtime,
                            checkpoints,
                            plan,
                            checkpoint_req,
                            Some(destination),
                        )
                    },
                )
                .await?;
            result.worktree_bootstrap = Some(bootstrap);
            Ok(result)
        }
    }
}

/// Runs native fork (if N > 1) -> disk checkpoint restore (if requested) -> SQLite child persistence
/// -> target-turn attachment staging so failures never leave orphan threads or unintended root edits.
async fn execute_rewind_steps(
    runtime: &AgentRuntime,
    checkpoints: &crate::checkpoints::CheckpointService,
    plan: PreparedRewindPlan,
    checkpoint_req: Option<RestoreCheckpointRequest>,
    worktree_dest: Option<ForkWorktreeDestination>,
) -> Result<RewindThreadResult, RuntimeError> {
    let created_worktree = worktree_dest.is_some();
    let source_thread_id = plan.source_thread_id;
    let target_turn_id = plan.target_turn_id;
    let target_attachments = plan.target_attachments;

    let native_fork_result = match &plan.kind {
        PreparedRewindKind::ForkPreviousTurn(fork_plan) => Some(
            runtime
                .run_native_fork_step(fork_plan, worktree_dest.as_ref())
                .await?,
        ),
        PreparedRewindKind::CleanFirstTurn(_) => None,
    };

    let restore_result = match checkpoint_req {
        Some(cp_req) => match worktree_dest.as_ref() {
            Some(dest) => Some(
                checkpoints
                    .restore_checkpoint_into_worktree(&cp_req, &dest.execution_path)
                    .await?,
            ),
            None => Some(checkpoints.restore_checkpoint(cp_req).await?),
        },
        None => None,
    };

    let (thread, source_turn_id, source_turn_ordinal) = match (plan.kind, native_fork_result) {
        (PreparedRewindKind::ForkPreviousTurn(fork_plan), Some(native_res)) => {
            let forked = runtime
                .persist_forked_plan_result(*fork_plan, worktree_dest, native_res)
                .await?;
            (
                forked.thread,
                forked.source_turn_id,
                forked.source_turn_ordinal,
            )
        }
        (PreparedRewindKind::CleanFirstTurn(clean), _) => {
            let thread = runtime
                .persist_empty_rewound_child_thread(
                    &clean.source_thread,
                    &clean.target_instance,
                    clean.requested_title,
                    worktree_dest.as_ref(),
                )
                .await?;
            (thread, None, None)
        }
        _ => unreachable!("ForkPreviousTurn always produces a native fork result"),
    };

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
        worktree_bootstrap: None,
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
