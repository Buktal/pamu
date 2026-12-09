//! Unified registered local workspace and validated `ExecutionRoot` resolution shared across
//! sibling core subsystems (`TerminalManager`, `GitService`, `WorkspaceFilesService`) without
//! exposing SQLite or runtime internals.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{Arc, RwLock},
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{RuntimeError, model::CONTRACTS_FILE};

use super::{
    canonical::normalize_identity_key,
    worktree_roots::{
        is_absolute_host_path, is_managed_worktree_layout, verify_linked_git_worktree,
    },
};

/// Identifies a backend-validated execution root scoped to one registered local workspace:
/// either the workspace main directory (`worktree_path: None`) or a validated Git worktree
/// owned by that workspace (`worktree_path: Some(path)`).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExecutionRoot {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
}

impl ExecutionRoot {
    /// Targets the registered main directory of `workspace_id`.
    pub fn main(workspace_id: Uuid) -> Self {
        Self {
            workspace_id,
            worktree_path: None,
        }
    }

    /// Targets a specific Git worktree directory belonging to `workspace_id`.
    pub fn worktree(workspace_id: Uuid, worktree_path: impl Into<String>) -> Self {
        Self {
            workspace_id,
            worktree_path: Some(worktree_path.into()),
        }
    }

    /// Constructs an `ExecutionRoot` from a workspace identifier and an optional worktree path.
    pub fn new(workspace_id: Uuid, worktree_path: Option<String>) -> Self {
        Self {
            workspace_id,
            worktree_path,
        }
    }
}

/// Validated physical execution root resolved by `WorkspaceRoots` for downstream services.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedExecutionRoot {
    pub workspace_id: Uuid,
    pub workspace_path: PathBuf,
    pub execution_path: PathBuf,
    pub worktree_path: Option<String>,
    pub execution_root_key: String,
}

/// Boxed future returned by `WorkspaceRootResolver::resolve*`.
pub type WorkspaceRootFuture<'a> =
    Pin<Box<dyn Future<Output = Result<PathBuf, RuntimeError>> + Send + 'a>>;

/// Boxed future returned by `WorkspaceRootResolver::resolve_execution_root*`.
pub type ExecutionRootFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ResolvedExecutionRoot, RuntimeError>> + Send + 'a>>;

/// Resolves registered local workspace identifiers and `(workspace_id, worktree_path?)` targets
/// into validated physical directories.
pub trait WorkspaceRootResolver: Send + Sync {
    /// Looks up a registered local workspace root directory for read operations.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_>;

    /// Looks up a registered local workspace root directory while rejecting calls during shutdown.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_>;

    /// Resolves and validates `(workspace_id, worktree_path?)` into a `ResolvedExecutionRoot` for reads.
    fn resolve_execution_root(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_>;

    /// Resolves and validates `(workspace_id, worktree_path?)` for writes while rejecting during shutdown.
    fn resolve_execution_root_for_write(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_>;
}

/// Validates and resolves `(workspace_id, worktree_path?)` against `workspace_main_path`,
/// `managed_roots`, and whether `worktree_path` is bound to a known thread of `workspace_id`.
pub(crate) fn resolve_validated_execution_root(
    workspace_id: Uuid,
    workspace_main_path: PathBuf,
    worktree_path: Option<&str>,
    managed_roots: &[PathBuf],
    is_known_thread_worktree: bool,
) -> Result<ResolvedExecutionRoot, RuntimeError> {
    let Some(raw_wt) = worktree_path else {
        let canonical_main = dunce::canonicalize(&workspace_main_path)
            .ok()
            .filter(|path| path.is_dir())
            .unwrap_or_else(|| workspace_main_path.clone());
        let execution_root_key = normalize_identity_key(&canonical_main.to_string_lossy());
        return Ok(ResolvedExecutionRoot {
            workspace_id,
            workspace_path: workspace_main_path.clone(),
            execution_path: workspace_main_path,
            worktree_path: None,
            execution_root_key,
        });
    };

    let trimmed = raw_wt.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|ch| ch == '\0' || ch.is_control())
        || !is_absolute_host_path(trimmed)
        || Path::new(trimmed)
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidExecutionRoot,
        ));
    }

    let candidate_path = Path::new(trimmed);
    if !candidate_path.is_dir() {
        return Err(RuntimeError::Core(if is_known_thread_worktree {
            crate::error::RuntimeCoreError::WorktreeRootUnavailable
        } else {
            crate::error::RuntimeCoreError::InvalidExecutionRoot
        }));
    }

    let Some(verified) = verify_linked_git_worktree(&workspace_main_path, candidate_path) else {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidExecutionRoot,
        ));
    };

    let is_managed = is_managed_worktree_layout(&verified.worktree_toplevel, managed_roots);
    if !is_managed && !is_known_thread_worktree {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidExecutionRoot,
        ));
    }

    let worktree_toplevel_str = verified
        .worktree_toplevel
        .to_str()
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ))?
        .to_string();
    let execution_root_key = normalize_identity_key(&verified.execution_path.to_string_lossy());

    Ok(ResolvedExecutionRoot {
        workspace_id,
        workspace_path: workspace_main_path,
        execution_path: verified.execution_path,
        worktree_path: Some(worktree_toplevel_str),
        execution_root_key,
    })
}

/// Cloneable handle wrapping a `WorkspaceRootResolver` for injection into sibling subsystems.
#[derive(Clone)]
pub struct WorkspaceRoots {
    resolver: Arc<dyn WorkspaceRootResolver>,
}

