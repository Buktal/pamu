//! Coordinates desktop window close, explicit quit confirmation, bounded 15-second shutdown,
//! child process tree reclamation, and startup recovery reporting.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{diagnostics, diagnostics::stage, model::RuntimeExitSummary};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;
use tokio::sync::{Mutex, Notify, OwnedMutexGuard};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use super::{
    native_failure::show_native_exit_confirmation,
    startup::focus_main_window,
    window::{MAIN_WINDOW, persist_current_window_state},
};
use crate::{
    host::DesktopHost,
    ipc::events::{ExitPromptEvent, ExitSettlingEvent},
};

/// Total wall-clock budget for explicit desktop exit settlement (includes bounded `data_action` wait).
pub const EXIT_TOTAL_BUDGET: Duration = Duration::from_secs(15);
/// Bounded share of `EXIT_TOTAL_BUDGET` waiting for any in-flight cold restore/reset action before tearing down runtime.
const EXIT_DATA_ACTION_WAIT: Duration = Duration::from_secs(4);
/// Bounded time waiting for the frontend to flush pending drafts before runtime shutdown.
pub(crate) const DRAFT_FLUSH_ACK_BUDGET: Duration = Duration::from_millis(500);
/// Bounded time waiting for the frontend to acknowledge an emitted exit confirmation dialog.
const EXIT_PROMPT_ACK_BUDGET: Duration = Duration::from_millis(800);
/// Interval refreshing live exit-blocker counts while the exit confirmation dialog remains open.
const EXIT_PROMPT_REFRESH_INTERVAL: Duration = Duration::from_secs(1);
/// Hard failsafe watchdog deadline strictly after `EXIT_TOTAL_BUDGET` so graceful exit completes first.
const EXIT_WATCHDOG_BUDGET: Duration = Duration::from_secs(17);
#[cfg(windows)]
const SESSION_END_BUDGET: Duration = Duration::from_secs(4);
#[cfg(windows)]
const SESSION_END_DATA_ACTION_WAIT: Duration = Duration::from_secs(2);

const PHASE_IDLE: u8 = 0;
const PHASE_PROMPTING: u8 = 1;
const PHASE_SHUTTING_DOWN: u8 = 2;
const PHASE_INSTALLING_UPDATE: u8 = 3;
const PHASE_READY_TO_EXIT: u8 = 4;

/// Decision produced when evaluating a desktop exit request against runtime task state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExitRequestDecision {
    AlreadyShuttingDown,
    AlreadyPrompting,
    ShutdownImmediately,
    Prompt(Box<RuntimeExitSummary>),
    NativePrompt(Box<RuntimeExitSummary>),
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
    host_settled: AtomicBool,
    draft_flush: AckLatch,
    exit_prompt: AckLatch,
    host_settlement: Mutex<()>,
    shutdown_token: CancellationToken,
    background_tasks: TaskTracker,
    data_action: Arc<Mutex<()>>,
}

impl ExitCoordinator {
    /// Admits one data preparation action while normal shutdown remains available.
    pub(crate) fn try_begin_data_action(&self) -> Option<OwnedMutexGuard<()>> {
        if self.is_shutting_down() {
            return None;
        }
        self.data_action.clone().try_lock_owned().ok()
    }

    /// Evaluates an exit request against runtime active work,
    /// transitioning `IDLE -> PROMPTING` when confirmation is required (via WebView or native fallback).
    pub fn evaluate_exit_request(
        &self,
        runtime_summary: RuntimeExitSummary,
        ui_ready: bool,
    ) -> ExitRequestDecision {
        if self.is_shutting_down() {
            return ExitRequestDecision::AlreadyShuttingDown;
        }
        let summary = runtime_summary;
        if !summary.has_pending_work() {
            return ExitRequestDecision::ShutdownImmediately;
        }
        if !self.begin_prompt() {
            return if self.is_shutting_down() {
                ExitRequestDecision::AlreadyShuttingDown
            } else {
                ExitRequestDecision::AlreadyPrompting
            };
        }
        if ui_ready {
            ExitRequestDecision::Prompt(Box::new(summary))
        } else {
            ExitRequestDecision::NativePrompt(Box::new(summary))
        }
    }

