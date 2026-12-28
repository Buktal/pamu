//! Public `ScheduledTaskService` facade managing CRUD, instant wakeup notifications,
//! timezone-change recomputation, misfire handling, concurrency-bounded dispatch, and exit hooks.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use tokio::sync::{Notify, Semaphore, broadcast};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

use crate::{
    AgentRuntime, ManagedWorktreeService, RuntimeError, WorkspaceFilesService,
    git::cli::GitCli,
    host_contracts::ScheduledTasksChangedEvent,
    model::{ActiveScheduledPreTurnSummary, ExitBlockerSource, RuntimeExitSummary},
    scheduled_tasks::{
        CreateScheduledTaskInput, ScheduledTask, ScheduledTaskDestinationMode, ScheduledTaskError,
        ScheduledTaskLifecycleStatus, ScheduledTaskPolicy, ScheduledTaskRun,
        ScheduledTaskRunStatus, ScheduledTaskRunTrigger, ScheduledTaskSkipReason,
        ScheduledTaskWorktreeConfig, TaskSchedule, UpdateScheduledTaskInput,
        runner::{RunnerContext, execute_claimed_run},
        schedule::{
            compute_next_run_at, normalize_and_validate_gate_command,
            normalize_and_validate_schedule, normalize_and_validate_task_title,
            validate_task_prompt, validate_task_rich_payload,
        },
    },
    storage::{InsertScheduledTaskRow, InsertScheduledTaskRunRow, StoreHandle},
    support::now_epoch_millis,
};

const CHANGED_EVENT_CAPACITY: usize = 64;
const SCHEDULED_TASK_SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Weak exit-barrier adapter surfacing active scheduled-task pre-turn checks and worktree setups.
struct ScheduledTaskExitBlocker {
    inner: Weak<ScheduledTaskInner>,
}

impl ExitBlockerSource for ScheduledTaskExitBlocker {
    /// Appends active scheduled pre-turn summaries into `summary` if the service is still alive.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let guard = inner.active_pre_turns.lock().expect("lock poisoned");
        summary
            .active_scheduled_pre_turns
            .extend(guard.values().cloned());
    }
}

/// Shared interior state owned by cloned `ScheduledTaskService` handles.
struct ScheduledTaskInner {
    policy: ScheduledTaskPolicy,
    store: StoreHandle,
    runner_ctx: RunnerContext,
    wakeup: Arc<Notify>,
    changed_tx: broadcast::Sender<ScheduledTasksChangedEvent>,
    active_task_ids: StdMutex<HashSet<Uuid>>,
    active_pre_turns: Arc<StdMutex<HashMap<Uuid, ActiveScheduledPreTurnSummary>>>,
    pre_turn_count: Arc<AtomicUsize>,
    cached_earliest_due: StdMutex<Option<(u64, Option<i64>)>>,
    due_cache_gen: AtomicU64,
    task_tracker: TaskTracker,
    shutdown: CancellationToken,
}

/// Host-independent sibling service coordinating local scheduled task CRUD, due ticks, and manual runs.
#[derive(Clone)]
pub struct ScheduledTaskService {
    inner: Arc<ScheduledTaskInner>,
}

impl ScheduledTaskService {
    /// Creates a new `ScheduledTaskService` sharing sibling handles from `RuntimeServices`.
    pub(crate) fn new(
        policy: ScheduledTaskPolicy,
        store: StoreHandle,
        runtime: AgentRuntime,
        worktrees: ManagedWorktreeService,
        workspace_files: WorkspaceFilesService,
        git_cli: Arc<GitCli>,
    ) -> Self {
        let (changed_tx, _) = broadcast::channel(CHANGED_EVENT_CAPACITY);
        let shutdown = CancellationToken::new();
        let dispatch_permits = Arc::new(Semaphore::new(policy.max_concurrent_dispatches.max(1)));
        let runner_ctx = RunnerContext {
            runtime,
            worktrees,
            workspace_files,
            git_cli,
            store: store.clone(),
            policy,
            dispatch_permits,
            changed_tx: changed_tx.clone(),
            shutdown: shutdown.clone(),
        };
        Self {
            inner: Arc::new(ScheduledTaskInner {
                policy,
                store,
                runner_ctx,
                wakeup: Arc::new(Notify::new()),
                changed_tx,
                active_task_ids: StdMutex::new(HashSet::new()),
                active_pre_turns: Arc::new(StdMutex::new(HashMap::new())),
                pre_turn_count: Arc::new(AtomicUsize::new(0)),
                cached_earliest_due: StdMutex::new(None),
                due_cache_gen: AtomicU64::new(0),
                task_tracker: TaskTracker::new(),
                shutdown,
            }),
        }
    }

