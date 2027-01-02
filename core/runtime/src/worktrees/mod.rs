//! Host-independent sibling `ManagedWorktreeService` owning Pamu-managed Git worktree
//! creation, progress streaming, cancellation/timeout rollback, live reconciliation,
//! synchronous removal gating, Windows NTFS junction-safe `.git`-last removal,
//! explicit branch rebuild recovery, and exclusive-worktree thread deletion coordination.

mod bootstrap;
mod branch_merge_proof;
mod bulk_cleanup;
mod creation;
mod fork_carry;
mod git_ops;
mod merge_back;
mod pr_checkout;
mod reconcile;
mod removal;
pub mod removal_gate;
mod service;
mod setup_runner;
mod submodules;
#[cfg(test)]
mod tests;
mod thread_ops;
pub mod types;

use std::time::Duration;

use crate::WORKTREE_CREATE_TIMEOUT_SECS;

pub use self::bootstrap::{
    MAX_WORKTREE_INCLUDE_BYTES, MAX_WORKTREE_INCLUDE_FILES, MAX_WORKTREE_SETUP_COMMAND_CHARS,
};
pub(crate) use self::fork_carry::AllocatedWorktree;
pub(crate) use self::pr_checkout::PrWorktreeCheckoutSpec;
pub use self::pr_checkout::resolve_pr_branch_name_against_existing;
pub use self::reconcile::{WORKTREE_PROBE_CONCURRENCY, WorktreeProbeTarget};
pub use self::removal_gate::{RemovalLeaseGuard, RemovalOperationGuard, WorktreeRemovalGate};
pub(crate) use self::service::ExecutionRootWatcherControl;
pub use self::service::ManagedWorktreeService;
pub use self::setup_runner::{
    PAMU_BRANCH_ENV, PAMU_ROOT_PATH_ENV, PAMU_WORKTREE_BUCKET_ENV, PAMU_WORKTREE_PATH_ENV,
    WorktreeSetupEnvInput, build_worktree_setup_env,
};
pub use self::types::{
    ActiveWorktreeCreationSummary, BulkCleanupManagedWorktreesRequest,
    BulkCleanupManagedWorktreesResult, BulkCleanupSkipReason, BulkCleanupSkippedItem,
    CreateManagedWorktreeRequest, CreateManagedWorktreeResult, CreateThreadResult,
    DeleteThreadOptions, ExclusiveWorktreeDeletePreview, MAX_RETAINED_WORKTREE_CREATIONS,
    ManagedWorktreeHealth, ManagedWorktreeInfo, ManagedWorktreeListResult,
    ManagedWorktreeThreadRef, MergeBackManagedWorktreeRequest, MergeBackManagedWorktreeResult,
    MergeBackWorktreeStatus, PAMU_CREATE_LOCK_REASON_PREFIX, PruneManagedWorktreesResult,
    RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult,
    RemoveManagedWorktreeStatus, StartWorktreeSetupRequest, ThreadWorktreeStrategy,
    WORKTREE_CREATION_OUTPUT_MAX_BYTES, WorktreeBootstrapSummary, WorktreeBranchRetentionReason,
    WorktreeCreationPhase, WorktreeCreationProgressEvent, WorktreeCreationRecord,
    WorktreeDirtySummary, WorktreeMergeStrategy, WorktreeProbeUpdate, WorktreeRemovalBlocker,
    WorktreeRemovalBlockerKind, WorktreeSetupDiagnostic, WorktreeSetupDiagnosticCode,
    WorktreeSetupHookInfo, WorktreeSetupStartResult, WorktreeSetupWaitResult, WorktreeStartHead,
    WorktreeStartRefsResult,
};

/// Configurable timeout policy injected when opening `ManagedWorktreeService`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorktreePolicy {
    pub create_timeout: Duration,
}

impl Default for WorktreePolicy {
    /// Builds the ADR 0011 production policy (120s creation timeout, unbounded worktree count).
    fn default() -> Self {
        Self {
            create_timeout: Duration::from_secs(WORKTREE_CREATE_TIMEOUT_SECS),
        }
    }
}