    /// Reports whether an exit confirmation prompt is currently active.
    pub fn is_prompting(&self) -> bool {
        self.phase.load(Ordering::Acquire) == PHASE_PROMPTING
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

    /// Resets the exit-prompt acknowledgement before emitting `ExitPromptEvent`.
    pub(crate) fn reset_exit_prompt_ack(&self) {
        self.exit_prompt.reset();
    }

    /// Records that the frontend rendered the exit confirmation dialog.
    pub fn ack_exit_prompt(&self) {
        self.exit_prompt.ack();
    }

    /// Waits up to `budget` for the frontend exit-prompt acknowledgement.
    pub(crate) async fn wait_for_exit_prompt_ack(&self, budget: Duration) -> bool {
        self.exit_prompt.wait(budget).await
    }

    // Transitions from IDLE into PROMPTING when active work requires confirmation.
    pub fn begin_prompt(&self) -> bool {
        self.phase
            .compare_exchange(
                PHASE_IDLE,
                PHASE_PROMPTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // Cancels an active exit confirmation prompt if shutdown has not started.
    pub fn cancel_prompt(&self) -> bool {
        self.phase
            .compare_exchange(
                PHASE_PROMPTING,
                PHASE_IDLE,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // Claims shutdown ownership once from either IDLE or PROMPTING; returns false if already shutting down.
    pub fn begin_shutdown(&self) -> bool {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            if !matches!(current, PHASE_IDLE | PHASE_PROMPTING) {
                return false;
            }
            match self.phase.compare_exchange_weak(
                current,
                PHASE_SHUTTING_DOWN,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(observed) => current = observed,
            }
        }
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

/// Marks the coordinator ready for immediate exit before fatal startup/UI termination.
pub fn allow_immediate_exit(app: &AppHandle) {
    app.state::<DesktopHost>().exit.mark_ready_to_exit();
}

/// Schedules the bilingual native exit confirmation dialog summarizing all active blockers.
fn show_native_exit_prompt(host: &AppHandle, summary: &RuntimeExitSummary) {
    let active_turns = summary.active_turns.len();
    let pending = summary.pending_interactions.len();
    let other_jobs = summary.active_worktree_creations.len()
        + summary.active_checkpoint_restores.len()
        + summary.active_git_deliveries.len()
        + summary.active_compactions.len();
    let native_host = host.clone();
    let _ = host.run_on_main_thread(move || {
        show_native_exit_confirmation(&native_host, active_turns, pending, other_jobs);
    });
}

/// Refreshes the open WebView exit prompt every second and proceeds to shutdown once work clears.
fn spawn_exit_prompt_refresh_loop(host: AppHandle, runtime: pamu_agent_runtime::AgentRuntime) {
    let shutdown = host.state::<DesktopHost>().exit.shutdown_token();
    let refresh_host = host.clone();
    host.state::<DesktopHost>()
        .exit
        .track_background_task(async move {
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = tokio::time::sleep(EXIT_PROMPT_REFRESH_INTERVAL) => {}
                }
                if !refresh_host.state::<DesktopHost>().exit.is_prompting() {
                    break;
                }
                let next = runtime.exit_summary().await;
                if !refresh_host.state::<DesktopHost>().exit.is_prompting() {
                    break;
                }
                if !next.has_pending_work() {
                    execute_shutdown(refresh_host);
                    break;
                }
                let _ = ExitPromptEvent(next).emit_to(&refresh_host, MAIN_WINDOW);
            }
        });
}

/// Evaluates whether active work exists and either starts bounded shutdown immediately or prompts the user.
pub fn request_exit(app: &AppHandle) {
    let host_state = app.state::<DesktopHost>();
    if host_state.exit.is_shutting_down() {
        return;
    }

    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        let runtime = {
            let desktop = host.state::<DesktopHost>();
            desktop.services().map(|services| services.runtime.clone())
        };
        let Some(runtime) = runtime else {
            execute_shutdown(host);
            return;
        };

        let ui_ready = host.state::<DesktopHost>().startup.is_ready();
        let runtime_summary = runtime.exit_summary().await;
        let (summary, native_only) = {
            let desktop = host.state::<DesktopHost>();
            match desktop
                .exit
                .evaluate_exit_request(runtime_summary, ui_ready)
            {
                ExitRequestDecision::AlreadyShuttingDown => return,
                ExitRequestDecision::AlreadyPrompting => {
                    let show_host = host.clone();
                    let _ = host.run_on_main_thread(move || {
                        focus_main_window(&show_host);
                    });
                    return;
                }
                ExitRequestDecision::ShutdownImmediately => {
                    execute_shutdown(host);
                    return;
                }
                ExitRequestDecision::Prompt(summary) => (summary, false),
                ExitRequestDecision::NativePrompt(summary) => (summary, true),
            }
        };

        let show_host = host.clone();
        let _ = host.run_on_main_thread(move || {
            focus_main_window(&show_host);
        });
        if native_only {
            show_native_exit_prompt(&host, &summary);
            return;
        }
        host.state::<DesktopHost>().exit.reset_exit_prompt_ack();
        if ExitPromptEvent(*summary.clone())
            .emit_to(&host, MAIN_WINDOW)
            .is_err()
        {
            show_native_exit_prompt(&host, &summary);
            return;
        }
        let acked = host
            .state::<DesktopHost>()
            .exit
            .wait_for_exit_prompt_ack(EXIT_PROMPT_ACK_BUDGET)
            .await;
        if !host.state::<DesktopHost>().exit.is_prompting() {
            return;
        }
        if !acked {
            show_native_exit_prompt(&host, &summary);
            return;
        }
        spawn_exit_prompt_refresh_loop(host, runtime);
    });
}

/// Runs the bounded 15-second shutdown sequence once: wait briefly for frontend draft flush ACK,
/// stop accepting new work, wait for graceful runtime settlement, reclaim verified child process
/// trees, clear run marker, and exit.
pub fn execute_shutdown(app: AppHandle) {
    let host = app.state::<DesktopHost>();
    if !host.exit.begin_shutdown() {
        return;
    }
    host.exit.reset_draft_flush_ack();
    let should_wait_draft_flush = host.startup.is_ready();

    diagnostics::info(stage::EXIT, "开始执行安全退出");
    let _ = ExitSettlingEvent(()).emit_to(&app, MAIN_WINDOW);

    let (watchdog_tx, watchdog_rx) = std::sync::mpsc::channel::<()>();
    let watchdog_app = app.clone();
    // Run the hard failsafe on a dedicated OS thread so Tokio worker starvation or deadlock cannot defeat it.
    let _ = std::thread::Builder::new()
        .name("pamu-exit-watchdog".into())
        .spawn(move || {
            if matches!(
                watchdog_rx.recv_timeout(EXIT_WATCHDOG_BUDGET),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ) {
                let reclaimed = pamu_adapters::reclaim_managed_processes();
                diagnostics::failure(
                    stage::EXIT,
                    if reclaimed > 0 {
                        "退出总预算到期，已强制回收残留子进程"
                    } else {
                        "退出总预算到期，强制结束宿主进程"
                    },
                );
                clear_run_marker(&watchdog_app);
                super::tray::remove_system_tray(&watchdog_app);
                tauri_plugin_single_instance::destroy(&watchdog_app);
                log::logger().flush();
                std::process::exit(0);
            }
        });

    tauri::async_runtime::spawn(async move {
        let exit_deadline = tokio::time::Instant::now() + EXIT_TOTAL_BUDGET;
        if should_wait_draft_flush {
            let _ = app
                .state::<DesktopHost>()
                .exit
                .wait_for_draft_flush(DRAFT_FLUSH_ACK_BUDGET)
                .await;
        }
        // Wait briefly for any in-flight cold restore/reset commit within the shared EXIT_TOTAL_BUDGET.
        let data_action = app.state::<DesktopHost>().exit.data_action.clone();
        let _data_guard = tokio::time::timeout(EXIT_DATA_ACTION_WAIT, data_action.lock()).await;
        let remaining = exit_deadline.saturating_duration_since(tokio::time::Instant::now());
        settle_host_resources_bounded(&app, remaining).await;
        let _ = watchdog_tx.send(());

        super::tray::remove_system_tray(&app);
        app.state::<DesktopHost>().exit.mark_ready_to_exit();
        diagnostics::info(stage::EXIT, "安全退出结算完成");
        log::logger().flush();
        app.exit(0);
    });
}

/// Clears the active run marker idempotently, logging a diagnostic failure if removal errors.
fn clear_run_marker(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
    if let Some(marker) = host
        .services()
        .and_then(|services| services.run_marker.as_ref())
        && marker.finish().is_err()
    {
        diagnostics::failure(stage::EXIT, "无法清除本次运行标记");
    }
}

/// Persists main window geometry on the main thread and settles all host resources once under `budget`.
pub(crate) async fn settle_host_resources_bounded(app: &AppHandle, budget: Duration) {
    settle_host_resources_bounded_inner(app, budget, true).await;
}

/// Settles all host resources once under `budget`, optionally scheduling window persistence on the
/// main thread (disabled when the caller already persists synchronously on the main thread).
async fn settle_host_resources_bounded_inner(
    app: &AppHandle,
    budget: Duration,
    schedule_window_save: bool,
) {
    let host = app.state::<DesktopHost>();
    if host.exit.is_host_settled() {
        return;
    }

    let settlement = async {
        if schedule_window_save {
            let flush_host = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(window) = flush_host.get_window(MAIN_WINDOW) {
                    persist_current_window_state(&window);
                }
            });
        }
        settle_and_reclaim_host_resources_inner(app, schedule_window_save).await;
    };
    if tokio::time::timeout(budget, host.exit.settle_host_once(settlement))
        .await
        .is_err()
    {
        let reclaimed = pamu_adapters::reclaim_managed_processes();
        diagnostics::failure(
            stage::EXIT,
            if reclaimed > 0 {
                "退出结算总预算到期，已强制回收残留子进程"
            } else {
                "退出结算总预算到期，已跳过剩余等待"
            },
        );
        clear_run_marker(app);
        log::logger().flush();
        host.exit.mark_host_settled();
    }
}

