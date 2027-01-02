//! Single-transition desktop exit state machine, active data-action guard, acknowledgement latches,
//! and platform window-close classification shared across window, menu, updater, and IPC handlers.

use std::{
    sync::{
        Arc, Mutex as SyncMutex,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::model::RuntimeExitSummary;
use tokio::sync::{Mutex, Notify, OwnedMutexGuard};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

/// Total wall-clock budget for explicit desktop exit settlement (includes bounded `data_action` wait).
pub const EXIT_TOTAL_BUDGET: Duration = Duration::from_secs(15);
/// Bounded share of `EXIT_TOTAL_BUDGET` waiting for any in-flight cold restore/reset action before tearing down runtime.
pub(super) const EXIT_DATA_ACTION_WAIT: Duration = Duration::from_secs(4);
/// Bounded time waiting for the frontend to flush pending drafts before runtime shutdown.
pub(crate) const DRAFT_FLUSH_ACK_BUDGET: Duration = Duration::from_millis(500);
/// Bounded time waiting for a visible frontend window to acknowledge an emitted exit confirmation dialog.
pub(crate) const EXIT_PROMPT_ACK_BUDGET: Duration = Duration::from_millis(800);
/// Extended ACK budget when waking a hidden or minimized main window whose WebView may be throttled.
pub(crate) const EXIT_PROMPT_HIDDEN_WAKE_ACK_BUDGET: Duration = Duration::from_millis(2_500);
/// Interval refreshing live exit-blocker counts while the exit confirmation dialog remains open.
pub(super) const EXIT_PROMPT_REFRESH_INTERVAL: Duration = Duration::from_secs(1);
/// Hard failsafe watchdog deadline strictly after `EXIT_TOTAL_BUDGET` so graceful exit completes first.
pub(super) const EXIT_WATCHDOG_BUDGET: Duration = Duration::from_secs(17);
#[cfg(windows)]
pub(super) const SESSION_END_BUDGET: Duration = Duration::from_secs(4);
#[cfg(windows)]
pub(super) const SESSION_END_DATA_ACTION_WAIT: Duration = Duration::from_secs(2);

const PHASE_IDLE: u8 = 0;
const PHASE_PROMPTING: u8 = 1;
const PHASE_SHUTTING_DOWN: u8 = 2;
const PHASE_INSTALLING_UPDATE: u8 = 3;
const PHASE_READY_TO_EXIT: u8 = 4;

/// Selects the exit-prompt ACK budget, widening it when waking a hidden or minimized main window.
pub(crate) const fn exit_prompt_ack_budget(window_was_hidden_or_minimized: bool) -> Duration {
    if window_was_hidden_or_minimized {
        EXIT_PROMPT_HIDDEN_WAKE_ACK_BUDGET
    } else {
        EXIT_PROMPT_ACK_BUDGET
    }
}

/// Decision produced when evaluating an external desktop exit request against active host/runtime work.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExitRequestDecision {
    AlreadyShuttingDown,
    AlreadyPrompting,
    DataActionInProgress,
    ShutdownImmediately,
    Prompt {
        prompt_id: u64,
        summary: Box<RuntimeExitSummary>,
    },
    NativePrompt {
        prompt_id: u64,
        summary: Box<RuntimeExitSummary>,
    },
}

/// RAII guard holding single-flight data-action ownership while intercepting external exit requests.
/// Clears `active` while still holding `_mutex_guard` so subsequent holders can never observe a stale false.
pub(crate) struct DataActionGuard {
    _mutex_guard: OwnedMutexGuard<()>,
    active: Arc<AtomicBool>,
}

impl Drop for DataActionGuard {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
    }
}

/// Lost-wakeup-safe single-bit acknowledgement latch shared across draft flush and exit prompts.
#[derive(Default)]
struct AckLatch {
    acked: AtomicBool,
    notify: Notify,
}

impl AckLatch {
    fn reset(&self) {
        self.acked.store(false, Ordering::Release);
    }

