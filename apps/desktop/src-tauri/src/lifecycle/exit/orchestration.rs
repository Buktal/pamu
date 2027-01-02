//! Tauri host exit orchestration: prompt emission and native fallback handoff, bounded 15-second
//! runtime/process settlement, OS session-end handling, and delayed restart/exit transitions.

use std::time::Duration;

use pamu_agent_runtime::{
    diagnostics,
    diagnostics::stage,
    host_contracts::{ExitPromptDismissedPayload, ExitPromptPayload},
    model::RuntimeExitSummary,
};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;

use crate::{
    host::DesktopHost,
    ipc::events::{ExitPromptDismissedEvent, ExitPromptEvent, ExitSettlingEvent},
    lifecycle::{
        native_failure::show_native_exit_confirmation,
        startup::focus_main_window,
        tray::remove_system_tray,
        window::{MAIN_WINDOW, is_window_minimized_or_hidden, persist_current_window_state},
    },
};

use super::coordinator::{
    DRAFT_FLUSH_ACK_BUDGET, EXIT_DATA_ACTION_WAIT, EXIT_PROMPT_REFRESH_INTERVAL, EXIT_TOTAL_BUDGET,
    EXIT_WATCHDOG_BUDGET, ExitRequestDecision, exit_prompt_ack_budget,
};
#[cfg(windows)]
use super::coordinator::{SESSION_END_BUDGET, SESSION_END_DATA_ACTION_WAIT};

const RESTART_DELAY: Duration = Duration::from_millis(120);

/// Marks the coordinator ready for immediate exit before fatal startup/UI termination.
pub fn allow_immediate_exit(app: &AppHandle) {
    app.state::<DesktopHost>().exit.mark_ready_to_exit();
}

/// Focuses the main window on the UI thread without blocking the calling task.
fn focus_main_window_async(app: &AppHandle) {
    let show_host = app.clone();
    let _ = app.run_on_main_thread(move || focus_main_window(&show_host));
}

/// Logs that an external exit request was deferred by an active data action and focuses main window.
fn defer_exit_for_active_data_action(app: &AppHandle) {
    diagnostics::info(stage::EXIT, "数据维护操作进行中，已暂缓外部退出请求");
    focus_main_window_async(app);
}

/// Schedules the bilingual native exit confirmation dialog bound to `prompt_id`.
fn show_native_exit_prompt(host: &AppHandle, prompt_id: u64, summary: &RuntimeExitSummary) {
    let active_turns = summary.active_turns.len();
    let pending = summary.pending_interactions.len();
    let other_jobs = summary.active_worktree_creations.len()
        + summary.active_checkpoint_restores.len()
        + summary.active_git_deliveries.len()
        + summary.active_compactions.len();
    let native_host = host.clone();
    let _ = host.run_on_main_thread(move || {
        show_native_exit_confirmation(&native_host, prompt_id, active_turns, pending, other_jobs);
    });
}

/// Transfers an active WebView prompt to the native dialog, optionally emitting dismissal to the WebView.
fn handoff_prompt_to_native_dialog(
    host: &AppHandle,
    prompt_id: u64,
    summary: &RuntimeExitSummary,
    emit_dismiss: bool,
) {
    let Some(native_id) = host
        .state::<DesktopHost>()
        .exit
        .handoff_prompt_to_native(prompt_id)
    else {
        return;
    };
    if emit_dismiss {
        let _ = ExitPromptDismissedEvent(ExitPromptDismissedPayload { prompt_id })
            .emit_to(host, MAIN_WINDOW);
    }
    show_native_exit_prompt(host, native_id, summary);
}

/// Refreshes the open WebView exit prompt every second and proceeds to shutdown once work clears.
fn spawn_exit_prompt_refresh_loop(
    host: AppHandle,
    runtime: pamu_agent_runtime::AgentRuntime,
    prompt_id: u64,
) {
    let exit_coord = &host.state::<DesktopHost>().exit;
    let shutdown = exit_coord.shutdown_token();
    let refresh_host = host.clone();
    exit_coord.track_background_task(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = tokio::time::sleep(EXIT_PROMPT_REFRESH_INTERVAL) => {}
            }
            if !refresh_host
                .state::<DesktopHost>()
                .exit
                .is_prompting_id(prompt_id)
            {
                break;
            }
            let next = runtime.exit_summary().await;
            let exit = &refresh_host.state::<DesktopHost>().exit;
            if !exit.is_prompting_id(prompt_id) {
                break;
            }
            if !next.has_pending_work() {
                if exit.try_confirm_prompt(prompt_id) {
                    let _ = ExitPromptDismissedEvent(ExitPromptDismissedPayload { prompt_id })
                        .emit_to(&refresh_host, MAIN_WINDOW);
                    execute_shutdown_confirmed(refresh_host);
                }
                break;
            }
            let _ = ExitPromptEvent(ExitPromptPayload {
                prompt_id,
                summary: next,
            })
            .emit_to(&refresh_host, MAIN_WINDOW);
        }
    });
}

/// Focuses the main window on the UI thread and reports whether it was hidden or minimized beforehand.
async fn focus_main_window_and_detect_wake(host: &AppHandle) -> bool {
    let (wake_tx, wake_rx) = tokio::sync::oneshot::channel::<bool>();
    let show_host = host.clone();
    if host
        .run_on_main_thread(move || {
            let was_hidden = show_host
                .get_window(MAIN_WINDOW)
                .is_none_or(|win| is_window_minimized_or_hidden(&win));
            focus_main_window(&show_host);
            let _ = wake_tx.send(was_hidden);
        })
        .is_err()
    {
        return true;
    }
    wake_rx.await.unwrap_or(true)
}

