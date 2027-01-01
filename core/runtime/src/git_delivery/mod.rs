//! Shared Git remote-delivery contracts, active delivery cancellation registry, remote URL
//! parsing, and push/PR handoff context decoupling `git` from `pull_requests`.

mod registry;
mod remote_url;
mod types;

pub(crate) use self::registry::{
    ActiveGitDeliveryEntry, ActiveGitDeliveryGuard, ActiveGitDeliveryRegistry,
};
pub use self::remote_url::{
    ParsedRemoteRepository, PullRequestBranchRef, build_compare_url, build_compare_url_for_head,
    infer_forge_kind, parse_remote_repository,
};
pub use self::types::{
    ActiveGitDeliverySummary, GIT_CLONE_MAX_OUTPUT_BYTES, GIT_CLONE_TIMEOUT_MS,
    GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS,
    GIT_REMOTE_SYNC_TIMEOUT_MS, GitCloneFailureKind, GitCloneProgressEvent,
    GitCloneRepositoryRequest, GitCloneRepositoryResult, GitCloneStatus, GitDeliveryKind,
    GitPullStrategy, GitPushBounds, GitPushBranchRequest, GitPushCommitSummary, GitPushFailureKind,
    GitPushPreview, GitPushPreviewRequest, GitRemoteFetchRequest, GitRemotePullRequest,
    GitRemoteSyncResult, GitRemoteSyncStatus, PullRequestForgeKind,
};
pub(crate) use self::types::{LocalPrGitContext, PushInvalidationTargets};
