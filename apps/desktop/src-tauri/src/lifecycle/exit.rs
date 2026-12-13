//! Coordinates desktop window close, explicit quit confirmation, bounded 15-second shutdown,
//! child process tree reclamation, and startup recovery reporting.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

pub use pamu_agent_runtime::host_contracts::{EXIT_PROMPT_EVENT, EXIT_SETTLING_EVENT};
use pamu_agent_runtime::{
    AgentRuntime, diagnostics, diagnostics::stage, model::RuntimeExitSummary,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use super::{
    run_marker::RunMarker,
    startup::{Startup, focus_main_window},
    window::{MAIN_WINDOW, persist_current_window_state},
};
use crate::{
    commands::{runtime::IpcSubscriptions, terminal::TerminalSubscriptions},
    providers::{antigravity_auth::AntigravityAuthManager, codex_auth_watcher::CodexAuthWatcher},
};

/// Total wall-clock budget for explicit desktop exit settlement.
pub const EXIT_TOTAL_BUDGET: Duration = Duration::from_secs(15);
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
    ShutdownImmediately,
    Prompt(Box<RuntimeExitSummary>),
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
    /// transitioning `IDLE -> PROMPTING` when confirmation is required.
    pub fn evaluate_exit_request(
        &self,
        runtime_summary: RuntimeExitSummary,
        ui_ready: bool,
    ) -> ExitRequestDecision {
        if self.is_shutting_down() {
            return ExitRequestDecision::AlreadyShuttingDown;
        }
        let summary = runtime_summary;
        if !summary.has_pending_work() || !ui_ready {
            return ExitRequestDecision::ShutdownImmediately;
        }
        let _ = self.begin_prompt();
        ExitRequestDecision::Prompt(Box::new(summary))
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

    /// Spawns a lifecycle background task tracked until shutdown cancellation and bounded drain.
    pub fn track_background_task<F>(&self, future: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let tracked = self.background_tasks.track_future(future);
        tauri::async_runtime::spawn(tracked);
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
    app.state::<ExitCoordinator>().mark_ready_to_exit();
}

/// Evaluates whether active work exists and either starts bounded shutdown immediately or prompts the user.
pub fn request_exit(app: &AppHandle) {
    let coordinator = app.state::<ExitCoordinator>();
    if coordinator.is_shutting_down() {
        return;
    }

    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(runtime) = host.try_state::<AgentRuntime>() else {
            execute_shutdown(host);
            return;
        };

        let ui_ready = host.state::<Startup>().is_ready();
        let runtime_summary = runtime.exit_summary().await;
        let coordinator = host.state::<ExitCoordinator>();
        let summary = match coordinator.evaluate_exit_request(runtime_summary, ui_ready) {
            ExitRequestDecision::AlreadyShuttingDown => return,
            ExitRequestDecision::ShutdownImmediately => {
                execute_shutdown(host);
                return;
            }
            ExitRequestDecision::Prompt(summary) => summary,
        };

        let show_host = host.clone();
        let _ = host.run_on_main_thread(move || {
            focus_main_window(&show_host);
        });
        if host
            .emit_to(MAIN_WINDOW, EXIT_PROMPT_EVENT, &summary)
            .is_err()
        {
            execute_shutdown(host);
        }
    });
}

/// Runs the bounded 15-second shutdown sequence once: stop accepting new work, wait up to 9s for
/// graceful runtime settlement, forcefully reclaim verified child process trees, clear run marker, and exit.
pub fn execute_shutdown(app: AppHandle) {
    if !app.state::<ExitCoordinator>().begin_shutdown() {
        return;
    }

    diagnostics::info(stage::EXIT, "开始执行安全退出");
    let _ = app.emit_to(MAIN_WINDOW, EXIT_SETTLING_EVENT, ());

    let settled = CancellationToken::new();
    let watchdog_settled = settled.clone();
    let watchdog_app = app.clone();
    // Bounded async failsafe strictly exceeds EXIT_TOTAL_BUDGET so normal settlement finishes first.
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = watchdog_settled.cancelled() => {}
            _ = tokio::time::sleep(EXIT_WATCHDOG_BUDGET) => {
                let reclaimed = pamu_adapters::reclaim_managed_processes();
                diagnostics::failure(
                    stage::EXIT,
                    if reclaimed > 0 {
                        "退出总预算到期，已强制回收残留子进程"
                    } else {
                        "退出总预算到期，强制结束宿主进程"
                    },
                );
                tauri_plugin_single_instance::destroy(&watchdog_app);
                log::logger().flush();
                std::process::exit(0);
            }
        }
    });

    tauri::async_runtime::spawn(async move {
        settle_host_resources_bounded(&app, EXIT_TOTAL_BUDGET).await;
        settled.cancel();

        app.state::<ExitCoordinator>().mark_ready_to_exit();
        diagnostics::info(stage::EXIT, "安全退出结算完成");
        log::logger().flush();
        app.exit(0);
    });
}

