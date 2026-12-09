//! Global single-writer FIFO serial execution queue for built-in provider installs and upgrades.
//! Coordinates bounded queueing (`MAX_QUEUED_TASKS`), cancellation, 64 KiB log snapshots,
//! post-success probe invalidation, and desktop exit barriers.

mod runner;
#[cfg(test)]
mod tests;

use std::{
    collections::VecDeque,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    host_contracts::{
        BuiltinDriver, InstallAction, InstallStage, InstallTaskHandle, InstallTaskSummary,
        InstallationConflictSummary, InstallerSnapshot, ManualUpdateGuidance,
        ProviderInstallProgressEvent,
    },
    model::ProviderStatus,
};
use tokio::sync::{Notify, oneshot};
use uuid::Uuid;

use super::{
    channels::{CommandSpec, TargetPlatform, build_install_command},
    discovery::resolve_upgrade_plan,
    node_check::{ensure_npm_and_node_available, verify_node_requirement_for_upgrade},
    process::{ProcessRunConfig, StreamCollector},
};

/// Default bounded wait budget used by the desktop exit barrier when cancelling active installs.
pub const EXIT_BARRIER_WAIT_BUDGET: Duration = Duration::from_secs(4);

/// Explicit upper bound on pending installer/upgrade tasks accepted by `InstallerEngine`.
pub const MAX_QUEUED_TASKS: usize = 16;

/// Event sink receiving every progress and terminal transition emitted by `InstallerEngine`.
pub type EventSink = Arc<dyn Fn(ProviderInstallProgressEvent) + Send + Sync>;

/// Post-success hook invoked after an install or upgrade succeeds to invalidate cached probes/catalogs
/// and optionally return a freshly probed `ProviderStatus`.
pub type PostSuccessHook = Arc<
    dyn Fn(
            BuiltinDriver,
            Option<String>,
        ) -> Pin<Box<dyn Future<Output = Option<ProviderStatus>> + Send>>
        + Send
        + Sync,
>;

/// Planned execution outcome produced before spawning a subprocess.
#[derive(Clone, Debug)]
pub enum ResolvedExecution {
    Run(CommandSpec),
    ManualOnly(ManualUpdateGuidance),
}

