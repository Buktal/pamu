//! Event-driven host background loop driving `ScheduledTaskService`.
//! Uses `sleep_until` on the earliest pending slot plus `Notify` wakeup, top-of-loop shutdown
//! cancellation, bounded exponential backoff on storage persistence errors, local timezone checks,
//! and the shared host `HostWakeMonitor` to enforce the 15-second OS sleep/wake settle gate.

use std::{future::Future, pin::Pin, time::Duration};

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

/// Initial backoff applied after a storage persistence error in the scheduler loop (1 second).
const PERSISTENCE_ERROR_BACKOFF_BASE: Duration = Duration::from_secs(1);

/// Maximum backoff cap applied after repeated storage persistence errors (30 seconds).
const PERSISTENCE_ERROR_BACKOFF_MAX: Duration = WAKE_MONITOR_INTERVAL;

/// Timing and persistence-error backoff parameters for [`run_scheduled_task_loop`].
#[derive(Clone, Copy, Debug)]
pub(super) struct ScheduledTaskLoopConfig {
    pub settle_duration: Duration,
    pub tz_check_interval: Duration,
    pub error_backoff_base: Duration,
    pub error_backoff_max: Duration,
}

/// Computes bounded exponential backoff (`base * 2^(failures - 1)`, clamped to `max`).
pub(super) fn compute_error_backoff(
    consecutive_errors: u32,
    base: Duration,
    max: Duration,
) -> Duration {
    let shift = consecutive_errors.saturating_sub(1).min(16);
    let factor = 1u32 << shift;
    base.saturating_mul(factor).min(max)
}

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

/// Sleeps for `duration` unless `shutdown` fires first; returns `true` when cancelled.
async fn sleep_or_cancel(duration: Duration, shutdown: &CancellationToken) -> bool {
    tokio::select! {
        _ = shutdown.cancelled() => true,
        _ = tokio::time::sleep(duration) => false,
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
        if sleep_or_cancel(settle_duration, shutdown).await {
            return None;
        }
        settle_credit_ms = settle_credit_ms.saturating_add(settle_duration.as_millis() as i64);
        pending = wake_monitor.check_now();
    }
    Some(settle_credit_ms)
}

/// Boxed `Send` future returned by [`ScheduledTaskLoopDriver`] methods.
pub(super) type LoopFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Narrow async driver seam powering [`run_scheduled_task_loop`].
pub(super) trait ScheduledTaskLoopDriver: Send + Sync {
    /// Returns the earliest eligible due epoch timestamp in milliseconds, if any.
    fn earliest_due_at(&self) -> LoopFuture<'_, Result<Option<i64>, &'static str>>;

    /// Evaluates due tasks at `now_ms`, crediting wake-settle latency back to misfire grace.
    fn tick_with_grace_credit(
        &self,
        now_ms: i64,
        grace_credit_ms: i64,
    ) -> LoopFuture<'_, Result<(), &'static str>>;

    /// Recomputes `next_run_at` for enabled tasks tracking the host local timezone.
    fn recompute_local_timezone_schedules(
        &self,
        now_ms: i64,
    ) -> LoopFuture<'_, Result<(), &'static str>>;

    /// Waits for an immediate scheduler wakeup notification.
    fn notified(&self) -> LoopFuture<'_, ()>;
}

impl ScheduledTaskLoopDriver for ScheduledTaskService {
    fn earliest_due_at(&self) -> LoopFuture<'_, Result<Option<i64>, &'static str>> {
        Box::pin(async move {
            ScheduledTaskService::earliest_due_at(self)
                .await
                .map_err(|err| err.summary())
        })
    }

    fn tick_with_grace_credit(
        &self,
        now_ms: i64,
        grace_credit_ms: i64,
    ) -> LoopFuture<'_, Result<(), &'static str>> {
        Box::pin(async move {
            ScheduledTaskService::tick_with_grace_credit(self, now_ms, grace_credit_ms)
                .await
                .map_err(|err| err.summary())
        })
    }

    fn recompute_local_timezone_schedules(
        &self,
        now_ms: i64,
    ) -> LoopFuture<'_, Result<(), &'static str>> {
        Box::pin(async move {
            ScheduledTaskService::recompute_local_timezone_schedules(self, now_ms)
                .await
                .map_err(|err| err.summary())
        })
    }

    fn notified(&self) -> LoopFuture<'_, ()> {
        Box::pin(async move { ScheduledTaskService::notified(self).await })
    }
}

/// Logs one persistence error and sleeps for its exponential backoff window; returns `true` on cancel.
async fn record_persistence_error_and_backoff(
    summary: &'static str,
    consecutive_errors: &mut u32,
    base: Duration,
    max: Duration,
    shutdown: &CancellationToken,
) -> bool {
    diagnostics::failure(stage::STORAGE, summary);
    *consecutive_errors = consecutive_errors.saturating_add(1);
    let backoff = compute_error_backoff(*consecutive_errors, base, max);
    sleep_or_cancel(backoff, shutdown).await
}

