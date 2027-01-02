//! Bounded consecutive-timeout cooldown backoff and singleflight direct post-cooldown recovery
//! tracking for pre-turn workspace checkpoint captures.

use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex as StdMutex},
};

use lru::LruCache;

use super::service::{
    BASELINE_TIMEOUT_BACKOFF_THRESHOLD, CheckpointServiceInner, MAX_CONSECUTIVE_TIMEOUT_ROOTS,
};

/// Escalating cooldown windows (60 s -> 120 s -> 300 s) applied after repeated baseline timeouts.
pub(super) const CHECKPOINT_TIMEOUT_BACKOFF_SCHEDULE_MS: [i64; 3] = [60_000, 120_000, 300_000];

/// Per-execution-root cooldown state preventing hot-loop baseline captures after repeated timeouts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TimeoutBackoffEntry {
    pub count: u32,
    pub backoff_until_ms: i64,
    pub probing: bool,
    pub cancel_epoch: u64,
}

/// LRU-bounded consecutive-timeout tracker shared across checkpoint capture lifecycle hooks.
pub(super) struct TimeoutBackoffTracker {
    pub(super) entries: StdMutex<LruCache<String, TimeoutBackoffEntry>>,
    next_epoch: std::sync::atomic::AtomicU64,
}

impl TimeoutBackoffTracker {
    /// Creates an empty tracker bounded to `MAX_CONSECUTIVE_TIMEOUT_ROOTS`.
    pub(super) fn new() -> Self {
        Self {
            entries: StdMutex::new(LruCache::new(
                NonZeroUsize::new(MAX_CONSECUTIVE_TIMEOUT_ROOTS)
                    .expect("non-zero consecutive timeout root cap"),
            )),
            next_epoch: std::sync::atomic::AtomicU64::new(1),
        }
    }

    /// Computes cooldown duration in milliseconds for the given consecutive timeout `count`.
    fn cooldown_ms(count: u32) -> i64 {
        if count < BASELINE_TIMEOUT_BACKOFF_THRESHOLD {
            return 0;
        }
        let tier = (count - BASELINE_TIMEOUT_BACKOFF_THRESHOLD) as usize;
        let idx = tier.min(CHECKPOINT_TIMEOUT_BACKOFF_SCHEDULE_MS.len() - 1);
        CHECKPOINT_TIMEOUT_BACKOFF_SCHEDULE_MS[idx]
    }

    /// Returns whether `root_key` is currently backed off (past threshold).
    pub(super) fn is_in_backoff(&self, root_key: &str) -> bool {
        self.entries
            .lock()
            .expect("lock poisoned")
            .peek(root_key)
            .is_some_and(|entry| entry.count >= BASELINE_TIMEOUT_BACKOFF_THRESHOLD)
    }

    /// Checks whether `root_key` is still inside its cooldown window at `now_ms`.
    pub(super) fn is_cooling_down(&self, root_key: &str, now_ms: i64) -> bool {
        self.entries
            .lock()
            .expect("lock poisoned")
            .peek(root_key)
            .is_some_and(|entry| {
                entry.count >= BASELINE_TIMEOUT_BACKOFF_THRESHOLD && now_ms < entry.backoff_until_ms
            })
    }

    /// Claims a singleflight post-cooldown recovery capture if cooldown expired and none is active.
    pub(super) fn claim_due_recovery(&self, root_key: &str, now_ms: i64) -> Option<u64> {
        let mut map = self.entries.lock().expect("lock poisoned");
        let entry = map.get_mut(root_key)?;
        if entry.count < BASELINE_TIMEOUT_BACKOFF_THRESHOLD
            || entry.probing
            || now_ms < entry.backoff_until_ms
        {
            return None;
        }
        entry.probing = true;
        Some(entry.cancel_epoch)
    }

    /// Increments the consecutive timeout count for `root_key` and schedules its next cooldown deadline.
    pub(super) fn record_timeout(&self, root_key: &str, now_ms: i64) {
        let mut map = self.entries.lock().expect("lock poisoned");
        let prev = map.peek(root_key).copied();
        let count = prev.map_or(0, |e| e.count).saturating_add(1);
        let backoff_until_ms = now_ms.saturating_add(Self::cooldown_ms(count));
        let epoch = prev.map_or_else(
            || {
                self.next_epoch
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            },
            |e| e.cancel_epoch,
        );
        map.put(
            root_key.to_string(),
            TimeoutBackoffEntry {
                count,
                backoff_until_ms,
                probing: false,
                cancel_epoch: epoch,
            },
        );
    }

    /// Advances cooldown to the next tier after a claimed post-cooldown recovery capture times out.
    pub(super) fn finish_recovery_failure(&self, root_key: &str, expected_epoch: u64, now_ms: i64) {
        let mut map = self.entries.lock().expect("lock poisoned");
        let Some(entry) = map.get_mut(root_key) else {
            return;
        };
        if entry.cancel_epoch != expected_epoch {
            return;
        }
        entry.count = entry.count.saturating_add(1);
        entry.backoff_until_ms = now_ms.saturating_add(Self::cooldown_ms(entry.count));
        entry.probing = false;
    }

    /// Releases an unfinished recovery capture claim without escalating cooldown, matching `expected_epoch`.
    pub(super) fn release_recovery(&self, root_key: &str, expected_epoch: u64) {
        let mut map = self.entries.lock().expect("lock poisoned");
        if let Some(entry) = map.get_mut(root_key)
            && entry.cancel_epoch == expected_epoch
        {
            entry.probing = false;
        }
    }

    /// Clears backoff state for `root_key` after a successful capture or non-Git classification.
    pub(super) fn reset(&self, root_key: &str) {
        self.entries.lock().expect("lock poisoned").pop(root_key);
    }

    /// Removes all backoff entries matching or nested beneath `root_key`.
    pub(super) fn clear_for_root_key(&self, root_key: &str) {
        let mut map = self.entries.lock().expect("lock poisoned");
        let matching: Vec<String> = map
            .iter()
            .filter(|(existing, _)| pamu_platform::paths::identity_key_contains(root_key, existing))
            .map(|(existing, _)| existing.clone())
            .collect();
        for key in matching {
            map.pop(&key);
        }
    }
}

/// RAII guard releasing `probing` on a direct post-cooldown `before` capture if cancelled or aborted early.
pub(super) struct DirectRecoveryGuard {
    inner: Arc<CheckpointServiceInner>,
    root_key: String,
    epoch: u64,
    settled: bool,
}

impl DirectRecoveryGuard {
    /// Creates a guard tracking a claimed direct post-cooldown capture attempt for `(root_key, epoch)`.
    pub(super) fn new(inner: Arc<CheckpointServiceInner>, root_key: String, epoch: u64) -> Self {
        Self {
            inner,
            root_key,
            epoch,
            settled: false,
        }
    }

    /// Returns the claimed backoff epoch for settled timeout escalation.
    pub(super) fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Marks the direct capture attempt settled so `Drop` leaves updated backoff state intact.
    pub(super) fn mark_settled(&mut self) {
        self.settled = true;
    }
}

impl Drop for DirectRecoveryGuard {
    /// Releases `probing = false` if the direct recovery capture exited early or was cancelled.
    fn drop(&mut self) {
        if !self.settled {
            self.inner
                .timeout_backoff
                .release_recovery(&self.root_key, self.epoch);
        }
    }
}
