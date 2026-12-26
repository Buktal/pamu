//! Event-driven host background loop driving `ScheduledTaskService`.
//! Uses `sleep_until` on the earliest pending slot plus `Notify` wakeup and a 30-second
//! wall-clock/timezone monitor to enforce the 15-second OS sleep/wake settle gate.

use std::time::{Duration, Instant};

use pamu_agent_runtime::{
    SCHEDULED_TASK_WAKE_SETTLE_MS, ScheduledTaskService,
    diagnostics::{self, stage},
    now_epoch_millis,
    scheduled_tasks::current_local_timezone_signature,
};
use tauri::{AppHandle, Manager};

use crate::host::DesktopHost;

/// Lightweight interval checking for OS sleep/wake jumps and local timezone changes.
const CLOCK_MONITOR_INTERVAL: Duration = Duration::from_secs(30);

/// Wall-clock divergence threshold treated as an OS suspend/resume jump (30 seconds).
const WAKE_JUMP_THRESHOLD_MS: i64 = 30_000;

/// Returns `true` when wall time jumped forward significantly relative to monotonic elapsed time.
pub(super) fn is_wake_jump(wall_elapsed_ms: i64, mono_elapsed_ms: i64) -> bool {
    wall_elapsed_ms.saturating_sub(mono_elapsed_ms) > WAKE_JUMP_THRESHOLD_MS
}

/// Computes the next bounded Tokio sleep deadline from an optional pending epoch ms slot.
fn compute_sleep_duration(next_due_at_ms: Option<i64>, now_ms: i64) -> Duration {
    match next_due_at_ms {
        Some(due_ms) if due_ms <= now_ms => Duration::from_millis(0),
        Some(due_ms) => Duration::from_millis((due_ms - now_ms) as u64).min(CLOCK_MONITOR_INTERVAL),
        None => CLOCK_MONITOR_INTERVAL,
    }
}

/// Spawns the tracked event-driven scheduled task runner tied to `DesktopHost`'s exit barrier.
pub(super) fn spawn_scheduled_task_runner(app: &AppHandle, scheduled_tasks: ScheduledTaskService) {
    let host = app.state::<DesktopHost>();
    let shutdown = host.exit.shutdown_token();
    host.exit.track_background_task(async move {
        let mut last_wall_ms = now_epoch_millis();
        let mut last_mono = Instant::now();
        let mut last_tz = current_local_timezone_signature();

        // Catch up any already-due tasks right after host startup (within misfire grace).
        if let Err(err) = scheduled_tasks.tick(last_wall_ms).await {
            diagnostics::failure(stage::STORAGE, err.summary());
        }

        loop {
            let now_ms = now_epoch_millis();
            let now_mono = Instant::now();
            let mut wall_elapsed_ms = now_ms.saturating_sub(last_wall_ms);
            let mut mono_elapsed_ms =
                now_mono.saturating_duration_since(last_mono).as_millis() as i64;
            last_wall_ms = now_ms;
            last_mono = now_mono;

            let mut settle_credit_ms: i64 = 0;
            while is_wake_jump(wall_elapsed_ms, mono_elapsed_ms) {
                let settle_start_wall = now_epoch_millis();
                let settle_start_mono = Instant::now();
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_millis(SCHEDULED_TASK_WAKE_SETTLE_MS)) => {}
                }
                settle_credit_ms =
                    settle_credit_ms.saturating_add(SCHEDULED_TASK_WAKE_SETTLE_MS as i64);
                last_wall_ms = now_epoch_millis();
                last_mono = Instant::now();
                wall_elapsed_ms = last_wall_ms.saturating_sub(settle_start_wall);
                mono_elapsed_ms = last_mono
                    .saturating_duration_since(settle_start_mono)
                    .as_millis() as i64;
            }

            let current_tz = current_local_timezone_signature();
            if current_tz != last_tz {
                last_tz = current_tz;
                if let Err(err) = scheduled_tasks
                    .recompute_local_timezone_schedules(now_epoch_millis())
                    .await
                {
                    diagnostics::failure(stage::STORAGE, err.summary());
                }
            }

            let eval_now = now_epoch_millis();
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

            let sleep_dur = compute_sleep_duration(next_due, eval_now);
            tokio::select! {
                _ = shutdown.cancelled() => break,
                _ = scheduled_tasks.notified() => {}
                _ = tokio::time::sleep(sleep_dur) => {}
            }
        }
    });
}
