//! Per-instance passive and refreshed quota-window state, bounded capacity enforcement,
//! trailing-edge event push throttling, and coalesced atomic disk persistence.

use std::{
    collections::HashMap,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use lru::LruCache;
use pamu_provider_api::{MAX_PROVIDER_INSTANCES, QUOTA_WINDOWS_MAX_SLOTS};
use tokio::sync::broadcast;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::usage::{QuotaWindowSlot, RuntimeQuotaUpdatedEvent};

/// Filename inside `<data_dir>/cache/` persisting the latest observed per-instance quota windows.
pub(crate) const QUOTA_WINDOWS_CACHE_FILENAME: &str = "quota-windows.json";
/// Maximum byte length accepted when reading the persisted quota-windows cache file (128 KiB).
const MAX_QUOTA_CACHE_BYTES: u64 = 128 * 1024;
/// Minimum per-instance push interval for passive `pamu://runtime-quota-updated` events.
const QUOTA_PUSH_MIN_INTERVAL: Duration = Duration::from_secs(2);
/// Broadcast channel capacity for live throttled quota-window updates.
const QUOTA_EVENT_CHANNEL_CAPACITY: usize = 32;

/// Per-instance throttle state for coalesced trailing-edge quota update pushes and disk flushes.
#[derive(Clone, Copy, Debug)]
struct QuotaPushThrottle {
    last_sent: Instant,
    trailing_scheduled: bool,
    generation: u64,
}

/// Thread-safe tracker owning bounded per-instance quota windows, disk persistence, and broadcast push.
pub(super) struct QuotaWindowTracker {
    windows: StdRwLock<LruCache<String, Vec<QuotaWindowSlot>>>,
    cache_path: Option<PathBuf>,
    pub(super) disk_write_lock: StdMutex<()>,
    pub(super) cache_dirty: AtomicBool,
    persist_scheduled: AtomicBool,
    shutdown_token: CancellationToken,
    task_tracker: TaskTracker,
    push_throttle: StdMutex<LruCache<String, QuotaPushThrottle>>,
    events_tx: broadcast::Sender<RuntimeQuotaUpdatedEvent>,
}

/// Loads previously persisted per-instance quota windows from `cache_path`, failing open to empty on missing/corrupt files.
pub(crate) fn load_persisted_quota_windows(
    cache_path: &Path,
) -> HashMap<String, Vec<QuotaWindowSlot>> {
    let Ok(raw) =
        pamu_platform::fs_atomic::read_bounded_regular_file(cache_path, MAX_QUOTA_CACHE_BYTES)
    else {
        return HashMap::new();
    };
    let Ok(decoded) = serde_json::from_slice::<HashMap<String, Vec<QuotaWindowSlot>>>(&raw) else {
        return HashMap::new();
    };
    let mut sanitized = HashMap::new();
    for (instance_id, slots) in decoded.into_iter().take(MAX_PROVIDER_INSTANCES) {
        let trimmed = instance_id.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut clean = Vec::new();
        merge_instance_quota_windows(&mut clean, slots);
        if !clean.is_empty() {
            sanitized.insert(trimmed.to_string(), clean);
        }
    }
    sanitized
}

/// Upserts passive in-band or manually refreshed quota windows by `window_id`, clamping percentages
/// to `0.0..=100.0` and capping stored slots at `QUOTA_WINDOWS_MAX_SLOTS`.
pub(crate) fn merge_instance_quota_windows(
    existing: &mut Vec<QuotaWindowSlot>,
    incoming: Vec<QuotaWindowSlot>,
) {
    for mut slot in incoming {
        let id = slot.window_id.trim();
        let label = slot.label.trim();
        if id.is_empty() || label.is_empty() {
            continue;
        }
        slot.window_id = id.to_string();
        slot.label = label.to_string();
        slot.used_percent = slot
            .used_percent
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 100.0));
        if let Some(current) = existing.iter_mut().find(|w| w.window_id == slot.window_id) {
            *current = slot;
        } else {
            if existing.len() >= QUOTA_WINDOWS_MAX_SLOTS {
                existing.remove(0);
            }
            existing.push(slot);
        }
    }
}

