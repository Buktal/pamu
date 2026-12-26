//! End-to-end execution runner for a single claimed scheduled task run:
//! availability checks, optional managed worktree creation/reclamation, supervised `gate_command`,
//! three-mode thread dispatch (`fresh_session` / `new_thread` / `continue_thread`), and terminal waiting.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex},
};

use pamu_provider_api::{ProviderLaunchSpec, TurnInput, TurnStatus};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    AgentRuntime, ManagedWorktreeService, RuntimeError, WorkspaceFilesService,
    git::cli::GitCli,
    host_contracts::ScheduledTasksChangedEvent,
    model::{ActiveScheduledPreTurnSummary, CreateThread, Thread, ThreadChange},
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
    worktrees::ThreadWorktreeStrategy,
};

/// Shared runtime dependencies passed into each spawned scheduled task execution.
#[derive(Clone)]
pub(super) struct RunnerContext {
    pub runtime: AgentRuntime,
    pub worktrees: ManagedWorktreeService,
    pub workspace_files: WorkspaceFilesService,
    pub git_cli: Arc<GitCli>,
    pub store: StoreHandle,
    pub policy: ScheduledTaskPolicy,
    pub dispatch_permits: Arc<tokio::sync::Semaphore>,
    pub changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    pub shutdown: CancellationToken,
}

/// RAII guard keeping `KeepAwake` and exit blockers active during pre-turn checks and worktree setup.
struct PreTurnGuard {
    count: Arc<std::sync::atomic::AtomicUsize>,
    active_pre_turns: Arc<StdMutex<HashMap<Uuid, ActiveScheduledPreTurnSummary>>>,
    run_id: Uuid,
    changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    task_id: Uuid,
    active: bool,
}

impl PreTurnGuard {
    /// Registers the active pre-turn blocker immediately so `KeepAwake` and exit checks observe it.
    fn acquire(
        count: Arc<std::sync::atomic::AtomicUsize>,
        active_pre_turns: Arc<StdMutex<HashMap<Uuid, ActiveScheduledPreTurnSummary>>>,
        summary: ActiveScheduledPreTurnSummary,
        changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    ) -> Self {
        let run_id = summary.run_id;
        let task_id = summary.task_id;
        active_pre_turns
            .lock()
            .expect("lock poisoned")
            .insert(run_id, summary);
        count.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Self {
            count,
            active_pre_turns,
            run_id,
            changed_tx,
            task_id,
            active: true,
        }
    }

    /// Releases the pre-turn hold once `send_turn` has registered the turn in `AgentRuntime`.
    fn release_after_turn_started(&mut self) {
        if self.active {
            self.active = false;
            self.active_pre_turns
                .lock()
                .expect("lock poisoned")
                .remove(&self.run_id);
            self.count.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        }
    }
}

impl Drop for PreTurnGuard {
    /// Ensures early skips or failures clear exit blockers, decrement `pre_turn_count`, and notify `KeepAwake`.
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.active_pre_turns
                .lock()
                .expect("lock poisoned")
                .remove(&self.run_id);
            self.count.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
            let _ = self.changed_tx.send(ScheduledTasksChangedEvent {
                task_id: Some(self.task_id),
            });
        }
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