    fn ack(&self) {
        self.acked.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    async fn wait(&self, budget: Duration) -> bool {
        if self.acked.load(Ordering::Acquire) {
            return true;
        }
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.acked.load(Ordering::Acquire) {
            return true;
        }
        let _ = tokio::time::timeout(budget, notified).await;
        self.acked.load(Ordering::Acquire)
    }
}

/// Determines how closing the main window behaves per platform and fullscreen state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowCloseBehavior {
    /// macOS fullscreen: exit native fullscreen first to avoid leaving an empty black Space.
    LeaveFullScreen,
    /// macOS normal window: hide to Dock so background turns stay alive until explicit Quit.
    HideWindow,
    /// Windows and Linux single-window shell: route through the unified exit barrier.
    RequestExit,
}

/// Classifies main-window close semantics across macOS Dock hide and Windows/Linux `closeToTray`.
pub fn classify_window_close(
    is_macos: bool,
    is_fullscreen: bool,
    close_to_tray: bool,
    tray_available: bool,
) -> WindowCloseBehavior {
    if is_macos {
        return if is_fullscreen {
            WindowCloseBehavior::LeaveFullScreen
        } else {
            WindowCloseBehavior::HideWindow
        };
    }
    if close_to_tray && tray_available {
        WindowCloseBehavior::HideWindow
    } else {
        WindowCloseBehavior::RequestExit
    }
}

/// Owns the single-transition desktop exit state machine for runtime and host task settlement
/// shared across window, menu, updater, and IPC handlers.
#[derive(Default)]
pub struct ExitCoordinator {
    phase: AtomicU8,
    next_prompt_id: AtomicU64,
    active_prompt_id: AtomicU64,
    prompt_lock: SyncMutex<()>,
    host_settled: AtomicBool,
    draft_flush: AckLatch,
    exit_prompt: AckLatch,
    host_settlement: Mutex<()>,
    shutdown_token: CancellationToken,
    background_tasks: TaskTracker,
    data_action: Arc<Mutex<()>>,
    data_action_active: Arc<AtomicBool>,
}

impl ExitCoordinator {
    /// Admits one data action while `PHASE_IDLE`, rejecting concurrent data actions, exit prompts, or shutdown.
    pub(crate) fn try_begin_data_action(&self) -> Option<DataActionGuard> {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if self.phase.load(Ordering::Acquire) != PHASE_IDLE {
            return None;
        }
        let mutex_guard = self.data_action.clone().try_lock_owned().ok()?;
        self.data_action_active.store(true, Ordering::Release);
        Some(DataActionGuard {
            _mutex_guard: mutex_guard,
            active: Arc::clone(&self.data_action_active),
        })
    }

    /// Reports whether a single-flight backup, restore, reset, or update-install data action is active.
    pub fn is_data_action_active(&self) -> bool {
        self.data_action_active.load(Ordering::Acquire)
    }

    /// Returns a clone of the data-action mutex for bounded shutdown draining on OS signal or forced exit.
    pub(super) fn data_action_mutex(&self) -> Arc<Mutex<()>> {
        Arc::clone(&self.data_action)
    }

    /// Evaluates an external exit request against active data actions and runtime work, transitioning
    /// `IDLE -> PROMPTING` with a monotonic `prompt_id` when confirmation is required.
    pub fn evaluate_exit_request(
        &self,
        runtime_summary: RuntimeExitSummary,
        ui_ready: bool,
    ) -> ExitRequestDecision {
        if self.is_shutting_down() {
            return ExitRequestDecision::AlreadyShuttingDown;
        }
        if self.is_data_action_active() {
            return ExitRequestDecision::DataActionInProgress;
        }
        if !runtime_summary.has_pending_work() {
            return ExitRequestDecision::ShutdownImmediately;
        }
        let Some(prompt_id) = self.begin_prompt() else {
            return if self.is_shutting_down() {
                ExitRequestDecision::AlreadyShuttingDown
            } else if self.is_data_action_active() {
                ExitRequestDecision::DataActionInProgress
            } else {
                ExitRequestDecision::AlreadyPrompting
            };
        };
        if ui_ready {
            ExitRequestDecision::Prompt {
                prompt_id,
                summary: Box::new(runtime_summary),
            }
        } else {
            ExitRequestDecision::NativePrompt {
                prompt_id,
                summary: Box::new(runtime_summary),
            }
        }
    }