impl QuotaWindowTracker {
    /// Initializes a quota tracker seeded from `<data_dir>/cache/quota-windows.json` when disk-backed.
    pub(super) fn new(
        database_path: &Path,
        data_dir: &Path,
        shutdown_token: CancellationToken,
        task_tracker: TaskTracker,
    ) -> Arc<Self> {
        let cache_path = (database_path != Path::new(":memory:"))
            .then(|| data_dir.join("cache").join(QUOTA_WINDOWS_CACHE_FILENAME));
        let initial_windows = cache_path
            .as_deref()
            .map(load_persisted_quota_windows)
            .unwrap_or_default();
        let instance_cap = NonZeroUsize::new(MAX_PROVIDER_INSTANCES.max(1))
            .expect("quota cache instance cap must be non-zero");
        let mut windows_lru = LruCache::new(instance_cap);
        for (instance_id, slots) in initial_windows {
            windows_lru.put(instance_id, slots);
        }
        let (events_tx, _) = broadcast::channel(QUOTA_EVENT_CHANNEL_CAPACITY);
        Arc::new(Self {
            windows: StdRwLock::new(windows_lru),
            cache_path,
            disk_write_lock: StdMutex::new(()),
            cache_dirty: AtomicBool::new(false),
            persist_scheduled: AtomicBool::new(false),
            shutdown_token: shutdown_token.child_token(),
            task_tracker,
            push_throttle: StdMutex::new(LruCache::new(instance_cap)),
            events_tx,
        })
    }

    /// Subscribes to throttled live provider quota-window update events.
    pub(super) fn subscribe(&self) -> broadcast::Receiver<RuntimeQuotaUpdatedEvent> {
        self.events_tx.subscribe()
    }

    /// Clones the current per-instance quota-window snapshot map.
    pub(super) fn snapshot(&self) -> HashMap<String, Vec<QuotaWindowSlot>> {
        self.windows
            .read()
            .expect("lock poisoned")
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    /// Merges observed quota windows for `instance_id`, persists off-thread when changed,
    /// and emits a coalesced trailing-edge `RuntimeQuotaUpdatedEvent`.
    pub(super) fn record(
        self: &Arc<Self>,
        instance_id: &str,
        incoming: Vec<QuotaWindowSlot>,
        immediate_push: bool,
    ) {
        if self.shutdown_token.is_cancelled() || incoming.is_empty() {
            return;
        }
        let key = instance_id.trim();
        if key.is_empty() {
            return;
        }
        let updated_slots = {
            let mut quotas = self.windows.write().expect("lock poisoned");
            if self.shutdown_token.is_cancelled() {
                return;
            }
            let updated = if let Some(entry) = quotas.get_mut(key) {
                let previous = entry.clone();
                merge_instance_quota_windows(entry, incoming);
                if *entry == previous {
                    return;
                }
                entry.clone()
            } else {
                let mut next = Vec::new();
                merge_instance_quota_windows(&mut next, incoming);
                if next.is_empty() {
                    return;
                }
                quotas.put(key.to_string(), next.clone());
                next
            };
            self.cache_dirty.store(true, Ordering::Release);
            updated
        };

        self.dispatch_update_event(key, updated_slots, immediate_push);
    }

    /// Flushes any throttled or pending quota cache snapshot to disk before shutdown exits,
    /// cancelling this tracker's child token so trailing timers and future writes stop cleanly.
    pub(super) async fn flush_on_shutdown(self: &Arc<Self>) {
        self.shutdown_token.cancel();
        if self.cache_path.is_none() {
            return;
        }
        let tracker = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || {
            tracker.write_cache_now_sync();
        })
        .await;
    }

    /// Coalesces concurrent quota-cache disk writes onto a single tracked blocking worker loop.
    fn schedule_persist(self: &Arc<Self>) {
        if self.cache_path.is_none() || self.shutdown_token.is_cancelled() {
            return;
        }
        self.cache_dirty.store(true, Ordering::Release);
        if self
            .persist_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let tracker = Arc::clone(self);
        self.task_tracker.spawn_blocking(move || {
            tracker.drain_dirty_cache_sync();
        });
    }

