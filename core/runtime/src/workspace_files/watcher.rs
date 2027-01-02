//! Owns non-recursive watches for expanded workspace directories.
//! Native rename stitching and bounded 2,000ms maximum-wait coalescing are delegated
//! to the shared `BatchingDebouncer`.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use notify_debouncer_full::notify::{self, ErrorKind, RecursiveMode};
use tokio::sync::broadcast;

use crate::{
    RuntimeError,
    support::observed_debouncer::{BatchingDebouncer, BatchingDebouncerConfig, FlushCallback},
    workspace::{ResolvedExecutionRoot, normalize_identity_key},
};

use super::{
    WorkspaceDirectoriesChangedEvent, WorkspaceFileIndexCache,
    validate::{
        canonicalize_workspace_root, is_git_metadata_name, resolve_workspace_directory_path,
    },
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
}

impl PendingDirectories {
    /// Records a changed path affecting a watched directory or one of its direct children,
    /// ignoring `.git` metadata and hidden `.*.lock` noise paths.
    fn observe_path(&mut self, path: &Path) -> bool {
        if is_ignored_watch_event_path(path) {
            return false;
        }
        let mut matched = false;
        for candidate in std::iter::once(path).chain(path.parent()) {
            if let Some(relative_dir) = self.watched.get(&watch_key(candidate)) {
                self.dirty.insert(relative_dir.clone());
                matched = true;
            }
        }
        matched
    }

    /// Replaces active keys and removes pending labels that are no longer watched.
    fn replace_paths(&mut self, paths: &HashMap<PathBuf, String>) -> bool {
        self.watched = paths
            .iter()
            .map(|(path, label)| (watch_key(path), label.clone()))
            .collect();
        let labels: BTreeSet<_> = paths.values().cloned().collect();
        self.dirty.retain(|label| labels.contains(label));
        self.dirty.is_empty()
    }

    /// Takes the current sorted refresh batch.
    fn take_changes(&mut self) -> Vec<String> {
        std::mem::take(&mut self.dirty).into_iter().collect()
    }
}

/// Owns one root's native watches and its shared `BatchingDebouncer`.
struct ActiveWatchSession {
    debouncer: BatchingDebouncer,
    root: ResolvedExecutionRoot,
    root_key: String,
    paths: HashMap<PathBuf, String>,
    pending: Arc<Mutex<PendingDirectories>>,
}

impl ActiveWatchSession {
    /// Starts a file-ID-aware watcher backed by `BatchingDebouncer`.
    fn new(
        root: ResolvedExecutionRoot,
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        index_cache: Arc<Mutex<WorkspaceFileIndexCache>>,
    ) -> Result<Self, RuntimeError> {
        let pending = Arc::new(Mutex::new(PendingDirectories::default()));
        let raw_pending = Arc::clone(&pending);
        let batch_pending = Arc::clone(&pending);
        let flush_pending = Arc::clone(&pending);
        let flush_root = root.clone();

        let on_flush: FlushCallback = Arc::new(move || {
            let root = flush_root.clone();
            let pending = Arc::clone(&flush_pending);
            let events = events.clone();
            let index_cache = Arc::clone(&index_cache);
            Box::pin(async move {
                publish_changes(&root, &pending, &events, &index_cache);
            })
        });

        let debouncer = BatchingDebouncer::start(
            BatchingDebouncerConfig {
                debounce: WORKSPACE_DIR_WATCH_DEBOUNCE,
                max_wait: WORKSPACE_DIR_WATCH_MAX_WAIT,
                failure_label: "Workspace directory watcher failed",
            },
            move |path: &Path| {
                raw_pending
                    .lock()
                    .expect("lock poisoned")
                    .observe_path(path)
            },
            move |debounced| {
                let mut guard = batch_pending.lock().expect("lock poisoned");
                let mut matched = false;
                for item in debounced {
                    for path in &item.event.paths {
                        if guard.observe_path(path) {
                            matched = true;
                        }
                    }
                }
                matched || !guard.dirty.is_empty()
            },
            on_flush,
        )
        .map_err(watch_error)?;

        let root_key = normalize_identity_key(&root.execution_root_key);
        Ok(Self {
            debouncer,
            root,
            root_key,
            paths: HashMap::new(),
            pending,
        })
    }

