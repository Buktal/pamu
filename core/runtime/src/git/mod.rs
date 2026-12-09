//! Host-independent Git deep-module facade: local `git` CLI runner, status/diff/commit/branch
//! operations, controlled non-force remote push engine, write-lease mutual exclusion, debounced
//! `.git` metadata watching, and `GitService`.

mod branch;
pub(crate) mod cli;
mod commit;
mod diff;
pub mod lease;
pub(crate) mod remote;
pub(crate) mod remote_push;
pub(crate) mod remote_status;
mod repo_cache;
mod service;
mod status;
pub(crate) mod types;
mod watcher;

#[cfg(test)]
mod tests;

pub use self::cli::GitBinaryPolicy;
pub(crate) use self::lease::LocalGitWriteExitSummaryProvider;
pub use self::lease::{
    ExternalLeaseReleaser, ExternalWriteLeaseGuard, GitWriteLeaseGate, LeaseAcquireFuture,
    LeaseBoolFuture, LeaseCheckFuture, LeaseReleaseFuture,
};
pub(crate) use self::remote_push::PushInvalidationTargets;
pub use self::remote_push::{GitPushBounds, classify_git_push_failure};
pub use self::service::GitService;
pub(crate) use self::service::{PushSucceededHook, WorktreeBranchSyncHook};
pub use self::types::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBranchListResult,
    GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry, GitChangeKind, GitChangedEvent,
    GitCommitRequest, GitCommitResult, GitDiffResult, GitDiffScope, GitLocalBranch,
    GitOperationInProgress, GitStatusSnapshot, GitStatusSummary, GitUnavailableReason,
};