/// Recomputes local-timezone schedules whenever `current_tz` differs from `last_tz`.
async fn sync_local_timezone_if_changed<T: PartialEq>(
    driver: &dyn ScheduledTaskLoopDriver,
    last_tz: &mut T,
    current_tz: T,
    now_ms: i64,
) {
    if current_tz != *last_tz {
        *last_tz = current_tz;
        if let Err(summary) = driver.recompute_local_timezone_schedules(now_ms).await {
            diagnostics::failure(stage::STORAGE, summary);
        }
    }
}

/// Waits for shutdown, driver wakeup, a host wake signal, or `sleep_dur`, returning `None` on exit.
async fn await_next_scheduler_wakeup(
    driver: &dyn ScheduledTaskLoopDriver,
    wake_monitor: &HostWakeMonitor,
    wake_rx: &mut broadcast::Receiver<WakeSignal>,
    shutdown: &CancellationToken,
    sleep_dur: Duration,
) -> Option<Option<WakeSignal>> {
    tokio::select! {
        _ = shutdown.cancelled() => None,
        _ = driver.notified() => Some(None),
        wake = wake_rx.recv() => match wake {
            Ok(signal) => Some(Some(signal)),
            Err(broadcast::error::RecvError::Lagged(_)) => Some(wake_monitor.check_now()),
            Err(broadcast::error::RecvError::Closed) => None,
        },
        _ = tokio::time::sleep(sleep_dur) => Some(None),
    }
}

/// Runs the cancellable host scheduler loop driven by `wake_monitor` with immediate shutdown
/// checks and bounded exponential backoff on storage persistence errors.
pub(super) async fn run_scheduled_task_loop(
    driver: &dyn ScheduledTaskLoopDriver,
    wake_monitor: HostWakeMonitor,
    shutdown: CancellationToken,
    config: ScheduledTaskLoopConfig,
    now_fn: impl Fn() -> i64,
) {
    if shutdown.is_cancelled() {
        return;
    }
    let mut wake_rx = wake_monitor.subscribe();
    let mut last_tz = current_local_timezone_signature();
    let mut last_settled_seq: u64 = 0;
    let mut incoming_wake: Option<WakeSignal> = None;
    let mut consecutive_errors: u32 = 0;

    // Catch up any already-due tasks right after host startup (within misfire grace).
    if let Err(summary) = driver.tick_with_grace_credit(now_fn(), 0).await
        && record_persistence_error_and_backoff(
            summary,
            &mut consecutive_errors,
            config.error_backoff_base,
            config.error_backoff_max,
            &shutdown,
        )
        .await
    {
        return;
    }

    loop {
        if shutdown.is_cancelled() {
            break;
        }
        let Some(settle_credit_ms) = settle_wake_jumps(
            &wake_monitor,
            &shutdown,
            config.settle_duration,
            &mut last_settled_seq,
            incoming_wake.take(),
        )
        .await
        else {
            return;
        };

        sync_local_timezone_if_changed(
            driver,
            &mut last_tz,
            current_local_timezone_signature(),
            now_fn(),
        )
        .await;

        let eval_now = now_fn();
        let next_due = match driver.earliest_due_at().await {
            Ok(due) => due,
            Err(summary) => {
                if record_persistence_error_and_backoff(
                    summary,
                    &mut consecutive_errors,
                    config.error_backoff_base,
                    config.error_backoff_max,
                    &shutdown,
                )
                .await
                {
                    break;
                }
                continue;
            }
        };

        if next_due.is_some_and(|due| due <= eval_now) {
            match driver
                .tick_with_grace_credit(eval_now, settle_credit_ms)
                .await
            {
                Ok(()) => consecutive_errors = 0,
                Err(summary) => {
                    if record_persistence_error_and_backoff(
                        summary,
                        &mut consecutive_errors,
                        config.error_backoff_base,
                        config.error_backoff_max,
                        &shutdown,
                    )
                    .await
                    {
                        break;
                    }
                }
            }
            continue;
        }

        consecutive_errors = 0;
        let sleep_dur = compute_sleep_duration(next_due, eval_now, config.tz_check_interval);
        match await_next_scheduler_wakeup(driver, &wake_monitor, &mut wake_rx, &shutdown, sleep_dur)
            .await
        {
            Some(next_wake) => incoming_wake = next_wake,
            None => break,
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
    host.exit.track_background_task(async move {
        run_scheduled_task_loop(
            &scheduled_tasks,
            wake_monitor,
            shutdown,
            ScheduledTaskLoopConfig {
                settle_duration: Duration::from_millis(SCHEDULED_TASK_WAKE_SETTLE_MS),
                tz_check_interval: WAKE_MONITOR_INTERVAL,
                error_backoff_base: PERSISTENCE_ERROR_BACKOFF_BASE,
                error_backoff_max: PERSISTENCE_ERROR_BACKOFF_MAX,
            },
            now_epoch_millis,
        )
        .await;
    });
}
