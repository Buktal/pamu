//! Serial worker loop and per-job subprocess execution helpers for `InstallerEngine`.

use std::sync::{Arc, Mutex};

use pamu_agent_runtime::{
    host_contracts::{
        BuiltinDriver, InstallAction, InstallStage, InstallTaskSummary,
        InstallationConflictSummary, ManualUpdateGuidance, ProviderInstallProgressEvent,
    },
    model::ProviderStatus,
};
use tokio::sync::oneshot;

use super::{
    super::{
        process::{ProcessOutcome, StreamCollector, run_managed_command},
        progress::{MAX_LOG_BYTES, scrub_secrets},
    },
    ActiveJob, CustomPostSuccessHook, CustomPostSuccessOutcome, InstallerEngine, JobExecutionKind,
    QueuedJob, ResolvedExecution, now_ms,
};

/// Metadata bundle committed when any installer/upgrade/uninstall job reaches a terminal stage.
struct TerminalOutcome {
    task_id: String,
    driver: String,
    target_id: Option<String>,
    instance_id: Option<String>,
    action: InstallAction,
    stage: InstallStage,
    message: Option<String>,
    error: Option<String>,
    manual_fallback: Option<ManualUpdateGuidance>,
    refreshed_status: Option<ProviderStatus>,
    post_upgrade_conflict: Option<InstallationConflictSummary>,
}

/// Returns the user-facing display label for a queued job regardless of built-in or marketplace origin.
fn job_display_name(kind: &JobExecutionKind) -> String {
    match kind {
        JobExecutionKind::Builtin { driver, .. } => driver.display_name().to_string(),
        JobExecutionKind::Custom { display_name, .. } => display_name.clone(),
    }
}

/// Builds the starting progress message for `action` and `display_name`.
fn action_running_message(action: InstallAction, display_name: &str) -> String {
    match action {
        InstallAction::Install => format!("正在安装 {display_name}…"),
        InstallAction::Upgrade => format!("正在更新 {display_name}…"),
        InstallAction::Uninstall => format!("正在卸载 {display_name}…"),
    }
}

/// Builds the completion message for `action` and `display_name`.
fn action_succeeded_message(action: InstallAction, display_name: &str) -> String {
    match action {
        InstallAction::Install => format!("{display_name} 安装完成"),
        InstallAction::Upgrade => format!("{display_name} 更新完成"),
        InstallAction::Uninstall => format!("{display_name} 卸载完成"),
    }
}

impl InstallerEngine {
    /// Drains queued jobs strictly one by one until empty, guaranteeing global serial execution.
    pub(super) async fn run_worker_loop(&self) {
        loop {
            let next = {
                let mut state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if state.shutting_down {
                    state.active = None;
                    state.worker_running = false;
                    self.inner.idle_notify.notify_waiters();
                    return;
                }
                match state.queued.pop_front() {
                    Some(mut job) => {
                        let (cancel_tx, cancel_rx) = oneshot::channel();
                        let collector = Arc::new(Mutex::new(StreamCollector::new(
                            self.inner.run_config.max_log_bytes.min(MAX_LOG_BYTES),
                            self.inner.run_config.throttle_interval,
                        )));
                        let display_name = job_display_name(&job.kind);
                        job.summary.stage = InstallStage::Running;
                        job.summary.updated_at_ms = now_ms();
                        job.summary.last_message =
                            Some(action_running_message(job.summary.action, &display_name));
                        state.active = Some(ActiveJob {
                            summary: job.summary.clone(),
                            cancel_tx: Some(cancel_tx),
                            collector: collector.clone(),
                        });
                        Some((job, cancel_rx, collector))
                    }
                    None => {
                        state.active = None;
                        state.worker_running = false;
                        self.inner.idle_notify.notify_waiters();
                        return;
                    }
                }
            };

            let Some((job, cancel_rx, collector)) = next else {
                return;
            };
            self.execute_single_job(job, cancel_rx, collector).await;
        }
    }

    /// Resolves a job's concrete execution command and optional post-success hook.
    async fn resolve_job_execution(
        &self,
        kind: JobExecutionKind,
        action: InstallAction,
    ) -> Result<
        (
            String,
            ResolvedExecution,
            Option<BuiltinDriver>,
            Option<CustomPostSuccessHook>,
        ),
        String,
    > {
        match kind {
            JobExecutionKind::Builtin {
                driver,
                configured_binary,
            } => {
                let resolved = self
                    .inner
                    .resolver
                    .resolve(driver, action, configured_binary)
                    .await?;
                Ok((
                    driver.display_name().to_string(),
                    resolved,
                    Some(driver),
                    None,
                ))
            }
            JobExecutionKind::Custom {
                display_name,
                execution,
                post_success,
            } => Ok((display_name, execution, None, post_success)),
        }
    }
}

