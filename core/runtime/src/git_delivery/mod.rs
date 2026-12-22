//! Shared Git remote-delivery contracts, active delivery cancellation registry, remote URL
//! parsing, and push/PR handoff context decoupling `git` from `pull_requests`.

mod registry;
mod remote_url;
mod types;

pub(crate) use self::registry::{
    ActiveGitDeliveryEntry, ActiveGitDeliveryGuard, ActiveGitDeliveryRegistry,
};
pub use self::remote_url::{
    ParsedRemoteRepository, PullRequestBranchRef, build_compare_url, infer_forge_kind,
    parse_remote_repository,
};
pub use self::types::{
    ActiveGitDeliverySummary, GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS,
    GIT_PUSH_TIMEOUT_MS, GitDeliveryKind, GitPushBounds, GitPushBranchRequest,
    GitPushCommitSummary, GitPushFailureKind, GitPushPreview, GitPushPreviewRequest,
    PullRequestForgeKind,
};
pub(crate) use self::types::{LocalPrGitContext, PushInvalidationTargets};
