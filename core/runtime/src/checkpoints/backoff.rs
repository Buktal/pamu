//! Bounded consecutive-timeout cooldown backoff and singleflight background recovery probing
//! for pre-turn workspace checkpoint captures.

use std::{
    collections::HashMap,
    num::NonZeroUsize,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use lru::LruCache;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

use crate::support::now_epoch_millis;

use super::{
    diff_ops::delete_checkpoint_refs,
    git_capture::{CaptureOutcome, CaptureSnapshotRequest, capture_checkpoint_snapshot},
    service::{
        BASELINE_TIMEOUT_BACKOFF_THRESHOLD, CheckpointService, CheckpointServiceInner,
        MAX_CONSECUTIVE_TIMEOUT_ROOTS,
    },
    types::thread_ref_prefix,
};

/// Escalating cooldown windows (60 s -> 120 s -> 300 s) applied after repeated baseline timeouts.
pub(super) const CHECKPOINT_TIMEOUT_BACKOFF_SCHEDULE_MS: [i64; 3] = [60_000, 120_000, 300_000];

/// Per-execution-root cooldown state preventing hot-loop baseline captures or blocking turn-end probes.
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
    pub(super) active_probe_cancels: StdMutex<HashMap<String, (u64, CancellationToken)>>,
    pub(super) probe_tasks: TaskTracker,
    pub(super) shutdown_cancel: CancellationToken,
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
            active_probe_cancels: StdMutex::new(HashMap::new()),
            probe_tasks: TaskTracker::new(),
            shutdown_cancel: CancellationToken::new(),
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

    /// Claims a singleflight async recovery probe if cooldown expired and no probe is running.
    pub(super) fn claim_due_probe(&self, root_key: &str, now_ms: i64) -> Option<u64> {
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

    /// Advances cooldown after a background recovery probe fails, matching `expected_epoch`.
    pub(super) fn finish_probe_failure(&self, root_key: &str, expected_epoch: u64, now_ms: i64) {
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

    /// Releases an unfinished recovery probe flag without escalating cooldown, matching `expected_epoch`.
    pub(super) fn release_probe(&self, root_key: &str, expected_epoch: u64) {
        let mut map = self.entries.lock().expect("lock poisoned");
        if let Some(entry) = map.get_mut(root_key)
            && entry.cancel_epoch == expected_epoch
        {
            entry.probing = false;
        }
    }

    /// Registers an epoch-tagged cancellation token for an active recovery probe, cancelling any stale entry.
    pub(super) fn register_probe_cancel(
        &self,
        root_key: &str,
        epoch: u64,
        cancel: CancellationToken,
    ) {
        let prev = self
            .active_probe_cancels
            .lock()
            .expect("lock poisoned")
            .insert(root_key.to_string(), (epoch, cancel));
        if let Some((_, old_cancel)) = prev {
            old_cancel.cancel();
        }
    }

    /// Removes the stored cancellation token for `root_key` only when its epoch matches `expected_epoch`.
    pub(super) fn remove_probe_cancel(&self, root_key: &str, expected_epoch: u64) {
        let mut map = self.active_probe_cancels.lock().expect("lock poisoned");
        if map
            .get(root_key)
            .is_some_and(|(stored_epoch, _)| *stored_epoch == expected_epoch)
        {
            map.remove(root_key);
        }
    }

    /// Cancels and removes all currently active recovery probes (used during runtime shutdown).
    pub(super) fn cancel_all_probes(&self) {
        let cancels: Vec<CancellationToken> = self
            .active_probe_cancels
            .lock()
            .expect("lock poisoned")
            .drain()
            .map(|(_, (_, cancel))| cancel)
            .collect();
        for cancel in cancels {
            cancel.cancel();
        }
    }

    /// Closes the probe tracker, cancels all active probes, and waits up to `budget` for drain.
    pub(super) async fn cancel_all_and_wait_probes(&self, budget: Duration) {
        self.shutdown_cancel.cancel();
        self.probe_tasks.close();
        self.cancel_all_probes();
        let _ = tokio::time::timeout(budget, self.probe_tasks.wait()).await;
    }

    /// Clears backoff state for `root_key` only when its stored epoch matches `expected_epoch`.
    pub(super) fn finish_probe_success(&self, root_key: &str, expected_epoch: u64) {
        let matched = {
            let mut map = self.entries.lock().expect("lock poisoned");
            if map
                .peek(root_key)
                .is_some_and(|entry| entry.cancel_epoch == expected_epoch)
            {
                map.pop(root_key);
                true
            } else {
                false
            }
        };
        if matched {
            self.remove_probe_cancel(root_key, expected_epoch);
        }
    }

    /// Clears backoff state for `root_key` and cancels any active recovery probe for that root.
    pub(super) fn reset(&self, root_key: &str) {
        self.entries.lock().expect("lock poisoned").pop(root_key);
        if let Some((_, cancel)) = self
            .active_probe_cancels
            .lock()
            .expect("lock poisoned")
            .remove(root_key)
        {
            cancel.cancel();
        }
    }

    /// Removes all entries matching or nested beneath `root_key` and cancels matching active probes.
    pub(super) fn clear_for_root_key(&self, root_key: &str) {
        {
            let mut map = self.entries.lock().expect("lock poisoned");
            let matching: Vec<String> = map
                .iter()
                .filter(|(existing, _)| {
                    pamu_platform::paths::identity_key_contains(root_key, existing)
                })
                .map(|(existing, _)| existing.clone())
                .collect();
            for key in matching {
                map.pop(&key);
            }
        }
        let cancels: Vec<CancellationToken> = {
            let mut map = self.active_probe_cancels.lock().expect("lock poisoned");
            let matching: Vec<String> = map
                .keys()
                .filter(|existing| pamu_platform::paths::identity_key_contains(root_key, existing))
                .cloned()
                .collect();
            matching
                .into_iter()
                .filter_map(|key| map.remove(&key).map(|(_, cancel)| cancel))
                .collect()
        };
        for cancel in cancels {
            cancel.cancel();
        }
    }
}

/// RAII guard clearing `probing` and unregistering a recovery probe cancel token on early exit or panic.
struct ProbeResetGuard {
    inner: Arc<CheckpointServiceInner>,
    root_key: String,
    epoch: u64,
    settled: bool,
}

impl ProbeResetGuard {
    /// Marks the recovery probe settled so `Drop` only removes the cancel token without resetting `probing`.
    fn mark_settled(&mut self) {
        self.settled = true;
    }
}

impl Drop for ProbeResetGuard {
    /// Releases `probing = false` and removes the active cancel token matching `self.epoch`.
    fn drop(&mut self) {
        self.inner
            .timeout_backoff
            .remove_probe_cancel(&self.root_key, self.epoch);
        if !self.settled {
            self.inner
                .timeout_backoff
                .release_probe(&self.root_key, self.epoch);
        }
    }
}

/// Resolves the repository git-dir key and acquires the capture lock within `deadline` or cancellation.
async fn acquire_probe_capture_lock(
    inner: &CheckpointServiceInner,
    exec_path: &std::path::Path,
    root_key: &str,
    deadline: tokio::time::Instant,
    cancel: &CancellationToken,
) -> Option<Result<tokio::sync::OwnedMutexGuard<()>, ()>> {
    let git_dir_key = tokio::select! {
        biased;
        () = cancel.cancelled() => return None,
        res = tokio::time::timeout_at(deadline, inner.cli.resolve_repository_async(exec_path)) => {
            match res {
                Ok(Ok(repo)) => crate::workspace::normalize_identity_key(&repo.git_dir.to_string_lossy()),
                Ok(Err(_)) => root_key.to_string(),
                Err(_) => return Some(Err(())),
            }
        }
    };
    tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        res = tokio::time::timeout_at(deadline, inner.locks.lock_checkpoint_capture(&git_dir_key)) => {
            Some(res.map_err(|_| ()))
        }
    }
}

/// Spawns a tracked singleflight background recovery probe when a root's cooldown has elapsed.
/// Root-wide probes track cancellation per root rather than blocking per-thread `in_flight_after`.
pub(super) fn spawn_due_recovery_probe(
    service: &CheckpointService,
    execution_root: String,
    root_key: String,
    thread_id: Uuid,
    timeout: Duration,
) {
    let Some(epoch) = service
        .inner
        .timeout_backoff
        .claim_due_probe(&root_key, now_epoch_millis())
    else {
        return;
    };
    let inner = Arc::clone(&service.inner);
    if inner.timeout_backoff.shutdown_cancel.is_cancelled()
        || inner.timeout_backoff.probe_tasks.is_closed()
    {
        inner.timeout_backoff.release_probe(&root_key, epoch);
        return;
    }
    let cancel = inner.timeout_backoff.shutdown_cancel.child_token();
    inner
        .timeout_backoff
        .register_probe_cancel(&root_key, epoch, cancel.clone());
    let mut probe_guard = ProbeResetGuard {
        inner: Arc::clone(&inner),
        root_key: root_key.clone(),
        epoch,
        settled: false,
    };
    service.inner.timeout_backoff.probe_tasks.spawn(async move {
        let deadline = tokio::time::Instant::now() + timeout;
        let exec_path = PathBuf::from(&execution_root);
        let Ok(_removal_guard) = inner.removal_gate.enter_operation(&exec_path) else {
            inner
                .timeout_backoff
                .finish_probe_failure(&root_key, epoch, now_epoch_millis());
            probe_guard.mark_settled();
            return;
        };
        let Some(lock_res) =
            acquire_probe_capture_lock(&inner, &exec_path, &root_key, deadline, &cancel).await
        else {
            return;
        };
        let Ok(_dir_lock) = lock_res else {
            inner
                .timeout_backoff
                .finish_probe_failure(&root_key, epoch, now_epoch_millis());
            probe_guard.mark_settled();
            return;
        };
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            inner
                .timeout_backoff
                .finish_probe_failure(&root_key, epoch, now_epoch_millis());
            probe_guard.mark_settled();
            return;
        }
        let probe_ref = format!(
            "{}/probe-{}",
            thread_ref_prefix(thread_id).trim_end_matches('/'),
            Uuid::new_v4()
        );
        let request = CaptureSnapshotRequest {
            cwd: exec_path,
            checkpoint_ref: probe_ref.clone(),
            timeout: remaining,
            cancel: Some(cancel.clone()),
        };
        let cli = Arc::clone(&inner.cli);
        let svc = CheckpointService {
            inner: Arc::clone(&inner),
        };
        let ok = svc
            .run_blocking("checkpoint timeout recovery probe", move || {
                match capture_checkpoint_snapshot(&cli, &request)? {
                    CaptureOutcome::Captured(snap) => {
                        let _ = delete_checkpoint_refs(&cli, &snap.repo_root, &[probe_ref]);
                        Ok(true)
                    }
                    CaptureOutcome::NonGit => Ok(true),
                }
            })
            .await
            .unwrap_or(false);
        if ok && !cancel.is_cancelled() {
            inner.timeout_backoff.finish_probe_success(&root_key, epoch);
            probe_guard.mark_settled();
        } else if !cancel.is_cancelled() {
            inner
                .timeout_backoff
                .finish_probe_failure(&root_key, epoch, now_epoch_millis());
            probe_guard.mark_settled();
        }
    });
}