// Stops live IPC streams, drains local MCP transports, cancels active auth flows, settles runtime sessions within the 9s window, reclaims verified children, and clears RunMarker.
async fn settle_and_reclaim_host_resources_inner(app: &AppHandle, close_child_webviews: bool) {
    let host = app.state::<DesktopHost>();
    if let Some(services) = host.services() {
        services.thread_subscriptions.cancel_all();
        services.terminal_subscriptions.cancel_all();
        services.codex_auth_watcher.stop();
        services.mcp_host.shutdown(Duration::from_secs(2)).await;
    }
    if let Some(degraded) = host.take_degraded_mcp_pipe() {
        degraded.shutdown(Duration::from_secs(1)).await;
    }
    host.antigravity_auth.cancel_all();
    host.browser_preview.shutdown(close_child_webviews);
    host.exit
        .cancel_and_drain_background_tasks(Duration::from_secs(2))
        .await;

    if let Some(services) = host.services() {
        let outcome = services.runtime.shutdown().await;
        if !outcome.graceful || outcome.forced_turns > 0 {
            diagnostics::info(stage::EXIT, "运行时关闭超时，已强制结算在途轮次");
        }
    }

    let reclaimed = pamu_adapters::reclaim_managed_processes();
    if reclaimed > 0 {
        diagnostics::info(stage::EXIT, "已回收残留的受管子进程树");
    }

    clear_run_marker(app);
}