    /// Reconciles the requested path set best-effort without dropping healthy watches when a
    /// single directory fails to register or unwatch.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
        if self
            .pending
            .lock()
            .expect("lock poisoned")
            .replace_paths(&desired)
        {
            self.debouncer.reset_pending();
        }
        let debouncer = &mut self.debouncer;
        let installed =
            reconcile_watch_entries(&self.paths, desired, |action, path| match action {
                WatchAction::Unwatch => debouncer.unwatch(path),
                WatchAction::Watch => debouncer.watch(path, RecursiveMode::NonRecursive),
            });
        if self
            .pending
            .lock()
            .expect("lock poisoned")
            .replace_paths(&installed)
        {
            self.debouncer.reset_pending();
        }
        self.paths = installed;
        self.paths.len()
    }
}

/// Operation dispatched by [`reconcile_watch_entries`] against a native watch backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WatchAction {
    Watch,
    Unwatch,
}

/// Reconciles `current` watched paths toward `desired`, skipping individual failing directories
/// with a warning so one unreadable or OS-rejected directory never clears healthy workspace watches.
pub(super) fn reconcile_watch_entries(
    current: &HashMap<PathBuf, String>,
    desired: HashMap<PathBuf, String>,
    mut apply: impl FnMut(WatchAction, &Path) -> Result<(), notify::Error>,
) -> HashMap<PathBuf, String> {
    for (path, label) in current {
        if desired.contains_key(path) {
            continue;
        }
        match apply(WatchAction::Unwatch, path) {
            Ok(()) => {}
            Err(error)
                if matches!(
                    error.kind,
                    ErrorKind::WatchNotFound | ErrorKind::PathNotFound
                ) => {}
            Err(error) => {
                log::warn!(
                    target: "pamu::workspace_files",
                    "Failed to unwatch stale workspace directory '{label}': {error}"
                );
            }
        }
    }

    let mut installed = HashMap::with_capacity(desired.len());
    for (path, label) in desired {
        if !current.contains_key(&path) {
            match apply(WatchAction::Watch, &path) {
                Ok(()) => {}
                Err(error) if matches!(error.kind, ErrorKind::PathNotFound) => continue,
                Err(error) => {
                    log::warn!(
                        target: "pamu::workspace_files",
                        "Skipping workspace directory watch '{label}' after registration failure: {error}"
                    );
                    continue;
                }
            }
        }
        installed.insert(path, label);
    }
    installed
}

/// Manages a single active execution root's bounded directory subscriptions.
pub(crate) struct WorkspaceDirectoryWatcher {
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    index_cache: Arc<Mutex<WorkspaceFileIndexCache>>,
    active: Option<ActiveWatchSession>,
    generation: u64,
    shutting_down: bool,
}

impl WorkspaceDirectoryWatcher {
    /// Creates an idle directory watcher with a bounded event sender and linked index cache.
    pub(crate) fn new(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        index_cache: Arc<Mutex<WorkspaceFileIndexCache>>,
    ) -> Self {
        Self {
            events,
            index_cache,
            active: None,
            generation: 0,
            shutting_down: false,
        }
    }

    /// Reserves a monotonic watch-sync generation so stale async requests cannot overwrite newer state.
    pub(crate) fn begin_sync(&mut self) -> Option<u64> {
        if self.shutting_down {
            return None;
        }
        self.generation = self.generation.wrapping_add(1);
        Some(self.generation)
    }