    /// Reports whether an exit confirmation prompt is currently active.
    pub fn is_prompting(&self) -> bool {
        self.phase.load(Ordering::Acquire) == PHASE_PROMPTING
    }

    /// Reports whether `prompt_id` matches the currently active exit confirmation prompt.
    pub fn is_prompting_id(&self, prompt_id: u64) -> bool {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        self.is_prompting() && self.active_prompt_id.load(Ordering::Acquire) == prompt_id
    }

    /// Resets the draft-flush acknowledgement before emitting `ExitSettlingEvent`.
    pub(crate) fn reset_draft_flush_ack(&self) {
        self.draft_flush.reset();
    }

    /// Records that the frontend finished flushing pending drafts before shutdown.
    pub fn ack_draft_flush(&self) {
        self.draft_flush.ack();
    }

    /// Waits up to `budget` for the frontend draft-flush acknowledgement.
    pub(crate) async fn wait_for_draft_flush(&self, budget: Duration) -> bool {
        self.draft_flush.wait(budget).await
    }

    /// Records that the frontend rendered the exit confirmation dialog matching `prompt_id`.
    /// Ignores stale acknowledgements for superseded or dismissed prompts.
    pub fn ack_exit_prompt(&self, prompt_id: u64) -> bool {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if !self.is_prompting() || self.active_prompt_id.load(Ordering::Acquire) != prompt_id {
            return false;
        }
        self.exit_prompt.ack();
        true
    }

    /// Waits up to `budget` for the frontend exit-prompt acknowledgement.
    pub(crate) async fn wait_for_exit_prompt_ack(&self, budget: Duration) -> bool {
        self.exit_prompt.wait(budget).await
    }

    /// Transitions `IDLE -> PROMPTING` when no data action is active, returning a monotonic non-zero prompt ID.
    pub fn begin_prompt(&self) -> Option<u64> {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if self.phase.load(Ordering::Acquire) != PHASE_IDLE || self.is_data_action_active() {
            return None;
        }
        let prompt_id = self.next_prompt_id.fetch_add(1, Ordering::AcqRel) + 1;
        self.active_prompt_id.store(prompt_id, Ordering::Release);
        self.exit_prompt.reset();
        self.phase.store(PHASE_PROMPTING, Ordering::Release);
        Some(prompt_id)
    }

    /// Transfers an active WebView prompt to the native fallback dialog under a fresh monotonic ID,
    /// invalidating any late ACK, cancel, or confirm IPC calls carrying `expected_prompt_id`.
    pub fn handoff_prompt_to_native(&self, expected_prompt_id: u64) -> Option<u64> {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if !self.is_prompting()
            || self.active_prompt_id.load(Ordering::Acquire) != expected_prompt_id
        {
            return None;
        }
        let native_id = self.next_prompt_id.fetch_add(1, Ordering::AcqRel) + 1;
        self.active_prompt_id.store(native_id, Ordering::Release);
        self.exit_prompt.reset();
        Some(native_id)
    }

    /// Cancels an active exit confirmation prompt matching `prompt_id` if shutdown has not started.
    pub fn cancel_prompt_for(&self, prompt_id: u64) -> bool {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if !self.is_prompting() || self.active_prompt_id.load(Ordering::Acquire) != prompt_id {
            return false;
        }
        self.active_prompt_id.store(0, Ordering::Release);
        self.phase.store(PHASE_IDLE, Ordering::Release);
        true
    }

    /// Confirms an active exit prompt matching `prompt_id` and transitions strictly `PROMPTING -> SHUTTING_DOWN`.
    pub fn try_confirm_prompt(&self, prompt_id: u64) -> bool {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if !self.is_prompting() || self.active_prompt_id.load(Ordering::Acquire) != prompt_id {
            return false;
        }
        self.active_prompt_id.store(0, Ordering::Release);
        self.phase.store(PHASE_SHUTTING_DOWN, Ordering::Release);
        true
    }

