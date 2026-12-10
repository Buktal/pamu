//! Constructs a file-ID-aware debouncer with a raw-event observation point.
//! A scoped constructor slot transfers per-instance context through the native
//! watcher constructor, which accepts only its event handler and configuration.

use std::{
    cell::RefCell,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use file_id::FileId;
use lru::LruCache;

use notify::{
    Config, Event, EventHandler, RecommendedWatcher, RecursiveMode, WatchedPath, Watcher,
    WatcherKind,
};
use notify_debouncer_full::{
    Config as DebounceConfig, DebounceEventHandler, Debouncer, FileIdCache, WatchRoot,
    new_debouncer_opt,
};

pub(crate) type RawObserver = Arc<dyn Fn(&notify::Result<Event>) + Send + Sync>;
pub(crate) type ObservedDebouncer = Debouncer<ObservedWatcher, BoundedFileIds>;

/// Maximum retained native identities; older identities are evicted on insertion.
const MAX_CACHED_FILE_IDS: usize = 25_000;

/// Bounded native-identity cache shared by debounced filesystem observers.
pub(crate) struct BoundedFileIds {
    ids: RefCell<LruCache<PathBuf, FileId>>,
}

impl BoundedFileIds {
    /// Creates a native-identity cache with an explicit nonzero entry limit.
    pub(super) fn new(capacity: NonZeroUsize) -> Self {
        Self {
            ids: RefCell::new(LruCache::new(capacity)),
        }
    }
}

impl FileIdCache for BoundedFileIds {
    fn cached_file_id(&self, path: &Path) -> Option<impl AsRef<FileId>> {
        self.ids.borrow_mut().get(path).cloned()
    }

    fn add_single_path(&mut self, path: &Path) {
        if let Ok(id) = file_id::get_file_id(path) {
            self.ids.get_mut().put(path.to_path_buf(), id);
        }
    }

    fn remove_path(&mut self, path: &Path) {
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
            self.add_path(&root.path, root.recursive_mode);
        }
    }
}

thread_local! {
    static CONSTRUCTION_OBSERVER: RefCell<Option<RawObserver>> = const { RefCell::new(None) };
}

/// Releases constructor context on success, error, and unwinding.
struct ConstructionScope;

impl Drop for ConstructionScope {
    fn drop(&mut self) {
        CONSTRUCTION_OBSERVER.with(|slot| slot.borrow_mut().take());
    }
}

/// Forwards native events through a per-instance observer before debouncing.
pub(crate) struct ObservedWatcher(RecommendedWatcher);

impl Watcher for ObservedWatcher {
    fn new<F: EventHandler>(mut handler: F, config: Config) -> notify::Result<Self> {
        let observer = CONSTRUCTION_OBSERVER
            .with(|slot| slot.borrow_mut().take())
            .expect("observed watcher requires scoped construction");
        RecommendedWatcher::new(
            move |event| {
                observer(&event);
                handler.handle_event(event);
            },
            config,
        )
        .map(Self)
    }

    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        self.0.watch(path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        self.0.unwatch(path)
    }

    fn configure(&mut self, config: Config) -> notify::Result<bool> {
        self.0.configure(config)
    }

    fn watched_paths(&self) -> notify::Result<Vec<WatchedPath>> {
        self.0.watched_paths()
    }

    fn kind() -> WatcherKind {
        RecommendedWatcher::kind()
    }
}

/// Constructs one native watcher with debounced delivery and raw-event observation.
pub(crate) fn new_observed_debouncer<F: DebounceEventHandler>(
    timeout: Duration,
    observer: RawObserver,
    handler: F,
) -> notify::Result<ObservedDebouncer> {
    CONSTRUCTION_OBSERVER.with(|slot| slot.replace(Some(observer)));
    let _scope = ConstructionScope;
    new_debouncer_opt::<F, ObservedWatcher, BoundedFileIds>(
        DebounceConfig::default().with_timeout(timeout),
        handler,
        BoundedFileIds::new(
            NonZeroUsize::new(MAX_CACHED_FILE_IDS).expect("positive identity capacity"),
        ),
    )
}
