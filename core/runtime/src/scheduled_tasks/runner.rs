//! End-to-end execution runner for a single claimed scheduled task run:
//! availability checks, optional managed worktree creation/reclamation, supervised `gate_command`,
//! three-mode thread dispatch (`fresh_session` / `new_thread` / `continue_thread`), and terminal waiting.

use std::sync::Arc;

use pamu_provider_api::{ProviderLaunchSpec, TurnInput, TurnStatus};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    AgentRuntime, ManagedWorktreeService, RuntimeError, WorkspaceFilesService,
    host_contracts::ScheduledTasksChangedEvent,
    model::{CreateThread, Thread, ThreadChange, ThreadOrigin},
    runtime::ThreadProvenance,
    scheduled_tasks::{
        ScheduledTask, ScheduledTaskDestinationMode, ScheduledTaskLifecycleStatus,
        ScheduledTaskPolicy, ScheduledTaskRunStatus, ScheduledTaskRunTrigger,
        ScheduledTaskSkipReason, TaskSchedule,
        execution_target::{
            RunExecutionTarget, filter_valid_references, maybe_reclaim_ephemeral_worktree,
            resolve_run_execution_target,
        },
        gate::run_gate_command,
    },
    storage::{CompleteScheduledTaskRunRow, InsertScheduledTaskRunRow, StoreHandle},
    support::now_epoch_millis,
};

/// Shared runtime dependencies passed into each spawned scheduled task execution.
#[derive(Clone)]
pub(super) struct RunnerContext {
    pub runtime: AgentRuntime,
    pub worktrees: ManagedWorktreeService,
    pub workspace_files: WorkspaceFilesService,
    pub store: StoreHandle,
    pub policy: ScheduledTaskPolicy,
    pub changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
}

/// RAII guard tracking active pre-turn checks and worktree setup for `KeepAwake`.
struct PreTurnGuard {
    count: Arc<std::sync::atomic::AtomicUsize>,
    changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    task_id: Uuid,
    active: bool,
}

impl PreTurnGuard {
    /// Increments `pre_turn_count` immediately so `KeepAwake` observes the active pre-turn phase.
    fn acquire(
        count: Arc<std::sync::atomic::AtomicUsize>,
        task_id: Uuid,
        changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    ) -> Self {
        count.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Self {
            count,
            changed_tx,
            task_id,
            active: true,
        }
    }

    /// Decrements `pre_turn_count` and notifies `KeepAwake` once.
    fn release(&mut self) {
        if self.active {
            self.active = false;
            self.count.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
            let _ = self.changed_tx.send(ScheduledTasksChangedEvent {
                task_id: Some(self.task_id),
            });
        }
    }

    /// Releases the pre-turn hold once `send_turn` has registered the turn in `AgentRuntime`.
    fn release_after_turn_started(&mut self) {
        self.release();
    }
}

impl Drop for PreTurnGuard {
    /// Ensures early skips, failures, or cancellations release `pre_turn_count` and notify `KeepAwake`.
    fn drop(&mut self) {
        self.release();
    }
}

/// Terminal outcome recorded back into `scheduled_task_runs` and `scheduled_tasks`.
pub(super) struct FinalizedRunOutcome {
    status: ScheduledTaskRunStatus,
    skip_reason: Option<ScheduledTaskSkipReason>,
    gate_exit_code: Option<i32>,
    gate_output: Option<String>,
    error_message: Option<String>,
    thread_id: Option<Uuid>,
    turn_id: Option<Uuid>,
}

impl FinalizedRunOutcome {
    /// Builds a clean skipped run record without launching an agent turn.
    pub(super) fn skipped(
        reason: ScheduledTaskSkipReason,
        gate_exit_code: Option<i32>,
        gate_output: Option<String>,
        error_message: Option<String>,
    ) -> Self {
        Self {
            status: ScheduledTaskRunStatus::Skipped,
            skip_reason: Some(reason),
            gate_exit_code,
            gate_output,
            error_message,
            thread_id: None,
            turn_id: None,
        }
    }

