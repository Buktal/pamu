//! Prevents OS idle sleep while agent turns are actively executing, plus a 60-second grace window
//! after the last turn finishes so queued follow-ups or approvals do not lose system responsiveness.

use std::{
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use pamu_agent_runtime::{AgentRuntime, ScheduledTaskService, diagnostics, diagnostics::stage};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot};

use crate::host::DesktopHost;

/// Grace period kept awake after active turn count transitions from non-zero back to zero.
pub const KEEP_AWAKE_GRACE_PERIOD: Duration = Duration::from_secs(60);

/// Deterministic state machine tracking whether the host should hold an OS keep-awake assertion.
#[derive(Debug, Default)]
pub struct KeepAwakeTracker {
    held: bool,
    grace_until: Option<Instant>,
}

impl KeepAwakeTracker {
    /// Evaluates active turn count at `now` and returns whether keep-awake should be held.
    pub fn evaluate(&mut self, active_turns: usize, now: Instant) -> bool {
        if active_turns > 0 {
            self.held = true;
            self.grace_until = None;
            return true;
        }
        if !self.held {
            return false;
        }
        let deadline = *self
            .grace_until
            .get_or_insert_with(|| now + KEEP_AWAKE_GRACE_PERIOD);
        if now < deadline {
            true
        } else {
            self.held = false;
            self.grace_until = None;
            false
        }
    }

    /// Returns the exact instant when the active grace window expires, or `None` when not in grace.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.grace_until
    }
}

/// Control messages sent to the dedicated OS thread owning `keepawake::KeepAwake`.
enum WorkerCommand {
    Acquire(oneshot::Sender<bool>),
    Release,
    Shutdown,
}

/// Cross-platform sleep-prevention controller pinned to a single dedicated OS thread.
/// Pinning acquire and drop to one OS thread ensures Windows thread-local `SetThreadExecutionState`
/// never expires prematurely on worker pool churn or leaks across threads.
pub(super) struct OsSleepGuard {
    active: bool,
    app_name: String,
    app_identifier: String,
    tx: Option<mpsc::Sender<WorkerCommand>>,
    worker: Option<JoinHandle<()>>,
}

impl OsSleepGuard {
    /// Creates a sleep guard tagged with the running app's product name and bundle identifier.
    pub(super) fn new(app_name: String, app_identifier: String) -> Self {
        Self {
            active: false,
            app_name,
            app_identifier,
            tx: None,
            worker: None,
        }
    }

    /// Drops a dead/closed worker handle so subsequent ticks can respawn cleanly.
    fn reset_closed_worker(&mut self) {
        self.tx = None;
        self.active = false;
        if let Some(join) = self.worker.take() {
            drop(join);
        }
    }

    /// Spawns the dedicated keep-awake OS thread on first demand.
    fn ensure_worker(&mut self) -> Option<&mpsc::Sender<WorkerCommand>> {
        if self.tx.is_none() {
            let (tx, mut rx) = mpsc::channel::<WorkerCommand>(4);
            let app_name = self.app_name.clone();
            let app_identifier = self.app_identifier.clone();
            let handle = thread::Builder::new()
                .name("pamu-keep-awake".into())
                .spawn(move || {
                    let mut held: Option<keepawake::KeepAwake> = None;
                    let mut logged_failure = false;
                    while let Some(cmd) = rx.blocking_recv() {
                        match cmd {
                            WorkerCommand::Acquire(reply) => {
                                if held.is_none() {
                                    match keepawake::Builder::default()
                                        .idle(true)
                                        .reason("Pamu agent turn in progress")
                                        .app_name(&app_name)
                                        .app_reverse_domain(&app_identifier)
                                        .create()
                                    {
                                        Ok(handle) => {
                                            held = Some(handle);
                                            logged_failure = false;
                                        }
                                        Err(_) => {
                                            if !logged_failure {
                                                diagnostics::failure(
                                                    stage::HOST,
                                                    "无法获取系统防休眠锁",
                                                );
                                                logged_failure = true;
                                            }
                                        }
                                    }
                                }
                                let _ = reply.send(held.is_some());
                            }
                            WorkerCommand::Release => {
                                held.take();
                            }
                            WorkerCommand::Shutdown => {
                                held.take();
                                break;
                            }
                        }
                    }
                    drop(held);
                });
            match handle {
                Ok(join) => {
                    self.tx = Some(tx);
                    self.worker = Some(join);
                }
                Err(_) => {
                    diagnostics::failure(stage::HOST, "无法启动系统防休眠工作线程");
                    return None;
                }
            }
        }
        self.tx.as_ref()
    }

    /// Acquires or releases the OS idle-sleep assertion matching `next` without blocking Tokio workers.
    pub(super) async fn set_active(&mut self, next: bool) {
        if next == self.active {
            return;
        }
        if next {
            let Some(tx) = self.ensure_worker().cloned() else {
                return;
            };
            let (reply_tx, reply_rx) = oneshot::channel();
            if tx.send(WorkerCommand::Acquire(reply_tx)).await.is_err() {
                self.reset_closed_worker();
                return;
            }
            match reply_rx.await {
                Ok(true) => self.active = true,
                Ok(false) => {}
                Err(_) => self.reset_closed_worker(),
            }
        } else {
            if let Some(tx) = self.tx.clone()
                && tx.send(WorkerCommand::Release).await.is_err()
            {
                self.reset_closed_worker();
                return;
            }
            self.active = false;
        }
    }

    /// Releases any active assertion and joins the dedicated OS thread off the async runtime.
    pub(super) async fn shutdown(mut self) {
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(WorkerCommand::Shutdown).await;
        }
        self.active = false;
        if let Some(join) = self.worker.take() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = join.join();
            })
            .await;
        }
    }
}

/// Spawns an event-driven background monitor syncing OS sleep prevention with runtime thread activity
/// and exact grace-deadline expiration (zero idle polling).
pub(super) fn spawn_keep_awake_monitor(
    app: &AppHandle,
    runtime: AgentRuntime,
    scheduled_tasks: ScheduledTaskService,
) {
    let app_identifier = app.config().identifier.clone();
    let app_name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Pamu".to_string());
    let host = app.state::<DesktopHost>();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(async move {
        let mut tracker = KeepAwakeTracker::default();
        let mut guard = OsSleepGuard::new(app_name, app_identifier);
        // Subscribe before reading initial active_turn_count so no transition is missed.
        let mut activity_rx = runtime.subscribe_thread_activity();
        let mut schedule_rx = scheduled_tasks.subscribe_changed();
        loop {
            let active =
                runtime.active_turn_count().await + scheduled_tasks.active_pre_turn_count();
            let hold = tracker.evaluate(active, Instant::now());
            guard.set_active(hold).await;

            match tracker.next_deadline() {
                Some(deadline) => {
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {}
                        recv = activity_rx.recv() => {
                            if matches!(recv, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                                break;
                            }
                        }
                        recv = schedule_rx.recv() => {
                            if matches!(recv, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                                break;
                            }
                        }
                    }
                }
                None => {
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        recv = activity_rx.recv() => {
                            if matches!(recv, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                                break;
                            }
                        }
                        recv = schedule_rx.recv() => {
                            if matches!(recv, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                                break;
                            }
                        }
                    }
                }
            }
        }
        guard.shutdown().await;
    });
}
