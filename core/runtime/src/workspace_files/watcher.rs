//! On-demand non-recursive directory watcher for expanded workspace folders and open-file parent directories.
//! Watches strictly the requested relative directories of the active workspace
//! (`RecursiveMode::NonRecursive`, bounded by `MAX_WATCHED_DIRS`), validates every target through
//! the unified workspace path boundary, coalesces noisy bursts with trailing debounce plus a
//! `maxWait` anti-starvation ceiling, verifies directory identity on rename/remove events to drop
//! or rebuild stale handles, and immediately releases OS watch handles on collapse, workspace switch,
//! or runtime shutdown.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use notify::{Event, EventKind, event::ModifyKind};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::RuntimeError;

use super::WorkspaceDirectoriesChangedEvent;

use super::{
    canonicalize_workspace_root,
    validate::{is_root_relative_spec, parse_safe_relative_path, resolve_workspace_directory_path},
    watcher_identity::{SharedWatchedMap, WatchHandleState, normalize_watch_key},
};

/// Upper bound on simultaneously watched directories for the active workspace.
pub const MAX_WATCHED_DIRS: usize = 64;

/// Default debounce window coalescing bursts of filesystem events before notifying the UI.
pub const WORKSPACE_DIR_WATCH_DEBOUNCE: Duration = Duration::from_millis(250);

/// Maximum wait ceiling before flushing dirty directory signals during continuous writes.
pub const WORKSPACE_DIR_WATCH_MAX_WAIT: Duration = Duration::from_millis(1_000);

/// Broadcast buffer capacity for debounced workspace directory change events.
pub const WORKSPACE_DIR_EVENT_CAPACITY: usize = 64;

/// Internal signal delivered from the `notify` callback to the session debounce worker thread.
enum WatcherSignal {
    DirChanged {
        relative_dir: String,
        saw_rename: bool,
    },
    VerifyAllIdentities,
    Shutdown,
}

/// Active OS watch session bound to a single execution root and its currently watched directories.
struct ActiveWatchSession {
    workspace_id: Uuid,
    worktree_path: Option<String>,
    execution_root_key: String,
    canonical_root: PathBuf,
    handle_state: Arc<Mutex<WatchHandleState>>,
    signal_tx: mpsc::Sender<WatcherSignal>,
    debounce_thread: Option<JoinHandle<()>>,
}

impl ActiveWatchSession {
    /// Creates a fresh non-recursive `notify` watcher and debounce/`maxWait` worker thread for one execution root.
    fn start(
        workspace_id: Uuid,
        worktree_path: Option<String>,
        execution_root_key: String,
        canonical_root: PathBuf,
        debounce: Duration,
        max_wait: Duration,
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    ) -> Result<Self, RuntimeError> {
        let lookup_by_key: SharedWatchedMap = Arc::new(Mutex::new(HashMap::new()));
        let (signal_tx, signal_rx) = mpsc::channel::<WatcherSignal>();

        let callback_lookup = lookup_by_key.clone();
        let callback_tx = signal_tx.clone();
        let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            let Ok(event) = result else {
                let _ = callback_tx.send(WatcherSignal::VerifyAllIdentities);
                return;
            };
            if !is_relevant_event_kind(&event.kind) {
                return;
            }
            let saw_rename = is_rename_or_remove_event(&event.kind);
            let matched = resolve_affected_relative_dirs(&callback_lookup, &event.paths);
            if matched.is_empty() && saw_rename {
                let _ = callback_tx.send(WatcherSignal::VerifyAllIdentities);
                return;
            }
            for relative_dir in matched {
                let _ = callback_tx.send(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                });
            }
        })
        .map_err(|error| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                error.to_string(),
            )))
        })?;

        let handle_state = Arc::new(Mutex::new(WatchHandleState::new(
            canonical_root.clone(),
            lookup_by_key,
            watcher,
        )));

        let worker_handles = handle_state.clone();
        let worker_worktree = worktree_path.clone();
        let worker_root_key = execution_root_key.clone();
        let debounce_thread = thread::Builder::new()
            .name("pamu-workspace-dir-debounce".into())
            .spawn(move || {
                run_debounce_loop(
                    workspace_id,
                    worker_worktree,
                    worker_root_key,
                    debounce,
                    max_wait,
                    worker_handles,
                    signal_rx,
                    events,
                );
            })
            .map_err(|err| RuntimeError::Storage(crate::error::StorageError::Io(err)))?;

        Ok(Self {
            workspace_id,
            worktree_path,
            execution_root_key,
            canonical_root,
            handle_state,
            signal_tx,
            debounce_thread: Some(debounce_thread),
        })
    }

    /// Reconciles registered non-recursive OS watches against `desired` canonical paths.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .sync_paths(desired)
    }

    /// Returns the number of currently active watched directories in this session.
    #[cfg(test)]
    fn active_watch_count(&self) -> usize {
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_watch_count()
    }
}