    /// Builds a failed run record carrying a concise scrubbed error summary.
    pub(super) fn failed(message: String, thread_id: Option<Uuid>, turn_id: Option<Uuid>) -> Self {
        Self {
            status: ScheduledTaskRunStatus::Failed,
            skip_reason: None,
            gate_exit_code: None,
            gate_output: None,
            error_message: Some(message),
            thread_id,
            turn_id,
        }
    }

    /// Builds a failed run record retaining command exit code and scrubbed output (e.g. setup hook failure).
    pub(super) fn failed_with_command_output(
        message: String,
        gate_exit_code: Option<i32>,
        gate_output: Option<String>,
    ) -> Self {
        Self {
            status: ScheduledTaskRunStatus::Failed,
            skip_reason: None,
            gate_exit_code,
            gate_output,
            error_message: Some(message),
            thread_id: None,
            turn_id: None,
        }
    }

    /// Builds an interrupted run record when shutdown aborts a pre-turn check or running turn.
    pub(super) fn interrupted(
        message: String,
        thread_id: Option<Uuid>,
        turn_id: Option<Uuid>,
    ) -> Self {
        Self {
            status: ScheduledTaskRunStatus::Interrupted,
            skip_reason: None,
            gate_exit_code: None,
            gate_output: None,
            error_message: Some(message),
            thread_id,
            turn_id,
        }
    }
}

/// Validates provider instance availability before creating worktrees or running pre-checks.
fn ensure_provider_available(
    ctx: &RunnerContext,
    task: &ScheduledTask,
) -> Result<ProviderLaunchSpec, FinalizedRunOutcome> {
    let instance_id = task.instance_id.clone();
    match ctx
        .runtime
        .resolve_instance_for_scheduled_task(&instance_id)
    {
        Ok(spec) => Ok(spec),
        Err(err) => Err(FinalizedRunOutcome::skipped(
            ScheduledTaskSkipReason::ProviderUnavailable,
            None,
            None,
            Some(err.summary().to_string()),
        )),
    }
}

/// Creates a brand-new thread bound to the scheduled task target with its locked title indexed atomically.
async fn create_task_thread(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
    provider: ProviderLaunchSpec,
) -> Result<Thread, RuntimeError> {
    ctx.runtime
        .create_thread_with_provenance(
            CreateThread {
                workspace: std::path::PathBuf::from(&target.workspace_path),
                worktree_path: target.worktree_path.clone(),
                worktree_branch: target.worktree_branch.clone(),
                worktree_strategy: None,
                provider,
                instance_id: Some(task.instance_id.clone()),
                permission_mode: Some(task.permission_mode),
                model_id: task.model_id.clone(),
                reasoning_effort: task.reasoning_effort.clone(),
                side_chat_parent_thread_id: None,
            },
            Some(task.title.clone()),
            ThreadProvenance {
                origin: ThreadOrigin::ScheduledTask,
                mcp_caller_label: None,
                mcp_parent_thread_id: None,
            },
        )
        .await
}

/// Checks whether a candidate bound thread exists, is unarchived, and matches `task` & `target`.
async fn load_reusable_bound_thread(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
) -> Option<Thread> {
    let thread_id = task.bound_thread_id?;
    let thread = ctx
        .store
        .read(move |store| store.thread(thread_id))
        .await
        .ok()?;
    if thread.archived_at.is_some() || thread.workspace_id != Some(task.workspace_id) {
        return None;
    }
    if target.ephemeral_head_oid.is_none() && thread.worktree_path != target.worktree_path {
        return None;
    }
    Some(thread)
}