/// Strategy trait resolving an install or upgrade request into a `ResolvedExecution` (or pre-flight error).
pub trait TaskPlanResolver: Send + Sync {
    /// Resolves command and performs pre-flight checks (e.g. npm/node availability, `engines.node`).
    fn resolve(
        &self,
        driver: BuiltinDriver,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>>;
}

/// Production plan resolver delegating to `channels`, `discovery`, and `node_check`.
#[derive(Default)]
pub struct DefaultPlanResolver;

impl TaskPlanResolver for DefaultPlanResolver {
    /// Resolves official install or classified in-place upgrade commands with pre-flight Node checks.
    fn resolve(
        &self,
        driver: BuiltinDriver,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>> {
        Box::pin(async move {
            match action {
                InstallAction::Install => {
                    let cmd = build_install_command(driver, TargetPlatform::current());
                    if cmd.requires_node_npm {
                        ensure_npm_and_node_available(cmd.prepend_path_dir.as_deref()).await?;
                    }
                    Ok(ResolvedExecution::Run(cmd))
                }
                InstallAction::Upgrade => {
                    let classified = resolve_upgrade_plan(driver, configured_binary.as_deref())?;
                    if let Some(guidance) = classified.manual_guidance {
                        return Ok(ResolvedExecution::ManualOnly(guidance));
                    }
                    let cmd = classified.upgrade_command.ok_or_else(|| {
                        format!("未能为 {} 解析可用的原地升级命令", driver.display_name())
                    })?;
                    if classified.requires_node_version_check {
                        verify_node_requirement_for_upgrade(
                            driver,
                            classified.anchor_bin_dir.as_deref(),
                        )
                        .await?;
                    }
                    Ok(ResolvedExecution::Run(cmd))
                }
                InstallAction::Uninstall => Err(format!(
                    "{} 卸载请经智能体市场安全卸载流程执行",
                    driver.display_name()
                )),
            }
        })
    }
}

/// Outcome produced by a custom marketplace post-success hook (refreshed status + upgrade conflict check).
#[derive(Clone, Debug, Default)]
pub struct CustomPostSuccessOutcome {
    pub refreshed_status: Option<ProviderStatus>,
    pub post_upgrade_conflict: Option<InstallationConflictSummary>,
}

/// Async post-success hook attached to a custom marketplace install, upgrade, or safe uninstall task.
pub type CustomPostSuccessHook =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = CustomPostSuccessOutcome> + Send>> + Send + Sync>;

/// Request bundle for enqueueing a pre-resolved marketplace task onto the global serial queue.
pub struct CustomInstallRequest {
    pub driver: String,
    pub target_id: String,
    pub display_name: String,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub execution: ResolvedExecution,
    pub post_success: Option<CustomPostSuccessHook>,
}

/// Execution payload stored inside a `QueuedJob`, supporting both built-in and marketplace targets.
pub(super) enum JobExecutionKind {
    Builtin {
        driver: BuiltinDriver,
        configured_binary: Option<PathBuf>,
    },
    Custom {
        display_name: String,
        execution: ResolvedExecution,
        post_success: Option<CustomPostSuccessHook>,
    },
}

/// Internal queued job descriptor waiting for the global serial slot.
pub(super) struct QueuedJob {
    pub(super) summary: InstallTaskSummary,
    pub(super) kind: JobExecutionKind,
}

/// Live active task state owned by the worker loop.
pub(super) struct ActiveJob {
    pub(super) summary: InstallTaskSummary,
    pub(super) cancel_tx: Option<oneshot::Sender<()>>,
    pub(super) collector: Arc<Mutex<StreamCollector>>,
}

/// Guarded mutable queue state for `InstallerEngine`.
#[derive(Default)]
pub(super) struct QueueState {
    pub(super) active: Option<ActiveJob>,
    pub(super) queued: VecDeque<QueuedJob>,
    pub(super) recent: Option<(InstallTaskSummary, Vec<String>, bool)>,
    pub(super) shutting_down: bool,
    pub(super) worker_running: bool,
}

/// Host-independent global serial installer engine enforcing single active execution,
/// bounded FIFO queueing, cancellation, bounded logs, and clean shutdown settlement.
#[derive(Clone)]
pub struct InstallerEngine {
    pub(super) inner: Arc<EngineInner>,
}

pub(super) struct EngineInner {
    pub(super) state: Mutex<QueueState>,
    pub(super) idle_notify: Notify,
    pub(super) resolver: Arc<dyn TaskPlanResolver>,
    pub(super) run_config: ProcessRunConfig,
    pub(super) sink: Mutex<Option<EventSink>>,
    pub(super) post_success: Mutex<Option<PostSuccessHook>>,
}

impl Default for InstallerEngine {
    /// Creates an `InstallerEngine` wired to `DefaultPlanResolver` and default execution bounds.
    fn default() -> Self {
        Self::new(Arc::new(DefaultPlanResolver), ProcessRunConfig::default())
    }
}

impl InstallerEngine {
    /// Creates an engine with custom plan resolution and process execution bounds.
    pub fn new(resolver: Arc<dyn TaskPlanResolver>, run_config: ProcessRunConfig) -> Self {
        Self {
            inner: Arc::new(EngineInner {
                state: Mutex::new(QueueState::default()),
                idle_notify: Notify::new(),
                resolver,
                run_config,
                sink: Mutex::new(None),
                post_success: Mutex::new(None),
            }),
        }
    }

    /// Installs or replaces the progress event sink (e.g. Tauri `AppHandle::emit_to`).
    pub fn set_event_sink(&self, sink: EventSink) {
        let mut guard = self
            .inner
            .sink
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(sink);
    }