impl WorkspaceRoots {
    /// Creates a `WorkspaceRoots` handle backed by the supplied resolver implementation.
    pub fn new(resolver: Arc<dyn WorkspaceRootResolver>) -> Self {
        Self { resolver }
    }

    /// Creates an in-memory `WorkspaceRoots` handle pre-populated with `(workspace_id, root_path)` entries
    /// for standalone subsystem construction and testing without opening SQLite or `AgentRuntime`.
    pub fn in_memory(entries: impl IntoIterator<Item = (Uuid, PathBuf)>) -> Self {
        Self::new(Arc::new(InMemoryWorkspaceRoots::from_entries(entries)))
    }

    /// Resolves the registered main filesystem root for `workspace_id` for read operations.
    pub async fn resolve(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.resolver.resolve(workspace_id).await
    }

    /// Resolves the registered main filesystem root for `workspace_id`, failing if shutting down.
    pub async fn resolve_for_write(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.resolver.resolve_for_write(workspace_id).await
    }

    /// Resolves and validates an `ExecutionRoot` for read operations.
    pub async fn resolve_execution_root(
        &self,
        target: ExecutionRoot,
    ) -> Result<ResolvedExecutionRoot, RuntimeError> {
        self.resolver.resolve_execution_root(target).await
    }

    /// Resolves and validates an `ExecutionRoot` for mutating operations, failing if shutting down.
    pub async fn resolve_execution_root_for_write(
        &self,
        target: ExecutionRoot,
    ) -> Result<ResolvedExecutionRoot, RuntimeError> {
        self.resolver.resolve_execution_root_for_write(target).await
    }
}

/// Thread-safe in-memory `WorkspaceRootResolver` for standalone subsystem usage and unit tests.
#[derive(Default)]
pub struct InMemoryWorkspaceRoots {
    entries: RwLock<HashMap<Uuid, PathBuf>>,
    managed_roots: RwLock<Vec<PathBuf>>,
    known_thread_worktrees: RwLock<HashMap<Uuid, HashSet<String>>>,
}

impl InMemoryWorkspaceRoots {
    /// Builds an in-memory workspace root map from an initial iterator of `(workspace_id, path)` pairs.
    pub fn from_entries(entries: impl IntoIterator<Item = (Uuid, PathBuf)>) -> Self {
        Self {
            entries: RwLock::new(entries.into_iter().collect()),
            managed_roots: RwLock::new(Vec::new()),
            known_thread_worktrees: RwLock::new(HashMap::new()),
        }
    }

    /// Registers or replaces the canonical root path for `workspace_id`.
    pub fn insert(&self, workspace_id: Uuid, path: PathBuf) {
        self.entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(workspace_id, path);
    }

    /// Removes `workspace_id` from the in-memory map.
    pub fn remove(&self, workspace_id: Uuid) {
        self.entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&workspace_id);
        self.known_thread_worktrees
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&workspace_id);
    }

    /// Adds a managed worktree root directory recognized during execution-root ownership checks.
    pub fn add_managed_worktree_root(&self, root: PathBuf) {
        self.managed_roots
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(root);
    }

    /// Registers a known thread-bound worktree path belonging to `workspace_id`.
    pub fn register_thread_worktree(&self, workspace_id: Uuid, worktree_path: &Path) {
        let key = normalize_identity_key(&worktree_path.to_string_lossy().replace('\\', "/"));
        self.known_thread_worktrees
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(workspace_id)
            .or_default()
            .insert(key);
    }

    /// Looks up a registered workspace path or returns `WorkspaceNotFound`.
    fn lookup(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.entries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&workspace_id)
            .cloned()
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ))
    }

    /// Checks whether `worktree_path` is registered as a known thread worktree of `workspace_id`.
    fn is_known_worktree(&self, workspace_id: Uuid, worktree_path: &str) -> bool {
        let key = normalize_identity_key(&worktree_path.trim().replace('\\', "/"));
        let canonical_key = dunce::canonicalize(worktree_path.trim())
            .ok()
            .map(|path| normalize_identity_key(&path.to_string_lossy().replace('\\', "/")));
        let guard = self
            .known_thread_worktrees
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.get(&workspace_id).is_some_and(|set| {
            set.contains(&key)
                || canonical_key
                    .as_deref()
                    .is_some_and(|canon| set.contains(canon))
        })
    }
}

impl WorkspaceRootResolver for InMemoryWorkspaceRoots {
    /// Resolves `workspace_id` from the in-memory table.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let result = self.lookup(workspace_id);
        Box::pin(async move { result })
    }

    /// Resolves `workspace_id` from the in-memory table for mutating operations.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        self.resolve(workspace_id)
    }

    /// Validates and resolves `target` against the in-memory workspace table and managed roots.
    fn resolve_execution_root(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        let main_result = self.lookup(target.workspace_id);
        let managed_roots = self
            .managed_roots
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let is_known = target
            .worktree_path
            .as_deref()
            .is_some_and(|wt| self.is_known_worktree(target.workspace_id, wt));
        Box::pin(async move {
            let main_path = main_result?;
            resolve_validated_execution_root(
                target.workspace_id,
                main_path,
                target.worktree_path.as_deref(),
                &managed_roots,
                is_known,
            )
        })
    }

    /// Validates and resolves `target` for mutating operations.
    fn resolve_execution_root_for_write(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        self.resolve_execution_root(target)
    }
}
