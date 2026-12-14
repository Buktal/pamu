//! Debounced `notify-debouncer-full` watcher for active workspace Git metadata directories
//! (`gitDir` and `gitCommonDir`). Ignores `worktrees/`, `objects/`, `logs/`, and `*.lock` churn
//! while emitting `GitChangedEvent` after a 300ms quiet window or a 2,000ms maximum-wait ceiling.

use std::{
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use notify::{Event, EventKind, RecursiveMode};
use notify_debouncer_full::DebounceEventResult;
use tokio::sync::{Mutex, Notify, broadcast};
use tokio_util::task::AbortOnDropHandle;
use uuid::Uuid;

use crate::{
    RuntimeError, diagnostics,
    support::observed_debouncer::{ObservedDebouncer, new_observed_debouncer},
};

use super::{
    WorktreeBranchSyncHook,
    cli::{GIT_WATCH_DEBOUNCE, GitCli, read_head_orientation},
    types::GitChangedEvent,
};

/// Maximum time from the first relevant Git metadata event to a published refresh under continuous writes.
pub(crate) const GIT_WATCH_MAX_WAIT: Duration = Duration::from_millis(2_000);

/// Pending state bridging raw and debounced watcher callbacks into the async refresh task.
#[derive(Default)]
struct PendingGitChange {
    first_seen: Option<Instant>,
    debounced_ready: bool,
}

impl PendingGitChange {
    /// Marks a relevant raw metadata event and returns whether this started a new max-wait window.
    fn mark_raw(&mut self) -> bool {
        if self.first_seen.is_none() {
            self.first_seen = Some(Instant::now());
            true
        } else {
            false
        }
    }

    /// Marks the debouncer quiet window complete when pending relevant changes exist.
    fn mark_debounced_ready(&mut self) -> bool {
        if self.first_seen.is_some() {
            self.debounced_ready = true;
            true
        } else {
            false
        }
    }

    /// Consumes a pending refresh if the debouncer settled or the 2-second max-wait elapsed.
    fn take_if_due(&mut self, now: Instant) -> bool {
        let due_by_max_wait = self
            .first_seen
            .is_some_and(|started| now.saturating_duration_since(started) >= GIT_WATCH_MAX_WAIT);
        if self.debounced_ready || due_by_max_wait {
            self.first_seen = None;
            self.debounced_ready = false;
            true
        } else {
            false
        }
    }

    /// Returns the remaining deadline for an active max-wait window, if any.
    fn next_deadline(&self) -> Option<Instant> {
        self.first_seen.map(|started| started + GIT_WATCH_MAX_WAIT)
    }
}

/// Active OS debounced watcher and refresh task bound to one workspace's Git metadata directories.
struct ActiveGitWatch {
    workspace_id: Uuid,
    // Abort the async refresh task before dropping native watcher resources.
    _refresh_task: AbortOnDropHandle<()>,
    _debouncer: ObservedDebouncer,
}

/// Context needed by the async refresh loop to publish `GitChangedEvent` and sync worktree branches.
struct GitRefreshTarget {
    workspace_id: Uuid,
    worktree_path: Option<String>,
    execution_root_key: String,
    git_dir: PathBuf,
    repo_root: String,
    revision: Arc<AtomicU64>,
    events_tx: broadcast::Sender<GitChangedEvent>,
    branch_sync_hook: Arc<StdRwLock<Option<WorktreeBranchSyncHook>>>,
}

/// Manages the single active workspace Git metadata watcher inside `GitService`.
pub(crate) struct GitMetadataWatcher {
    active: Mutex<Option<ActiveGitWatch>>,
    revision: Arc<AtomicU64>,
    events_tx: broadcast::Sender<GitChangedEvent>,
    branch_sync_hook: Arc<StdRwLock<Option<WorktreeBranchSyncHook>>>,
}

impl GitMetadataWatcher {
    /// Creates an idle watcher wired to `GitService`'s `GitChangedEvent` broadcast channel.
    pub(crate) fn new(
        events_tx: broadcast::Sender<GitChangedEvent>,
        branch_sync_hook: Arc<StdRwLock<Option<WorktreeBranchSyncHook>>>,
    ) -> Self {
        Self {
            active: Mutex::new(None),
            revision: Arc::new(AtomicU64::new(0)),
            events_tx,
            branch_sync_hook,
        }
    }

    /// Switches active watching to `target` execution root, tearing down any previous watcher first.
    /// Leaves the watcher idle without error when `target` is `None` or is not a Git repository.
    pub(crate) async fn watch(
        &self,
        target: Option<crate::workspace::ResolvedExecutionRoot>,
        cli: Arc<GitCli>,
    ) -> Result<(), RuntimeError> {
        let mut guard = self.active.lock().await;
        *guard = None;

        let Some(resolved_root) = target else {
            return Ok(());
        };
        let workspace_id = resolved_root.workspace_id;
        let worktree_path = resolved_root.worktree_path;
        let execution_root_key = resolved_root.execution_root_key;
        let execution_path = resolved_root.execution_path;

        let resolved = tokio::task::spawn_blocking(move || cli.resolve_repository(&execution_path))
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "git watcher resolve task failed",
                )))
            })?;

        let Ok(repo) = resolved else {
            return Ok(());
        };

        let watch_roots = collect_watch_roots(&repo.git_dir, &repo.git_common_dir);
        if watch_roots.is_empty() {
            return Ok(());
        }

        let pending = Arc::new(StdMutex::new(PendingGitChange::default()));
        let wake = Arc::new(Notify::new());

        let raw_roots = watch_roots.clone();
        let raw_pending = Arc::clone(&pending);
        let raw_wake = Arc::clone(&wake);
        let raw_observer = Arc::new(move |result: &notify::Result<Event>| {
            if let Ok(event) = result
                && should_trigger_git_refresh(&raw_roots, event)
                && raw_pending.lock().expect("lock poisoned").mark_raw()
            {
                raw_wake.notify_one();
            }
        });

        let batch_roots = watch_roots.clone();
        let batch_pending = Arc::clone(&pending);
        let batch_wake = Arc::clone(&wake);
        let roots_for_watch = watch_roots.clone();
        let debouncer =
            tokio::task::spawn_blocking(move || -> Result<ObservedDebouncer, RuntimeError> {
                let mut debouncer = new_observed_debouncer(
                    GIT_WATCH_DEBOUNCE,
                    raw_observer,
                    move |result: DebounceEventResult| match result {
                        Ok(events) => {
                            let relevant = events.iter().any(|debounced| {
                                should_trigger_git_refresh(&batch_roots, &debounced.event)
                            });
                            if relevant
                                && batch_pending
                                    .lock()
                                    .expect("lock poisoned")
                                    .mark_debounced_ready()
                            {
                                batch_wake.notify_one();
                            }
                        }
                        Err(_) => {
                            diagnostics::failure(
                                diagnostics::stage::RUNTIME,
                                "Git metadata watcher failed",
                            );
                        }
                    },
                )
                .map_err(watch_error)?;

                // Watch each Git metadata root non-recursively plus `refs/` recursively so `.git/objects/`
                // is never recursively walked or subscribed on the OS watcher backend.
                for root in &roots_for_watch {
                    if root.is_dir() {
                        debouncer
                            .watch(root, RecursiveMode::NonRecursive)
                            .map_err(watch_error)?;
                        let refs_dir = root.join("refs");
                        if refs_dir.is_dir() {
                            debouncer
                                .watch(&refs_dir, RecursiveMode::Recursive)
                                .map_err(watch_error)?;
                        }
                    }
                }
                Ok(debouncer)
            })
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "git watcher setup task failed",
                )))
            })??;

        let refresh_target = GitRefreshTarget {
            workspace_id,
            worktree_path,
            execution_root_key,
            git_dir: repo.git_dir,
            repo_root: repo.repo_root_str,
            revision: Arc::clone(&self.revision),
            events_tx: self.events_tx.clone(),
            branch_sync_hook: Arc::clone(&self.branch_sync_hook),
        };
        let refresh_task = tokio::spawn(run_git_refresh_loop(refresh_target, pending, wake));

        *guard = Some(ActiveGitWatch {
            workspace_id,
            _refresh_task: AbortOnDropHandle::new(refresh_task),
            _debouncer: debouncer,
        });
        Ok(())
    }

    /// Stops any active metadata watcher cleanly during runtime shutdown or workspace removal.
    pub(crate) async fn stop(&self) {
        let mut guard = self.active.lock().await;
        *guard = None;
    }

    /// Stops the active watcher only if it is currently watching `workspace_id`.
    pub(crate) async fn stop_if_watching(&self, workspace_id: Uuid) {
        let mut guard = self.active.lock().await;
        if guard
            .as_ref()
            .is_some_and(|active| active.workspace_id == workspace_id)
        {
            *guard = None;
        }
    }
}

