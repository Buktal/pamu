//! Event-driven host background loop driving `ScheduledTaskService`.
//! Uses `sleep_until` on the earliest pending slot plus `Notify` wakeup, local timezone checks,
//! and the shared host `HostWakeMonitor` to enforce the 15-second OS sleep/wake settle gate.

use std::time::Duration;

use pamu_agent_runtime::{
    SCHEDULED_TASK_WAKE_SETTLE_MS, ScheduledTaskService,
    diagnostics::{self, stage},
    now_epoch_millis,
    scheduled_tasks::current_local_timezone_signature,
};
use tauri::{AppHandle, Manager};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::{
    host::DesktopHost,
    lifecycle::wake_monitor::{HostWakeMonitor, WAKE_MONITOR_INTERVAL, WakeSignal},
};

/// Computes the next bounded Tokio sleep deadline from an optional pending epoch ms slot.
fn compute_sleep_duration(
    next_due_at_ms: Option<i64>,
    now_ms: i64,
    max_interval: Duration,
) -> Duration {
    match next_due_at_ms {
        Some(due_ms) if due_ms <= now_ms => Duration::from_millis(0),
        Some(due_ms) => Duration::from_millis((due_ms - now_ms) as u64).min(max_interval),
        None => max_interval,
    }
}

/// Settles one or more back-to-back OS wake jumps via `settle_duration`, returning credited grace ms.
async fn settle_wake_jumps(
    wake_monitor: &HostWakeMonitor,
    shutdown: &CancellationToken,
    settle_duration: Duration,
    last_settled_seq: &mut u64,
    initial_signal: Option<WakeSignal>,
) -> Option<i64> {
    let mut pending = initial_signal.or_else(|| wake_monitor.check_now());
    let mut settle_credit_ms: i64 = 0;
    while let Some(signal) = pending {
        if signal.seq <= *last_settled_seq {
            break;
        }
        *last_settled_seq = signal.seq;
        tokio::select! {
            _ = shutdown.cancelled() => return None,
            _ = tokio::time::sleep(settle_duration) => {}
        }
        settle_credit_ms = settle_credit_ms.saturating_add(settle_duration.as_millis() as i64);
        pending = wake_monitor.check_now();
    }
    Some(settle_credit_ms)
}

/// Runs the cancellable scheduled-task dispatch loop driven by `wake_monitor` and `scheduled_tasks`.
pub(super) async fn run_scheduled_task_loop(
    scheduled_tasks: ScheduledTaskService,
    wake_monitor: HostWakeMonitor,
    shutdown: CancellationToken,
    settle_duration: Duration,
    tz_check_interval: Duration,
    now_fn: impl Fn() -> i64,
) {
    let mut wake_rx = wake_monitor.subscribe();
    let mut last_tz = current_local_timezone_signature();
    let mut last_settled_seq: u64 = 0;
    let mut incoming_wake: Option<WakeSignal> = None;

    // Catch up any already-due tasks right after host startup (within misfire grace).
    if let Err(err) = scheduled_tasks.tick(now_fn()).await {
        diagnostics::failure(stage::STORAGE, err.summary());
    }

    loop {
        let Some(settle_credit_ms) = settle_wake_jumps(
            &wake_monitor,
            &shutdown,
            settle_duration,
            &mut last_settled_seq,
            incoming_wake.take(),
        )
        .await
        else {
            return;
        };

        let current_tz = current_local_timezone_signature();
        if current_tz != last_tz {
            last_tz = current_tz;
            if let Err(err) = scheduled_tasks
                .recompute_local_timezone_schedules(now_fn())
                .await
            {
                diagnostics::failure(stage::STORAGE, err.summary());
            }
        }

        let eval_now = now_fn();
        let next_due = scheduled_tasks.earliest_due_at().await.unwrap_or(None);
        if next_due.is_some_and(|due| due <= eval_now) {
            if let Err(err) = scheduled_tasks
                .tick_with_grace_credit(eval_now, settle_credit_ms)
                .await
            {
                diagnostics::failure(stage::STORAGE, err.summary());
            }
            continue;
        }

        let sleep_dur = compute_sleep_duration(next_due, eval_now, tz_check_interval);
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = scheduled_tasks.notified() => {}
            wake = wake_rx.recv() => {
                match wake {
                    Ok(signal) => incoming_wake = Some(signal),
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        incoming_wake = wake_monitor.check_now();
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = tokio::time::sleep(sleep_dur) => {}
        }
    }
}

/// Spawns the tracked event-driven scheduled task runner tied to `DesktopHost`'s exit barrier.
pub(super) fn spawn_scheduled_task_runner(
    app: &AppHandle,
    scheduled_tasks: ScheduledTaskService,
    wake_monitor: HostWakeMonitor,
) {
    let host = app.state::<DesktopHost>();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(run_scheduled_task_loop(
        scheduled_tasks,
        wake_monitor,
        shutdown,
        Duration::from_millis(SCHEDULED_TASK_WAKE_SETTLE_MS),
        WAKE_MONITOR_INTERVAL,
        now_epoch_millis,
    ));
}
