//! Remote delivery and pull-request deep module facade: cross-layer DTOs, single-source enums,
//! capacity bounds, `PullRequestProvider` abstraction, `GitHubCliProvider`, bounded LRU cache
//! with failure backoff, active delivery exit registry, and `PullRequestService`.

pub mod cache;
pub mod checks;
pub mod github_cli;
pub mod github_feedback;
pub mod github_pr_parse;
pub mod github_provider;
mod prepare;
pub mod provider;
mod service;
mod support;
mod types;

#[cfg(test)]
mod tests;

pub use crate::git::GitPushBranchResult;
pub use crate::git_delivery::{
    ActiveGitDeliverySummary, GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS,
    GIT_PUSH_TIMEOUT_MS, GitDeliveryKind, GitPushBranchRequest, GitPushCommitSummary,
    GitPushFailureKind, GitPushPreview, GitPushPreviewRequest, ParsedRemoteRepository,
    PullRequestBranchRef, PullRequestForgeKind, build_compare_url, infer_forge_kind,
    parse_remote_repository,
};
pub use cache::{
    PR_FAILURE_BACKOFF_BASE_MS, PR_FAILURE_BACKOFF_MAX_MS, PullRequestCache, PullRequestCacheKey,
    PullRequestCacheLookup, compute_pr_failure_backoff_ms,
};
pub use checks::{
    RawPullRequestCheck, check_group_for_status, dedupe_and_sort_checks, rollup_check_statuses,
    sort_checks,
};
pub use github_cli::{
    GhAuthAccount, GhAuthStatus, GhBinaryPolicy, GhCliRunner, GhCommandOutput,
    classify_gh_cli_failure, default_user_clone_directory, discover_gh_binary,
    parse_gh_auth_status_json, parse_gh_auth_status_text, parse_gh_pr_list_json,
    parse_gh_pr_view_json, parse_gh_repo_list_json, parse_gh_version_output,
};
pub use github_provider::GitHubCliProvider;
pub use provider::{
    CreateProviderPullRequestParams, ProviderAuthProbe, PullRequestProvider,
    PullRequestProviderFuture,
};
pub use service::{PullRequestClock, PullRequestService};
pub use types::{
    BranchPullRequestStatus, BranchPullRequestStatusRequest, CreatePullRequestOutcome,
    CreatePullRequestRequest, CreatePullRequestResult, GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS,
    GitHubRepositoryItem, GitHubRepositoryListRequest, GitHubRepositoryListResult,
    GitHubRepositoryListStatus, GitHubRepositoryVisibility, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
    PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES, PR_REVIEW_COMMENTS_PER_THREAD_MAX,
    PR_REVIEW_THREADS_MAX_ITEMS, PreparePullRequestRequest, PreparePullRequestResult,
    PullRequestCheck, PullRequestCheckGroup, PullRequestCheckLogRequest, PullRequestCheckLogResult,
    PullRequestCheckLogUnavailableReason, PullRequestCheckStatus, PullRequestChecksState,
    PullRequestLinkSource, PullRequestLinkedThread, PullRequestLinkedThreadsRequest,
    PullRequestMergeability, PullRequestReviewComment, PullRequestReviewDecision,
    PullRequestReviewThread, PullRequestReviewThreadsRequest, PullRequestReviewThreadsResult,
    PullRequestReviewer, PullRequestReviewerState, PullRequestSnapshot, PullRequestState,
    PullRequestTargetRemote, PullRequestUnavailableReason, ThreadPullRequestLink,
};