/// Creates a brand-new thread bound to the scheduled task target and locks its title.
async fn create_task_thread(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    target: &RunExecutionTarget,
    provider: ProviderLaunchSpec,
) -> Result<Thread, RuntimeError> {
    let worktree_strategy =
        target
            .worktree_path
            .clone()
            .map(|wt_path| ThreadWorktreeStrategy::ExistingWorktree {
                worktree_path: wt_path.to_string_lossy().into_owned(),
            });
    let thread = ctx
        .runtime
        .create_thread(CreateThread {
            workspace: std::path::PathBuf::from(&target.workspace_path),
            worktree_path: target.worktree_path.clone(),
            worktree_branch: target.worktree_branch.clone(),
            worktree_strategy,
            provider,
            instance_id: Some(task.instance_id.clone()),
            permission_mode: Some(task.permission_mode),
            model_id: task.model_id.clone(),
            reasoning_effort: task.reasoning_effort.clone(),
            side_chat_parent_thread_id: None,
        })
        .await?;
    let _ = ctx
        .runtime
        .rename_thread(thread.id, task.title.clone())
        .await;
    Ok(thread)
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

/// Rebinds a reused scheduled thread to `target`'s worktree when running in an ephemeral worktree.
async fn rebind_thread_worktree_if_needed(
    ctx: &RunnerContext,
    thread: Thread,
    target: &RunExecutionTarget,
) -> Result<Thread, FinalizedRunOutcome> {
    if thread.worktree_path == target.worktree_path {
        return Ok(thread);
    }
    let thread_id = thread.id;
    ctx.runtime
        .set_scheduled_thread_worktree(
            thread_id,
            &target.execution_root,
            target.worktree_path.as_deref(),
            target.worktree_branch.as_deref(),
        )
        .await
        .map_err(|err| {
            FinalizedRunOutcome::failed(err.summary().to_string(), Some(thread_id), None)
        })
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
        if ctx.runtime.is_thread_busy(existing.id).await {
            return Err(FinalizedRunOutcome::skipped(
                ScheduledTaskSkipReason::ThreadBusy,
                None,
                None,
                Some("Bound thread already has an active reply".to_string()),
            ));
        }
        let prepared = match task.destination_mode {
            ScheduledTaskDestinationMode::ContinueThread => ctx
                .runtime
                .set_thread_execution_settings(
                    existing.id,
                    Some(task.permission_mode),
                    Some(task.model_id.clone()),
                    Some(task.reasoning_effort.clone()),
                )
                .await
                .unwrap_or(existing),
            ScheduledTaskDestinationMode::FreshSession => ctx
                .runtime
                .prepare_thread_for_fresh_scheduled_run(
                    existing.id,
                    &task.instance_id,
                    task.permission_mode,
                    task.model_id.clone(),
                    task.reasoning_effort.clone(),
                )
                .await
                .map_err(|err| {
                    FinalizedRunOutcome::failed(err.summary().to_string(), Some(existing.id), None)
                })?,
            ScheduledTaskDestinationMode::NewThread => unreachable!(),
        };
        return rebind_thread_worktree_if_needed(ctx, prepared, target).await;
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
    thread_id: Uuid,
    turn_id: Uuid,
    mut events: broadcast::Receiver<crate::model::ThreadEvent>,
) -> FinalizedRunOutcome {
    loop {
        tokio::select! {
            _ = ctx.shutdown.cancelled() => {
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
    active_pre_turns: Arc<StdMutex<HashMap<Uuid, ActiveScheduledPreTurnSummary>>>,
    run_id: Uuid,
    on_started_persisted: impl FnOnce(),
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
        return FinalizedRunOutcome::failed(err.summary().to_string(), None, None);
    }
    let summary = ActiveScheduledPreTurnSummary {
        run_id,
        task_id: task.id,
        task_title: task.title.clone(),
        workspace_id: task.workspace_id,
    };
    let mut pre_turn_guard = PreTurnGuard::acquire(
        pre_turn_count,
        active_pre_turns,
        summary,
        ctx.changed_tx.clone(),
    );
    on_started_persisted();

    let outcome = tokio::select! {
        _ = ctx.shutdown.cancelled() => {
            FinalizedRunOutcome::interrupted(crate::INTERRUPTED_BY_EXIT_REASON.to_string(), None, None)
        }
        permit = ctx.dispatch_permits.acquire() => {
            if permit.is_err() || ctx.shutdown.is_cancelled() {
                FinalizedRunOutcome::interrupted(crate::INTERRUPTED_BY_EXIT_REASON.to_string(), None, None)
            } else {
                let _permit = permit;
                run_phases(&ctx, &task, &mut pre_turn_guard).await
            }
        }
    };
    drop(pre_turn_guard);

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

/// Executes pre-turn checks, gate command, turn submission, terminal wait, and worktree cleanup.
async fn run_phases(
    ctx: &RunnerContext,
    task: &ScheduledTask,
    pre_turn_guard: &mut PreTurnGuard,
) -> FinalizedRunOutcome {
    let provider = match ensure_provider_available(ctx, task) {
        Ok(spec) => spec,
        Err(outcome) => return outcome,
    };
    let target = match resolve_run_execution_target(ctx, task).await {
        Ok(t) => t,
        Err(outcome) => return outcome,
    };

    if let Some(gate_cmd) = task.gate_command.as_deref() {
        let gate = run_gate_command(
            gate_cmd,
            &target.execution_root,
            ctx.policy.gate_timeout,
            ctx.policy.gate_output_max_bytes,
            &ctx.shutdown,
        )
        .await;
        if gate.interrupted {
            maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            return FinalizedRunOutcome::interrupted(
                crate::INTERRUPTED_BY_EXIT_REASON.to_string(),
                None,
                None,
            );
        }
        if let Some(failure) = gate.failure_message {
            maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            return FinalizedRunOutcome::failed(failure, None, None);
        }
        if !gate.passed {
            maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            return FinalizedRunOutcome::skipped(
                ScheduledTaskSkipReason::GateExitNonZero,
                gate.exit_code,
                gate.output,
                Some("Pre-check command returned a non-zero exit status".to_string()),
            );
        }
    }

    let thread = match resolve_target_thread(ctx, task, &target, provider).await {
        Ok(t) => t,
        Err(outcome) => {
            maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, None).await;
            return outcome;
        }
    };
    let references = filter_valid_references(ctx, task, &target).await;
    let subscription = match ctx.runtime.subscribe(thread.id).await {
        Ok(sub) => sub,
        Err(err) => {
            maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, Some(thread.id))
                .await;
            return FinalizedRunOutcome::failed(err.summary().to_string(), Some(thread.id), None);
        }
    };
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
        maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, Some(thread.id)).await;
        return FinalizedRunOutcome::failed(
            err.summary().to_string(),
            Some(thread.id),
            Some(turn_id),
        );
    }

    // Active turn is now tracked by `AgentRuntime::active_turn_count()`; release pre-turn hold.
    pre_turn_guard.release_after_turn_started();
    let outcome = await_turn_outcome(ctx, thread.id, turn_id, subscription.events).await;
    maybe_reclaim_ephemeral_worktree(ctx, task.workspace_id, &target, Some(thread.id)).await;
    outcome
}

/// Maximum JSON recursion depth when scanning scheduled-task Lexical drafts for skill pills.
const MAX_RICH_PROMPT_SCAN_DEPTH: usize = 32;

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
    if depth > MAX_RICH_PROMPT_SCAN_DEPTH || out.len() >= pamu_provider_api::MAX_TURN_SKILLS {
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