/// Resolves or creates the target thread honoring `fresh_session`, `new_thread`, or `continue_thread`.
async fn resolve_target_thread(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
    provider: ProviderLaunchSpec,
) -> Result<Thread, FinalizedRunOutcome> {
    if task.destination_mode == ScheduledTaskDestinationMode::NewThread {
        return create_task_thread(ctx, task, target, provider)
            .await
            .map_err(|err| FinalizedRunOutcome::failed(err.summary().to_string(), None, None));
    }
    if let Some(existing) = load_reusable_bound_thread(ctx, task, target).await {
        let mode = match task.destination_mode {
            ScheduledTaskDestinationMode::ContinueThread => {
                crate::runtime::ScheduledThreadPrepMode::Continue
            }
            ScheduledTaskDestinationMode::FreshSession => {
                crate::runtime::ScheduledThreadPrepMode::FreshSession {
                    instance_id: task.instance_id.clone(),
                }
            }
            ScheduledTaskDestinationMode::NewThread => unreachable!(),
        };
        let prepared = ctx
            .runtime
            .prepare_scheduled_task_thread(crate::runtime::PrepareScheduledThreadRequest {
                thread_id: existing.id,
                mode,
                permission_mode: task.permission_mode,
                model_id: task.model_id.clone(),
                reasoning_effort: task.reasoning_effort.clone(),
                execution_path: target.execution_root.clone(),
                worktree_path: target.worktree_path.clone(),
                worktree_branch: target.worktree_branch.clone(),
            })
            .await
            .map_err(|err| {
                FinalizedRunOutcome::failed(err.summary().to_string(), Some(existing.id), None)
            })?;
        return match prepared {
            crate::runtime::PreparedScheduledThread::Ready(thread) => Ok(*thread),
            crate::runtime::PreparedScheduledThread::Busy => Err(FinalizedRunOutcome::skipped(
                ScheduledTaskSkipReason::ThreadBusy,
                None,
                None,
                Some("Bound thread already has an active reply".to_string()),
            )),
        };
    }
    let created = create_task_thread(ctx, task, target, provider)
        .await
        .map_err(|err| FinalizedRunOutcome::failed(err.summary().to_string(), None, None))?;
    let task_id = task.id;
    let bound_id = created.id;
    let _ = ctx
        .store
        .write(move |store| store.set_scheduled_task_bound_thread(task_id, Some(bound_id)))
        .await;
    Ok(created)
}

