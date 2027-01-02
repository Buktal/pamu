//! Sibling `WorkspaceFilesService` handle owning workspace `@` file search, reference validation,
//! lazy directory listing, 8 MiB read-only previews, controlled path
//! resolution, and non-recursive expanded-directory watching without coupling to `AgentRuntime`.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
};

use pamu_provider_api::WorkspaceReference;
use tokio::sync::broadcast;

use crate::{
    RuntimeError,
    workspace::{ExecutionRoot, WorkspaceRoots},
};

use super::{
    WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher, WorkspaceFileIndexCache,
    create_workspace_directory, create_workspace_file, delete_workspace_entry_permanently,
    grep_workspace_files, list_workspace_directory, read_workspace_file_preview,
    rename_workspace_entry, resolve_workspace_entry,
    search_cache::search_workspace_files_unlocked,
    trash_workspace_entry,
    types::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryListing, WorkspaceEntryMutationResult,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteRequest,
        WorkspaceGrepRequest, WorkspaceGrepResponse, WorkspaceReferenceValidation,
    },
    validate_workspace_references, write_workspace_file,
};

/// Shared state for workspace search caching and directory notifications.
struct WorkspaceFilesInner {
    workspace_roots: WorkspaceRoots,
    index: Arc<StdMutex<WorkspaceFileIndexCache>>,
    dir_events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    dir_watcher: Arc<StdMutex<WorkspaceDirectoryWatcher>>,
}

/// Builds the runtime error reported when a blocking workspace-file task fails to join.
fn task_failed(task: &'static str) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(task)))
}

/// Owns local workspace file browsing, search, and directory notifications.
#[derive(Clone)]
pub struct WorkspaceFilesService {
    inner: Arc<WorkspaceFilesInner>,
}

impl WorkspaceFilesService {
    /// Creates a `WorkspaceFilesService` resolving registered workspace IDs through `workspace_roots`.
    pub fn new(workspace_roots: WorkspaceRoots) -> Self {
        let (dir_events, _) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let index = Arc::new(StdMutex::new(WorkspaceFileIndexCache::default()));
        let dir_watcher = Arc::new(StdMutex::new(WorkspaceDirectoryWatcher::new(
            dir_events.clone(),
            index.clone(),
        )));
        Self {
            inner: Arc::new(WorkspaceFilesInner {
                workspace_roots,
                index,
                dir_events,
                dir_watcher,
            }),
        }
    }

