//! Per-subscriber bounded delivery queue enforcing the 256 KiB pending output cap, paired with
//! lightweight PTY reader high/low watermark backpressure so bursts throttle at the reader without
//! blocking Agent conversation streams or requiring cross-IPC credit acks.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

use tokio::sync::Notify;
use uuid::Uuid;

use super::model::{TerminalSnapshot, TerminalStreamEvent};

/// Shared high/low watermark state allowing the blocking PTY reader thread to throttle when any
/// active subscriber accumulates pending output above `high_water_bytes`.
#[derive(Clone)]
pub(crate) struct ReaderBackpressure {
    state: Arc<(Mutex<BackpressureState>, Condvar)>,
    pause_max: Duration,
}

/// Guarded throttling and shutdown flags for `ReaderBackpressure`.
struct BackpressureState {
    throttled: bool,
    closed: bool,
}

impl ReaderBackpressure {
    /// Creates an unthrottled backpressure gate with a bounded per-wait ceiling of `pause_max`.
    pub(crate) fn new(pause_max: Duration) -> Self {
        Self {
            state: Arc::new((
                Mutex::new(BackpressureState {
                    throttled: false,
                    closed: false,
                }),
                Condvar::new(),
            )),
            pause_max,
        }
    }

    /// Blocks the PTY reader thread up to `pause_max` while throttled, waking immediately when
    /// pending bytes drop to or below the low watermark or shutdown begins.
    pub(crate) fn wait_if_throttled(&self) {
        let (lock, cv) = &*self.state;
        let guard = lock.lock().expect("lock poisoned");
        if !guard.throttled || guard.closed || self.pause_max.is_zero() {
            return;
        }
        let _ = cv
            .wait_timeout(guard, self.pause_max)
            .expect("lock poisoned");
    }

    /// Returns whether the backpressure gate is currently throttling PTY reads.
    #[cfg(test)]
    pub(crate) fn is_throttled(&self) -> bool {
        let (lock, _) = &*self.state;
        let guard = lock.lock().expect("lock poisoned");
        guard.throttled && !guard.closed
    }

    /// Updates throttling state using hysteresis (`high_water` to enter, `low_water` to leave).
    fn update_watermarks(&self, max_active_pending: usize, high_water: usize, low_water: usize) {
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().expect("lock poisoned");
        if guard.closed {
            return;
        }
        if !guard.throttled && max_active_pending >= high_water {
            guard.throttled = true;
        } else if guard.throttled && max_active_pending <= low_water {
            guard.throttled = false;
            cv.notify_all();
        }
    }

    /// Wakes any reader threads waiting on backpressure (used when stopping one PTY generation).
    pub(crate) fn wake_waiters(&self) {
        let (_, cv) = &*self.state;
        cv.notify_all();
    }

    /// Releases throttling transiently so a naturally exiting PTY drains trailing output without closing the hub.
    pub(crate) fn release_throttle_for_drain(&self) {
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().expect("lock poisoned");
        guard.throttled = false;
        cv.notify_all();
    }

    /// Permanently releases throttling so a closing session drains without delay.
    pub(crate) fn wake_for_shutdown(&self) {
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().expect("lock poisoned");
        guard.throttled = false;
        guard.closed = true;
        cv.notify_all();
    }
}

/// Internal per-subscriber queue bounded by `max_pending_bytes` for output frames.
struct SubscriberQueue {
    pending: VecDeque<TerminalStreamEvent>,
    pending_bytes: usize,
    max_pending_bytes: usize,
    resync_pending: bool,
    closed: bool,
    notify: Arc<Notify>,
}

impl SubscriberQueue {
    /// Creates an empty subscriber queue with the configured pending output byte ceiling.
    fn new(max_pending_bytes: usize) -> Self {
        Self {
            pending: VecDeque::new(),
            pending_bytes: 0,
            max_pending_bytes,
            resync_pending: false,
            closed: false,
            notify: Arc::new(Notify::new()),
        }
    }