impl Drop for ActiveWatchSession {
    /// Stops the debounce worker thread and releases all OS watch handles on drop.
    fn drop(&mut self) {
        let _ = self.signal_tx.send(WatcherSignal::Shutdown);
        if let Some(handle) = self.debounce_thread.take() {
            let _ = handle.join();
        }
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .unwatch_all();
    }
}

/// Manages on-demand non-recursive directory watches for the currently active workspace.
pub(crate) struct WorkspaceDirectoryWatcher {
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    debounce: Duration,
    max_wait: Duration,
    active: Option<ActiveWatchSession>,
}

impl WorkspaceDirectoryWatcher {
    /// Constructs a watcher emitting debounced events with `WORKSPACE_DIR_WATCH_DEBOUNCE` and `WORKSPACE_DIR_WATCH_MAX_WAIT`.
    pub(crate) fn new(events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>) -> Self {
        Self::with_timings(
            events,
            WORKSPACE_DIR_WATCH_DEBOUNCE,
            WORKSPACE_DIR_WATCH_MAX_WAIT,
        )
    }

    /// Constructs a watcher with an explicit debounce duration and default `maxWait` ceiling.
    #[cfg(test)]
    pub(crate) fn with_debounce(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        debounce: Duration,
    ) -> Self {
        Self::with_timings(events, debounce, WORKSPACE_DIR_WATCH_MAX_WAIT)
    }

    /// Constructs a watcher with explicit debounce and `maxWait` durations (used by deterministic tests).
    pub(crate) fn with_timings(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        debounce: Duration,
        max_wait: Duration,
    ) -> Self {
        Self {
            events,
            debounce,
            max_wait,
            active: None,
        }
    }

    /// Releases all active OS directory watches immediately.
    pub(crate) fn clear(&mut self) {
        self.active = None;
    }

    /// Returns the number of currently active watched directories for deterministic test assertions.
    #[cfg(test)]
    pub(crate) fn active_watch_count(&self) -> usize {
        self.active
            .as_ref()
            .map_or(0, ActiveWatchSession::active_watch_count)
    }

    /// Synchronizes non-recursive watches for `target` execution root and its requested `relative_dirs`.
    /// Passing `None` or an empty `relative_dirs` list releases all active watches.
    pub(crate) fn sync_watches_for_root(
        &mut self,
        target: Option<crate::workspace::ResolvedExecutionRoot>,
        relative_dirs: &[String],
    ) -> Result<usize, RuntimeError> {
        let Some(resolved) = target else {
            self.clear();
            return Ok(0);
        };
        if relative_dirs.is_empty() {
            self.clear();
            return Ok(0);
        }

        let canonical_root = canonicalize_workspace_root(&resolved.execution_path)?;
        let desired = resolve_desired_watch_dirs(&canonical_root, relative_dirs)?;
        if desired.is_empty() {
            self.clear();
            return Ok(0);
        }

        let reuse_session = self.active.as_ref().is_some_and(|session| {
            session.workspace_id == resolved.workspace_id
                && session.worktree_path == resolved.worktree_path
                && session.execution_root_key == resolved.execution_root_key
                && session.canonical_root == canonical_root
        });
        if !reuse_session {
            self.active = None;
            let session = ActiveWatchSession::start(
                resolved.workspace_id,
                resolved.worktree_path,
                resolved.execution_root_key,
                canonical_root,
                self.debounce,
                self.max_wait,
                self.events.clone(),
            )?;
            self.active = Some(session);
        }

        let Some(session) = self.active.as_mut() else {
            return Ok(0);
        };
        Ok(session.sync_paths(desired))
    }

    /// Synchronizes non-recursive watches for a main workspace directory (test helper wrapper).
    #[cfg(test)]
    pub(crate) fn sync_watches(
        &mut self,
        target: Option<(Uuid, PathBuf)>,
        relative_dirs: &[String],
    ) -> Result<usize, RuntimeError> {
        let resolved = target.map(|(workspace_id, workspace_path)| {
            let execution_root_key =
                crate::workspace::normalize_identity_key(&workspace_path.to_string_lossy());
            crate::workspace::ResolvedExecutionRoot {
                workspace_id,
                execution_path: workspace_path.clone(),
                workspace_path,
                worktree_path: None,
                execution_root_key,
            }
        });
        self.sync_watches_for_root(resolved, relative_dirs)
    }
}

