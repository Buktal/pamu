//! 15-minute idle auto-exit state machine and monitor for headless `--background` MCP hosts,
//! strictly isolated from `--autostart` silent login residency, plus macOS Dock policy transitions.

use std::{
    future::Future,
    time::{Duration, Instant},
};

use pamu_agent_runtime::{diagnostics, diagnostics::stage};
use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

use crate::host::DesktopHost;

use super::{cli::DesktopLaunchMode, startup::Startup};

/// Continuous idle duration before a headless `--background` host auto-exits via `ExitCoordinator`.
pub const HEADLESS_IDLE_EXIT_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Periodic re-evaluation cadence catching settings or non-turn runtime task changes without polling tightly.
const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(15);

/// Desired macOS Dock activation policy for a desktop host process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MacOsDockPolicy {
    /// Hidden from Dock and menu bar while running purely headless via `--background`.
    Accessory,
    /// Standard desktop application with Dock presence and normal macOS Hide/Reopen behavior.
    Regular,
}

/// Selects the macOS Dock activation policy from launch mode and whether the main window ever opened.
/// Only headless `--background` MCP wakeups hide from the Dock; `--autostart` stays `Regular` so
/// clicking the Dock icon always activates the main window.
pub const fn desired_macos_dock_policy(
    launch_mode: DesktopLaunchMode,
    main_window_ever_opened: bool,
) -> MacOsDockPolicy {
    if matches!(launch_mode, DesktopLaunchMode::BackgroundMcp) && !main_window_ever_opened {
        MacOsDockPolicy::Accessory
    } else {
        MacOsDockPolicy::Regular
    }
}

/// Applies the desired macOS Dock activation policy (`Accessory` while headless MCP, `Regular` otherwise).
pub(crate) fn sync_macos_dock_policy(
    app: &AppHandle,
    launch_mode: DesktopLaunchMode,
    main_window_ever_opened: bool,
) {
    let policy = desired_macos_dock_policy(launch_mode, main_window_ever_opened);
    #[cfg(target_os = "macos")]
    {
        let tauri_policy = match policy {
            MacOsDockPolicy::Accessory => tauri::ActivationPolicy::Accessory,
            MacOsDockPolicy::Regular => tauri::ActivationPolicy::Regular,
        };
        let _ = app.set_activation_policy(tauri_policy);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, policy);
}

/// Point-in-time host activity snapshot evaluated by [`HeadlessIdleTracker`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HeadlessIdleSnapshot {
    pub launch_mode: DesktopLaunchMode,
    pub main_window_ever_opened: bool,
    pub local_ipc_connections: usize,
    pub has_active_tasks: bool,
    pub external_http_enabled: bool,
}

/// Outcome produced by [`HeadlessIdleTracker::evaluate`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeadlessIdleDecision {
    /// Auto-exit is permanently disabled (foreground, `--autostart`, or main window was opened).
    Disarmed,
    /// At least one keep-alive condition is active; the idle timer is cleared.
    Active,
    /// All idle conditions hold; auto-exit will trigger at `deadline` if uninterrupted.
    Waiting { deadline: Instant },
    /// Idle conditions held continuously through the full timeout; trigger graceful exit.
    ShouldExit,
}

/// Deterministic state machine tracking continuous headless idle duration across all exit guards.
#[derive(Debug)]
pub struct HeadlessIdleTracker {
    timeout: Duration,
    idle_since: Option<Instant>,
}

impl Default for HeadlessIdleTracker {
    /// Creates a tracker configured with the 15-minute production idle auto-exit timeout.
    fn default() -> Self {
        Self::new(HEADLESS_IDLE_EXIT_TIMEOUT)
    }
}

impl HeadlessIdleTracker {
    /// Creates a tracker with a caller-specified continuous idle timeout.
    pub const fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            idle_since: None,
        }
    }

    /// Evaluates `snapshot` at `now`, resetting the timer on any activity and disarming unless
    /// running a windowless `--background` MCP wakeup.
    pub fn evaluate(
        &mut self,
        snapshot: HeadlessIdleSnapshot,
        now: Instant,
    ) -> HeadlessIdleDecision {
        if snapshot.launch_mode != DesktopLaunchMode::BackgroundMcp
            || snapshot.main_window_ever_opened
        {
            self.idle_since = None;
            return HeadlessIdleDecision::Disarmed;
        }
        if snapshot.local_ipc_connections > 0
            || snapshot.has_active_tasks
            || snapshot.external_http_enabled
        {
            self.idle_since = None;
            return HeadlessIdleDecision::Active;
        }
        let since = *self.idle_since.get_or_insert(now);
        let deadline = since + self.timeout;
        if now >= deadline {
            HeadlessIdleDecision::ShouldExit
        } else {
            HeadlessIdleDecision::Waiting { deadline }
        }
    }
}

