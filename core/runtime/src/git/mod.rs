//! Host-independent Git deep-module facade: local `git` CLI runner, status/diff/commit/branch
//! operations, controlled non-force remote push engine, per-repo CLI write serialization, debounced
//! `.git` metadata watching, and `GitService`.

mod branch;
pub(crate) mod cli;
mod cli_process;
mod commit;
mod diff;
mod history;
pub mod locks;
pub(crate) mod remote;
pub(crate) mod remote_delivery;
pub(crate) mod remote_status;
mod repo_cache;
mod service;
pub(crate) mod status;
pub(crate) mod types;
mod watcher;

#[cfg(test)]
mod tests;

pub use self::cli::GitBinaryPolicy;
pub use self::remote_delivery::classify_git_push_failure;
pub use self::service::GitService;
pub(crate) use self::service::{PushSucceededHook, WorktreeBranchSyncHook};
pub use self::types::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBranchListResult,
    GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry, GitChangeKind, GitChangedEvent,
    GitCommitDiffResult, GitCommitFileEntry, GitCommitFilesResult, GitCommitRequest,
    GitCommitResult, GitCommitSummary, GitDiffResult, GitDiffScope, GitLocalBranch, GitLogPage,
    GitOperationInProgress, GitPushBranchResult, GitStatusSnapshot, GitStatusSummary,
    GitUnavailableReason,
};
pub use crate::git_delivery::{
    GitCloneFailureKind, GitCloneProgressEvent, GitCloneRepositoryRequest,
    GitCloneRepositoryResult, GitCloneStatus, GitPullStrategy, GitPushBounds,
    GitRemoteFetchRequest, GitRemotePullRequest, GitRemoteSyncResult, GitRemoteSyncStatus,
};
