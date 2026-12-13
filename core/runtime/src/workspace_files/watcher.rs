//! Owns non-recursive watches for expanded workspace directories.
//! Native rename stitching uses the shared file-ID-aware debouncer; raw events
//! establish a bounded refresh deadline that continuous changes cannot postpone.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use notify::{ErrorKind, Event, RecursiveMode};
use notify_debouncer_full::DebounceEventResult;
use tokio::sync::{Notify, broadcast};
use tokio_util::task::AbortOnDropHandle;

use crate::{
    RuntimeError, diagnostics,
    support::observed_debouncer::{ObservedDebouncer, new_observed_debouncer},
    workspace::{ResolvedExecutionRoot, normalize_identity_key},
};

use super::{
    WorkspaceDirectoriesChangedEvent,
    validate::{is_git_metadata_name, resolve_workspace_directory_path},
};

/// Maximum number of requested non-recursive directory watches.
pub const MAX_WATCHED_DIRS: usize = 64;
/// Quiet-period delay before publishing native directory changes.
pub const WORKSPACE_DIR_WATCH_DEBOUNCE: Duration = Duration::from_millis(250);
/// Maximum time from the first pending change to a published refresh.
pub const WORKSPACE_DIR_WATCH_MAX_WAIT: Duration = Duration::from_millis(2_000);
/// Bounded channel capacity for directory refresh batches.
pub const WORKSPACE_DIR_EVENT_CAPACITY: usize = 64;

/// Stores at most 64 watched directory keys and their pending refresh labels.
#[derive(Default)]
struct PendingDirectories {
    watched: HashMap<String, String>,
    dirty: BTreeSet<String>,
    started: Option<Instant>,
}

impl PendingDirectories {
    /// Records changes affecting a watched directory or one of its direct children,
    /// ignoring `.git` metadata and `*.lock` noise paths.
    fn observe(&mut self, event: &Event) -> bool {
        let was_pending = self.started.is_some();
        for path in &event.paths {
            if is_ignored_watch_event_path(path) {
                continue;
            }
            for candidate in std::iter::once(path.as_path()).chain(path.parent()) {
                if let Some(relative_dir) = self.watched.get(&watch_key(candidate)) {
                    self.dirty.insert(relative_dir.clone());
                }
            }
        }
        if !self.dirty.is_empty() && !was_pending {
            self.started = Some(Instant::now());
        }
        !was_pending && self.started.is_some()
    }

    /// Replaces active keys and removes pending labels that are no longer watched.
    fn replace_paths(&mut self, paths: &HashMap<PathBuf, String>) {
        self.watched = paths
            .iter()
            .map(|(path, label)| (watch_key(path), label.clone()))
            .collect();
        let labels: BTreeSet<_> = paths.values().cloned().collect();
        self.dirty.retain(|label| labels.contains(label));
        if self.dirty.is_empty() {
            self.started = None;
        }
    }

    /// Takes the current sorted refresh batch and clears its deadline.
    fn take_changes(&mut self) -> Vec<String> {
        self.started = None;
        std::mem::take(&mut self.dirty).into_iter().collect()
    }
}

/// Owns one root's native watches and its bounded refresh task.
struct ActiveWatchSession {
    // Stop the refresh task before dropping native watcher resources.
    _worker: AbortOnDropHandle<()>,
    debouncer: ObservedDebouncer,
    root: ResolvedExecutionRoot,
    paths: HashMap<PathBuf, String>,
    pending: Arc<Mutex<PendingDirectories>>,
    wake: Arc<Notify>,
}

impl ActiveWatchSession {
    /// Starts a file-ID-aware watcher and a two-second maximum-wait task.
    fn new(
        root: ResolvedExecutionRoot,
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    ) -> Result<Self, RuntimeError> {
        let pending = Arc::new(Mutex::new(PendingDirectories::default()));
        let wake = Arc::new(Notify::new());
        let raw_pending = pending.clone();
        let raw_wake = wake.clone();
        let raw_observer = Arc::new(move |result: &notify::Result<Event>| {
            if let Ok(event) = result
                && raw_pending.lock().expect("lock poisoned").observe(event)
            {
                raw_wake.notify_one();
            }
        });
        let batch_pending = pending.clone();
        let batch_wake = wake.clone();
        let batch_events = events.clone();
        let batch_root = root.clone();
        let debouncer = new_observed_debouncer(
            WORKSPACE_DIR_WATCH_DEBOUNCE,
            raw_observer,
            move |result: DebounceEventResult| match result {
                Ok(_) => {
                    publish_changes(&batch_root, &batch_pending, &batch_events);
                    batch_wake.notify_one();
                }
                Err(_) => {
                    diagnostics::failure(
                        diagnostics::stage::RUNTIME,
                        "Workspace directory watcher failed",
                    );
                }
            },
        )
        .map_err(watch_error)?;
        let worker = tokio::spawn(run_max_wait(
            root.clone(),
            pending.clone(),
            wake.clone(),
            events,
        ));
        Ok(Self {
            _worker: AbortOnDropHandle::new(worker),
            debouncer,
            root,
            paths: HashMap::new(),
            pending,
            wake,
        })
    }