    /// Enqueues one stream event without ever blocking the producer.
    /// When pending output exceeds `max_pending_bytes`, drops stale output and emits `ResyncRequired`.
    fn push(&mut self, event: TerminalStreamEvent) {
        if self.closed {
            return;
        }
        match event {
            TerminalStreamEvent::Output {
                terminal_id,
                seq,
                data,
            } => {
                let chunk_bytes = data.len();
                if self.resync_pending {
                    if let Some(TerminalStreamEvent::ResyncRequired {
                        seq: prev_seq,
                        dropped_bytes,
                        ..
                    }) = self
                        .pending
                        .iter_mut()
                        .rev()
                        .find(|ev| matches!(ev, TerminalStreamEvent::ResyncRequired { .. }))
                    {
                        *prev_seq = seq;
                        *dropped_bytes = dropped_bytes.saturating_add(chunk_bytes);
                    }
                    self.notify.notify_one();
                    return;
                }
                if self.pending_bytes.saturating_add(chunk_bytes) > self.max_pending_bytes {
                    let dropped_bytes = self.pending_bytes.saturating_add(chunk_bytes);
                    self.pending
                        .retain(|ev| !matches!(ev, TerminalStreamEvent::Output { .. }));
                    self.pending_bytes = 0;
                    self.resync_pending = true;
                    self.pending.push_back(TerminalStreamEvent::ResyncRequired {
                        terminal_id,
                        seq,
                        dropped_bytes,
                    });
                    self.notify.notify_one();
                    return;
                }
                self.pending_bytes += chunk_bytes;
                self.pending.push_back(TerminalStreamEvent::Output {
                    terminal_id,
                    seq,
                    data,
                });
                self.notify.notify_one();
            }
            TerminalStreamEvent::Closed { terminal_id, seq } => {
                self.closed = true;
                self.pending
                    .push_back(TerminalStreamEvent::Closed { terminal_id, seq });
                self.notify.notify_one();
            }
            other => {
                self.pending.push_back(other);
                self.notify.notify_one();
            }
        }
    }

    /// Pops the next queued frame, updating pending byte accounting and resync state.
    fn pop(&mut self) -> Option<TerminalStreamEvent> {
        let event = self.pending.pop_front()?;
        match &event {
            TerminalStreamEvent::Output { data, .. } => {
                self.pending_bytes = self.pending_bytes.saturating_sub(data.len());
            }
            TerminalStreamEvent::ResyncRequired { .. } => {
                self.resync_pending = false;
            }
            _ => {}
        }
        Some(event)
    }

    /// Returns queued output bytes that contribute to active reader backpressure.
    fn active_pending_bytes(&self) -> usize {
        if self.closed || self.resync_pending {
            0
        } else {
            self.pending_bytes
        }
    }
}

/// Fan-out registry owning all active subscriber queues and reader watermark state for one terminal session.
#[derive(Clone)]
pub(crate) struct SubscriberHub {
    queues: Arc<Mutex<HashMap<Uuid, SubscriberQueue>>>,
    max_pending_bytes: usize,
    high_water_bytes: usize,
    low_water_bytes: usize,
    backpressure: ReaderBackpressure,
}

impl SubscriberHub {
    /// Creates an empty subscriber hub enforcing `max_pending_bytes` and reader watermarks.
    pub(crate) fn new(
        max_pending_bytes: usize,
        high_water_bytes: usize,
        low_water_bytes: usize,
        pause_max: Duration,
    ) -> Self {
        let clamped_high = high_water_bytes.min(max_pending_bytes).max(1);
        let clamped_low = low_water_bytes.min(clamped_high);
        Self {
            queues: Arc::new(Mutex::new(HashMap::new())),
            max_pending_bytes,
            high_water_bytes: clamped_high,
            low_water_bytes: clamped_low,
            backpressure: ReaderBackpressure::new(pause_max),
        }
    }

    /// Returns a clone of the reader backpressure gate driven by this hub's subscriber watermarks.
    pub(crate) fn reader_backpressure(&self) -> ReaderBackpressure {
        self.backpressure.clone()
    }

