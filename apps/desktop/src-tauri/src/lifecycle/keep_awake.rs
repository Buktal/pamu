//! Prevents OS idle sleep while agent turns are actively executing, plus a 60-second grace window
//! after the last turn finishes so queued follow-ups or approvals do not lose system responsiveness.

use std::{
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use pamu_agent_runtime::{AgentRuntime, diagnostics, diagnostics::stage};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot};

use crate::APP_IDENTIFIER;

use super::exit::ExitCoordinator;

/// Grace period kept awake after active turn count transitions from non-zero back to zero.
pub const KEEP_AWAKE_GRACE_PERIOD: Duration = Duration::from_secs(60);
const POLL_INTERVAL: Duration = Duration::from_secs(5);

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
}

/// Control messages sent to the dedicated OS thread owning `keepawake::KeepAwake`.
enum WorkerCommand {
    Acquire(oneshot::Sender<bool>),
    Release,
    Shutdown,
}

type SleepAcquireFn = Box<dyn FnMut() -> Result<Box<dyn Send>, ()> + Send>;

/// Builds the default platform `keepawake` assertion backend.
fn default_acquire_fn() -> SleepAcquireFn {
    Box::new(|| {
        keepawake::Builder::default()
            .idle(true)
            .reason("Pamu agent turn in progress")
            .app_name("Pamu")
            .app_reverse_domain(APP_IDENTIFIER)
            .create()
            .map(|handle| Box::new(handle) as Box<dyn Send>)
            .map_err(|_| ())
    })
}

/// Cross-platform sleep-prevention controller pinned to a single dedicated OS thread.
/// Pinning acquire and drop to one OS thread ensures Windows thread-local `SetThreadExecutionState`
/// never expires prematurely on worker pool churn or leaks across threads.
#[derive(Default)]
pub(super) struct OsSleepGuard {
    active: bool,
    tx: Option<mpsc::Sender<WorkerCommand>>,
    worker: Option<JoinHandle<()>>,
    acquire_fn: Option<SleepAcquireFn>,
}

impl OsSleepGuard {
    /// Creates an `OsSleepGuard` backed by a custom acquire closure for deterministic tests.
    #[cfg(test)]
    pub(super) fn with_acquire_fn(acquire: SleepAcquireFn) -> Self {
        Self {
            acquire_fn: Some(acquire),
            ..Self::default()
        }
    }

    /// Reports whether this guard currently considers an OS sleep assertion held.
    #[cfg(test)]
    pub(super) fn is_active(&self) -> bool {
        self.active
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
            let mut acquire = self.acquire_fn.take().unwrap_or_else(default_acquire_fn);
            let handle = thread::Builder::new()
                .name("pamu-keep-awake".into())
                .spawn(move || {
                    let mut held: Option<Box<dyn Send>> = None;
                    let mut logged_failure = false;
                    while let Some(cmd) = rx.blocking_recv() {
                        match cmd {
                            WorkerCommand::Acquire(reply) => {
                                if held.is_none() {
                                    match acquire() {
                                        Ok(handle) => {
                                            held = Some(handle);
                                            logged_failure = false;
                                        }
                                        Err(()) => {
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

/// Spawns a cancellable background monitor syncing OS sleep prevention with active runtime turns.
pub(super) fn spawn_keep_awake_monitor(app: &AppHandle, runtime: AgentRuntime) {
    let coordinator = app.state::<ExitCoordinator>();
    let shutdown = coordinator.shutdown_token();
    coordinator.track_background_task(async move {
        let mut tracker = KeepAwakeTracker::default();
        let mut guard = OsSleepGuard::default();
        let mut interval = tokio::time::interval(POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = interval.tick() => {
                    let active = runtime.active_turn_count().await;
                    let hold = tracker.evaluate(active, Instant::now());
                    guard.set_active(hold).await;
                }
            }
        }
        guard.shutdown().await;
    });
}