/// Persists main window geometry and settles all host resources once under `budget`,
/// falling back to forced child reclamation and RunMarker cleanup if the budget expires.
pub(crate) async fn settle_host_resources_bounded(app: &AppHandle, budget: Duration) {
    let coordinator = app.state::<ExitCoordinator>();
    if coordinator.is_host_settled() {
        return;
    }

    let settlement = async {
        let flush_host = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = flush_host.get_webview_window(MAIN_WINDOW) {
                persist_current_window_state(&window);
            }
        });
        settle_and_reclaim_host_resources(app).await;
    };
    if tokio::time::timeout(budget, coordinator.settle_host_once(settlement))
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
        if let Some(marker) = app.try_state::<RunMarker>()
            && marker.finish().is_err()
        {
            diagnostics::failure(stage::EXIT, "无法清除本次运行标记");
        }
        log::logger().flush();
        coordinator.mark_host_settled();
    }
}

// Stops live IPC streams, cancels active auth flows, settles runtime sessions within the 9s window, reclaims verified children, and clears RunMarker.
pub(crate) async fn settle_and_reclaim_host_resources(app: &AppHandle) {
    if let Some(subscriptions) = app.try_state::<IpcSubscriptions>() {
        subscriptions.cancel_all();
    }
    if let Some(terminal_subscriptions) = app.try_state::<TerminalSubscriptions>() {
        terminal_subscriptions.cancel_all();
    }
    if let Some(auth_manager) = app.try_state::<AntigravityAuthManager>() {
        auth_manager.cancel_all();
    }
    if let Some(watcher) = app.try_state::<CodexAuthWatcher>() {
        watcher.stop();
    }
    if let Some(coordinator) = app.try_state::<ExitCoordinator>() {
        coordinator
            .cancel_and_drain_background_tasks(Duration::from_secs(2))
            .await;
    }

    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        let outcome = runtime.shutdown().await;
        if !outcome.graceful || outcome.forced_turns > 0 {
            diagnostics::info(stage::EXIT, "运行时关闭超时，已强制结算在途轮次");
        }
    }

    let reclaimed = pamu_adapters::reclaim_managed_processes();
    if reclaimed > 0 {
        diagnostics::info(stage::EXIT, "已回收残留的受管子进程树");
    }

    if let Some(marker) = app.try_state::<RunMarker>()
        && marker.finish().is_err()
    {
        diagnostics::failure(stage::EXIT, "无法清除本次运行标记");
    }
}

/// Performs synchronous safety-net cleanup if `RunEvent::Exit` fires without going through `execute_shutdown`.
pub fn finalize_on_host_exit(app: &AppHandle) {
    let coordinator = app.state::<ExitCoordinator>();
    if !coordinator.is_ready_to_exit() && !coordinator.is_host_settled() {
        coordinator.begin_shutdown();
        tauri::async_runtime::block_on(settle_host_resources_bounded(app, EXIT_TOTAL_BUDGET));
    }
    diagnostics::info(stage::EXIT, "Pamu 进程已退出");
    log::logger().flush();
}

/// Settles a confirmed OS logout or shutdown without prompting or blocking beyond the session-end budget.
#[cfg(windows)]
pub(super) fn settle_system_session_end(app: &AppHandle) {
    let coordinator = app.state::<ExitCoordinator>();
    if coordinator.is_ready_to_exit() {
        return;
    }
    coordinator.begin_shutdown();
    // Save window geometry synchronously here because `block_on` holds the Win32 UI thread until exit.
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        persist_current_window_state(&window);
    }
    diagnostics::info(stage::EXIT, "系统会话结束，开始限时结算");
    tauri::async_runtime::block_on(async {
        // Wait briefly for any in-flight cold restore/reset commit so we never tear down mid-rename.
        let _data_guard =
            tokio::time::timeout(SESSION_END_DATA_ACTION_WAIT, coordinator.data_action.lock())
                .await;
        settle_host_resources_bounded(app, SESSION_END_BUDGET).await;
    });
    coordinator.mark_ready_to_exit();
    tauri_plugin_single_instance::destroy(app);
    log::logger().flush();
    app.exit(0);
}

const RESTART_DELAY: Duration = Duration::from_millis(120);

/// Flushes logs, releases the single-instance lock, marks ready to exit, and either exits or restarts.
pub(crate) fn schedule_host_transition(app: &AppHandle, exit_only: bool) {
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESTART_DELAY).await;
        log::logger().flush();
        tauri_plugin_single_instance::destroy(&host);
        allow_immediate_exit(&host);
        if exit_only {
            host.exit(0);
        } else {
            host.restart();
        }
    });
}