    /// Registers a new subscriber and returns its paired `TerminalSubscription` handle.
    pub(crate) fn subscribe(&self, snapshot: TerminalSnapshot) -> TerminalSubscription {
        let subscription_id = Uuid::new_v4();
        let queue = SubscriberQueue::new(self.max_pending_bytes);
        let notify = Arc::clone(&queue.notify);
        self.queues
            .lock()
            .expect("lock poisoned")
            .insert(subscription_id, queue);
        TerminalSubscription {
            subscription_id,
            snapshot,
            hub: self.clone(),
            notify,
        }
    }

    /// Removes one subscriber queue explicitly (idempotent) and recalculates reader watermarks.
    pub(crate) fn detach(&self, subscription_id: Uuid) {
        let (removed, max_pending) = {
            let mut queues = self.queues.lock().expect("lock poisoned");
            let removed = queues.remove(&subscription_id);
            let max_pending = max_active_pending_bytes(&queues);
            (removed, max_pending)
        };
        if let Some(queue) = removed {
            queue.notify.notify_one();
        }
        self.backpressure.update_watermarks(
            max_pending,
            self.high_water_bytes,
            self.low_water_bytes,
        );
    }

    /// Publishes one event to every currently attached subscriber without blocking and updates watermarks.
    pub(crate) fn publish(&self, event: TerminalStreamEvent) {
        let max_pending = {
            let mut queues = self.queues.lock().expect("lock poisoned");
            for queue in queues.values_mut() {
                queue.push(event.clone());
            }
            max_active_pending_bytes(&queues)
        };
        self.backpressure.update_watermarks(
            max_pending,
            self.high_water_bytes,
            self.low_water_bytes,
        );
    }

    /// Wakes a throttled PTY reader on natural child exit so final buffered bytes flush before `Exited`.
    pub(crate) fn wake_reader_for_drain(&self) {
        self.backpressure.release_throttle_for_drain();
    }

    /// Closes all attached subscribers after delivering a final `Closed` frame and releases backpressure.
    pub(crate) fn close_all(&self, terminal_id: Uuid, seq: u64) {
        self.backpressure.wake_for_shutdown();
        self.publish(TerminalStreamEvent::Closed { terminal_id, seq });
    }

    /// Recomputes watermarks after a subscriber consumes one frame.
    fn notify_consumed(&self, max_pending: usize) {
        self.backpressure.update_watermarks(
            max_pending,
            self.high_water_bytes,
            self.low_water_bytes,
        );
    }
}

/// Computes the highest queued output byte count among active, non-overflowing subscribers.
fn max_active_pending_bytes(queues: &HashMap<Uuid, SubscriberQueue>) -> usize {
    queues
        .values()
        .map(SubscriberQueue::active_pending_bytes)
        .max()
        .unwrap_or(0)
}

/// Live attachment handle pairing an initial sequenced `TerminalSnapshot` with a bounded async stream.
/// Dropping this handle automatically detaches the subscriber without stopping the underlying PTY.
pub struct TerminalSubscription {
    pub subscription_id: Uuid,
    pub snapshot: TerminalSnapshot,
    hub: SubscriberHub,
    notify: Arc<Notify>,
}

impl TerminalSubscription {
    /// Receives the next live event frame after `snapshot`, returning `None` once detached or closed.
    pub async fn recv(&mut self) -> Option<TerminalStreamEvent> {
        loop {
            let notified = self.notify.notified();
            let popped = {
                let mut queues = self.hub.queues.lock().expect("lock poisoned");
                let queue = queues.get_mut(&self.subscription_id)?;
                if let Some(event) = queue.pop() {
                    let max_pending = max_active_pending_bytes(&queues);
                    Some((event, max_pending))
                } else if queue.closed {
                    return None;
                } else {
                    None
                }
            };
            if let Some((event, max_pending)) = popped {
                self.hub.notify_consumed(max_pending);
                return Some(event);
            }
            notified.await;
        }
    }

    /// Explicitly detaches this subscription from the terminal session.
    pub fn detach(self) {
        self.hub.detach(self.subscription_id);
    }
}

impl Drop for TerminalSubscription {
    /// Automatically detaches the subscriber when dropped so slow/gone consumers never leak memory.
    fn drop(&mut self) {
        self.hub.detach(self.subscription_id);
    }
}
