//! File-ID-aware `notify-debouncer-full` wrapper enforcing both a quiet-window debounce
//! and a bounded maximum-wait ceiling so continuous filesystem bursts never starve refreshes.
//! Observes raw paths through `BoundedFileIds` without any `thread_local!` or wrapper `Watcher`.

use std::{
    cell::RefCell,
    future::Future,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    thread::{self, ThreadId},
    time::{Duration, Instant},
};

use lru::LruCache;
use notify_debouncer_full::{
    Config as DebounceConfig, DebounceEventResult, DebouncedEvent, Debouncer, FileIdCache,
    WatchRoot,
    file_id::{self, FileId},
    new_debouncer_opt,
    notify::{self, RecommendedWatcher, RecursiveMode},
};
use tokio::sync::Notify;
use tokio_util::task::AbortOnDropHandle;

use crate::diagnostics;

/// Maximum retained native identities; older identities are evicted on insertion.
const MAX_CACHED_FILE_IDS: usize = 25_000;

/// Callback notified with every raw path touched by native filesystem events inside `BoundedFileIds`.
type PathSignal = Arc<dyn Fn(&Path) + Send + Sync>;

/// Async flush callback executed by `BatchingDebouncer` whenever quiet-window or max-wait expires.
pub(crate) type FlushCallback =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Bounded native-identity cache shared by debounced filesystem observers, optionally reporting
/// live raw filesystem event paths (suppressed only for the specific thread executing `watch`/`unwatch`).
pub(crate) struct BoundedFileIds {
    ids: RefCell<LruCache<PathBuf, FileId>>,
    raw_observer: Option<PathSignal>,
    suppressed_thread: Arc<StdMutex<Option<ThreadId>>>,
}

impl BoundedFileIds {
    /// Creates a native-identity cache with an explicit nonzero entry limit and optional raw path observer.
    pub(super) fn with_observer(
        capacity: NonZeroUsize,
        raw_observer: Option<PathSignal>,
        suppressed_thread: Arc<StdMutex<Option<ThreadId>>>,
    ) -> Self {
        Self {
            ids: RefCell::new(LruCache::new(capacity)),
            raw_observer,
            suppressed_thread,
        }
    }

    /// Notifies `raw_observer` for `path` unless the current thread is running `watch`/`unwatch`.
    fn notify_path(&self, path: &Path) {
        let is_suppressed =
            *self.suppressed_thread.lock().expect("lock poisoned") == Some(thread::current().id());
        if !is_suppressed && let Some(observer) = self.raw_observer.as_ref() {
            observer(path);
        }
    }
}

impl FileIdCache for BoundedFileIds {
    fn cached_file_id(&self, path: &Path) -> Option<impl AsRef<FileId>> {
        self.notify_path(path);
        self.ids.borrow_mut().get(path).cloned()
    }

    fn add_single_path(&mut self, path: &Path) {
        self.notify_path(path);
        if let Ok(id) = file_id::get_file_id(path) {
            self.ids.get_mut().put(path.to_path_buf(), id);
        }
    }

    fn remove_path(&mut self, path: &Path) {
        self.notify_path(path);
        let ids = self.ids.get_mut();
        let removed: Vec<_> = ids
            .iter()
            .filter(|(key, _)| key.starts_with(path))
            .map(|(key, _)| key.clone())
            .collect();
        for key in removed {
            ids.pop(&key);
        }
    }

    fn rescan(&mut self, roots: &[WatchRoot]) {
        self.ids.get_mut().clear();
        for root in roots {
            self.notify_path(&root.path);
            self.add_path(&root.path, root.recursive_mode);
        }
    }
}

/// RAII guard restoring thread-scoped raw-observer suppression after synchronous `watch` / `unwatch`.
struct SuppressRawGuard<'a>(&'a StdMutex<Option<ThreadId>>);

impl Drop for SuppressRawGuard<'_> {
    fn drop(&mut self) {
        *self.0.lock().expect("lock poisoned") = None;
    }
}

/// Shared pending deadline state synchronizing raw-path observation and debounced batch delivery.
#[derive(Default)]
struct PendingBatch {
    first_seen: Option<Instant>,
    debounced_ready: bool,
}

impl PendingBatch {
    /// Marks a relevant raw path event and returns whether a new max-wait window started.
    fn mark_raw(&mut self) -> bool {
        if self.first_seen.is_none() {
            self.first_seen = Some(Instant::now());
            true
        } else {
            false
        }
    }

    /// Marks the debouncer quiet window complete if a relevant change was observed.
    fn mark_debounced_ready(&mut self, saw_relevant: bool) -> bool {
        if saw_relevant && self.first_seen.is_none() {
            self.first_seen = Some(Instant::now());
        }
        if self.first_seen.is_some() {
            self.debounced_ready = true;
            true
        } else {
            false
        }
    }

    /// Consumes pending work when either the quiet window settled or `max_wait` elapsed.
    fn take_if_due(&mut self, now: Instant, max_wait: Duration) -> bool {
        let due_by_max_wait = self
            .first_seen
            .is_some_and(|started| now.saturating_duration_since(started) >= max_wait);
        if self.debounced_ready || due_by_max_wait {
            self.first_seen = None;
            self.debounced_ready = false;
            true
        } else {
            false
        }
    }

    /// Returns the active max-wait deadline, if any pending change exists.
    fn next_deadline(&self, max_wait: Duration) -> Option<Instant> {
        self.first_seen.map(|started| started + max_wait)
    }