/// Validates and bounds requested directories through the unified workspace path boundary.
fn resolve_desired_watch_dirs(
    canonical_root: &Path,
    relative_dirs: &[String],
) -> Result<HashMap<PathBuf, String>, RuntimeError> {
    let mut desired = HashMap::new();
    for raw in relative_dirs {
        let trimmed = raw.trim();
        let is_root = is_root_relative_spec(trimmed);
        if !is_root && parse_safe_relative_path(trimmed).is_none() {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath,
            ));
        }

        match resolve_workspace_directory_path(canonical_root, Some(trimmed)) {
            Ok(resolved) => {
                if desired.contains_key(&resolved.canonical_path) {
                    continue;
                }
                if desired.len() >= MAX_WATCHED_DIRS {
                    break;
                }
                desired.insert(resolved.canonical_path, resolved.relative_path);
            }
            // Reject workspace escape / `.git` targets strictly; skip transiently deleted or non-dir entries gracefully.
            Err(RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath)) => {
                return Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath,
                ));
            }
            Err(_) => continue,
        }
    }
    Ok(desired)
}

/// Filters `notify` event kinds to filesystem mutations that can change directory listings or file contents.
fn is_relevant_event_kind(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

/// Identifies rename, removal, or generic event kinds that warrant re-checking watched directory identities.
fn is_rename_or_remove_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Modify(ModifyKind::Name(_))
            | EventKind::Remove(_)
            | EventKind::Any
            | EventKind::Other
    )
}

/// Resolves which watched relative directories were affected by one `notify` event's reported paths.
fn resolve_affected_relative_dirs(
    lookup_by_key: &SharedWatchedMap,
    paths: &[PathBuf],
) -> Vec<String> {
    let Ok(guard) = lookup_by_key.lock() else {
        return Vec::new();
    };
    if guard.is_empty() {
        return Vec::new();
    }

    let mut matched = BTreeSet::new();
    for raw_path in paths {
        let direct_key = normalize_watch_key(raw_path);
        if let Some(rel) = guard.get(&direct_key) {
            matched.insert(rel.clone());
        }
        if let Some(parent) = raw_path.parent() {
            let parent_key = normalize_watch_key(parent);
            if let Some(rel) = guard.get(&parent_key) {
                matched.insert(rel.clone());
            }
        }
    }
    matched.into_iter().collect()
}

/// Coalesces incoming directory change signals over `debounce` with a `max_wait` anti-starvation ceiling
/// and batched rename identity verification before publishing one sorted event batch.
#[allow(clippy::too_many_arguments)]
fn run_debounce_loop(
    workspace_id: Uuid,
    worktree_path: Option<String>,
    execution_root_key: String,
    debounce: Duration,
    max_wait: Duration,
    handle_state: Arc<Mutex<WatchHandleState>>,
    signal_rx: mpsc::Receiver<WatcherSignal>,
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
) {
    let mut dirty = BTreeSet::new();
    let mut rename_dirs = BTreeSet::new();
    let mut verify_all = false;
    let mut batch_started_at: Option<Instant> = None;

    loop {
        if batch_started_at.is_none() {
            match signal_rx.recv() {
                Ok(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                }) => {
                    if saw_rename {
                        rename_dirs.insert(relative_dir.clone());
                    }
                    dirty.insert(relative_dir);
                    batch_started_at = Some(Instant::now());
                }
                Ok(WatcherSignal::VerifyAllIdentities) => {
                    verify_all = true;
                    batch_started_at = Some(Instant::now());
                }
                Ok(WatcherSignal::Shutdown) | Err(_) => break,
            }
            continue;
        }

        let started = batch_started_at.unwrap_or_else(Instant::now);
        let remaining_max = max_wait.saturating_sub(started.elapsed());
        let should_flush = if remaining_max.is_zero() {
            true
        } else {
            let wait = debounce.min(remaining_max);
            match signal_rx.recv_timeout(wait) {
                Ok(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                }) => {
                    if saw_rename {
                        rename_dirs.insert(relative_dir.clone());
                    }
                    dirty.insert(relative_dir);
                    started.elapsed() >= max_wait
                }
                Ok(WatcherSignal::VerifyAllIdentities) => {
                    verify_all = true;
                    started.elapsed() >= max_wait
                }
                Ok(WatcherSignal::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => true,
            }
        };

        if should_flush {
            if verify_all || !rename_dirs.is_empty() {
                let invalidated = handle_state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .reconcile_renamed_identities(&rename_dirs, verify_all);
                for dir in invalidated {
                    dirty.insert(dir);
                }
            }
            if !dirty.is_empty() {
                let relative_dirs: Vec<String> = dirty.iter().cloned().collect();
                let _ = events.send(WorkspaceDirectoriesChangedEvent {
                    workspace_id,
                    worktree_path: worktree_path.clone(),
                    execution_root_key: execution_root_key.clone(),
                    relative_dirs,
                });
            }
            dirty.clear();
            rename_dirs.clear();
            verify_all = false;
            batch_started_at = None;
        }
    }
}