/// Identifies one queued/running installer job across progress, output, and terminal events.
#[derive(Clone)]
struct JobIdentity {
    task_id: String,
    driver: String,
    target_id: Option<String>,
    instance_id: Option<String>,
    action: InstallAction,
}

impl JobIdentity {
    /// Builds a terminal outcome pre-populated with this job's correlation identifiers.
    fn terminal(self, stage: InstallStage) -> TerminalOutcome {
        TerminalOutcome {
            task_id: self.task_id,
            driver: self.driver,
            target_id: self.target_id,
            instance_id: self.instance_id,
            action: self.action,
            stage,
            message: None,
            error: None,
            manual_fallback: None,
            refreshed_status: None,
            post_upgrade_conflict: None,
        }
    }
}

impl InstallerEngine {
    /// Executes one active task end-to-end: emits `running`, resolves plan, supervises subprocess,
    /// invokes post-success hook on success, updates `recent`, and emits the terminal event.
    async fn execute_single_job(
        &self,
        job: QueuedJob,
        cancel_rx: oneshot::Receiver<()>,
        collector: Arc<Mutex<StreamCollector>>,
    ) {
        let id = JobIdentity {
            task_id: job.summary.task_id.clone(),
            driver: job.summary.driver.clone(),
            target_id: job.summary.target_id.clone(),
            instance_id: job.summary.instance_id.clone(),
            action: job.summary.action,
        };

        self.emit(ProviderInstallProgressEvent {
            task_id: id.task_id.clone(),
            driver: id.driver.clone(),
            target_id: id.target_id.clone(),
            instance_id: id.instance_id.clone(),
            action: id.action,
            stage: InstallStage::Running,
            message: job.summary.last_message.clone(),
            error: None,
            manual_fallback: None,
            refreshed_status: None,
            post_upgrade_conflict: None,
            timestamp_ms: now_ms(),
        });

        let (display_name, resolved, builtin_driver, custom_hook) =
            match self.resolve_job_execution(job.kind, id.action).await {
                Ok(parts) => parts,
                Err(error) => {
                    let mut outcome = id.terminal(InstallStage::Failed);
                    outcome.error =
                        Some(scrub_secrets(&error, &self.inner.run_config.extra_secrets));
                    self.finish_job(outcome, &collector);
                    return;
                }
            };

        let command_spec = match resolved {
            ResolvedExecution::ManualOnly(guidance) => {
                let mut outcome = id.terminal(InstallStage::Failed);
                outcome.message = Some(guidance.reason.clone());
                outcome.error = Some(guidance.reason.clone());
                outcome.manual_fallback = Some(guidance);
                self.finish_job(outcome, &collector);
                return;
            }
            ResolvedExecution::Run(spec) => spec,
        };

        let on_output = self.build_output_callback(id.clone());
        let outcome = run_managed_command(
            &command_spec,
            self.inner.run_config.clone(),
            cancel_rx,
            collector.clone(),
            on_output,
        )
        .await;

        let terminal = self
            .build_terminal_outcome(id, display_name, builtin_driver, custom_hook, outcome)
            .await;
        self.finish_job(terminal, &collector);
    }

    /// Creates the throttled line-output callback forwarding subprocess stdout/stderr to listeners.
    fn build_output_callback(&self, id: JobIdentity) -> Arc<dyn Fn(String) + Send + Sync> {
        let engine = self.clone();
        Arc::new(move |line| {
            let now = now_ms();
            {
                let mut state = engine
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(active) = state.active.as_mut()
                    && active.summary.task_id == id.task_id
                {
                    active.summary.last_message = Some(line.clone());
                    active.summary.updated_at_ms = now;
                }
            }
            engine.emit(ProviderInstallProgressEvent {
                task_id: id.task_id.clone(),
                driver: id.driver.clone(),
                target_id: id.target_id.clone(),
                instance_id: id.instance_id.clone(),
                action: id.action,
                stage: InstallStage::Output,
                message: Some(line),
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                post_upgrade_conflict: None,
                timestamp_ms: now,
            });
        })
    }