/// Evaluates whether active data actions or runtime work exist and either defers, shuts down, or prompts.
pub fn request_exit(app: &AppHandle) {
    let exit = &app.state::<DesktopHost>().exit;
    if exit.is_shutting_down() {
        return;
    }
    if exit.is_data_action_active() {
        defer_exit_for_active_data_action(app);
        return;
    }
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(runtime) = host
            .state::<DesktopHost>()
            .services()
            .map(|services| services.runtime.clone())
        else {
            execute_external_shutdown(host);
            return;
        };
        let ui_ready = host.state::<DesktopHost>().startup.is_ready();
        let runtime_summary = runtime.exit_summary().await;
        let decision = host
            .state::<DesktopHost>()
            .exit
            .evaluate_exit_request(runtime_summary, ui_ready);
        let (prompt_id, summary, native_only) = match decision {
            ExitRequestDecision::AlreadyShuttingDown => return,
            ExitRequestDecision::DataActionInProgress => {
                defer_exit_for_active_data_action(&host);
                return;
            }
            ExitRequestDecision::AlreadyPrompting => {
                focus_main_window_async(&host);
                return;
            }
            ExitRequestDecision::ShutdownImmediately => {
                execute_external_shutdown(host);
                return;
            }
            ExitRequestDecision::Prompt { prompt_id, summary } => (prompt_id, summary, false),
            ExitRequestDecision::NativePrompt { prompt_id, summary } => (prompt_id, summary, true),
        };
        let was_hidden = focus_main_window_and_detect_wake(&host).await;
        if native_only {
            show_native_exit_prompt(&host, prompt_id, &summary);
            return;
        }
        let payload = ExitPromptPayload {
            prompt_id,
            summary: *summary.clone(),
        };
        if ExitPromptEvent(payload)
            .emit_to(&host, MAIN_WINDOW)
            .is_err()
        {
            handoff_prompt_to_native_dialog(&host, prompt_id, &summary, false);
            return;
        }
        let acked = host
            .state::<DesktopHost>()
            .exit
            .wait_for_exit_prompt_ack(exit_prompt_ack_budget(was_hidden))
            .await;
        if !host.state::<DesktopHost>().exit.is_prompting_id(prompt_id) {
            return;
        }
        if !acked {
            handoff_prompt_to_native_dialog(&host, prompt_id, &summary, true);
            return;
        }
        spawn_exit_prompt_refresh_loop(host, runtime, prompt_id);
    });
}

/// Runs the bounded 15-second shutdown sequence for external requests unless a data action became active.
fn execute_external_shutdown(app: AppHandle) {
    if !app.state::<DesktopHost>().exit.begin_external_shutdown() {
        if app.state::<DesktopHost>().exit.is_data_action_active() {
            defer_exit_for_active_data_action(&app);
        }
        return;
    }
    execute_shutdown_confirmed(app);
}

/// Runs the bounded 15-second shutdown sequence once for internal or OS-signal shutdown entry points.
pub fn execute_shutdown(app: AppHandle) {
    if !app.state::<DesktopHost>().exit.begin_shutdown() {
        return;
    }
    execute_shutdown_confirmed(app);
}

/// Executes the bounded 15-second shutdown sequence after shutdown ownership has already been claimed.
pub(crate) fn execute_shutdown_confirmed(app: AppHandle) {
    let host = app.state::<DesktopHost>();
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
                remove_system_tray(&watchdog_app);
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
        let data_action = app.state::<DesktopHost>().exit.data_action_mutex();
        let _data_guard = tokio::time::timeout(EXIT_DATA_ACTION_WAIT, data_action.lock()).await;
        let remaining = exit_deadline.saturating_duration_since(tokio::time::Instant::now());
        settle_host_resources_bounded(&app, remaining).await;
        let _ = watchdog_tx.send(());

        remove_system_tray(&app);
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
            let data_action = host.exit.data_action_mutex();
            let _data_guard = tokio::time::timeout(EXIT_DATA_ACTION_WAIT, data_action.lock()).await;
            let remaining = exit_deadline.saturating_duration_since(tokio::time::Instant::now());
            settle_host_resources_bounded_inner(app, remaining, false).await;
        });
    }
    remove_system_tray(app);
    diagnostics::info(stage::EXIT, "Pamu 进程已退出");
    log::logger().flush();
}

/// Settles a confirmed OS logout or shutdown without prompting or blocking beyond the session-end budget.
#[cfg(windows)]
pub(in crate::lifecycle) fn settle_system_session_end(app: &AppHandle) {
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
        let data_action = host.exit.data_action_mutex();
        let _data_guard =
            tokio::time::timeout(SESSION_END_DATA_ACTION_WAIT, data_action.lock()).await;
        let remaining = session_deadline.saturating_duration_since(tokio::time::Instant::now());
        settle_host_resources_bounded_inner(app, remaining, false).await;
    });
    remove_system_tray(app);
    host.exit.mark_ready_to_exit();
    tauri_plugin_single_instance::destroy(app);
    log::logger().flush();
    app.exit(0);
}

/// Flushes logs, removes tray icon, releases the single-instance lock, marks ready to exit, and exits or restarts.
pub(crate) fn schedule_host_transition(app: &AppHandle, exit_only: bool) {
    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESTART_DELAY).await;
        log::logger().flush();
        remove_system_tray(&host);
        tauri_plugin_single_instance::destroy(&host);
        allow_immediate_exit(&host);
        if exit_only {
            host.exit(0);
        } else {
            host.restart();
        }
    });
}
