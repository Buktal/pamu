//! Event-driven host background loop driving `ScheduledTaskService`.
//! Uses `sleep_until` on the earliest pending slot plus `Notify` wakeup, top-of-loop shutdown
//! cancellation, bounded exponential backoff on storage persistence errors, and a 30-second
//! wall-clock/timezone monitor to enforce the 15-second OS sleep/wake settle gate.

use std::{
    future::Future,
    pin::Pin,
    time::{Duration, Instant},
};

use pamu_agent_runtime::{
    SCHEDULED_TASK_WAKE_SETTLE_MS, ScheduledTaskService,
    diagnostics::{self, stage},
    now_epoch_millis,
    scheduled_tasks::current_local_timezone_signature,
};
use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

use crate::host::DesktopHost;

/// Lightweight interval checking for OS sleep/wake jumps and local timezone changes.
const CLOCK_MONITOR_INTERVAL: Duration = Duration::from_secs(30);

/// Wall-clock divergence threshold treated as an OS suspend/resume jump (30 seconds).
const WAKE_JUMP_THRESHOLD_MS: i64 = 30_000;

/// Initial backoff applied after a storage persistence error in the scheduler loop (1 second).
const PERSISTENCE_ERROR_BACKOFF_BASE: Duration = Duration::from_secs(1);

/// Maximum backoff cap applied after repeated storage persistence errors (30 seconds).
const PERSISTENCE_ERROR_BACKOFF_MAX: Duration = CLOCK_MONITOR_INTERVAL;

/// Returns `true` when wall time jumped forward significantly relative to monotonic elapsed time.
pub(super) fn is_wake_jump(wall_elapsed_ms: i64, mono_elapsed_ms: i64) -> bool {
    wall_elapsed_ms.saturating_sub(mono_elapsed_ms) > WAKE_JUMP_THRESHOLD_MS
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
fn compute_sleep_duration(next_due_at_ms: Option<i64>, now_ms: i64) -> Duration {
    match next_due_at_ms {
        Some(due_ms) if due_ms <= now_ms => Duration::from_millis(0),
        Some(due_ms) => Duration::from_millis((due_ms - now_ms) as u64).min(CLOCK_MONITOR_INTERVAL),
        None => CLOCK_MONITOR_INTERVAL,
    }
}

/// Sleeps for `duration` unless `shutdown` fires first; returns `true` when cancelled.
async fn sleep_or_cancel(duration: Duration, shutdown: &CancellationToken) -> bool {
    tokio::select! {
        _ = shutdown.cancelled() => true,
        _ = tokio::time::sleep(duration) => false,
    }
}

/// Applies the 15-second OS sleep/wake settle gate when wall time jumps ahead of monotonic time.
/// Returns `None` if `shutdown` fired during stabilization.
async fn settle_after_wake_jump(
    mut wall_elapsed_ms: i64,
    mut mono_elapsed_ms: i64,
    last_wall_ms: &mut i64,
    last_mono: &mut Instant,
    shutdown: &CancellationToken,
) -> Option<i64> {
    let mut settle_credit_ms: i64 = 0;
    while is_wake_jump(wall_elapsed_ms, mono_elapsed_ms) {
        let settle_start_wall = now_epoch_millis();
        let settle_start_mono = Instant::now();
        if sleep_or_cancel(
            Duration::from_millis(SCHEDULED_TASK_WAKE_SETTLE_MS),
            shutdown,
        )
        .await
        {
            return None;
        }
        settle_credit_ms = settle_credit_ms.saturating_add(SCHEDULED_TASK_WAKE_SETTLE_MS as i64);
        *last_wall_ms = now_epoch_millis();
        *last_mono = Instant::now();
        wall_elapsed_ms = last_wall_ms.saturating_sub(settle_start_wall);
        mono_elapsed_ms = last_mono
            .saturating_duration_since(settle_start_mono)
            .as_millis() as i64;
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

/// Runs the event-driven host scheduler loop with immediate shutdown checks and error backoff.
pub(super) async fn run_scheduled_task_loop(
    driver: &dyn ScheduledTaskLoopDriver,
    shutdown: CancellationToken,
    error_backoff_base: Duration,
    error_backoff_max: Duration,
) {
    if shutdown.is_cancelled() {
        return;
    }
    let mut last_wall_ms = now_epoch_millis();
    let mut last_mono = Instant::now();
    let mut last_tz = current_local_timezone_signature();
    let mut consecutive_errors: u32 = 0;

    // Catch up any already-due tasks right after host startup (within misfire grace).
    if let Err(summary) = driver.tick_with_grace_credit(last_wall_ms, 0).await
        && record_persistence_error_and_backoff(
            summary,
            &mut consecutive_errors,
            error_backoff_base,
            error_backoff_max,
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
        let now_ms = now_epoch_millis();
        let now_mono = Instant::now();
        let wall_elapsed_ms = now_ms.saturating_sub(last_wall_ms);
        let mono_elapsed_ms = now_mono.saturating_duration_since(last_mono).as_millis() as i64;
        last_wall_ms = now_ms;
        last_mono = now_mono;

        let Some(settle_credit_ms) = settle_after_wake_jump(
            wall_elapsed_ms,
            mono_elapsed_ms,
            &mut last_wall_ms,
            &mut last_mono,
            &shutdown,
        )
        .await
        else {
            return;
        };

        let current_tz = current_local_timezone_signature();
        if current_tz != last_tz {
            last_tz = current_tz;
            if let Err(summary) = driver
                .recompute_local_timezone_schedules(now_epoch_millis())
                .await
            {
                diagnostics::failure(stage::STORAGE, summary);
            }
        }

        let eval_now = now_epoch_millis();
        let next_due = match driver.earliest_due_at().await {
            Ok(due) => due,
            Err(summary) => {
                if record_persistence_error_and_backoff(
                    summary,
                    &mut consecutive_errors,
                    error_backoff_base,
                    error_backoff_max,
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
                        error_backoff_base,
                        error_backoff_max,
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
        let sleep_dur = compute_sleep_duration(next_due, eval_now);
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = driver.notified() => {}
            _ = tokio::time::sleep(sleep_dur) => {}
        }
    }
}

/// Spawns the tracked event-driven scheduled task runner tied to `DesktopHost`'s exit barrier.
pub(super) fn spawn_scheduled_task_runner(app: &AppHandle, scheduled_tasks: ScheduledTaskService) {
    let host = app.state::<DesktopHost>();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(async move {
        run_scheduled_task_loop(
            &scheduled_tasks,
            shutdown,
            PERSISTENCE_ERROR_BACKOFF_BASE,
            PERSISTENCE_ERROR_BACKOFF_MAX,
        )
        .await;
    });
}