    /// Shared `IDLE | PROMPTING -> SHUTTING_DOWN` claim optionally guarded against active data actions.
    fn claim_shutdown(&self, block_on_data_action: bool) -> bool {
        let _guard = self.prompt_lock.lock().expect("exit prompt lock poisoned");
        if block_on_data_action && self.is_data_action_active() {
            return false;
        }
        if !matches!(
            self.phase.load(Ordering::Acquire),
            PHASE_IDLE | PHASE_PROMPTING
        ) {
            return false;
        }
        self.active_prompt_id.store(0, Ordering::Release);
        self.phase.store(PHASE_SHUTTING_DOWN, Ordering::Release);
        true
    }

    /// Claims shutdown ownership for internal cold-restart, update, or OS-signal paths without blocking
    /// on the caller's own active `DataActionGuard`.
    pub fn begin_shutdown(&self) -> bool {
        self.claim_shutdown(false)
    }

    /// Claims shutdown ownership for external user exit requests, rejecting while any data action holds its guard.
    pub fn begin_external_shutdown(&self) -> bool {
        self.claim_shutdown(true)
    }

    // Transitions from SHUTTING_DOWN into INSTALLING_UPDATE once host resources are settled so ExitRequested stays guarded during installer handoff.
    pub(crate) fn enter_update_install(&self) -> bool {
        self.phase
            .compare_exchange(
                PHASE_SHUTTING_DOWN,
                PHASE_INSTALLING_UPDATE,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // Marks shutdown complete so Tauri's ExitRequested and CloseRequested allow immediate exit.
    pub fn mark_ready_to_exit(&self) {
        self.phase.store(PHASE_READY_TO_EXIT, Ordering::Release);
    }

    // Records that host runtime resources, subscriptions, and RunMarker have already been settled.
    pub(crate) fn mark_host_settled(&self) {
        self.host_settled.store(true, Ordering::Release);
    }

    /// Completes host cleanup once before any exit entry point reports settlement.
    pub(crate) async fn settle_host_once(&self, task: impl std::future::Future<Output = ()>) {
        let _settlement = self.host_settlement.lock().await;
        if self.is_host_settled() {
            return;
        }
        task.await;
        self.mark_host_settled();
    }

    // Returns whether host resources have already been settled during exit or update preparation.
    pub fn is_host_settled(&self) -> bool {
        self.host_settled.load(Ordering::Acquire)
    }

    // Returns whether shutdown or update installation handoff is already running or finished.
    pub fn is_shutting_down(&self) -> bool {
        matches!(
            self.phase.load(Ordering::Acquire),
            PHASE_SHUTTING_DOWN | PHASE_INSTALLING_UPDATE | PHASE_READY_TO_EXIT
        )
    }

    // Returns whether the host may allow OS window close and process exit without interception.
    pub fn is_ready_to_exit(&self) -> bool {
        self.phase.load(Ordering::Acquire) == PHASE_READY_TO_EXIT
    }

    /// Returns the shared cancellation token triggered once host shutdown begins.
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown_token.clone()
    }

    /// Spawns a lifecycle background task tracked until shutdown cancellation and bounded drain,
    /// returning its `JoinHandle` for callers that also support per-key replacement/abort.
    pub fn track_background_task<F>(&self, future: F) -> tauri::async_runtime::JoinHandle<()>
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let tracked = self.background_tasks.track_future(future);
        tauri::async_runtime::spawn(tracked)
    }

    /// Cancels all tracked lifecycle tasks and waits up to `budget` for them to exit cleanly.
    pub(crate) async fn cancel_and_drain_background_tasks(&self, budget: Duration) {
        self.shutdown_token.cancel();
        self.background_tasks.close();
        let _ = tokio::time::timeout(budget, self.background_tasks.wait()).await;
    }
}