/// Maps a terminal `TurnStatus` into the persisted `ScheduledTaskRunStatus`.
fn map_turn_status(
    status: TurnStatus,
    error: Option<String>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> FinalizedRunOutcome {
    match status {
        TurnStatus::Completed => FinalizedRunOutcome {
            status: ScheduledTaskRunStatus::Succeeded,
            skip_reason: None,
            gate_exit_code: None,
            gate_output: None,
            error_message: None,
            thread_id: Some(thread_id),
            turn_id: Some(turn_id),
        },
        TurnStatus::Interrupted => FinalizedRunOutcome {
            status: ScheduledTaskRunStatus::Interrupted,
            skip_reason: None,
            gate_exit_code: None,
            gate_output: None,
            error_message: error,
            thread_id: Some(thread_id),
            turn_id: Some(turn_id),
        },
        _ => FinalizedRunOutcome {
            status: ScheduledTaskRunStatus::Failed,
            skip_reason: None,
            gate_exit_code: None,
            gate_output: None,
            error_message: error.or_else(|| Some("Scheduled run failed".to_string())),
            thread_id: Some(thread_id),
            turn_id: Some(turn_id),
        },
    }
}

/// Reads the current status of `turn_id` from a thread snapshot (used on broadcast lag or shutdown).
async fn read_turn_terminal_outcome(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Option<FinalizedRunOutcome> {
    let snapshot = runtime.snapshot(thread_id).await.ok()?;
    let turn = snapshot.turns.into_iter().find(|t| t.id == turn_id)?;
    if !turn.status.is_terminal() {
        return None;
    }
    let error = turn.error.or_else(|| turn.failure.map(|f| f.summary));
    Some(map_turn_status(turn.status, error, thread_id, turn_id))
}

/// Awaits the terminal transition of `turn_id` over `events`, resyncing from snapshots on lag.
async fn await_turn_outcome(
    ctx: &RunnerContext,
    cancel: &CancellationToken,
    thread_id: Uuid,
    turn_id: Uuid,
    mut events: broadcast::Receiver<crate::model::ThreadEvent>,
) -> FinalizedRunOutcome {
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = ctx.runtime.interrupt(thread_id, turn_id).await;
                return FinalizedRunOutcome {
                    status: ScheduledTaskRunStatus::Interrupted,
                    skip_reason: None,
                    gate_exit_code: None,
                    gate_output: None,
                    error_message: Some(crate::INTERRUPTED_BY_EXIT_REASON.to_string()),
                    thread_id: Some(thread_id),
                    turn_id: Some(turn_id),
                };
            }
            next = events.recv() => match next {
                Ok(event) => {
                    if let ThreadChange::TurnState {
                        turn_id: ev_turn_id,
                        status,
                        error,
                        failure,
                        ..
                    } = event.change
                        && ev_turn_id == turn_id
                        && status.is_terminal()
                    {
                        let message = error.or_else(|| failure.map(|f| f.summary));
                        return map_turn_status(status, message, thread_id, turn_id);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(outcome) =
                        read_turn_terminal_outcome(&ctx.runtime, thread_id, turn_id).await
                    {
                        return outcome;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => {
                    return read_turn_terminal_outcome(&ctx.runtime, thread_id, turn_id)
                        .await
                        .unwrap_or_else(|| {
                            FinalizedRunOutcome::failed(
                                "Thread stream closed before completion".to_string(),
                                Some(thread_id),
                                Some(turn_id),
                            )
                        });
                }
            }
        }
    }
}

/// Persists the initial running claim, runs target resolution, gate command, turn dispatch,
/// optional ephemeral worktree cleanup, and final run completion record.
#[expect(
    clippy::too_many_arguments,
    reason = "scheduled run execution passes task, trigger, lifecycle callback, and cancellation handles explicitly"
)]
pub(super) async fn execute_claimed_run(
    ctx: RunnerContext,
    task: ScheduledTask,
    trigger: ScheduledTaskRunTrigger,
    scheduled_for_ms: Option<i64>,
    next_run_at_update: Option<Option<i64>>,
    pre_turn_count: Arc<std::sync::atomic::AtomicUsize>,
    run_id: Uuid,
    task_cancel: CancellationToken,
    on_started_persisted: impl FnOnce(Result<(), RuntimeError>),
    on_release_claim: impl FnOnce() + Send + 'static,
) -> FinalizedRunOutcome {
    let started_at = now_epoch_millis();
    let is_scheduled_once = trigger == ScheduledTaskRunTrigger::Scheduled
        && matches!(task.schedule, TaskSchedule::Once { .. });

    let insert_row = InsertScheduledTaskRunRow {
        id: run_id,
        task_id: task.id,
        trigger_kind: trigger,
        scheduled_for_ms,
        status: ScheduledTaskRunStatus::Running,
        skip_reason: None,
        gate_exit_code: None,
        gate_output: None,
        error_message: None,
        thread_id: None,
        turn_id: None,
        started_at,
        completed_at: None,
        next_run_at_update,
        // Defer `Once` lifecycle completion until the run finishes rather than on claim.
        lifecycle_update: None,
    };
    let policy = ctx.policy;
    if let Err(err) = ctx
        .store
        .write(move |store| store.insert_scheduled_task_run_and_prune(&insert_row, policy))
        .await
    {
        let summary = err.summary().to_string();
        on_started_persisted(Err(err));
        return FinalizedRunOutcome::failed(summary, None, None);
    }
    let outcome = if task_cancel.is_cancelled() {
        on_started_persisted(Ok(()));
        FinalizedRunOutcome::interrupted(crate::INTERRUPTED_BY_EXIT_REASON.to_string(), None, None)
    } else {
        let mut pre_turn_guard =
            PreTurnGuard::acquire(pre_turn_count, task.id, ctx.changed_tx.clone());
        on_started_persisted(Ok(()));
        let res = run_phases(&ctx, &task, &task_cancel, &mut pre_turn_guard).await;
        drop(pre_turn_guard);
        res
    };

    let completed_at = now_epoch_millis();
    let final_lifecycle_update = is_scheduled_once.then(|| {
        if outcome.status == ScheduledTaskRunStatus::Interrupted {
            (false, ScheduledTaskLifecycleStatus::Paused)
        } else {
            (false, ScheduledTaskLifecycleStatus::Completed)
        }
    });
    let finalize_row = CompleteScheduledTaskRunRow {
        run_id,
        task_id: task.id,
        status: outcome.status,
        skip_reason: outcome.skip_reason,
        gate_exit_code: outcome.gate_exit_code,
        gate_output: outcome.gate_output.clone(),
        error_message: outcome.error_message.clone(),
        thread_id: outcome.thread_id,
        turn_id: outcome.turn_id,
        completed_at,
        lifecycle_update: final_lifecycle_update,
    };
    let _ = ctx
        .store
        .write(move |store| {
            // Release the task claim on the exclusive SQLite writer thread before committing the
            // terminal run row so WAL readers observing settled status never race `run_now`.
            on_release_claim();
            store.complete_scheduled_task_run(&finalize_row)
        })
        .await;
    outcome
}