    /// Releases native watches and cancels the flush task.
    pub(crate) fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.active = None;
    }

    /// Releases native watches for `workspace_id` when that workspace is removed.
    pub(crate) fn clear_for_workspace(&mut self, workspace_id: uuid::Uuid) {
        self.generation = self.generation.wrapping_add(1);
        if self
            .active
            .as_ref()
            .is_some_and(|active| active.root.workspace_id == workspace_id)
        {
            self.active = None;
        }
    }

    /// Releases native watches for `execution_root_key` prior to managed worktree removal.
    pub(crate) fn clear_for_execution_root(&mut self, execution_root_key: &str) {
        let wanted = normalize_identity_key(execution_root_key);
        if self
            .active
            .as_ref()
            .is_some_and(|active| active.root_key == wanted)
        {
            self.generation = self.generation.wrapping_add(1);
            self.active = None;
        }
    }

    /// Permanently stops accepting watch installs during runtime shutdown and drops active handles.
    pub(crate) fn shutdown(&mut self) {
        self.shutting_down = true;
        self.clear();
    }

    /// Resolves at most 64 requested paths and reconciles the active execution root.
    pub(crate) fn sync_watches_for_root(
        &mut self,
        expected_generation: u64,
        root: Option<ResolvedExecutionRoot>,
        relative_dirs: &[String],
    ) -> Result<usize, RuntimeError> {
        if self.shutting_down || self.generation != expected_generation {
            return Ok(0);
        }
        let Some(root) = root else {
            self.active = None;
            return Ok(0);
        };
        let desired = resolve_watch_paths(&root.execution_path, relative_dirs)?;
        match &self.active {
            Some(active)
                if active.root.workspace_id == root.workspace_id
                    && active.root.execution_root_key == root.execution_root_key
                    && active.root.execution_path == root.execution_path => {}
            _ => {
                self.active = None;
                self.active = Some(ActiveWatchSession::new(
                    root,
                    self.events.clone(),
                    self.index_cache.clone(),
                )?);
            }
        }
        let count = self
            .active
            .as_mut()
            .expect("active root initialized")
            .sync_paths(desired);
        Ok(count)
    }
}

/// Validates the retained watch targets through the shared workspace path boundary. Rejects
/// syntactically invalid caller paths (`..`, `.git`, absolute/drive prefixes) fail-fast, while
/// skipping missing, non-directory, unreadable, or escaped on-disk targets without aborting
/// healthy sibling watches.
fn resolve_watch_paths(
    root: &Path,
    requested: &[String],
) -> Result<HashMap<PathBuf, String>, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(root)?;
    let mut paths = HashMap::new();
    for relative_dir in requested.iter().take(MAX_WATCHED_DIRS) {
        let trimmed = relative_dir.trim();
        if !super::validate::is_root_relative_spec(trimmed)
            && super::validate::parse_safe_relative_path(trimmed).is_none()
        {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath,
            ));
        }
        match resolve_workspace_directory_path(&canonical_root, Some(relative_dir)) {
            Ok(resolved) => {
                paths.insert(resolved.canonical_path, resolved.relative_path);
            }
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::EntryNotFound
                | crate::error::WorkspaceFileError::PathNotDirectory,
            )) => {}
            Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::EntryUnreadable
                | crate::error::WorkspaceFileError::InvalidPath,
            )) => {
                log::warn!(
                    target: "pamu::workspace_files",
                    "Skipping invalid or unreadable workspace directory '{relative_dir}' from watch list"
                );
            }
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
    normalize_identity_key(&path.to_string_lossy())
}

/// Publishes pending refresh labels once and invalidates the linked workspace search index cache.
fn publish_changes(
    root: &ResolvedExecutionRoot,
    pending: &Mutex<PendingDirectories>,
    events: &broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    index_cache: &Mutex<WorkspaceFileIndexCache>,
) {
    let relative_dirs = pending.lock().expect("lock poisoned").take_changes();
    if !relative_dirs.is_empty() {
        index_cache
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&root.execution_path);
        let _ = events.send(WorkspaceDirectoriesChangedEvent {
            workspace_id: root.workspace_id,
            worktree_path: root.worktree_path.clone(),
            execution_root_key: root.execution_root_key.clone(),
            relative_dirs,
        });
    }
}

/// Maps native watcher failures into the common runtime storage error channel.
fn watch_error(error: notify::Error) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
        error.to_string(),
    )))
}