    /// Reconciles the requested path set without retaining stale native handles.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> Result<usize, RuntimeError> {
        self.pending
            .lock()
            .expect("lock poisoned")
            .replace_paths(&desired);
        self.wake.notify_one();
        for path in self
            .paths
            .keys()
            .filter(|path| !desired.contains_key(*path))
        {
            match self.debouncer.unwatch(path) {
                Ok(()) => {}
                Err(error)
                    if matches!(
                        error.kind,
                        ErrorKind::WatchNotFound | ErrorKind::PathNotFound
                    ) => {}
                Err(error) => return Err(watch_error(error)),
            }
        }
        let mut installed = HashMap::new();
        for (path, label) in desired {
            if !self.paths.contains_key(&path) {
                match self.debouncer.watch(&path, RecursiveMode::NonRecursive) {
                    Ok(()) => {}
                    Err(error) if matches!(error.kind, ErrorKind::PathNotFound) => continue,
                    Err(error) => return Err(watch_error(error)),
                }
            }
            installed.insert(path, label);
        }
        self.pending
            .lock()
            .expect("lock poisoned")
            .replace_paths(&installed);
        self.paths = installed;
        Ok(self.paths.len())
    }
}

/// Manages a single active execution root's bounded directory subscriptions.
pub(crate) struct WorkspaceDirectoryWatcher {
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    active: Option<ActiveWatchSession>,
}

impl WorkspaceDirectoryWatcher {
    /// Creates an idle directory watcher with a bounded event sender.
    pub(crate) fn new(events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>) -> Self {
        Self {
            events,
            active: None,
        }
    }

    /// Releases native watches and cancels the maximum-wait task.
    pub(crate) fn clear(&mut self) {
        self.active = None;
    }

    /// Resolves at most 64 requested paths and reconciles the active execution root.
    pub(crate) fn sync_watches_for_root(
        &mut self,
        root: Option<ResolvedExecutionRoot>,
        relative_dirs: &[String],
    ) -> Result<usize, RuntimeError> {
        let Some(root) = root else {
            self.clear();
            return Ok(0);
        };
        let desired = resolve_watch_paths(&root.execution_path, relative_dirs)?;
        match &self.active {
            Some(active)
                if active.root.workspace_id == root.workspace_id
                    && active.root.execution_root_key == root.execution_root_key
                    && active.root.execution_path == root.execution_path => {}
            _ => {
                self.clear();
                self.active = Some(ActiveWatchSession::new(root, self.events.clone())?);
            }
        }
        let result = self
            .active
            .as_mut()
            .expect("active root initialized")
            .sync_paths(desired);
        if result.is_err() {
            self.clear();
        }
        result
    }
}

/// Validates the retained watch targets through the shared workspace path boundary.
fn resolve_watch_paths(
    root: &Path,
    requested: &[String],
) -> Result<HashMap<PathBuf, String>, RuntimeError> {
    let mut paths = HashMap::new();
    for relative_dir in requested.iter().take(MAX_WATCHED_DIRS) {
        match resolve_workspace_directory_path(root, Some(relative_dir)) {
            Ok(resolved) => {
                paths.insert(resolved.canonical_path, resolved.relative_path);
            }
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::EntryNotFound
                | crate::error::WorkspaceFileError::PathNotDirectory,
            )) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(paths)
}

/// Returns whether a native watcher event path targets `.git` metadata or a hidden transient lockfile
/// (preserving legitimate workspace dependency lockfiles such as `Cargo.lock` or `bun.lock`).
fn is_ignored_watch_event_path(path: &Path) -> bool {
    if path.components().any(|component| {
        matches!(
            component,
            std::path::Component::Normal(part)
                if part.to_str().is_some_and(is_git_metadata_name)
        )
    }) {
        return true;
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            lower.starts_with('.') && lower.ends_with(".lock")
        })
}

/// Normalizes canonical native paths for lookup without additional filesystem I/O.
fn watch_key(path: &Path) -> String {
    normalize_identity_key(&dunce::simplified(path).to_string_lossy())
}

/// Publishes pending refresh labels once, allowing subscriptions to be absent while idle.
fn publish_changes(
    root: &ResolvedExecutionRoot,
    pending: &Mutex<PendingDirectories>,
    events: &broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
) {
    let relative_dirs = pending.lock().expect("lock poisoned").take_changes();
    if !relative_dirs.is_empty() {
        let _ = events.send(WorkspaceDirectoriesChangedEvent {
            workspace_id: root.workspace_id,
            worktree_path: root.worktree_path.clone(),
            execution_root_key: root.execution_root_key.clone(),
            relative_dirs,
        });
    }
}

/// Flushes the first pending change after two seconds even during continuous native events.
async fn run_max_wait(
    root: ResolvedExecutionRoot,
    pending: Arc<Mutex<PendingDirectories>>,
    wake: Arc<Notify>,
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
) {
    loop {
        let deadline = pending
            .lock()
            .expect("lock poisoned")
            .started
            .map(|started| tokio::time::Instant::from_std(started + WORKSPACE_DIR_WATCH_MAX_WAIT));
        match deadline {
            Some(deadline) => tokio::select! {
                _ = wake.notified() => {}
                _ = tokio::time::sleep_until(deadline) => publish_changes(&root, &pending, &events),
            },
            None => wake.notified().await,
        }
    }
}

/// Maps native watcher failures into the common runtime storage error channel.
fn watch_error(error: notify::Error) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
        error.to_string(),
    )))
}