/// Reclaims an untouched ephemeral worktree unless cancellation was triggered by teardown or workspace removal.
async fn reclaim_if_not_cancelled(
    ctx: &RunnerContext,
    workspace_id: Uuid,
    target: &RunExecutionTarget,
    thread_id: Option<Uuid>,
    cancel: &CancellationToken,
) {
    if !cancel.is_cancelled() {
        maybe_reclaim_ephemeral_worktree(ctx, workspace_id, target, thread_id).await;
    }
}

/// Confirms `task_id` has not been cancelled or deleted before mutating threads or dispatching turns.
async fn ensure_task_still_active(
    ctx: &RunnerContext,
    task_id: Uuid,
    thread_id: Option<Uuid>,
    cancel: &CancellationToken,
) -> Result<(), FinalizedRunOutcome> {
    if cancel.is_cancelled() {
        return Err(FinalizedRunOutcome::interrupted(
            crate::INTERRUPTED_BY_EXIT_REASON.to_string(),
            thread_id,
            None,
        ));
    }
    match ctx
        .store
        .read(move |store| store.scheduled_task_exists(task_id))
        .await
    {
        Ok(true) => Ok(()),
        Ok(false) => Err(FinalizedRunOutcome::interrupted(
            "Scheduled task was deleted before dispatch".to_string(),
            thread_id,
            None,
        )),
        Err(err) => Err(FinalizedRunOutcome::failed(
            err.summary().to_string(),
            thread_id,
            None,
        )),
    }
}

/// Executes the optional pre-check command inside `target`, mapping skip/failure/interruption outcomes.
async fn run_optional_gate_phase(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
    cancel: &CancellationToken,
) -> Result<(), FinalizedRunOutcome> {
    let Some(gate_cmd) = task.gate_command.as_deref() else {
        return Ok(());
    };
    let gate = run_gate_command(
        gate_cmd,
        &target.execution_root,
        ctx.policy.gate_timeout,
        ctx.policy.gate_output_max_bytes,
        cancel,
    )
    .await;
    if gate.interrupted {
        return Err(FinalizedRunOutcome::interrupted(
            crate::INTERRUPTED_BY_EXIT_REASON.to_string(),
            None,
            None,
        ));
    }
    if let Some(failure) = gate.failure_message {
        return Err(FinalizedRunOutcome::failed(failure, None, None));
    }
    if !gate.passed {
        return Err(FinalizedRunOutcome::skipped(
            ScheduledTaskSkipReason::GateExitNonZero,
            gate.exit_code,
            gate.output,
            Some("Pre-check command returned a non-zero exit status".to_string()),
        ));
    }
    Ok(())
}