    /// Returns a weak shutdown callback stopping OS directory watches without retaining a strong cycle.
    pub(crate) fn weak_shutdown_callback(&self) -> impl Fn() + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            if let Some(inner) = weak.upgrade() {
                inner.dir_watcher.lock().expect("lock poisoned").shutdown();
            }
        }
    }

    /// Returns a weak workspace-removed callback releasing watches for the removed workspace and clearing stale search cache.
    pub(crate) fn weak_workspace_removed_callback(
        &self,
    ) -> impl Fn(uuid::Uuid) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
    + Send
    + Sync
    + 'static {
        let weak = Arc::downgrade(&self.inner);
        move |workspace_id| {
            let weak = weak.clone();
            Box::pin(async move {
                if let Some(inner) = weak.upgrade() {
                    inner
                        .dir_watcher
                        .lock()
                        .expect("lock poisoned")
                        .clear_for_workspace(workspace_id);
                    inner.index.lock().expect("lock poisoned").clear();
                }
            })
        }
    }

    /// Stops any active directory watcher observing `execution_root_key` prior to worktree removal.
    pub(crate) fn stop_watcher_for_execution_root(&self, execution_root_key: &str) {
        self.inner
            .dir_watcher
            .lock()
            .expect("lock poisoned")
            .clear_for_execution_root(execution_root_key);
    }

    /// Searches files and directories inside a local workspace for `@` reference completion.
    /// Enforces `realpath` boundary checks, excludes `.git` and ignored dirs, and rescans once on zero hits
    /// without holding the index cache mutex across disk scans or fuzzy ranking.
    pub async fn search_files(
        &self,
        workspace_path: PathBuf,
        query: String,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let index = self.inner.index.clone();
        tokio::task::spawn_blocking(move || {
            search_workspace_files_unlocked(&index, &workspace_path, &query, force_rescan, limit)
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

    /// Runs a bounded cross-file full-text search inside a canonical local workspace directory.
    pub async fn grep_files(
        &self,
        workspace_path: PathBuf,
        request: WorkspaceGrepRequest,
    ) -> Result<WorkspaceGrepResponse, RuntimeError> {
        tokio::task::spawn_blocking(move || grep_workspace_files(&workspace_path, &request))
            .await
            .map_err(|_| task_failed("workspace file grep task failed"))?
    }

    /// Runs a bounded cross-file full-text search inside a validated `ExecutionRoot`.
    pub async fn grep_files_in_root(
        &self,
        target: ExecutionRoot,
        request: WorkspaceGrepRequest,
    ) -> Result<WorkspaceGrepResponse, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        self.grep_files(resolved.execution_path, request).await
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

    /// Atomically writes updated UTF-8 content to an existing contained file inside a validated `ExecutionRoot`.
    pub async fn write_file(
        &self,
        target: ExecutionRoot,
        request: WorkspaceFileWriteRequest,
    ) -> Result<WorkspaceFilePreview, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        tokio::task::spawn_blocking(move || write_workspace_file(&execution_root, &request))
            .await
            .map_err(|_| task_failed("workspace file write task failed"))?
    }

    /// Creates a new empty file inside a validated `ExecutionRoot` and invalidates the file index cache.
    pub async fn create_file(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        let cache_root = execution_root.clone();
        let result = tokio::task::spawn_blocking(move || {
            create_workspace_file(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace file create task failed"))??;
        self.inner
            .index
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&cache_root);
        Ok(result)
    }

    /// Creates a new directory inside a validated `ExecutionRoot` and invalidates the file index cache.
    pub async fn create_directory(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        let cache_root = execution_root.clone();
        let result = tokio::task::spawn_blocking(move || {
            create_workspace_directory(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace directory create task failed"))??;
        self.inner
            .index
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&cache_root);
        Ok(result)
    }

    /// Renames a contained file or directory inside a validated `ExecutionRoot` and invalidates the file index cache.
    pub async fn rename_entry(
        &self,
        target: ExecutionRoot,
        from_relative_path: String,
        to_relative_path: String,
    ) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        let cache_root = execution_root.clone();
        let result = tokio::task::spawn_blocking(move || {
            rename_workspace_entry(&execution_root, &from_relative_path, &to_relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace entry rename task failed"))??;
        self.inner
            .index
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&cache_root);
        Ok(result)
    }

    /// Moves a contained file or directory inside a validated `ExecutionRoot` to OS trash and invalidates the file index cache.
    pub async fn trash_entry(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        let cache_root = execution_root.clone();
        let result = tokio::task::spawn_blocking(move || {
            trash_workspace_entry(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace entry trash task failed"))??;
        self.inner
            .index
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&cache_root);
        Ok(result)
    }

    /// Permanently deletes a contained file, symlink/junction, or directory inside a validated
    /// `ExecutionRoot` and invalidates the file index cache.
    pub async fn delete_entry_permanently(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved.execution_path;
        let cache_root = execution_root.clone();
        let result = tokio::task::spawn_blocking(move || {
            delete_workspace_entry_permanently(&execution_root, &relative_path)
        })
        .await
        .map_err(|_| task_failed("workspace entry permanent delete task failed"))??;
        self.inner
            .index
            .lock()
            .expect("lock poisoned")
            .invalidate_root(&cache_root);
        Ok(result)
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

    /// Resolves a strictly contained non-`.git`, non-symlink-escaping file inside `target`,
    /// returning `(canonical_root, canonical_file, rel_inside_root)`.
    pub async fn resolve_contained_file(
        &self,
        target: ExecutionRoot,
        relative_path: String,
    ) -> Result<(PathBuf, PathBuf, PathBuf), RuntimeError> {
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_root = resolved_root.execution_path;
        tokio::task::spawn_blocking(move || {
            let canonical_root = super::canonicalize_workspace_root(&execution_root)?;
            let canonical_file =
                super::resolve_contained_workspace_file(&canonical_root, &relative_path)
                    .map_err(super::validate::issue_to_runtime_error)?;
            let rel_inside_root = canonical_file
                .strip_prefix(&canonical_root)
                .map_err(|_| {
                    RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath)
                })?
                .to_path_buf();
            Ok((canonical_root, canonical_file, rel_inside_root))
        })
        .await
        .map_err(|_| task_failed("workspace contained path resolution task failed"))?
    }

    /// Updates the active non-recursive OS watch set for expanded directories of a validated `ExecutionRoot`.
    /// Passing `None` or an empty directory list releases all active watches immediately.
    pub async fn watch_execution_root_directories(
        &self,
        target: Option<ExecutionRoot>,
        relative_dirs: Vec<String>,
    ) -> Result<(), RuntimeError> {
        let Some(generation) = self
            .inner
            .dir_watcher
            .lock()
            .expect("lock poisoned")
            .begin_sync()
        else {
            return Ok(());
        };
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
            let mut guard = watcher.lock().expect("lock poisoned");
            guard.sync_watches_for_root(generation, resolved, &relative_dirs)?;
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
        self.inner
            .dir_watcher
            .lock()
            .expect("lock poisoned")
            .clear();
    }
}