/// Performs synchronous safety-net cleanup if `RunEvent::Exit` fires without going through `execute_shutdown`.
pub fn finalize_on_host_exit(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
    if !host.exit.is_ready_to_exit() && !host.exit.is_host_settled() {
        host.exit.begin_shutdown();
        // Persist window geometry synchronously on the main thread before `block_on` blocks the event loop.
        if let Some(window) = app.get_window(MAIN_WINDOW) {
            persist_current_window_state(&window);
        }
        tauri::async_runtime::block_on(async {
            let exit_deadline = tokio::time::Instant::now() + EXIT_TOTAL_BUDGET;
            let _data_guard =
                tokio::time::timeout(EXIT_DATA_ACTION_WAIT, host.exit.data_action.lock()).await;
            let remaining = exit_deadline.saturating_duration_since(tokio::time::Instant::now());
            settle_host_resources_bounded_inner(app, remaining, false).await;
        });
    }
    super::tray::remove_system_tray(app);
    diagnostics::info(stage::EXIT, "Pamu 进程已退出");
    log::logger().flush();
}

/// Settles a confirmed OS logout or shutdown without prompting or blocking beyond the session-end budget.
#[cfg(windows)]
pub(super) fn settle_system_session_end(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
    if host.exit.is_ready_to_exit() {
        return;
    }
    host.exit.begin_shutdown();
    // Save window geometry synchronously here because `block_on` holds the Win32 UI thread until exit.
    if let Some(window) = app.get_window(MAIN_WINDOW) {
        persist_current_window_state(&window);
    }
    diagnostics::info(stage::EXIT, "系统会话结束，开始限时结算");
    tauri::async_runtime::block_on(async {
        let session_deadline = tokio::time::Instant::now() + SESSION_END_BUDGET;
        // Wait briefly for any in-flight cold restore/reset commit within the shared SESSION_END_BUDGET.
        let _data_guard =
            tokio::time::timeout(SESSION_END_DATA_ACTION_WAIT, host.exit.data_action.lock()).await;
        let remaining = session_deadline.saturating_duration_since(tokio::time::Instant::now());
        settle_host_resources_bounded_inner(app, remaining, false).await;
    });
    super::tray::remove_system_tray(app);
    host.exit.mark_ready_to_exit();
    tauri_plugin_single_instance::destroy(app);
    log::logger().flush();
    app.exit(0);
}

const RESTART_DELAY: Duration = Duration::from_millis(120);

/// Flushes logs, removes tray icon, releases the single-instance lock, marks ready to exit, and exits or restarts.
pub(crate) fn schedule_host_transition(app: &AppHandle, exit_only: bool) {
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESTART_DELAY).await;
        log::logger().flush();
        super::tray::remove_system_tray(&host);
        tauri_plugin_single_instance::destroy(&host);
        allow_immediate_exit(&host);
        if exit_only {
            host.exit(0);
        } else {
            host.restart();
        }
    });
}