    /// Installs or replaces the post-success cache invalidation / probe refresh hook.
    pub fn set_post_success_hook(&self, hook: PostSuccessHook) {
        let mut guard = self
            .inner
            .post_success
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(hook);
    }

    /// Enqueues a built-in provider install or upgrade task on the global serial queue,
    /// rejecting new tasks once pending items reach `MAX_QUEUED_TASKS`.
    pub fn enqueue(
        &self,
        driver: BuiltinDriver,
        instance_id: Option<String>,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Result<InstallTaskHandle, String> {
        self.enqueue_internal(
            driver.as_str().into(),
            driver.as_str().into(),
            instance_id,
            action,
            JobExecutionKind::Builtin {
                driver,
                configured_binary,
            },
        )
    }

    /// Enqueues a pre-resolved marketplace install, upgrade, or safe uninstall task on the
    /// same global serial FIFO queue (`MAX_QUEUED_TASKS`, 64 KiB rolling log, exit barrier).
    pub fn enqueue_custom(
        &self,
        request: CustomInstallRequest,
    ) -> Result<InstallTaskHandle, String> {
        self.enqueue_internal(
            request.driver,
            request.target_id,
            request.instance_id,
            request.action,
            JobExecutionKind::Custom {
                display_name: request.display_name,
                execution: request.execution,
                post_success: request.post_success,
            },
        )
    }

    /// Shared bounded FIFO queue admission logic for built-in and marketplace jobs.
    fn enqueue_internal(
        &self,
        driver: String,
        target_id: String,
        instance_id: Option<String>,
        action: InstallAction,
        kind: JobExecutionKind,
    ) -> Result<InstallTaskHandle, String> {
        let task_id = Uuid::new_v4().to_string();
        let now = now_ms();

        let (handle, should_spawn_worker, queued_event) = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.shutting_down {
                return Err("应用正在退出，无法启动新的安装或升级任务".into());
            }

            // Count both queued and active jobs so the 16-task cap is deterministic regardless of worker scheduling.
            let pending_count = state.queued.len() + usize::from(state.active.is_some());
            if pending_count >= MAX_QUEUED_TASKS {
                return Err(format!(
                    "安装/更新队列已达上限（最多 {MAX_QUEUED_TASKS} 个待执行任务），请等待当前任务完成或取消后再试"
                ));
            }

            let is_busy =
                state.worker_running || state.active.is_some() || !state.queued.is_empty();
            let initial_stage = if is_busy {
                InstallStage::Queued
            } else {
                InstallStage::Running
            };
            let queue_position = if !is_busy {
                0
            } else if state.active.is_some() {
                state.queued.len() + 1
            } else {
                // Worker has been spawned to pop queued[0] as the active job, so this job sits behind it.
                state.queued.len()
            };
            let summary = InstallTaskSummary {
                task_id: task_id.clone(),
                driver: driver.clone(),
                target_id: Some(target_id.clone()),
                instance_id: instance_id.clone(),
                action,
                stage: initial_stage,
                last_message: is_busy.then(|| "排队等待前一个安装或升级任务完成…".to_string()),
                error: None,
                manual_fallback: None,
                started_at_ms: now,
                updated_at_ms: now,
            };

            state.queued.push_back(QueuedJob {
                summary: summary.clone(),
                kind,
            });

            let spawn = if !state.worker_running {
                state.worker_running = true;
                true
            } else {
                false
            };

            let queued_event = is_busy.then(|| ProviderInstallProgressEvent {
                task_id: task_id.clone(),
                driver: driver.clone(),
                target_id: Some(target_id.clone()),
                instance_id: instance_id.clone(),
                action,
                stage: InstallStage::Queued,
                message: summary.last_message.clone(),
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                post_upgrade_conflict: None,
                timestamp_ms: now,
            });

            let handle = InstallTaskHandle {
                task_id,
                driver,
                target_id: Some(target_id),
                instance_id,
                action,
                stage: initial_stage,
                queue_position,
            };
            (handle, spawn, queued_event)
        };

        if let Some(event) = queued_event {
            self.emit(event);
        }

        if should_spawn_worker {
            let engine = self.clone();
            tokio::spawn(async move {
                engine.run_worker_loop().await;
            });
        }

        Ok(handle)
    }