/// Emits `GitChangedEvent` on debounced quiet windows and enforces the 2,000ms max-wait ceiling.
async fn run_git_refresh_loop(
    target: GitRefreshTarget,
    pending: Arc<StdMutex<PendingGitChange>>,
    wake: Arc<Notify>,
) {
    loop {
        let (should_publish, deadline) = {
            let mut state = pending.lock().expect("lock poisoned");
            if state.take_if_due(Instant::now()) {
                (true, None)
            } else {
                (false, state.next_deadline())
            }
        };

        if should_publish {
            publish_git_refresh(&target).await;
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

/// Reads current `HEAD` orientation, runs any worktree branch sync hook, and broadcasts `GitChangedEvent`.
async fn publish_git_refresh(target: &GitRefreshTarget) {
    let (current_branch, detached_head) = read_head_orientation(&target.git_dir);
    if let Some(wt) = target.worktree_path.as_deref()
        && (current_branch.is_some() || detached_head)
    {
        let hook = target
            .branch_sync_hook
            .read()
            .expect("lock poisoned")
            .clone();
        if let Some(hook) = hook {
            hook(PathBuf::from(wt), current_branch.clone()).await;
        }
    }
    let revision = target.revision.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = target.events_tx.send(GitChangedEvent {
        workspace_id: target.workspace_id,
        worktree_path: target.worktree_path.clone(),
        execution_root_key: target.execution_root_key.clone(),
        repo_root: target.repo_root.clone(),
        current_branch,
        detached_head,
        revision,
    });
}

/// Deduplicates `git_dir` and `git_common_dir` watch roots, placing the more specific `git_dir` first.
fn collect_watch_roots(git_dir: &Path, git_common_dir: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::with_capacity(2);
    if git_dir.is_dir() {
        roots.push(git_dir.to_path_buf());
    }
    if git_common_dir.is_dir() && !roots.iter().any(|existing| existing == git_common_dir) {
        roots.push(git_common_dir.to_path_buf());
    }
    roots
}

/// Filters raw `notify` events so `worktrees/`, `objects/`, `logs/`, `*.lock`, and access events are ignored.
pub(crate) fn should_trigger_git_refresh(watch_roots: &[PathBuf], event: &Event) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    if event.paths.is_empty() {
        return false;
    }
    event
        .paths
        .iter()
        .any(|path| !is_ignored_git_metadata_path(watch_roots, path))
}

/// Returns whether `path` falls under `worktrees/`, `objects/`, `logs/`, or represents a `*.lock` lockfile.
fn is_ignored_git_metadata_path(watch_roots: &[PathBuf], path: &Path) -> bool {
    if let Some(name) = path.file_name().and_then(|s| s.to_str())
        && name.to_ascii_lowercase().ends_with(".lock")
    {
        return true;
    }

    for root in watch_roots {
        if let Some(rel) = strip_root_prefix(root, path) {
            if let Some(Component::Normal(first)) = rel.components().next()
                && let Some(segment) = first.to_str()
                && is_noisy_git_subdir(segment)
            {
                return true;
            }
            return false;
        }
    }

    // Fallback check when OS reports a non-canonical path alias.
    path.components().any(|component| {
        matches!(component, Component::Normal(part) if part
            .to_str()
            .is_some_and(is_noisy_git_subdir))
    })
}

/// Returns whether a first-level Git metadata subdirectory should be ignored to avoid watch churn.
fn is_noisy_git_subdir(segment: &str) -> bool {
    segment.eq_ignore_ascii_case("worktrees")
        || segment.eq_ignore_ascii_case("objects")
        || segment.eq_ignore_ascii_case("logs")
}

/// Strips `root` from `path`, normalizing Windows `\\?\` prefixes and checking segment boundaries.
fn strip_root_prefix(root: &Path, path: &Path) -> Option<PathBuf> {
    let clean_root = dunce::simplified(root);
    let clean_path = dunce::simplified(path);
    if let Ok(rel) = clean_path.strip_prefix(clean_root) {
        return Some(rel.to_path_buf());
    }
    #[cfg(windows)]
    {
        let root_lower = clean_root
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase();
        let path_str = clean_path.to_string_lossy().replace('/', "\\");
        let path_lower = path_str.to_lowercase();
        if let Some(tail) = path_lower.strip_prefix(&root_lower)
            && (tail.is_empty() || tail.starts_with('\\'))
        {
            let trimmed = tail.trim_start_matches('\\');
            return Some(PathBuf::from(trimmed));
        }
    }
    None
}

/// Maps native watcher failures into the common runtime storage error channel.
fn watch_error(error: notify::Error) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
        error.to_string(),
    )))
}
