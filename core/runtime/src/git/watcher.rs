//! Debounced `notify-debouncer-full` watcher for active workspace Git metadata directories
//! (`gitDir` and `gitCommonDir`). Ignores `worktrees/`, `objects/`, `logs/`, and `*.lock` churn
//! while emitting `GitChangedEvent` after a 300ms quiet window or a 2,000ms maximum-wait ceiling.

use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime},
};

use notify_debouncer_full::notify::{self, Event, EventKind, RecursiveMode};
use pamu_platform::paths::{canonicalize_normalized, normalize_extended_path};
use tokio::sync::{Mutex, broadcast};
use uuid::Uuid;

use crate::{
    RuntimeError,
    support::observed_debouncer::{BatchingDebouncer, BatchingDebouncerConfig, FlushCallback},
    workspace::normalize_identity_key,
};

use super::{
    WorktreeBranchSyncHook,
    cli::{GIT_WATCH_DEBOUNCE, GitCli, read_head_orientation, run_git_blocking},
    types::GitChangedEvent,
};

/// Maximum time from the first relevant Git metadata event to a published refresh under continuous writes.
pub(crate) const GIT_WATCH_MAX_WAIT: Duration = Duration::from_millis(2_000);

/// Maximum number of tracked `build`/`dist`/`target` directory prefixes retained per active watched repo.
pub(crate) const MAX_TRACKED_BUILD_DIRS: usize = 512;

/// Git pathspecs matching tracked files inside `build`, `dist`, or `target` directories at any depth.
const TRACKED_BUILD_DIR_PATHSPECS: &[&str] = &[
    "ls-files",
    "-z",
    "--",
    ":(icase,glob)build",
    ":(icase,glob)**/build",
    ":(icase,glob)build/**",
    ":(icase,glob)**/build/**",
    ":(icase,glob)dist",
    ":(icase,glob)**/dist",
    ":(icase,glob)dist/**",
    ":(icase,glob)**/dist/**",
    ":(icase,glob)target",
    ":(icase,glob)**/target",
    ":(icase,glob)target/**",
    ":(icase,glob)**/target/**",
];

/// Lightweight metadata stamp (`(modified, byte_len)`) of `.git/index` used to refresh tracked build dirs lazily.
type IndexFileStamp = Option<(Option<SystemTime>, u64)>;

/// Active OS debounced watcher bound to one execution root's Git metadata directories.
struct ActiveGitWatch {
    workspace_id: Uuid,
    execution_root_key: String,
    _debouncer: BatchingDebouncer,
}

/// Context needed by the flush callback to publish `GitChangedEvent` and sync worktree branches.
struct GitRefreshTarget {
    workspace_id: Uuid,
    worktree_path: Option<String>,
    execution_root_key: String,
    git_dir: PathBuf,
    repo_root_path: PathBuf,
    repo_root: String,
    cli: Arc<GitCli>,
    tracked_build_dirs: Arc<StdRwLock<HashSet<String>>>,
    last_index_stamp: Mutex<IndexFileStamp>,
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

    /// Allocates the next strictly increasing revision number for emitted `GitChangedEvent`s.
    pub(crate) fn next_revision(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::Relaxed) + 1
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
        let execution_root_key = normalize_identity_key(&resolved_root.execution_root_key);
        let Ok(repo) = cli
            .resolve_repository_async(&resolved_root.execution_path)
            .await
        else {
            return Ok(());
        };

        let watch_roots = collect_watch_roots(&repo.git_dir, &repo.git_common_dir);
        if watch_roots.is_empty() {
            return Ok(());
        }
        let working_tree_root = if cfg!(any(target_os = "windows", target_os = "macos")) {
            Some(repo.repo_root.clone())
        } else {
            None
        };
        let initial_index_stamp = read_index_file_stamp(&repo.git_dir);
        let initial_tracked_dirs = if working_tree_root.is_some() {
            let cli_clone = Arc::clone(&cli);
            let root_clone = repo.repo_root.clone();
            run_git_blocking("git watcher tracked build dir scan failed", move || {
                Ok(collect_tracked_build_dirs(&cli_clone, &root_clone))
            })
            .await
            .unwrap_or_default()
        } else {
            HashSet::new()
        };
        let tracked_build_dirs = Arc::new(StdRwLock::new(initial_tracked_dirs));