/// Drives [`HeadlessIdleTracker`] asynchronously against `startup`, waking on state notifications,
/// deadline expiration, periodic activity sampling, or host shutdown cancellation.
pub(crate) async fn run_headless_idle_loop<Sample, SampleFut, OnExit>(
    startup: &Startup,
    shutdown: CancellationToken,
    timeout: Duration,
    poll_interval: Duration,
    mut sample_activity: Sample,
    mut on_idle_exit: OnExit,
) where
    Sample: FnMut() -> SampleFut,
    SampleFut: Future<Output = (bool, bool)>,
    OnExit: FnMut(),
{
    let mut tracker = HeadlessIdleTracker::new(timeout);
    loop {
        // Arm wakeup notification before sampling state so concurrent transitions cannot be missed.
        let notify = startup.idle_notify();
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let (has_active_tasks, external_http_enabled) = sample_activity().await;
        let snapshot = HeadlessIdleSnapshot {
            launch_mode: startup.launch_mode(),
            main_window_ever_opened: startup.has_opened_main_window(),
            local_ipc_connections: startup.local_ipc_connection_count(),
            has_active_tasks,
            external_http_enabled: external_http_enabled || startup.is_external_http_active(),
        };
        let now = Instant::now();
        match tracker.evaluate(snapshot, now) {
            HeadlessIdleDecision::Disarmed => return,
            HeadlessIdleDecision::ShouldExit => {
                on_idle_exit();
                return;
            }
            HeadlessIdleDecision::Active => {
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = &mut notified => {}
                    _ = tokio::time::sleep(poll_interval) => {}
                }
            }
            HeadlessIdleDecision::Waiting { deadline } => {
                let wait_until = deadline.min(now + poll_interval);
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = &mut notified => {}
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(wait_until)) => {}
                }
            }
        }
    }
}

/// Reports whether persisted `LocalMcpSettings` actually enables external HTTP Listener B.
/// Disabling the master `enabled` toggle stops Listener B even if `http_enabled` remains `true`.
pub(crate) const fn is_external_http_enabled_in_settings(
    settings: &pamu_agent_runtime::host_contracts::LocalMcpSettings,
) -> bool {
    settings.enabled && settings.http_enabled
}

/// Samples live runtime task blockers and persisted/runtime external MCP HTTP state.
async fn sample_host_activity(app: &AppHandle) -> (bool, bool) {
    let Some(host) = app.try_state::<DesktopHost>() else {
        return (false, false);
    };
    let flag_http = host.startup.is_external_http_active();
    let Some(services) = host.services() else {
        return (false, flag_http);
    };
    let runtime = services.runtime.clone();
    let scheduled_tasks = services.scheduled_tasks.clone();
    let settings_http =
        is_external_http_enabled_in_settings(&services.settings.current().local_mcp);
    let has_active_tasks = host.exit.is_data_action_active()
        || runtime.exit_summary().await.has_pending_work()
        || scheduled_tasks.active_pre_turn_count() > 0;
    (has_active_tasks, flag_http || settings_http)
}

/// Idempotently spawns the tracked 15-minute headless idle auto-exit monitor for `--background` MCP hosts.
pub(crate) fn spawn_headless_idle_monitor(app: &AppHandle) {
    let host = app.state::<DesktopHost>();
    if !host.startup.is_background_mcp_launch()
        || host.startup.has_opened_main_window()
        || !host.startup.try_claim_idle_monitor()
    {
        return;
    }
    let shutdown = host.exit.shutdown_token();
    let monitor_app = app.clone();
    host.exit.track_background_task(async move {
        let state = monitor_app.state::<DesktopHost>();
        let exit_app = monitor_app.clone();
        run_headless_idle_loop(
            &state.startup,
            shutdown,
            HEADLESS_IDLE_EXIT_TIMEOUT,
            IDLE_POLL_INTERVAL,
            || {
                let probe_app = monitor_app.clone();
                async move { sample_host_activity(&probe_app).await }
            },
            move || {
                diagnostics::info(stage::EXIT, "无窗后台进程空闲满 15 分钟，开始自动优雅退出");
                super::exit::execute_shutdown(exit_app.clone());
            },
        )
        .await;
    });
}