    /// Drains the `cache_dirty` flag in a loop until no newer updates arrived during write or shutdown begins.
    fn drain_dirty_cache_sync(&self) {
        loop {
            if self.shutdown_token.is_cancelled() {
                self.persist_scheduled.store(false, Ordering::Release);
                break;
            }
            self.write_cache_now_sync();
            self.persist_scheduled.store(false, Ordering::Release);
            if self.shutdown_token.is_cancelled()
                || !self.cache_dirty.load(Ordering::Acquire)
                || self
                    .persist_scheduled
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_err()
            {
                break;
            }
        }
    }

    /// Atomically serializes and writes the latest quota-window snapshot if dirty.
    fn write_cache_now_sync(&self) {
        let Some(cache_path) = self.cache_path.as_ref() else {
            return;
        };
        let _guard = self.disk_write_lock.lock().expect("lock poisoned");
        if !self.cache_dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        let snapshot = self.snapshot();
        if let Ok(bytes) = serde_json::to_vec(&snapshot)
            && let Err(err) = pamu_platform::fs_atomic::write_bytes_atomic(cache_path, &bytes)
        {
            log::warn!(target: "pamu::usage", "failed to persist quota cache: {err}");
        }
    }

    /// Broadcasts `RuntimeQuotaUpdatedEvent` + persists immediately, or schedules one trailing flush.
    fn dispatch_update_event(
        self: &Arc<Self>,
        instance_id: &str,
        latest_slots: Vec<QuotaWindowSlot>,
        immediate_push: bool,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let now = Instant::now();
        let scheduled = {
            let mut throttle = self.push_throttle.lock().expect("lock poisoned");
            match throttle.get_mut(instance_id) {
                Some(entry)
                    if !immediate_push
                        && now.duration_since(entry.last_sent) < QUOTA_PUSH_MIN_INTERVAL =>
                {
                    if entry.trailing_scheduled {
                        return;
                    }
                    entry.trailing_scheduled = true;
                    Some((
                        QUOTA_PUSH_MIN_INTERVAL.saturating_sub(now.duration_since(entry.last_sent)),
                        entry.generation,
                    ))
                }
                existing => {
                    let next_gen = existing.map_or(1, |entry| entry.generation.wrapping_add(1));
                    throttle.put(
                        instance_id.to_string(),
                        QuotaPushThrottle {
                            last_sent: now,
                            trailing_scheduled: false,
                            generation: next_gen,
                        },
                    );
                    None
                }
            }
        };

        let Some((delay, expected_gen)) = scheduled else {
            self.schedule_persist();
            let _ = self.events_tx.send(RuntimeQuotaUpdatedEvent {
                instance_id: instance_id.to_string(),
                quota_windows: latest_slots,
            });
            return;
        };

        let weak = Arc::downgrade(self);
        let key = instance_id.to_string();
        let shutdown = self.shutdown_token.clone();
        self.task_tracker.spawn(async move {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => return,
                () = tokio::time::sleep(delay) => {}
            }
            let Some(tracker) = weak.upgrade() else {
                return;
            };
            if tracker.shutdown_token.is_cancelled() {
                return;
            }
            {
                let mut throttle = tracker.push_throttle.lock().expect("lock poisoned");
                let Some(entry) = throttle.get_mut(&key) else {
                    return;
                };
                if !entry.trailing_scheduled || entry.generation != expected_gen {
                    return;
                }
                entry.last_sent = Instant::now();
                entry.trailing_scheduled = false;
                entry.generation = entry.generation.wrapping_add(1);
            }
            tracker.schedule_persist();
            let latest = tracker
                .windows
                .read()
                .expect("lock poisoned")
                .peek(&key)
                .cloned();
            if let Some(quota_windows) = latest {
                let _ = tracker.events_tx.send(RuntimeQuotaUpdatedEvent {
                    instance_id: key,
                    quota_windows,
                });
            }
        });
    }
}