/// Executes pre-turn checks, gate command, existence re-checks, turn submission, terminal wait, and worktree cleanup.
async fn run_phases(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    cancel: &CancellationToken,
    pre_turn_guard: &mut PreTurnGuard,
) -> FinalizedRunOutcome {
    let provider = match ensure_provider_available(ctx, task) {
        Ok(spec) => spec,
        Err(outcome) => return outcome,
    };
    let target = match resolve_run_execution_target(ctx, task, cancel).await {
        Ok(t) => t,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = run_optional_gate_phase(ctx, task, &target, cancel).await {
        reclaim_if_not_cancelled(ctx, task.workspace_id, &target, None, cancel).await;
        return outcome;
    }
    if let Err(outcome) = ensure_task_still_active(ctx, task.id, None, cancel).await {
        reclaim_if_not_cancelled(ctx, task.workspace_id, &target, None, cancel).await;
        return outcome;
    }
    let thread = match resolve_target_thread(ctx, task, &target, provider).await {
        Ok(t) => t,
        Err(outcome) => {
            reclaim_if_not_cancelled(ctx, task.workspace_id, &target, None, cancel).await;
            return outcome;
        }
    };
    let references = filter_valid_references(ctx, task, &target).await;
    let subscription = match ctx.runtime.subscribe(thread.id).await {
        Ok(sub) => sub,
        Err(err) => {
            reclaim_if_not_cancelled(ctx, task.workspace_id, &target, Some(thread.id), cancel)
                .await;
            return FinalizedRunOutcome::failed(err.summary().to_string(), Some(thread.id), None);
        }
    };
    if let Err(outcome) = ensure_task_still_active(ctx, task.id, Some(thread.id), cancel).await {
        reclaim_if_not_cancelled(ctx, task.workspace_id, &target, Some(thread.id), cancel).await;
        return outcome;
    }
    let turn_id = Uuid::new_v4();
    let skills = extract_skills_from_rich_prompt_json(task.rich_prompt_json.as_deref());
    let send_result = ctx
        .runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: task.prompt.clone(),
                permission_mode: task.permission_mode,
                model_id: task.model_id.clone(),
                reasoning_effort: task.reasoning_effort.clone(),
                attachments: Vec::new(),
                references,
                skills,
                handoff_context: None,
            },
        )
        .await;
    if let Err(err) = send_result {
        reclaim_if_not_cancelled(ctx, task.workspace_id, &target, Some(thread.id), cancel).await;
        return FinalizedRunOutcome::failed(
            err.summary().to_string(),
            Some(thread.id),
            Some(turn_id),
        );
    }

    // Active turn is now tracked by `AgentRuntime::active_turn_count()`; release pre-turn hold.
    pre_turn_guard.release_after_turn_started();
    let outcome = await_turn_outcome(ctx, cancel, thread.id, turn_id, subscription.events).await;
    reclaim_if_not_cancelled(ctx, task.workspace_id, &target, Some(thread.id), cancel).await;
    outcome
}

/// Extracts deduplicated `SkillReference` items from a scheduled task's serialized Lexical JSON.
pub(crate) fn extract_skills_from_rich_prompt_json(
    rich_prompt_json: Option<&str>,
) -> Vec<pamu_provider_api::SkillReference> {
    let Some(raw) = rich_prompt_json.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(root) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    collect_skill_mentions_bounded(&root, 0, &mut seen, &mut out);
    out
}

/// Recursively collects `skill-mention` nodes from Lexical JSON within bounded depth and turn cap.
fn collect_skill_mentions_bounded(
    value: &serde_json::Value,
    depth: usize,
    seen: &mut std::collections::HashSet<String>,
    out: &mut Vec<pamu_provider_api::SkillReference>,
) {
    if depth > super::MAX_RICH_PROMPT_SCAN_DEPTH || out.len() >= pamu_provider_api::MAX_TURN_SKILLS
    {
        return;
    }
    match value {
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(serde_json::Value::as_str) == Some("skill-mention")
                && let Some(raw_name) = map.get("name").and_then(serde_json::Value::as_str)
            {
                let name = raw_name.trim().trim_start_matches('$');
                if !name.is_empty() && seen.insert(name.to_ascii_lowercase()) {
                    let path = map
                        .get("path")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                        .map(str::to_string);
                    let user_invocation_only = map
                        .get("userInvocationOnly")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false);
                    out.push(pamu_provider_api::SkillReference {
                        name: name.to_string(),
                        path,
                        resolved_path: None,
                        user_invocation_only,
                    });
                }
            }
            if let Some(children) = map.get("children") {
                collect_skill_mentions_bounded(children, depth + 1, seen, out);
            }
            if let Some(nested_root) = map.get("root") {
                collect_skill_mentions_bounded(nested_root, depth + 1, seen, out);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_skill_mentions_bounded(item, depth + 1, seen, out);
                if out.len() >= pamu_provider_api::MAX_TURN_SKILLS {
                    break;
                }
            }
        }
        _ => {}
    }
}
