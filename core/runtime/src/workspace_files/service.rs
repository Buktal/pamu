//! Sibling `WorkspaceFilesService` handle owning workspace `@` file search, reference validation,
//! lazy directory listing, 8 MiB read-only previews, 2 MiB CAS atomic writes, controlled path
//! resolution, and non-recursive expanded-directory watching without coupling to `AgentRuntime`.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, Weak},
};

use pamu_provider_api::WorkspaceReference;
use tokio::sync::broadcast;

use crate::{
    RuntimeError,
    workspace::{ExecutionRoot, WorkspaceRoots, normalize_identity_key},
};

use super::{
    WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher, WorkspaceFileIndexCache,
    list_workspace_directory, parse_safe_relative_path, read_workspace_file_preview,
    resolve_workspace_entry,
    types::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryListing, WorkspaceFilePreview,
        WorkspaceFileSearchResponse, WorkspaceFileWriteResult, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
    validate_workspace_references, write_workspace_file,
};

/// Shared interior state of `WorkspaceFilesService` holding caches, per-file CAS locks, and watcher.
struct WorkspaceFilesInner {
    workspace_roots: WorkspaceRoots,
    index: Arc<StdMutex<WorkspaceFileIndexCache>>,
    file_locks: Arc<StdMutex<HashMap<String, Weak<StdMutex<()>>>>>,
    dir_events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    dir_watcher: Arc<StdMutex<WorkspaceDirectoryWatcher>>,
}

/// Builds the runtime error reported when a blocking workspace-file task fails to join.
fn task_failed(task: &'static str) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(task)))
}

/// Host-independent sibling service owning local workspace file browsing, editing, search, and watches.
#[derive(Clone)]
pub struct WorkspaceFilesService {
    inner: Arc<WorkspaceFilesInner>,
}

impl WorkspaceFilesService {
    /// Creates a `WorkspaceFilesService` resolving registered workspace IDs through `workspace_roots`.
    pub fn new(workspace_roots: WorkspaceRoots) -> Self {
        let (dir_events, _) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let dir_watcher = Arc::new(StdMutex::new(WorkspaceDirectoryWatcher::new(
            dir_events.clone(),
        )));
        Self {
            inner: Arc::new(WorkspaceFilesInner {
                workspace_roots,
                index: Arc::new(StdMutex::new(WorkspaceFileIndexCache::default())),
                file_locks: Arc::new(StdMutex::new(HashMap::new())),
                dir_events,
                dir_watcher,
            }),
        }
    }