    /// Returns a weak synchronous callback invalidating due cache and notifying UI after thread archive/delete.
    pub(crate) fn weak_threads_inactivated_callback(&self) -> Arc<dyn Fn() + Send + Sync> {
        let weak = Arc::downgrade(&self.inner);
        Arc::new(move || {
            if let Some(inner) = weak.upgrade() {
                inner.due_cache_gen.fetch_add(1, Ordering::AcqRel);
                *inner.cached_earliest_due.lock().expect("lock poisoned") = None;
                let _ = inner
                    .changed_tx
                    .send(ScheduledTasksChangedEvent { task_id: None });
                inner.wakeup.notify_one();
            }
        })
    }

    /// Returns a weak exit-blocker source exposing active pre-turn checks and worktree setups.
    pub(crate) fn weak_exit_blocker_source(&self) -> Arc<dyn ExitBlockerSource> {
        Arc::new(ScheduledTaskExitBlocker {
            inner: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak async shutdown hook cancelling and draining scheduled dispatches during shutdown.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(inner) = upgraded {
                    inner.shutdown.cancel();
                    inner.task_tracker.close();
                    inner.wakeup.notify_waiters();
                    let _ = tokio::time::timeout(
                        SCHEDULED_TASK_SHUTDOWN_DRAIN_TIMEOUT,
                        inner.task_tracker.wait(),
                    )
                    .await;
                }
            })
        }
    }

    /// Subscribes to change notifications whenever tasks or runs mutate.
    pub fn subscribe_changed(&self) -> broadcast::Receiver<ScheduledTasksChangedEvent> {
        self.inner.changed_tx.subscribe()
    }

    /// Waits until a task CRUD mutation, toggle, or manual trigger requests immediate re-evaluation.
    pub async fn notified(&self) {
        self.inner.wakeup.notified().await;
    }

    /// Returns the number of scheduled runs currently executing pre-turn checks or worktree setup.
    pub fn active_pre_turn_count(&self) -> usize {
        self.inner.pre_turn_count.load(Ordering::Acquire)
    }

    /// Invalidates the memoized earliest-due timestamp so the next scheduler wakeup refreshes from SQLite.
    fn invalidate_due_cache(&self) {
        self.inner.due_cache_gen.fetch_add(1, Ordering::AcqRel);
        *self
            .inner
            .cached_earliest_due
            .lock()
            .expect("lock poisoned") = None;
    }

    /// Emits a lightweight UI refresh notification, invalidates due cache, and wakes the scheduler loop.
    pub fn notify_changed(&self, task_id: Option<Uuid>) {
        self.invalidate_due_cache();
        let _ = self
            .inner
            .changed_tx
            .send(ScheduledTasksChangedEvent { task_id });
        self.inner.wakeup.notify_one();
    }

    /// Lists all persisted scheduled tasks, optionally filtered to one workspace.
    pub async fn list(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Result<Vec<ScheduledTask>, RuntimeError> {
        self.inner
            .store
            .read(move |store| store.list_scheduled_tasks(workspace_id))
            .await
    }

    /// Loads run history records for one scheduled task newest first.
    pub async fn list_runs(&self, task_id: Uuid) -> Result<Vec<ScheduledTaskRun>, RuntimeError> {
        self.inner
            .store
            .read(move |store| store.list_scheduled_task_runs(task_id))
            .await
    }

    /// Returns the earliest pending `next_run_at` timestamp, serving idle wakeups from memory without querying SQLite.
    pub async fn earliest_due_at(&self) -> Result<Option<i64>, RuntimeError> {
        if let Some((_, cached)) = *self
            .inner
            .cached_earliest_due
            .lock()
            .expect("lock poisoned")
        {
            return Ok(cached);
        }
        let gen_before = self.inner.due_cache_gen.load(Ordering::Acquire);
        let due = self
            .inner
            .store
            .read(|store| store.earliest_scheduled_task_due_at())
            .await?;
        if self.inner.due_cache_gen.load(Ordering::Acquire) == gen_before {
            *self
                .inner
                .cached_earliest_due
                .lock()
                .expect("lock poisoned") = Some((gen_before, due));
        }
        Ok(due)
    }

    /// Validates and persists a new scheduled task, waking the scheduler loop immediately.
    pub async fn create(
        &self,
        input: CreateScheduledTaskInput,
    ) -> Result<ScheduledTask, RuntimeError> {
        let now_ms = now_epoch_millis();
        let row = self.validate_task_write_row(
            Uuid::new_v4(),
            None,
            TaskWriteFields {
                workspace_id: input.workspace_id,
                title: input.title,
                prompt: input.prompt,
                rich_prompt_json: input.rich_prompt_json,
                references: input.references,
                schedule: input.schedule,
                destination_mode: input.destination_mode,
                worktree_config: input.worktree_config,
                instance_id: input.instance_id,
                model_id: input.model_id,
                reasoning_effort: input.reasoning_effort,
                permission_mode: input.permission_mode,
                gate_command: input.gate_command,
                enabled: input.enabled,
            },
            now_ms,
        )?;
        let policy = self.inner.policy;
        let created = self
            .inner
            .store
            .write(move |store| store.insert_scheduled_task(&row, policy))
            .await?;
        self.notify_changed(Some(created.id));
        Ok(created)
    }

    /// Validates and updates an existing scheduled task, preserving compatible thread bindings.
    pub async fn update(
        &self,
        input: UpdateScheduledTaskInput,
    ) -> Result<ScheduledTask, RuntimeError> {
        let task_id = input.id;
        let existing = self
            .inner
            .store
            .read(move |store| store.get_scheduled_task(task_id))
            .await?;
        let now_ms = now_epoch_millis();
        let row = self.validate_task_write_row(
            task_id,
            Some(&existing),
            TaskWriteFields {
                workspace_id: input.workspace_id,
                title: input.title,
                prompt: input.prompt,
                rich_prompt_json: input.rich_prompt_json,
                references: input.references,
                schedule: input.schedule,
                destination_mode: input.destination_mode,
                worktree_config: input.worktree_config,
                instance_id: input.instance_id,
                model_id: input.model_id,
                reasoning_effort: input.reasoning_effort,
                permission_mode: input.permission_mode,
                gate_command: input.gate_command,
                enabled: input.enabled,
            },
            now_ms,
        )?;
        let updated = self
            .inner
            .store
            .write(move |store| store.update_scheduled_task(&row))
            .await?;
        self.notify_changed(Some(updated.id));
        Ok(updated)
    }

    /// Enables or pauses a scheduled task, validating future one-shot times on re-enable.
    pub async fn set_enabled(
        &self,
        task_id: Uuid,
        enabled: bool,
    ) -> Result<ScheduledTask, RuntimeError> {
        let existing = self
            .inner
            .store
            .read(move |store| store.get_scheduled_task(task_id))
            .await?;
        let now_ms = now_epoch_millis();
        let (lifecycle, next_run_at) = if enabled {
            let normalized = normalize_and_validate_schedule(&existing.schedule, now_ms, true)?;
            let next = compute_next_run_at(&normalized, now_ms)?;
            (ScheduledTaskLifecycleStatus::Active, next)
        } else {
            let lifecycle = if existing.lifecycle_status == ScheduledTaskLifecycleStatus::Completed
            {
                ScheduledTaskLifecycleStatus::Completed
            } else {
                ScheduledTaskLifecycleStatus::Paused
            };
            (lifecycle, None)
        };
        let updated = self
            .inner
            .store
            .write(move |store| {
                store.set_scheduled_task_enabled(task_id, enabled, lifecycle, next_run_at, now_ms)
            })
            .await?;
        self.notify_changed(Some(updated.id));
        Ok(updated)
    }

    /// Hard-deletes a scheduled task and cascades its persisted run ledger.
    pub async fn delete(&self, task_id: Uuid) -> Result<bool, RuntimeError> {
        let deleted = self
            .inner
            .store
            .write(move |store| store.delete_scheduled_task(task_id))
            .await?;
        if deleted {
            self.notify_changed(Some(task_id));
        }
        Ok(deleted)
    }

    /// Spawns one already-claimed task execution and waits until its `Running` row is persisted.
    async fn spawn_claimed_run(
        &self,
        task: ScheduledTask,
        trigger: ScheduledTaskRunTrigger,
        scheduled_for_ms: Option<i64>,
        next_run_at_update: Option<Option<i64>>,
    ) -> Uuid {
        let task_id = task.id;
        let run_id = Uuid::new_v4();
        let inner = Arc::clone(&self.inner);
        let (persisted_tx, persisted_rx) = tokio::sync::oneshot::channel::<()>();
        self.inner.task_tracker.spawn(async move {
            let mut tx_opt = Some(persisted_tx);
            let inner_for_release = Arc::clone(&inner);
            let _ = execute_claimed_run(
                inner.runner_ctx.clone(),
                task,
                trigger,
                scheduled_for_ms,
                next_run_at_update,
                Arc::clone(&inner.pre_turn_count),
                Arc::clone(&inner.active_pre_turns),
                run_id,
                || {
                    inner.due_cache_gen.fetch_add(1, Ordering::AcqRel);
                    *inner.cached_earliest_due.lock().expect("lock poisoned") = None;
                    let _ = inner.changed_tx.send(ScheduledTasksChangedEvent {
                        task_id: Some(task_id),
                    });
                    if let Some(tx) = tx_opt.take() {
                        let _ = tx.send(());
                    }
                },
                move || {
                    inner_for_release
                        .active_task_ids
                        .lock()
                        .expect("lock poisoned")
                        .remove(&task_id);
                },
            )
            .await;
            inner
                .active_task_ids
                .lock()
                .expect("lock poisoned")
                .remove(&task_id);
            inner.due_cache_gen.fetch_add(1, Ordering::AcqRel);
            *inner.cached_earliest_due.lock().expect("lock poisoned") = None;
            let _ = inner.changed_tx.send(ScheduledTasksChangedEvent {
                task_id: Some(task_id),
            });
            inner.wakeup.notify_one();
        });
        let _ = persisted_rx.await;
        run_id
    }

    /// Triggers an immediate manual run without consuming one-shot schedules or advancing `next_run_at`.
    pub async fn run_now(&self, task_id: Uuid) -> Result<Uuid, RuntimeError> {
        let task = self
            .inner
            .store
            .read(move |store| store.get_scheduled_task(task_id))
            .await?;
        if !self.try_claim_task(task_id) {
            return Err(RuntimeError::ScheduledTask(
                ScheduledTaskError::AlreadyRunning,
            ));
        }
        Ok(self
            .spawn_claimed_run(task, ScheduledTaskRunTrigger::Manual, None, None)
            .await)
    }

    /// Recomputes `next_run_at` for enabled tasks tracking the host local timezone after a timezone change.
    pub async fn recompute_local_timezone_schedules(
        &self,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tasks = self.list(None).await?;
        let mut updates = Vec::new();
        for task in tasks {
            if !task.enabled {
                continue;
            }
            if matches!(
                &task.schedule,
                TaskSchedule::FixedTime { timezone: None, .. }
            ) && let Ok(next) = compute_next_run_at(&task.schedule, now_ms)
            {
                updates.push((task.id, next));
            }
        }
        if !updates.is_empty() {
            self.inner
                .store
                .write(move |store| store.update_scheduled_task_next_run(&updates))
                .await?;
            self.notify_changed(None);
        }
        Ok(())
    }

    /// Evaluates due scheduled tasks at `now_ms`, catching up within misfire grace or recording skips.
    pub async fn tick(&self, now_ms: i64) -> Result<(), RuntimeError> {
        self.tick_with_grace_credit(now_ms, 0).await
    }

    /// Evaluates due scheduled tasks at `now_ms`, crediting OS wake-settle time back to misfire grace.
    pub async fn tick_with_grace_credit(
        &self,
        now_ms: i64,
        grace_credit_ms: i64,
    ) -> Result<(), RuntimeError> {
        if self.inner.shutdown.is_cancelled() {
            return Ok(());
        }
        let due = self
            .inner
            .store
            .read(move |store| store.list_due_scheduled_tasks(now_ms))
            .await?;
        let credit = grace_credit_ms.max(0);
        for task in due {
            let Some(due_at) = task.next_run_at else {
                continue;
            };
            let effective_lateness = now_ms.saturating_sub(due_at).saturating_sub(credit);
            if effective_lateness > self.inner.policy.misfire_grace_ms {
                self.record_missed_window_skip(&task, due_at, now_ms)
                    .await?;
                continue;
            }
            if !self.try_claim_task(task.id) {
                continue;
            }
            let next_slot = compute_next_run_at(&task.schedule, now_ms).ok().flatten();
            let _ = self
                .spawn_claimed_run(
                    task,
                    ScheduledTaskRunTrigger::Scheduled,
                    Some(due_at),
                    Some(next_slot),
                )
                .await;
        }
        Ok(())
    }

    /// Records a `MissedWindow` skip and advances `next_run_at` (or completes an expired one-shot task).
    async fn record_missed_window_skip(
        &self,
        task: &ScheduledTask,
        due_at: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let is_once = matches!(task.schedule, TaskSchedule::Once { .. });
        let next_slot = compute_next_run_at(&task.schedule, now_ms).ok().flatten();
        let lifecycle_update = is_once.then_some((false, ScheduledTaskLifecycleStatus::Completed));
        let row = InsertScheduledTaskRunRow {
            id: Uuid::new_v4(),
            task_id: task.id,
            trigger_kind: ScheduledTaskRunTrigger::Scheduled,
            scheduled_for_ms: Some(due_at),
            status: ScheduledTaskRunStatus::Skipped,
            skip_reason: Some(ScheduledTaskSkipReason::MissedWindow),
            gate_exit_code: None,
            gate_output: None,
            error_message: Some("Scheduled window expired while Pamu was inactive".to_string()),
            thread_id: None,
            turn_id: None,
            started_at: now_ms,
            completed_at: Some(now_ms),
            next_run_at_update: Some(next_slot),
            lifecycle_update,
        };
        let policy = self.inner.policy;
        self.inner
            .store
            .write(move |store| store.insert_scheduled_task_run_and_prune(&row, policy))
            .await?;
        self.invalidate_due_cache();
        let _ = self.inner.changed_tx.send(ScheduledTasksChangedEvent {
            task_id: Some(task.id),
        });
        Ok(())
    }

    /// Atomically marks `task_id` active to prevent duplicate overlapping runs.
    fn try_claim_task(&self, task_id: Uuid) -> bool {
        self.inner
            .active_task_ids
            .lock()
            .expect("lock poisoned")
            .insert(task_id)
    }

    /// Validates user-supplied fields and computes normalized storage row values outside SQLite.
    fn validate_task_write_row(
        &self,
        id: Uuid,
        existing: Option<&ScheduledTask>,
        fields: TaskWriteFields,
        now_ms: i64,
    ) -> Result<InsertScheduledTaskRow, RuntimeError> {
        let title = normalize_and_validate_task_title(&fields.title)?;
        let has_non_text_tokens = !fields.references.is_empty()
            || !super::runner::extract_skills_from_rich_prompt_json(
                fields.rich_prompt_json.as_deref(),
            )
            .is_empty();
        validate_task_prompt(&fields.prompt, has_non_text_tokens)?;
        validate_task_rich_payload(fields.rich_prompt_json.as_deref(), &fields.references)?;
        let gate_command = normalize_and_validate_gate_command(fields.gate_command.as_deref())?;
        let schedule = normalize_and_validate_schedule(&fields.schedule, now_ms, fields.enabled)?;
        let provider_spec = self
            .inner
            .runner_ctx
            .runtime
            .resolve_instance_for_scheduled_task(&fields.instance_id)?;
        let (lifecycle_status, next_run_at) = if fields.enabled {
            (
                ScheduledTaskLifecycleStatus::Active,
                compute_next_run_at(&schedule, now_ms)?,
            )
        } else {
            (ScheduledTaskLifecycleStatus::Paused, None)
        };
        let bound_thread_id = resolve_retained_bound_thread(existing, &fields);

        Ok(InsertScheduledTaskRow {
            id,
            workspace_id: fields.workspace_id,
            title,
            prompt: fields.prompt,
            rich_prompt_json: fields.rich_prompt_json,
            references: fields.references,
            enabled: fields.enabled,
            lifecycle_status,
            schedule,
            destination_mode: fields.destination_mode,
            bound_thread_id,
            worktree_config: fields.worktree_config,
            provider: provider_spec.provider,
            instance_id: fields.instance_id,
            model_id: fields
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            reasoning_effort: fields
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            permission_mode: fields.permission_mode,
            gate_command,
            next_run_at,
            now_ms,
        })
    }
}

/// Internal unified field bundle shared by create and update validation.
struct TaskWriteFields {
    workspace_id: Uuid,
    title: String,
    prompt: String,
    rich_prompt_json: Option<String>,
    references: Vec<pamu_provider_api::WorkspaceReference>,
    schedule: TaskSchedule,
    destination_mode: ScheduledTaskDestinationMode,
    worktree_config: ScheduledTaskWorktreeConfig,
    instance_id: String,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    permission_mode: pamu_provider_api::PermissionMode,
    gate_command: Option<String>,
    enabled: bool,
}

/// Retains an existing bound thread only when destination, workspace, and worktree target match.
fn resolve_retained_bound_thread(
    existing: Option<&ScheduledTask>,
    fields: &TaskWriteFields,
) -> Option<Uuid> {
    let prev = existing?;
    if fields.destination_mode == ScheduledTaskDestinationMode::NewThread {
        return None;
    }
    if prev.workspace_id != fields.workspace_id
        || prev.destination_mode != fields.destination_mode
        || prev.worktree_config != fields.worktree_config
    {
        return None;
    }
    prev.bound_thread_id
}