        let refresh_target = Arc::new(GitRefreshTarget {
            workspace_id,
            worktree_path,
            execution_root_key: resolved_root.execution_root_key,
            git_dir: repo.git_dir,
            repo_root_path: repo.repo_root,
            repo_root: repo.repo_root_str,
            cli: Arc::clone(&cli),
            tracked_build_dirs: Arc::clone(&tracked_build_dirs),
            last_index_stamp: Mutex::new(initial_index_stamp),
            revision: Arc::clone(&self.revision),
            events_tx: self.events_tx.clone(),
            branch_sync_hook: Arc::clone(&self.branch_sync_hook),
        });
        let debouncer = build_git_watch_debouncer(
            watch_roots,
            working_tree_root,
            tracked_build_dirs,
            refresh_target,
        )
        .await?;

        *guard = Some(ActiveGitWatch {
            workspace_id,
            execution_root_key,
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

    /// Stops the active watcher if it currently observes `execution_root_key`.
    pub(crate) async fn stop_if_watching_execution_root(&self, execution_root_key: &str) {
        let wanted = normalize_identity_key(execution_root_key);
        let mut guard = self.active.lock().await;
        if guard
            .as_ref()
            .is_some_and(|active| active.execution_root_key == wanted)
        {
            *guard = None;
        }
    }
}

/// Spawns and configures the Git metadata (plus Windows/macOS working-tree) `BatchingDebouncer`.
async fn build_git_watch_debouncer(
    watch_roots: Vec<PathBuf>,
    working_tree_root: Option<PathBuf>,
    tracked_build_dirs: Arc<StdRwLock<HashSet<String>>>,
    refresh_target: Arc<GitRefreshTarget>,
) -> Result<BatchingDebouncer, RuntimeError> {
    let raw_roots = normalize_watch_roots(&watch_roots);
    let batch_roots = raw_roots.clone();
    let raw_wt = working_tree_root
        .as_deref()
        .map(|p| canonicalize_normalized(p).unwrap_or_else(|_| p.to_path_buf()));
    let batch_wt = raw_wt.clone();
    let raw_tracked = Arc::clone(&tracked_build_dirs);
    let batch_tracked = tracked_build_dirs;
    let on_flush: FlushCallback = Arc::new(move || {
        let target = Arc::clone(&refresh_target);
        Box::pin(async move {
            publish_git_refresh(&target).await;
        })
    });

    run_git_blocking("git watcher setup task failed", move || {
        let mut debouncer = BatchingDebouncer::start(
            BatchingDebouncerConfig {
                debounce: GIT_WATCH_DEBOUNCE,
                max_wait: GIT_WATCH_MAX_WAIT,
                failure_label: "Git metadata watcher failed",
            },
            move |path: &Path| {
                let tracked = raw_tracked.read().expect("lock poisoned");
                !is_ignored_watched_path(&raw_roots, raw_wt.as_deref(), &tracked, path)
            },
            move |events| {
                let tracked = batch_tracked.read().expect("lock poisoned");
                events.iter().any(|debounced| {
                    should_trigger_watch_refresh(
                        &batch_roots,
                        batch_wt.as_deref(),
                        &tracked,
                        &debounced.event,
                    )
                })
            },
            on_flush,
        )
        .map_err(watch_error)?;

        // Watch each Git metadata root non-recursively plus `refs/` recursively so `.git/objects/`
        // is never recursively walked or subscribed on the OS watcher backend.
        for root in &watch_roots {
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
        // On Windows/macOS, watch the working tree recursively with a single OS handle and O(1) noise filter.
        // Linux skips recursive working-tree watching to avoid exhausting `fs.inotify.max_user_watches`.
        if let Some(ref wt_root) = working_tree_root
            && wt_root.is_dir()
        {
            debouncer
                .watch(wt_root, RecursiveMode::Recursive)
                .map_err(watch_error)?;
        }
        Ok(debouncer)
    })
    .await
}

/// Reads current `HEAD` orientation, refreshes tracked build dirs when `.git/index` changed,
/// runs any worktree branch sync hook, and broadcasts `GitChangedEvent`.
async fn publish_git_refresh(target: &GitRefreshTarget) {
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        refresh_tracked_build_dirs_if_index_changed(target).await;
    }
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

/// Normalizes watch root paths via `canonicalize_normalized` so prefix stripping aligns symlinks,
/// WSL2 UNC paths, and macOS `/private`.
fn normalize_watch_roots(watch_roots: &[PathBuf]) -> Vec<PathBuf> {
    watch_roots
        .iter()
        .map(|root| canonicalize_normalized(root).unwrap_or_else(|_| root.clone()))
        .collect()
}

/// Evaluates whether any path in `event` should trigger a Git status refresh.
pub(super) fn should_trigger_watch_refresh(
    watch_roots: &[PathBuf],
    working_tree_root: Option<&Path>,
    tracked_build_dirs: &HashSet<String>,
    event: &Event,
) -> bool {
    if matches!(event.kind, EventKind::Access(_)) || event.paths.is_empty() {
        return false;
    }
    event.paths.iter().any(|path| {
        !is_ignored_watched_path(watch_roots, working_tree_root, tracked_build_dirs, path)
    })
}

/// Checks whether `path` is ignored under either Git metadata roots or the working-tree root.
fn is_ignored_watched_path(
    watch_roots: &[PathBuf],
    working_tree_root: Option<&Path>,
    tracked_build_dirs: &HashSet<String>,
    path: &Path,
) -> bool {
    for root in watch_roots {
        if let Some(rel) = strip_root_prefix(root, path) {
            if let Some(name) = path.file_name().and_then(|s| s.to_str())
                && name.to_ascii_lowercase().ends_with(".lock")
            {
                return true;
            }
            if let Some(Component::Normal(first)) = rel.components().next()
                && let Some(segment) = first.to_str()
                && is_noisy_git_subdir(segment)
            {
                return true;
            }
            return false;
        }
    }

    if let Some(wt_root) = working_tree_root
        && let Some(rel) = strip_root_prefix(wt_root, path)
    {
        return is_ignored_working_tree_relative_path(&rel, tracked_build_dirs);
    }

    // Never scan arbitrary ancestor directories outside matched watch roots: allow through to debouncer.
    false
}

/// Evaluates whether a relative working-tree path hits a permanently noisy segment or an
/// untracked `build`/`dist`/`target` directory prefix.
fn is_ignored_working_tree_relative_path(rel: &Path, tracked_build_dirs: &HashSet<String>) -> bool {
    let mut prefix = String::new();
    for component in rel.components() {
        let Component::Normal(part) = component else {
            continue;
        };
        let Some(segment) = part.to_str() else {
            continue;
        };
        let lower = segment.to_ascii_lowercase();
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(&lower);
        if is_always_ignored_working_tree_segment(&lower) {
            return true;
        }
        if is_conditional_build_dir_segment(&lower) && !tracked_build_dirs.contains(&prefix) {
            return true;
        }
    }
    false
}

/// Refreshes `target.tracked_build_dirs` lazily whenever `.git/index` metadata changes.
async fn refresh_tracked_build_dirs_if_index_changed(target: &GitRefreshTarget) {
    let current_stamp = read_index_file_stamp(&target.git_dir);
    let mut stamp_guard = target.last_index_stamp.lock().await;
    if *stamp_guard == current_stamp {
        return;
    }
    let cli = Arc::clone(&target.cli);
    let repo_root = target.repo_root_path.clone();
    if let Ok(updated) = run_git_blocking("git watcher tracked build dir refresh", move || {
        Ok(collect_tracked_build_dirs(&cli, &repo_root))
    })
    .await
    {
        *target.tracked_build_dirs.write().expect("lock poisoned") = updated;
        *stamp_guard = current_stamp;
    }
}

/// Reads the mtime and length of `<git_dir>/index` without reading file contents.
fn read_index_file_stamp(git_dir: &Path) -> IndexFileStamp {
    let meta = std::fs::metadata(git_dir.join("index")).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

/// Queries Git's index for tracked `build`/`dist`/`target` directory prefixes (capped at `MAX_TRACKED_BUILD_DIRS`).
pub(super) fn collect_tracked_build_dirs(cli: &GitCli, repo_root: &Path) -> HashSet<String> {
    let Ok(output) = cli.run(
        repo_root,
        TRACKED_BUILD_DIR_PATHSPECS,
        &[],
        super::cli::DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        return HashSet::new();
    };
    if !output.succeeded() {
        return HashSet::new();
    }
    parse_tracked_build_dirs(&output.stdout_lossy())
}

/// Extracts bounded lowercase POSIX `build`/`dist`/`target` directory prefixes from `git ls-files -z` output.
pub(super) fn parse_tracked_build_dirs(nul_separated_paths: &str) -> HashSet<String> {
    let mut tracked = HashSet::new();
    for raw_path in nul_separated_paths.split('\0') {
        if tracked.len() >= MAX_TRACKED_BUILD_DIRS {
            break;
        }
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut prefix = String::new();
        for segment in trimmed.split(['/', '\\']).filter(|seg| !seg.is_empty()) {
            let lower = segment.to_ascii_lowercase();
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(&lower);
            if is_conditional_build_dir_segment(&lower) {
                tracked.insert(prefix.clone());
                if tracked.len() >= MAX_TRACKED_BUILD_DIRS {
                    break;
                }
            }
        }
    }
    tracked
}

/// Returns whether a first-level Git metadata subdirectory should be ignored to avoid watch churn.
fn is_noisy_git_subdir(segment: &str) -> bool {
    segment.eq_ignore_ascii_case("worktrees")
        || segment.eq_ignore_ascii_case("objects")
        || segment.eq_ignore_ascii_case("logs")
}

/// Returns whether a lowercase working-tree segment is unconditionally ignored to avoid watch churn.
fn is_always_ignored_working_tree_segment(lower_segment: &str) -> bool {
    matches!(lower_segment, ".git" | "node_modules" | ".next" | ".turbo")
}

/// Returns whether a lowercase working-tree segment is ignored only when untracked by Git.
fn is_conditional_build_dir_segment(lower_segment: &str) -> bool {
    matches!(lower_segment, "build" | "dist" | "target")
}

/// Strips `root` from `path`, handling Windows `\\?\` / `\\?\UNC\` / case-insensitivity and
/// macOS `/private` aliases so WSL2 verbatim roots match non-verbatim watch events.
fn strip_root_prefix(root: &Path, path: &Path) -> Option<PathBuf> {
    let clean_root = normalize_extended_path(root);
    let clean_path = normalize_extended_path(path);
    if let Ok(rel) = clean_path.strip_prefix(&clean_root) {
        return Some(rel.to_path_buf());
    }
    #[cfg(target_os = "macos")]
    {
        let root_raw = clean_root.to_string_lossy();
        let path_raw = clean_path.to_string_lossy();
        let root_norm = root_raw
            .strip_prefix("/private")
            .filter(|rest| rest.starts_with('/'))
            .unwrap_or(&root_raw);
        let path_norm = path_raw
            .strip_prefix("/private")
            .filter(|rest| rest.starts_with('/'))
            .unwrap_or(&path_raw);
        let root_lower = root_norm.to_ascii_lowercase();
        let path_lower = path_norm.to_ascii_lowercase();
        if let Some(rest) = path_lower.strip_prefix(&root_lower) {
            if rest.is_empty() {
                return Some(PathBuf::new());
            }
            if rest.starts_with('/') {
                return Some(PathBuf::from(&path_norm[root_norm.len() + 1..]));
            }
        }
    }
    strip_windows_root_prefix(&clean_root, &clean_path)
}

/// Strips Windows roots (all paths on Windows; explicit `\\...` UNC paths on non-Windows)
/// after normalizing extended prefixes and separator style.
fn strip_windows_root_prefix(clean_root: &Path, clean_path: &Path) -> Option<PathBuf> {
    let root_raw = clean_root.to_string_lossy();
    let path_raw = clean_path.to_string_lossy();
    let root_str = pamu_platform::paths::strip_windows_extended_prefix_for_compare(&root_raw)
        .replace('/', "\\");
    if !cfg!(windows) && !root_str.starts_with(r"\\") {
        return None;
    }
    let path_str = pamu_platform::paths::strip_windows_extended_prefix_for_compare(&path_raw)
        .replace('/', "\\");
    let root_lower = root_str.to_ascii_lowercase();
    let path_lower = path_str.to_ascii_lowercase();
    let rest = path_lower.strip_prefix(&root_lower)?;
    if rest.is_empty() {
        return Some(PathBuf::new());
    }
    if rest.starts_with('\\') {
        let suffix = &path_str[root_str.len() + 1..];
        return Some(if cfg!(windows) {
            PathBuf::from(suffix)
        } else {
            PathBuf::from(suffix.replace('\\', "/"))
        });
    }
    None
}

/// Converts a `notify` error into a `RuntimeError::Storage`.
fn watch_error(err: notify::Error) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
        err.to_string(),
    )))
}