    /// Cancels a queued or currently running task by `task_id`, returning `true` if matched.
    pub fn cancel(&self, task_id: &str) -> bool {
        let mut cancelled_queued: Option<InstallTaskSummary> = None;

        {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(active) = state.active.as_mut()
                && active.summary.task_id == task_id
            {
                if let Some(tx) = active.cancel_tx.take() {
                    let _ = tx.send(());
                }
                return true;
            }

            if let Some(pos) = state
                .queued
                .iter()
                .position(|job| job.summary.task_id == task_id)
                && let Some(mut job) = state.queued.remove(pos)
            {
                job.summary.stage = InstallStage::Cancelled;
                job.summary.updated_at_ms = now_ms();
                job.summary.last_message = Some("已取消排队任务".into());
                cancelled_queued = Some(job.summary);
            }
        }

        if let Some(summary) = cancelled_queued {
            self.emit(ProviderInstallProgressEvent {
                task_id: summary.task_id,
                driver: summary.driver,
                target_id: summary.target_id,
                instance_id: summary.instance_id,
                action: summary.action,
                stage: InstallStage::Cancelled,
                message: summary.last_message,
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                post_upgrade_conflict: None,
                timestamp_ms: summary.updated_at_ms,
            });
            return true;
        }

        false
    }

    /// Returns a point-in-time snapshot of active, queued, and recent tasks plus bounded 64 KiB logs.
    pub fn snapshot(&self) -> InstallerSnapshot {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let active = state.active.as_ref().map(|job| job.summary.clone());
        let queued = state.queued.iter().map(|job| job.summary.clone()).collect();
        let (recent, log_lines, log_truncated) = if let Some(ref active_job) = state.active {
            let collector = active_job
                .collector
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (
                state.recent.as_ref().map(|(s, _, _)| s.clone()),
                collector.logs.lines(),
                collector.logs.is_truncated(),
            )
        } else if let Some((ref summary, ref lines, truncated)) = state.recent {
            (Some(summary.clone()), lines.clone(), truncated)
        } else {
            (None, Vec::new(), false)
        };

        InstallerSnapshot {
            active,
            queued,
            recent,
            log_lines,
            log_truncated,
        }
    }

    /// Stops accepting new tasks, cancels all queued and active jobs, and waits up to `budget`
    /// for active subprocess trees to terminate cleanly during desktop exit.
    pub async fn cancel_all_and_wait(&self, budget: Duration) {
        let drained_events: Vec<ProviderInstallProgressEvent> = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.shutting_down = true;
            let now = now_ms();
            let mut events = Vec::new();
            while let Some(mut job) = state.queued.pop_front() {
                job.summary.stage = InstallStage::Cancelled;
                job.summary.updated_at_ms = now;
                events.push(ProviderInstallProgressEvent {
                    task_id: job.summary.task_id,
                    driver: job.summary.driver,
                    target_id: job.summary.target_id,
                    instance_id: job.summary.instance_id,
                    action: job.summary.action,
                    stage: InstallStage::Cancelled,
                    message: Some("应用正在退出，已取消排队任务".into()),
                    error: None,
                    manual_fallback: None,
                    refreshed_status: None,
                    post_upgrade_conflict: None,
                    timestamp_ms: now,
                });
            }
            if let Some(active) = state.active.as_mut()
                && let Some(tx) = active.cancel_tx.take()
            {
                let _ = tx.send(());
            }
            events
        };

        for event in drained_events {
            self.emit(event);
        }

        let deadline = tokio::time::Instant::now() + budget;
        loop {
            let notified = self.inner.idle_notify.notified();
            let is_idle = {
                let state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !state.worker_running && state.active.is_none()
            };
            if is_idle {
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }
}

/// Returns the current Unix epoch timestamp in milliseconds.
pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