    /// Returns a weak shutdown callback clearing active OS directory watches without retaining a strong cycle.
    pub(crate) fn weak_shutdown_callback(&self) -> impl Fn() + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            if let Some(inner) = weak.upgrade()
                && let Ok(mut watcher) = inner.dir_watcher.lock()
            {
                watcher.clear();
            }
        }
    }

    /// Searches files and directories inside a local workspace for `@` reference completion.
    /// Enforces `realpath` boundary checks, excludes `.git` and ignored dirs, and rescans once on zero hits.
    pub async fn search_files(
        &self,
        workspace_path: PathBuf,
        query: String,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let index = self.inner.index.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = index
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.search(&workspace_path, &query, force_rescan, limit)
        })
        .await
        .map_err(|_| task_failed("workspace file search task failed"))?
    }

    /// Batch-validates structured workspace references for `realpath` boundary, existence, and readability.
    pub async fn validate_references(
        &self,
        workspace_path: PathBuf,
        references: Vec<WorkspaceReference>,
    ) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
        tokio::task::spawn_blocking(move || {
            validate_workspace_references(&workspace_path, &references)
        })
        .await
        .map_err(|_| task_failed("workspace reference validation task failed"))?
    }

    /// Searches files and directories inside a validated `ExecutionRoot` for `@` reference completion.
    pub async fn search_files_in_root(
        &self,
        target: ExecutionRoot,
        query: String,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        self.search_files(resolved.execution_path, query, force_rescan, limit)
            .await
    }

    /// Batch-validates structured workspace references inside a validated `ExecutionRoot`.
    pub async fn validate_references_in_root(
        &self,
        target: ExecutionRoot,
        references: Vec<WorkspaceReference>,
    ) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        self.validate_references(resolved.execution_path, references)
            .await
    }

    /// Lists direct children of one directory inside a validated `ExecutionRoot` under the unified path boundary.
    pub async fn list_directory(
        &self,
        target: ExecutionRoot,
        relative_dir: Option<String>,
    ) -> Result<WorkspaceDirectoryListing, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        tokio::task::spawn_blocking(move || {
            list_workspace_directory(&execution_root, relative_dir.as_deref())
        })
        .await
        .map_err(|_| task_failed("workspace directory listing task failed"))?
    }

    /// Reads a bounded 8 MiB read-only preview for one file inside a validated `ExecutionRoot`.
    pub async fn read_file_preview(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<WorkspaceFilePreview, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        tokio::task::spawn_blocking(move || {
            read_workspace_file_preview(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace file preview task failed"))?
    }

    /// Atomically writes one UTF-8 text file inside a validated `ExecutionRoot` under the unified
    /// path boundary and single-file optimistic locking (CAS), without acquiring the workspace write lease.
    pub async fn write_file(
        &self,
        request: WriteWorkspaceFileRequest,
    ) -> Result<WorkspaceFileWriteResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(ExecutionRoot::new(
                request.workspace_id,
                request.worktree_path.clone(),
            ))
            .await?;
        let execution_root = resolved.execution_path;
        let file_lock = self.acquire_file_lock(&execution_root, &request.relative_path);
        tokio::task::spawn_blocking(move || {
            let _guard = file_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            write_workspace_file(&execution_root, &request)
        })
        .await
        .map_err(|_| task_failed("workspace file write task failed"))?
    }

    /// Resolves an entry inside a validated `ExecutionRoot` to its canonical host path under the
    /// unified path boundary for controlled OS default-app open and file-manager reveal operations.
    pub async fn resolve_entry_path(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<PathBuf, RuntimeError> {
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved_root.execution_path;
        let resolved = tokio::task::spawn_blocking(move || {
            resolve_workspace_entry(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace path resolution task failed"))??;
        Ok(resolved.canonical_path)
    }

    /// Updates the active non-recursive OS watch set for expanded directories of a validated `ExecutionRoot`.
    /// Passing `None` or an empty directory list releases all active watches immediately.
    pub async fn watch_execution_root_directories(
        &self,
        target: Option<ExecutionRoot>,
        relative_dirs: Vec<String>,
    ) -> Result<(), RuntimeError> {
        let resolved = match target {
            Some(root) if !relative_dirs.is_empty() => Some(
                self.inner
                    .workspace_roots
                    .resolve_execution_root(root)
                    .await?,
            ),
            _ => None,
        };
        let watcher = self.inner.dir_watcher.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = watcher
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.sync_watches_for_root(resolved, &relative_dirs)?;
            Ok(())
        })
        .await
        .map_err(|_| task_failed("workspace directory watch task failed"))?
    }

    /// Subscribes to debounced change notifications for watched expanded workspace directories.
    pub fn subscribe_directories_changed(
        &self,
    ) -> broadcast::Receiver<WorkspaceDirectoriesChangedEvent> {
        self.inner.dir_events.subscribe()
    }

    /// Immediately clears all active OS directory watches.
    pub fn clear_watches(&self) {
        if let Ok(mut watcher) = self.inner.dir_watcher.lock() {
            watcher.clear();
        }
    }

    /// Obtains a weak-referenced per-file mutex serializing concurrent in-process CAS writes on the same path.
    fn acquire_file_lock(&self, workspace_root: &Path, relative_path: &str) -> Arc<StdMutex<()>> {
        let normalized_path = parse_safe_relative_path(relative_path)
            .map(|clean| workspace_root.join(clean))
            .unwrap_or_else(|| workspace_root.join(relative_path.trim().replace('\\', "/")));
        let key = normalize_identity_key(&normalized_path.to_string_lossy());
        let mut table = self
            .inner
            .file_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        table.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = table.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        let created = Arc::new(StdMutex::new(()));
        table.insert(key, Arc::downgrade(&created));
        created
    }
}