    /// Maps a subprocess `ProcessOutcome` and optional post-success hook into a `TerminalOutcome`.
    async fn build_terminal_outcome(
        &self,
        id: JobIdentity,
        display_name: String,
        builtin_driver: Option<BuiltinDriver>,
        custom_hook: Option<CustomPostSuccessHook>,
        outcome: ProcessOutcome,
    ) -> TerminalOutcome {
        let JobIdentity {
            task_id,
            driver,
            target_id,
            instance_id,
            action,
        } = id;
        match outcome {
            ProcessOutcome::Succeeded => {
                let post = if let Some(hook) = custom_hook {
                    hook().await
                } else if let Some(builtin) = builtin_driver {
                    CustomPostSuccessOutcome {
                        refreshed_status: self
                            .invoke_post_success(builtin, instance_id.clone())
                            .await,
                        post_upgrade_conflict: None,
                    }
                } else {
                    CustomPostSuccessOutcome::default()
                };
                TerminalOutcome {
                    task_id,
                    driver,
                    target_id,
                    instance_id,
                    action,
                    stage: InstallStage::Succeeded,
                    message: Some(action_succeeded_message(action, &display_name)),
                    error: None,
                    manual_fallback: None,
                    refreshed_status: post.refreshed_status,
                    post_upgrade_conflict: post.post_upgrade_conflict,
                }
            }
            ProcessOutcome::Cancelled => TerminalOutcome {
                task_id,
                driver,
                target_id,
                instance_id,
                action,
                stage: InstallStage::Cancelled,
                message: Some("操作已取消".into()),
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                post_upgrade_conflict: None,
            },
            ProcessOutcome::TimedOut { limit } => {
                let err = format!(
                    "操作超时（超过 {} 秒），已终止子进程树",
                    limit.as_secs().max(1)
                );
                TerminalOutcome {
                    task_id,
                    driver,
                    target_id,
                    instance_id,
                    action,
                    stage: InstallStage::Failed,
                    message: Some(err.clone()),
                    error: Some(err),
                    manual_fallback: None,
                    refreshed_status: None,
                    post_upgrade_conflict: None,
                }
            }
            ProcessOutcome::Failed { error, .. } => {
                let safe_error = scrub_secrets(&error, &self.inner.run_config.extra_secrets);
                TerminalOutcome {
                    task_id,
                    driver,
                    target_id,
                    instance_id,
                    action,
                    stage: InstallStage::Failed,
                    message: Some(safe_error.clone()),
                    error: Some(safe_error),
                    manual_fallback: None,
                    refreshed_status: None,
                    post_upgrade_conflict: None,
                }
            }
        }
    }

    /// Commits terminal task metadata into `recent`, clears `active`, and emits the terminal event.
    fn finish_job(&self, outcome: TerminalOutcome, collector: &Arc<Mutex<StreamCollector>>) {
        let now = now_ms();
        let (lines, truncated) = {
            let guard = collector
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (guard.logs.lines(), guard.logs.is_truncated())
        };

        {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let started_at_ms = state
                .active
                .as_ref()
                .map(|a| a.summary.started_at_ms)
                .unwrap_or(now);
            let summary = InstallTaskSummary {
                task_id: outcome.task_id.clone(),
                driver: outcome.driver.clone(),
                target_id: outcome.target_id.clone(),
                instance_id: outcome.instance_id.clone(),
                action: outcome.action,
                stage: outcome.stage,
                last_message: outcome.message.clone(),
                error: outcome.error.clone(),
                manual_fallback: outcome.manual_fallback.clone(),
                started_at_ms,
                updated_at_ms: now,
            };
            state.active = None;
            state.recent = Some((summary, lines, truncated));
        }

        self.emit(ProviderInstallProgressEvent {
            task_id: outcome.task_id,
            driver: outcome.driver,
            target_id: outcome.target_id,
            instance_id: outcome.instance_id,
            action: outcome.action,
            stage: outcome.stage,
            message: outcome.message,
            error: outcome.error,
            manual_fallback: outcome.manual_fallback,
            refreshed_status: outcome.refreshed_status,
            post_upgrade_conflict: outcome.post_upgrade_conflict,
            timestamp_ms: now,
        });
    }

    /// Emits a progress or terminal event to the registered sink, if any.
    pub(super) fn emit(&self, event: ProviderInstallProgressEvent) {
        let sink = {
            self.inner
                .sink
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        if let Some(cb) = sink {
            cb(event);
        }
    }

    /// Invokes the configured built-in post-success hook if registered.
    async fn invoke_post_success(
        &self,
        driver: BuiltinDriver,
        instance_id: Option<String>,
    ) -> Option<ProviderStatus> {
        let hook = {
            self.inner
                .post_success
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        match hook {
            Some(cb) => cb(driver, instance_id).await,
            None => None,
        }
    }
}
