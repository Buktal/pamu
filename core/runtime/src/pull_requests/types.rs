//! Public remote-delivery push and pull-request DTOs, single-source cross-layer enums,
//! and explicit capacity/timeout bounds exported to TypeScript via `specta`.

use pamu_provider_api::{PermissionMode, ProviderLaunchSpec};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    git_delivery::PullRequestForgeKind,
    model::Thread,
    worktrees::{ManagedWorktreeInfo, WorktreeBootstrapSummary},
};

/// Hard timeout (30 seconds) for a single `gh` CLI invocation.
pub const GH_CLI_TIMEOUT_MS: u64 = 30_000;

/// Global concurrency ceiling for simultaneously executing `gh` CLI subprocesses.
pub const GH_CLI_MAX_CONCURRENCY: usize = 4;

/// Hard timeout (30 seconds) for a single `glab` CLI invocation.
pub const GLAB_CLI_TIMEOUT_MS: u64 = 30_000;

/// Global concurrency ceiling for simultaneously executing `glab` CLI subprocesses.
pub const GLAB_CLI_MAX_CONCURRENCY: usize = 4;

/// Maximum child bridge pipelines expanded per GitLab merge request pipeline tree.
pub const GITLAB_MAX_CHILD_PIPELINES: usize = 20;

/// Maximum concurrent GitLab child pipeline fetches during bridge expansion.
pub const GITLAB_PIPELINE_FETCH_CONCURRENCY: usize = 4;

/// Maximum number of pull-request snapshots retained in the in-memory LRU cache.
pub const PR_CACHE_MAX_ENTRIES: usize = 128;

/// Cache freshness TTL (60 seconds) for pull-request status snapshots before re-fetching.
pub const PR_CACHE_TTL_MS: u64 = 60_000;

/// Maximum unresolved review threads requested and returned per pull request.
pub const PR_REVIEW_THREADS_MAX_ITEMS: usize = 50;

/// Maximum comments requested per review thread.
pub const PR_REVIEW_COMMENTS_PER_THREAD_MAX: usize = 20;

/// Maximum UTF-8 byte length of a bounded CI failure log tail excerpt returned to the UI.
pub const PR_CHECK_LOG_MAX_BYTES: usize = 16 * 1024;

/// Maximum line count of a bounded CI failure log tail excerpt returned to the UI.
pub const PR_CHECK_LOG_MAX_LINES: usize = 200;

/// Structured reason explaining why pull-request delivery or status is currently unavailable.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestUnavailableReason {
    NotRepository,
    NoRemote,
    DetachedHead,
    UnsupportedHost,
    GhNotInstalled,
    GhUnauthenticated,
    GlabNotInstalled,
    GlabUnauthenticated,
    GhPermissionDenied,
    GhTimeout,
    GhFailed,
}

/// Lifecycle state of a pull request displayed in the workspace delivery UI and persisted in SQLite.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestState {
    Open,
    Draft,
    Merged,
    Closed,
}

impl PullRequestState {
    /// Returns whether this state represents an active open pull request (including drafts).
    pub const fn is_open(self) -> bool {
        matches!(self, Self::Open | Self::Draft)
    }

    /// Returns the normalized SQLite `state` column value (`open`, `draft`, `merged`, or `closed`).
    pub const fn as_db_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Draft => "draft",
            Self::Merged => "merged",
            Self::Closed => "closed",
        }
    }

    /// Reconstructs a `PullRequestState` from persisted SQLite `state` text.
    pub fn from_db(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "draft" => Some(Self::Draft),
            "merged" => Some(Self::Merged),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

/// Aggregate review verdict reported for a pull request.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestReviewDecision {
    Approved,
    ChangesRequested,
    ReviewRequired,
    #[default]
    None,
}

impl PullRequestReviewDecision {
    /// Returns the canonical `snake_case` storage representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::ChangesRequested => "changes_requested",
            Self::ReviewRequired => "review_required",
            Self::None => "none",
        }
    }

    /// Parses a stored or provider review decision string into `PullRequestReviewDecision`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "approved" => Some(Self::Approved),
            "changes_requested" => Some(Self::ChangesRequested),
            "review_required" => Some(Self::ReviewRequired),
            "none" | "" => Some(Self::None),
            _ => None,
        }
    }
}

/// Rolled-up CI check status across all deduplicated checks on a pull request.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestChecksState {
    Passing,
    Failing,
    Pending,
    #[default]
    None,
}

impl PullRequestChecksState {
    /// Returns the canonical `snake_case` storage representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passing => "passing",
            Self::Failing => "failing",
            Self::Pending => "pending",
            Self::None => "none",
        }
    }

    /// Parses a stored checks rollup string into `PullRequestChecksState`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "passing" => Some(Self::Passing),
            "failing" => Some(Self::Failing),
            "pending" => Some(Self::Pending),
            "none" | "" => Some(Self::None),
            _ => None,
        }
    }
}

/// Normalized execution/conclusion status for one CI check run or commit status context.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestCheckStatus {
    Success,
    Failure,
    Cancelled,
    TimedOut,
    ActionRequired,
    Pending,
    InProgress,
    Queued,
    Neutral,
    Skipped,
}

