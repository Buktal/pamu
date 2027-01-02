//! Remote delivery and pull-request deep module facade: cross-layer DTOs, single-source enums,
//! capacity bounds, multi-forge `PullRequestProviderRegistry`, `GitHubCliProvider`, bounded LRU
//! cache with failure backoff, active delivery exit registry, and `PullRequestService`.

pub mod cache;
mod checkout;
mod checkout_status;
pub mod checks;
pub mod github;
pub mod gitlab;
mod prepare;
pub mod provider;
pub mod reference;
mod router;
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
    PR_CLI_UNAVAILABLE_TTL_MS, PR_FAILURE_BACKOFF_BASE_MS, PR_FAILURE_BACKOFF_MAX_MS,
    PullRequestCache, PullRequestCacheKey, PullRequestCacheLookup, compute_pr_failure_backoff_ms,
};
pub use checks::{
    RawPullRequestCheck, check_group_for_status, dedupe_and_sort_checks, rollup_check_statuses,
    sort_checks, truncate_log_tail, unavailable_check_log,
};
pub use github::{
    GhAuthAccount, GhAuthStatus, GhBinaryPolicy, GhCliRunner, GhCommandOutput, GitHubCliProvider,
    classify_gh_cli_failure, discover_gh_binary, parse_gh_auth_status_json,
    parse_gh_auth_status_text, parse_gh_pr_list_json, parse_gh_pr_view_json,
    parse_gh_version_output,
};
pub use gitlab::{
    GitLabCliProvider, GitLabHostTarget, GlabAuthAccount, GlabAuthStatus, GlabBinaryPolicy,
    GlabCliRunner, GlabCommandOutput, classify_glab_cli_failure, discover_glab_binary,
    encode_gitlab_project_path, parse_glab_auth_status_text, parse_glab_version_output,
    validate_gitlab_host, validate_gitlab_repository_key,
};
pub use provider::{
    CreateProviderPullRequestParams, ProviderAuthProbe, PullRequestProvider,
    PullRequestProviderFuture, PullRequestProviderRegistry,
};
pub use reference::{
    MAX_PR_REFERENCE_CHARS, ParsedPullRequestRef, PullRequestRefForgeHint,
    parse_pull_request_reference,
};
pub use service::{PullRequestClock, PullRequestService};
pub use types::{
    BranchPullRequestStatus, BranchPullRequestStatusRequest, CheckoutPullRequestThreadOptions,
    CheckoutPullRequestWorktreeRequest, CheckoutPullRequestWorktreeResult,
    CreatePullRequestOutcome, CreatePullRequestRequest, CreatePullRequestResult,
    GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS, GITLAB_MAX_CHILD_PIPELINES,
    GITLAB_PIPELINE_FETCH_CONCURRENCY, GLAB_CLI_MAX_CONCURRENCY, GLAB_CLI_TIMEOUT_MS,
    PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS, PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES,
    PR_REVIEW_COMMENTS_PER_THREAD_MAX, PR_REVIEW_THREADS_MAX_ITEMS, PreparePullRequestRequest,
    PreparePullRequestResult, PullRequestCheck, PullRequestCheckGroup, PullRequestCheckLogRequest,
    PullRequestCheckLogResult, PullRequestCheckLogUnavailableReason, PullRequestCheckStatus,
    PullRequestChecksState, PullRequestLinkSource, PullRequestLinkedThread,
    PullRequestLinkedThreadsRequest, PullRequestMergeability, PullRequestReviewComment,
    PullRequestReviewDecision, PullRequestReviewThread, PullRequestReviewThreadsRequest,
    PullRequestReviewThreadsResult, PullRequestReviewer, PullRequestReviewerState,
    PullRequestSnapshot, PullRequestState, PullRequestTargetRemote, PullRequestUnavailableReason,
    ThreadPullRequestLink,
};
