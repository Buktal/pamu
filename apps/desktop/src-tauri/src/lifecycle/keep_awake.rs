//! Prevents OS idle sleep while agent turns are actively executing, plus a 60-second grace window
//! after the last turn finishes so queued follow-ups or approvals do not lose system responsiveness.

use std::time::{Duration, Instant};

use pamu_agent_runtime::AgentRuntime;
use tauri::{AppHandle, Manager};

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

/// Platform RAII sleep-prevention guard; automatically releases on drop or explicit `set_active(false)`.
#[derive(Default)]
struct OsSleepGuard {
    active: bool,
    #[cfg(target_os = "macos")]
    child: Option<std::process::Child>,
}

impl OsSleepGuard {
    fn set_active(&mut self, next: bool) {
        if self.active == next {
            return;
        }
        self.active = next;
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Power::{
                ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
            };
            let flags = if next {
                ES_CONTINUOUS | ES_SYSTEM_REQUIRED
            } else {
                ES_CONTINUOUS
            };
            // SAFETY: Win32 thread execution state API takes a plain bitmask and has no pointer preconditions.
            unsafe {
                SetThreadExecutionState(flags);
            }
        }
        #[cfg(target_os = "macos")]
        {
            if next {
                let pid = std::process::id().to_string();
                let mut cmd = pamu_adapter_support::process::std_command(std::path::Path::new(
                    "/usr/bin/caffeinate",
                ));
                cmd.args(["-i", "-w", &pid]);
                self.child = cmd.spawn().ok();
            } else if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for OsSleepGuard {
    fn drop(&mut self) {
        self.set_active(false);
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
                    guard.set_active(hold);
                }
            }
        }
        guard.set_active(false);
    });
}