/// Visual priority group for sorting and displaying CI checks in the PR review popover.
#[derive(
    Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize, specta::Type,
)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestCheckGroup {
    Attention,
    Running,
    Completed,
}

/// Mergeability status reported by the hosting platform for a pull request.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestMergeability {
    Mergeable,
    Conflicting,
    #[default]
    Unknown,
}

impl PullRequestMergeability {
    /// Returns the canonical `snake_case` storage representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mergeable => "mergeable",
            Self::Conflicting => "conflicting",
            Self::Unknown => "unknown",
        }
    }

    /// Parses a stored or provider mergeability string into `PullRequestMergeability`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mergeable" => Some(Self::Mergeable),
            "conflicting" => Some(Self::Conflicting),
            "unknown" | "" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// Records how a pull request became linked to a local thread.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestLinkSource {
    Created,
    Discovered,
    Linked,
}

impl PullRequestLinkSource {
    /// Returns the canonical `snake_case` storage representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Discovered => "discovered",
            Self::Linked => "linked",
        }
    }

    /// Parses a stored link source string into `PullRequestLinkSource`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "created" => Some(Self::Created),
            "discovered" => Some(Self::Discovered),
            "linked" => Some(Self::Linked),
            _ => None,
        }
    }
}

/// Outcome returned by `pr_create`, distinguishing freshly created PRs from reused open PRs.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CreatePullRequestOutcome {
    Created,
    OpenedExisting,
}

/// Latest review state submitted by an individual pull-request reviewer.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestReviewerState {
    Approved,
    ChangesRequested,
    Commented,
    Dismissed,
    Pending,
}

/// One deduplicated CI check run or commit status displayed in the pull-request review panel.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheck {
    pub name: String,
    pub workflow_name: Option<String>,
    pub status: PullRequestCheckStatus,
    pub group: PullRequestCheckGroup,
    pub description: Option<String>,
    pub details_url: Option<String>,
    pub is_required: bool,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

/// Latest review verdict submitted by one reviewer on a pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewer {
    pub login: String,
    pub name: Option<String>,
    pub state: PullRequestReviewerState,
    pub submitted_at: Option<String>,
}

/// Complete aggregated pull-request snapshot including reviews, deduplicated checks, and diff counts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSnapshot {
    #[serde(default)]
    pub forge_kind: PullRequestForgeKind,
    pub host: String,
    pub repository_key: String,
    pub number: u64,
    pub url: String,
    pub title: String,
    pub state: PullRequestState,
    pub is_draft: bool,
    pub head_branch: String,
    #[serde(default)]
    pub head_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub is_cross_repository: Option<bool>,
    pub base_branch: String,
    pub author_login: Option<String>,
    pub review_decision: PullRequestReviewDecision,
    pub reviewers: Vec<PullRequestReviewer>,
    pub checks_state: PullRequestChecksState,
    pub checks: Vec<PullRequestCheck>,
    pub mergeability: PullRequestMergeability,
    pub merge_state_status: Option<String>,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
    pub updated_at: String,
    pub fetched_at: i64,
}

/// Candidate target remote exposed for dual-remote / fork pull-request creation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestTargetRemote {
    pub remote_name: String,
    pub host: String,
    pub repository_key: String,
    pub forge_kind: PullRequestForgeKind,
    pub is_cross_repo_fork: bool,
}

/// Request payload for querying the current branch's pull-request status and CI checks.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BranchPullRequestStatusRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub thread_id: Option<Uuid>,
    #[serde(default)]
    pub force_refresh: bool,
}

/// Branch pull-request status response with provider readiness, cached snapshot, or fallback compare URL.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BranchPullRequestStatus {
    pub available: bool,
    pub unavailable_reason: Option<PullRequestUnavailableReason>,
    pub message: Option<String>,
    pub forge_kind: PullRequestForgeKind,
    pub host: Option<String>,
    pub repository_key: Option<String>,
    pub current_branch: Option<String>,
    pub pull_request: Option<PullRequestSnapshot>,
    pub compare_url: Option<String>,
    pub from_cache: bool,
    pub retry_after_ms: Option<i64>,
}

/// Request payload for pre-flight pull-request creation checks and default field suggestions.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PreparePullRequestRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub thread_id: Option<Uuid>,
    #[serde(default)]
    pub target_remote: Option<String>,
}

/// Pre-flight pull-request creation readiness payload including existing open PR detection and defaults.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PreparePullRequestResult {
    pub ready: bool,
    pub unavailable_reason: Option<PullRequestUnavailableReason>,
    pub message: Option<String>,
    pub forge_kind: PullRequestForgeKind,
    pub host: Option<String>,
    pub repository_key: Option<String>,
    #[serde(default)]
    pub push_remote_name: Option<String>,
    #[serde(default)]
    pub target_remote_name: Option<String>,
    #[serde(default)]
    pub available_target_remotes: Vec<PullRequestTargetRemote>,
    #[serde(default)]
    pub is_cross_repo_fork: bool,
    #[serde(default)]
    pub head_owner: Option<String>,
    pub head_branch: Option<String>,
    #[serde(default)]
    pub pushed_remote_branch: Option<String>,
    pub default_base_branch: Option<String>,
    pub branch_pushed: bool,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub head_equals_base: bool,
    pub existing_pull_request: Option<PullRequestSnapshot>,
    pub suggested_title: String,
    pub suggested_body: String,
    pub compare_url: Option<String>,
    pub gh_version: Option<String>,
    pub gh_account: Option<String>,
}

