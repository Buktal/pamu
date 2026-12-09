//! Debounced `notify` watcher for active workspace Git metadata directories (`gitDir` and `gitCommonDir`).
//! Ignores `objects/`, `logs/`, and `*.lock` churn while emitting `GitChangedEvent` after a 300ms quiet window.

use std::{
    path::{Component, Path, PathBuf},
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicU64, Ordering},
    },
};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::{
    sync::{Mutex, broadcast, mpsc, oneshot},
    task::JoinHandle,
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use crate::RuntimeError;

use super::{
    WorktreeBranchSyncHook,
    cli::{GIT_WATCH_DEBOUNCE, GitCli, read_head_orientation},
    types::GitChangedEvent,
};

/// Active OS watcher and debounce task bound to one workspace's Git metadata directories.
struct ActiveGitWatch {
    workspace_id: Uuid,
    _watcher: RecommendedWatcher,
    stop_tx: Option<oneshot::Sender<()>>,
    debounce_task: JoinHandle<()>,
}

impl Drop for ActiveGitWatch {
    /// Signals the debounce loop to stop when the active watch handle is replaced or cleared.
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        self.debounce_task.abort();
    }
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
        // Always tear down the previous watcher before setting up the next target.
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

        let (ping_tx, mut ping_rx) = mpsc::unbounded_channel::<()>();
        let filter_roots = watch_roots.clone();
        let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            if let Ok(event) = result
                && should_trigger_git_refresh(&filter_roots, &event)
            {
                let _ = ping_tx.send(());
            }
        })
        .map_err(|err| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                err.to_string(),
            )))
        })?;

        for root in &watch_roots {
            if root.is_dir() {
                watcher
                    .watch(root, RecursiveMode::Recursive)
                    .map_err(|err| {
                        RuntimeError::Storage(crate::error::StorageError::Io(
                            std::io::Error::other(err.to_string()),
                        ))
                    })?;
            }
        }

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let events_tx = self.events_tx.clone();
        let revision_counter = self.revision.clone();
        let branch_sync_hook = Arc::clone(&self.branch_sync_hook);
        let git_dir = repo.git_dir.clone();
        let repo_root = repo.repo_root_str.clone();

        let debounce_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    ping = ping_rx.recv() => {
                        if ping.is_none() {
                            break;
                        }
                    }
                }

                // Coalesce bursts of Git metadata writes over a 300ms trailing quiet window.
                let mut deadline = Instant::now() + GIT_WATCH_DEBOUNCE;
                let stopped = loop {
                    tokio::select! {
                        _ = &mut stop_rx => break true,
                        _ = sleep_until(deadline) => break false,
                        ping = ping_rx.recv() => {
                            if ping.is_none() {
                                break true;
                            }
                            deadline = Instant::now() + GIT_WATCH_DEBOUNCE;
                        }
                    }
                };
                if stopped {
                    break;
                }

                let (current_branch, detached_head) = read_head_orientation(&git_dir);
                // Sync thread `worktree_branch` whenever HEAD is readable (skip unreadable/deleted dirs).
                if let Some(wt) = worktree_path.as_deref()
                    && (current_branch.is_some() || detached_head)
                {
                    let hook = branch_sync_hook
                        .read()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    if let Some(hook) = hook {
                        hook(PathBuf::from(wt), current_branch.clone()).await;
                    }
                }
                let revision = revision_counter.fetch_add(1, Ordering::Relaxed) + 1;
                let _ = events_tx.send(GitChangedEvent {
                    workspace_id,
                    worktree_path: worktree_path.clone(),
                    execution_root_key: execution_root_key.clone(),
                    repo_root: repo_root.clone(),
                    current_branch,
                    detached_head,
                    revision,
                });
            }
        });

        *guard = Some(ActiveGitWatch {
            workspace_id,
            _watcher: watcher,
            stop_tx: Some(stop_tx),
            debounce_task,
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

/// Deduplicates `git_dir` and `git_common_dir` watch roots (supporting linked worktrees).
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

/// Filters raw `notify` events so `objects/`, `logs/`, `*.lock`, and read-only access events are ignored.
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

/// Returns whether `path` falls under `objects/`, `logs/`, or represents a `*.lock` lockfile.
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
                && (segment.eq_ignore_ascii_case("objects") || segment.eq_ignore_ascii_case("logs"))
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
            .is_some_and(|s| s.eq_ignore_ascii_case("objects") || s.eq_ignore_ascii_case("logs")))
    })
}

/// Strips `root` from `path`, falling back to case-insensitive comparison on Windows.
fn strip_root_prefix(root: &Path, path: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }
    #[cfg(windows)]
    {
        let root_lower = root.to_string_lossy().to_lowercase();
        let path_str = path.to_string_lossy();
        let path_lower = path_str.to_lowercase();
        if let Some(tail) = path_lower.strip_prefix(&root_lower) {
            let trimmed = tail.trim_start_matches(['\\', '/']);
            return Some(PathBuf::from(trimmed));
        }
    }
    None
}
