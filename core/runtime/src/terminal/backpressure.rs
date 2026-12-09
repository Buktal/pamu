//! Per-subscriber bounded delivery queue enforcing the 256 KiB pending output cap.
//! Slow subscribers never block PTY reader threads or Agent conversation streams: overflowing
//! subscribers drop stale backlog and receive a `ResyncRequired` event to re-attach from snapshot.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
};

use tokio::sync::Notify;
use uuid::Uuid;

use super::model::{TerminalSnapshot, TerminalStreamEvent};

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
                    }) = self.pending.back_mut()
                    {
                        *prev_seq = seq;
                        *dropped_bytes = dropped_bytes.saturating_add(chunk_bytes);
                    }
                    self.notify.notify_one();
                    return;
                }
                if self.pending_bytes.saturating_add(chunk_bytes) > self.max_pending_bytes {
                    let dropped_bytes = self.pending_bytes.saturating_add(chunk_bytes);
                    // Preserve any tiny non-output lifecycle frames already queued? Clear stale output backlog
                    // so the subscriber immediately observes `ResyncRequired` and re-attaches from snapshot.
                    self.pending.clear();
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

    /// Pops the first `ResyncRequired` or `Closed` control frame without draining queued `Output` frames.
    fn pop_control(&mut self) -> Option<TerminalStreamEvent> {
        let index = self.pending.iter().position(|event| {
            matches!(
                event,
                TerminalStreamEvent::ResyncRequired { .. } | TerminalStreamEvent::Closed { .. }
            )
        })?;
        let event = self.pending.remove(index)?;
        if matches!(event, TerminalStreamEvent::ResyncRequired { .. }) {
            self.resync_pending = false;
        }
        Some(event)
    }
}

/// Fan-out registry owning all active subscriber queues for a single terminal session.
#[derive(Clone)]
pub(crate) struct SubscriberHub {
    queues: Arc<Mutex<HashMap<Uuid, SubscriberQueue>>>,
    max_pending_bytes: usize,
}

impl SubscriberHub {
    /// Creates an empty subscriber hub enforcing `max_pending_bytes` per subscriber.
    pub(crate) fn new(max_pending_bytes: usize) -> Self {
        Self {
            queues: Arc::new(Mutex::new(HashMap::new())),
            max_pending_bytes,
        }
    }

    /// Registers a new subscriber and returns its paired `TerminalSubscription` handle.
    pub(crate) fn subscribe(&self, snapshot: TerminalSnapshot) -> TerminalSubscription {
        let subscription_id = Uuid::new_v4();
        let queue = SubscriberQueue::new(self.max_pending_bytes);
        let notify = Arc::clone(&queue.notify);
        self.queues
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(subscription_id, queue);
        TerminalSubscription {
            subscription_id,
            snapshot,
            hub: self.clone(),
            notify,
        }
    }

    /// Removes one subscriber queue explicitly (idempotent).
    pub(crate) fn detach(&self, subscription_id: Uuid) {
        let removed = self
            .queues
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&subscription_id);
        if let Some(queue) = removed {
            queue.notify.notify_one();
        }
    }

    /// Publishes one event to every currently attached subscriber without blocking.
    pub(crate) fn publish(&self, event: TerminalStreamEvent) {
        let mut queues = self
            .queues
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for queue in queues.values_mut() {
            queue.push(event.clone());
        }
    }

    /// Closes all attached subscribers after delivering a final `Closed` frame.
    pub(crate) fn close_all(&self, terminal_id: Uuid, seq: u64) {
        self.publish(TerminalStreamEvent::Closed { terminal_id, seq });
    }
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
            {
                let mut queues = self
                    .hub
                    .queues
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let queue = queues.get_mut(&self.subscription_id)?;
                if let Some(event) = queue.pop() {
                    return Some(event);
                }
                if queue.closed {
                    return None;
                }
            }
            notified.await;
        }
    }

    /// Receives the next urgent control frame (`ResyncRequired` or `Closed`) while output delivery is paused.
    /// Leaves queued `Output` frames intact so a stalled renderer still trips the 256 KiB overflow cap.
    pub async fn recv_control_only(&mut self) -> Option<TerminalStreamEvent> {
        loop {
            let notified = self.notify.notified();
            {
                let mut queues = self
                    .hub
                    .queues
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let queue = queues.get_mut(&self.subscription_id)?;
                if let Some(event) = queue.pop_control() {
                    return Some(event);
                }
                if queue.closed {
                    return None;
                }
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