    /// Clears pending state when watched roots change and no dirty entries remain.
    fn clear(&mut self) {
        self.first_seen = None;
        self.debounced_ready = false;
    }
}

/// Builds the backend `notify::Config` with core event filtering and symlink traversal disabled.
pub(crate) fn build_watcher_notify_config() -> notify::Config {
    notify::Config::default()
        .with_event_kinds(notify::EventKindMask::CORE)
        .with_follow_symlinks(false)
}

/// Configuration for `BatchingDebouncer`.
pub(crate) struct BatchingDebouncerConfig {
    pub debounce: Duration,
    pub max_wait: Duration,
    pub failure_label: &'static str,
}

/// Owns a `notify-debouncer-full` native watcher and its single shared quiet-window + max-wait flush task.
pub(crate) struct BatchingDebouncer {
    // Abort the async flush task before dropping native watcher resources.
    _worker: AbortOnDropHandle<()>,
    debouncer: Debouncer<RecommendedWatcher, BoundedFileIds>,
    suppressed_thread: Arc<StdMutex<Option<ThreadId>>>,
    pending: Arc<StdMutex<PendingBatch>>,
    wake: Arc<Notify>,
}

impl BatchingDebouncer {
    /// Starts a debounced native watcher backed by `BoundedFileIds` and a single Tokio flush loop.
    /// `observe_path` returns `true` when `path` is relevant to the caller; `observe_batch` handles
    /// stitched `DebouncedEvent` slices and returns `true` when any event in the batch is relevant.
    pub(crate) fn start<FPath, FBatch>(
        config: BatchingDebouncerConfig,
        observe_path: FPath,
        observe_batch: FBatch,
        on_flush: FlushCallback,
    ) -> notify::Result<Self>
    where
        FPath: Fn(&Path) -> bool + Send + Sync + 'static,
        FBatch: Fn(&[DebouncedEvent]) -> bool + Send + 'static,
    {
        let pending = Arc::new(StdMutex::new(PendingBatch::default()));
        let wake = Arc::new(Notify::new());
        let suppressed_thread = Arc::new(StdMutex::new(None));

        let raw_pending = Arc::clone(&pending);
        let raw_wake = Arc::clone(&wake);
        let raw_observer: PathSignal = Arc::new(move |path: &Path| {
            if observe_path(path) && raw_pending.lock().expect("lock poisoned").mark_raw() {
                raw_wake.notify_one();
            }
        });

        let batch_pending = Arc::clone(&pending);
        let batch_wake = Arc::clone(&wake);
        let failure_label = config.failure_label;
        let debouncer = new_debouncer_opt::<_, RecommendedWatcher, BoundedFileIds>(
            DebounceConfig::default()
                .with_timeout(config.debounce)
                .with_notify_config(build_watcher_notify_config()),
            move |result: DebounceEventResult| match result {
                Ok(events) => {
                    let relevant = observe_batch(&events);
                    if batch_pending
                        .lock()
                        .expect("lock poisoned")
                        .mark_debounced_ready(relevant)
                    {
                        batch_wake.notify_one();
                    }
                }
                Err(_) => {
                    diagnostics::failure(diagnostics::stage::RUNTIME, failure_label);
                }
            },
            BoundedFileIds::with_observer(
                NonZeroUsize::new(MAX_CACHED_FILE_IDS).expect("positive identity capacity"),
                Some(raw_observer),
                Arc::clone(&suppressed_thread),
            ),
        )?;

        let worker = tokio::spawn(run_coalescing_loop(
            config.max_wait,
            Arc::clone(&pending),
            Arc::clone(&wake),
            on_flush,
        ));

        Ok(Self {
            _worker: AbortOnDropHandle::new(worker),
            debouncer,
            suppressed_thread,
            pending,
            wake,
        })
    }

    /// Installs a native watch on `path` while suppressing only this thread's cache-seeding notifications.
    pub(crate) fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        *self.suppressed_thread.lock().expect("lock poisoned") = Some(thread::current().id());
        let _guard = SuppressRawGuard(&self.suppressed_thread);
        self.debouncer.watch(path, mode)
    }

    /// Removes a native watch from `path` while suppressing only this thread's cache-eviction notifications.
    pub(crate) fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        *self.suppressed_thread.lock().expect("lock poisoned") = Some(thread::current().id());
        let _guard = SuppressRawGuard(&self.suppressed_thread);
        self.debouncer.unwatch(path)
    }

    /// Clears pending flush timers when the caller discards all pending dirty paths.
    pub(crate) fn reset_pending(&self) {
        self.pending.lock().expect("lock poisoned").clear();
        self.wake.notify_one();
    }
}

/// Shared Tokio loop flushing debounced refreshes on quiet-window completion or `max_wait` expiry.
async fn run_coalescing_loop(
    max_wait: Duration,
    pending: Arc<StdMutex<PendingBatch>>,
    wake: Arc<Notify>,
    on_flush: FlushCallback,
) {
    loop {
        let (should_flush, deadline) = {
            let mut state = pending.lock().expect("lock poisoned");
            if state.take_if_due(Instant::now(), max_wait) {
                (true, None)
            } else {
                (false, state.next_deadline(max_wait))
            }
        };

        if should_flush {
            on_flush().await;
            continue;
        }

        match deadline {
            Some(deadline) => {
                tokio::select! {
                    _ = wake.notified() => {}
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {}
                }
            }
            None => wake.notified().await,
        }
    }
}
