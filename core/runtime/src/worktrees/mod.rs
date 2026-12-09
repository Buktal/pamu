//! Host-independent sibling `ManagedWorktreeService` owning Pamu-managed Git worktree
//! creation, progress streaming, cancellation/timeout rollback, live reconciliation,
//! synchronous removal gating, Windows NTFS junction-safe `.git`-last removal,
//! explicit branch rebuild recovery, and exclusive-worktree thread deletion coordination.

mod creation;
mod git_ops;
mod reconcile;
mod removal;
pub mod removal_gate;
mod service;
#[cfg(test)]
mod tests;
mod thread_ops;
pub mod types;

use std::time::Duration;

use uuid::Uuid;

use crate::{
    MAX_MANAGED_WORKTREES_GLOBAL, MAX_MANAGED_WORKTREES_PER_WORKSPACE,
    WORKTREE_CREATE_TIMEOUT_SECS, model::UnsavedFileBufferSummary,
};

pub use self::removal_gate::{RemovalLeaseGuard, RemovalOperationGuard, WorktreeRemovalGate};
pub use self::service::ManagedWorktreeService;
pub use self::types::{
    ActiveWorktreeCreationSummary, CreateManagedWorktreeRequest, CreateManagedWorktreeResult,
    DeleteThreadOptions, ExclusiveWorktreeDeletePreview, MAX_RETAINED_WORKTREE_CREATIONS,
    ManagedWorktreeHealth, ManagedWorktreeInfo, ManagedWorktreeListResult,
    ManagedWorktreeThreadRef, PAMU_CREATE_LOCK_REASON_PREFIX, PruneManagedWorktreesResult,
    RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult,
    RemoveManagedWorktreeStatus, ThreadWorktreeStrategy, WORKTREE_CREATION_OUTPUT_MAX_BYTES,
    WorktreeCreationPhase, WorktreeCreationProgressEvent, WorktreeCreationRecord,
    WorktreeDirtySummary, WorktreeRemovalBlocker, WorktreeRemovalBlockerKind, WorktreeStartHead,
    WorktreeStartRefsResult,
};

/// Configurable capacity and timeout policy injected when opening `ManagedWorktreeService`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorktreePolicy {
    pub max_per_workspace: usize,
    pub max_global: usize,
    pub create_timeout: Duration,
}

impl Default for WorktreePolicy {
    /// Builds the ADR 0011 production policy (16 per workspace, 64 global, 120s creation timeout).
    fn default() -> Self {
        Self {
            max_per_workspace: MAX_MANAGED_WORKTREES_PER_WORKSPACE,
            max_global: MAX_MANAGED_WORKTREES_GLOBAL,
            create_timeout: Duration::from_secs(WORKTREE_CREATE_TIMEOUT_SECS),
        }
    }
}

/// Host-supplied seam reporting unsaved editor buffers registered for a specific execution root,
/// keeping `core/runtime` decoupled from Tauri's `ExitCoordinator`.
pub trait WorktreeUnsavedBuffersProvider: Send + Sync {
    /// Returns unsaved editor buffers currently registered for `(workspace_id, execution_root_key)`.
    fn unsaved_files_for_execution_root(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
    ) -> Vec<UnsavedFileBufferSummary>;
}

/// Default no-op unsaved buffers provider used when no desktop editor host is attached.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopUnsavedBuffersProvider;

impl WorktreeUnsavedBuffersProvider for NoopUnsavedBuffersProvider {
    /// Reports no unsaved editor buffers.
    fn unsaved_files_for_execution_root(
        &self,
        _workspace_id: Uuid,
        _execution_root_key: &str,
    ) -> Vec<UnsavedFileBufferSummary> {
        Vec::new()
    }
}

/// Runtime-internal provider supplying active worktree creation summaries to `AgentRuntime::exit_summary`.
pub(crate) trait WorktreeExitSummaryProvider: Send + Sync {
    /// Returns summaries of all currently active (`Creating`) managed worktree operations.
    fn active_worktree_creations(&self) -> Vec<ActiveWorktreeCreationSummary>;
}
