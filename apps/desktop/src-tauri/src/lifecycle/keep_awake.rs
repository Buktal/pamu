//! Prevents OS idle sleep while agent turns are actively executing, plus a 60-second grace window
//! after the last turn finishes so queued follow-ups or approvals do not lose system responsiveness.

use std::time::{Duration, Instant};

use pamu_agent_runtime::{AgentRuntime, diagnostics, diagnostics::stage};
use tauri::{AppHandle, Manager};

use super::exit::ExitCoordinator;

const APP_REVERSE_DOMAIN: &str = "win.buktal.pamu";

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

/// Cross-platform RAII sleep-prevention guard backed by `keepawake` (Windows `PowerCreateRequest`,
/// macOS `IOPMAssertion`, Linux D-Bus inhibit); releases cleanly across threads and on drop.
#[derive(Default)]
struct OsSleepGuard {
    handle: Option<keepawake::KeepAwake>,
}

impl OsSleepGuard {
    /// Acquires or releases the OS idle-sleep assertion matching `next` off the Tokio worker thread.
    async fn set_active(&mut self, next: bool) {
        if next && self.handle.is_none() {
            match tokio::task::spawn_blocking(|| {
                keepawake::Builder::default()
                    .idle(true)
                    .reason("Pamu agent turn in progress")
                    .app_name("Pamu")
                    .app_reverse_domain(APP_REVERSE_DOMAIN)
                    .create()
            })
            .await
            {
                Ok(Ok(handle)) => self.handle = Some(handle),
                Ok(Err(_)) => {
                    diagnostics::failure(stage::HOST, "无法获取系统防休眠锁");
                }
                Err(_) => {}
            }
        } else if !next && let Some(handle) = self.handle.take() {
            let _ = tokio::task::spawn_blocking(move || drop(handle)).await;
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
        guard.set_active(false).await;
    });
}
