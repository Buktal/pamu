//! Shared Git remote-delivery contracts, active delivery cancellation registry, remote URL
//! parsing, and push/PR handoff context decoupling `git` from `pull_requests`.

mod registry;
mod remote_url;
mod ssh_alias;
mod types;

pub(crate) use self::registry::{
    ActiveGitDeliveryEntry, ActiveGitDeliveryGuard, ActiveGitDeliveryRegistry,
};
pub(crate) use self::remote_url::parse_remote_repository_with_cached_alias;
pub use self::remote_url::{
    ParsedRemoteRepository, PullRequestBranchRef, build_compare_url, build_compare_url_for_head,
    infer_forge_kind, parse_remote_repository, parse_remote_repository_async,
};
pub(crate) use self::remote_url::{format_url_host_authority, split_host_port};
pub use self::ssh_alias::{
    SSH_CONFIG_RESOLVE_TIMEOUT_MS, SSH_HOST_ALIAS_CACHE_MAX_ENTRIES, resolve_ssh_alias_hostname,
};
pub use self::types::{
    ActiveGitDeliverySummary, CheckedOutPullRequestRef, GIT_PUSH_MAX_OUTPUT_BYTES,
    GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS, GIT_REMOTE_SYNC_TIMEOUT_MS, GitDeliveryKind,
    GitPullStrategy, GitPushBounds, GitPushBranchRequest, GitPushCommitSummary, GitPushFailureKind,
    GitPushPreview, GitPushPreviewRequest, GitRemoteFetchRequest, GitRemotePullRequest,
    GitRemoteSyncResult, GitRemoteSyncStatus, PullRequestForgeKind,
};
pub(crate) use self::types::{LocalPrGitContext, PushInvalidationTargets};

#[cfg(test)]
mod tests;
