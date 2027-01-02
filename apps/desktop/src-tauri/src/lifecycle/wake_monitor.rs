//! Single-source desktop host sleep/wake clock-jump monitor and broadcast hub.
//! Compares wall-clock elapsed time against monotonic elapsed time every 30 seconds (and on demand
//! from short-timer consumers) to broadcast unified wake signals to scheduled tasks, auto-updater,
//! and the renderer without performing any background network or CLI quota polling.

use std::{
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};

use pamu_agent_runtime::{HostWakeEvent, now_epoch_millis};
use tauri::{AppHandle, Manager};
use tauri_specta::Event;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::{host::DesktopHost, ipc::events::HostWakePushEvent, lifecycle::MAIN_WINDOW};

/// Lightweight background cadence polling for OS sleep/wake clock jumps (30 seconds).
pub(crate) const WAKE_MONITOR_INTERVAL: Duration = Duration::from_secs(30);

/// Forward wall-clock divergence threshold relative to monotonic time treated as OS wake (30 seconds).
pub(crate) const WAKE_JUMP_THRESHOLD_MS: i64 = 30_000;

const WAKE_BROADCAST_CAPACITY: usize = 16;

/// Sequenced wake signal delivered to host-internal consumers to prevent duplicate wake settling.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WakeSignal {
    pub seq: u64,
    pub event: HostWakeEvent,
}

/// Returns the positive forward jump in milliseconds when wall time jumped ahead of monotonic time
/// by more than `WAKE_JUMP_THRESHOLD_MS`, or `None` for normal progression or backward clock steps.
pub(crate) fn detect_wake_jump_ms(wall_elapsed_ms: i64, mono_elapsed_ms: i64) -> Option<i64> {
    let delta = wall_elapsed_ms.saturating_sub(mono_elapsed_ms);
    (delta > WAKE_JUMP_THRESHOLD_MS).then_some(delta)
}

/// Mutable baseline clock sample guarded by `HostWakeMonitor`.
struct WakeDetectorState {
    last_wall_ms: i64,
    last_mono: Instant,
    next_seq: u64,
}

type ClockReader = Arc<dyn Fn() -> (i64, Instant) + Send + Sync>;
type WakeObserver = Arc<dyn Fn(HostWakeEvent) + Send + Sync>;

/// Shared interior state backing cloned `HostWakeMonitor` handles.
struct HostWakeMonitorInner {
    clock: ClockReader,
    state: StdMutex<WakeDetectorState>,
    tx: broadcast::Sender<WakeSignal>,
    on_wake: WakeObserver,
}

/// Single authoritative host sleep/wake detector broadcasting typed wake signals to all consumers.
#[derive(Clone)]
pub(crate) struct HostWakeMonitor {
    inner: Arc<HostWakeMonitorInner>,
}

impl HostWakeMonitor {
    /// Creates a production monitor sampling system wall/monotonic clocks and emitting `pamu://host-wake`.
    pub(crate) fn for_app(app: AppHandle) -> Self {
        Self::with_clock(
            Arc::new(|| (now_epoch_millis(), Instant::now())),
            Arc::new(move |event| {
                if app.get_window(MAIN_WINDOW).is_some() {
                    let _ = HostWakePushEvent(event).emit_to(&app, MAIN_WINDOW);
                }
            }),
        )
    }

    /// Creates a monitor with an injectable `(wall_ms, monotonic_instant)` clock and wake observer.
    pub(crate) fn with_clock(clock: ClockReader, on_wake: WakeObserver) -> Self {
        let (initial_wall_ms, initial_mono) = (clock)();
        let (tx, _) = broadcast::channel(WAKE_BROADCAST_CAPACITY);
        Self {
            inner: Arc::new(HostWakeMonitorInner {
                clock,
                state: StdMutex::new(WakeDetectorState {
                    last_wall_ms: initial_wall_ms,
                    last_mono: initial_mono,
                    next_seq: 0,
                }),
                tx,
                on_wake,
            }),
        }
    }

    /// Subscribes a host consumer (scheduled tasks, auto-updater, etc.) to unified wake signals.
    pub(crate) fn subscribe(&self) -> broadcast::Receiver<WakeSignal> {
        self.inner.tx.subscribe()
    }

    /// Atomically samples wall vs monotonic clocks and broadcasts a wake signal if a jump occurred.
    pub(crate) fn check_now(&self) -> Option<WakeSignal> {
        let signal = {
            let mut guard = self.inner.state.lock().expect("lock poisoned");
            let (now_wall_ms, now_mono) = (self.inner.clock)();
            let wall_elapsed_ms = now_wall_ms.saturating_sub(guard.last_wall_ms);
            let mono_elapsed_ms = now_mono
                .saturating_duration_since(guard.last_mono)
                .as_millis() as i64;
            guard.last_wall_ms = now_wall_ms;
            guard.last_mono = now_mono;
            detect_wake_jump_ms(wall_elapsed_ms, mono_elapsed_ms).map(|sleep_delta_ms| {
                guard.next_seq = guard.next_seq.saturating_add(1);
                WakeSignal {
                    seq: guard.next_seq,
                    event: HostWakeEvent {
                        wall_time_ms: now_wall_ms,
                        sleep_delta_ms,
                    },
                }
            })
        }?;
        (self.inner.on_wake)(signal.event);
        let _ = self.inner.tx.send(signal);
        Some(signal)
    }

    /// Spawns the single tracked 30-second host wake monitor loop tied to `DesktopHost`'s exit barrier.
    pub(crate) fn spawn(&self, app: &AppHandle) {
        let host = app.state::<DesktopHost>();
        let shutdown = host.exit.shutdown_token();
        let monitor = self.clone();
        host.exit.track_background_task(run_wake_monitor_loop(
            monitor,
            WAKE_MONITOR_INTERVAL,
            shutdown,
        ));
    }
}

/// Runs the cancellable periodic wake-check loop sampling `monitor` at `interval`.
pub(crate) async fn run_wake_monitor_loop(
    monitor: HostWakeMonitor,
    interval: Duration,
    shutdown: CancellationToken,
) {
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = tokio::time::sleep(interval) => {
                let _ = monitor.check_now();
            }
        }
    }
}