/// Request payload for creating a pull request (or reusing an existing open PR for the branch).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreatePullRequestRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub thread_id: Option<Uuid>,
    #[serde(default)]
    pub target_remote: Option<String>,
    pub base_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// Outcome returned by `pr_create`, distinguishing new creation from `opened_existing`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreatePullRequestResult {
    pub outcome: CreatePullRequestOutcome,
    pub pull_request: PullRequestSnapshot,
}

/// Persisted bidirectional association between a local thread and a remote pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPullRequestLink {
    pub thread_id: Uuid,
    pub host: String,
    pub repository_key: String,
    pub pr_number: u64,
    pub url: String,
    pub title: String,
    pub state: PullRequestState,
    pub head_branch: String,
    pub base_branch: String,
    pub review_decision: PullRequestReviewDecision,
    pub checks_state: PullRequestChecksState,
    pub mergeability: PullRequestMergeability,
    pub source: PullRequestLinkSource,
    pub linked_at: i64,
    pub updated_at: i64,
}

/// Request payload for reverse-looking up all non-deleted local threads linked to a pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestLinkedThreadsRequest {
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    pub host: String,
    pub repository_key: String,
    pub pr_number: u64,
}

/// One non-deleted local thread associated with a pull request for one-click navigation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestLinkedThread {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub thread_title: Option<String>,
    pub archived: bool,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub source: PullRequestLinkSource,
    pub linked_at: i64,
    pub updated_at: i64,
}

/// One inline review comment inside a pull-request review thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewComment {
    pub id: String,
    pub author_login: String,
    pub author_name: Option<String>,
    pub body: String,
    pub created_at: Option<String>,
    pub url: Option<String>,
}

/// One inline pull-request review thread anchored to a file path and optional line number.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewThread {
    pub id: String,
    pub path: String,
    pub line: Option<u32>,
    pub original_line: Option<u32>,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub comments: Vec<PullRequestReviewComment>,
}

/// Request payload for on-demand fetching of unresolved pull-request review threads.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewThreadsRequest {
    #[serde(default)]
    pub forge_kind: Option<PullRequestForgeKind>,
    pub host: String,
    pub repository_key: String,
    pub pr_number: u64,
}

/// Bounded unresolved review threads returned for one pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReviewThreadsResult {
    pub threads: Vec<PullRequestReviewThread>,
    pub total_unresolved_count: u32,
    pub truncated: bool,
    pub fetched_at: i64,
}

/// Structured reason explaining why in-app CI failure logs could not be fetched for a check.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestCheckLogUnavailableReason {
    NonGithubActions,
    LogsExpired,
    LogsUnavailable,
}

/// Request payload for on-demand fetching of a failing CI check log excerpt.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheckLogRequest {
    #[serde(default)]
    pub forge_kind: Option<PullRequestForgeKind>,
    pub host: String,
    pub repository_key: String,
    pub pr_number: u64,
    pub check_name: String,
    #[serde(default)]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub details_url: Option<String>,
}

/// Bounded tail log excerpt (or graceful unavailable notice) for one failing CI check.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheckLogResult {
    pub available: bool,
    pub unavailable_reason: Option<PullRequestCheckLogUnavailableReason>,
    pub message: Option<String>,
    pub run_id: Option<u64>,
    pub job_id: Option<u64>,
    pub excerpt: Option<String>,
    pub truncated: bool,
    pub total_lines: Option<u32>,
    pub fetched_at: i64,
}

/// Optional thread creation settings bundled into `CheckoutPullRequestWorktreeRequest`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutPullRequestThreadOptions {
    pub provider: ProviderLaunchSpec,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Request payload for resolving a GitHub PR or GitLab MR by shorthand or URL, fetching its commit
/// via controlled cancellable `git fetch`, checking out into a new managed worktree, and optionally
/// creating and immediately linking a local thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutPullRequestWorktreeRequest {
    pub workspace_id: Uuid,
    pub reference: String,
    #[serde(default)]
    pub operation_id: Option<Uuid>,
    #[serde(default)]
    pub branch_name: Option<String>,
    #[serde(default)]
    pub thread: Option<CheckoutPullRequestThreadOptions>,
}

/// Outcome returned after checking out a GitHub PR or GitLab MR into a managed worktree.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutPullRequestWorktreeResult {
    pub operation_id: Uuid,
    pub worktree: ManagedWorktreeInfo,
    pub bootstrap: WorktreeBootstrapSummary,
    pub pull_request: PullRequestSnapshot,
    pub branch_renamed_on_collision: bool,
    pub thread: Option<Thread>,
    pub thread_link: Option<ThreadPullRequestLink>,
}
