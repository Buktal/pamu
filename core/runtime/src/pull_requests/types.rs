//! Public remote-delivery push and pull-request DTOs, single-source cross-layer enums,
//! and explicit capacity/timeout bounds exported to TypeScript via `ts-rs`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{git::GitStatusSummary, model::CONTRACTS_FILE};

/// Hard timeout (5 minutes) for a controlled `git push` subprocess to accommodate slow pre-push hooks.
pub const GIT_PUSH_TIMEOUT_MS: u64 = 300_000;

/// Maximum per-stream output bytes (2 MiB) captured from a `git push` subprocess before truncation.
pub const GIT_PUSH_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of pending commit summaries returned by `git_preview_push`.
pub const GIT_PUSH_PREVIEW_MAX_COMMITS: usize = 50;

/// Hard timeout (30 seconds) for a single `gh` CLI invocation.
pub const GH_CLI_TIMEOUT_MS: u64 = 30_000;

/// Global concurrency ceiling for simultaneously executing `gh` CLI subprocesses.
pub const GH_CLI_MAX_CONCURRENCY: usize = 4;

/// Maximum number of pull-request snapshots retained in the in-memory LRU cache.
pub const PR_CACHE_MAX_ENTRIES: usize = 128;

/// Cache freshness TTL (60 seconds) for pull-request status snapshots before re-fetching.
pub const PR_CACHE_TTL_MS: u64 = 60_000;

/// Stable structured classification for controlled `git push` preview and execution failures.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitPushFailureKind {
    AuthFailed,
    PermissionDenied,
    NonFastForward,
    RemoteRejected,
    HostKeyUnverified,
    RemoteUnreachable,
    NoRemote,
    DetachedHead,
    HookFailed,
    Cancelled,
    Timeout,
    BranchChanged,
    Unknown,
}

/// Identifies the remote code-hosting platform inferred from a Git remote URL.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PullRequestForgeKind {
    #[serde(rename = "github")]
    GitHub,
    #[serde(rename = "github_enterprise")]
    GitHubEnterprise,
    #[serde(rename = "gitlab")]
    GitLab,
    Gitea,
    Bitbucket,
    #[default]
    Unknown,
}

/// Structured reason explaining why pull-request delivery or status is currently unavailable.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PullRequestUnavailableReason {
    NotRepository,
    NoRemote,
    DetachedHead,
    UnsupportedHost,
    GhNotInstalled,
    GhUnauthenticated,
    GhPermissionDenied,
    GhTimeout,
    GhFailed,
}

/// Lifecycle state of a pull request displayed in the workspace delivery UI and persisted in SQLite.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
    Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize, TS, specta::Type,
)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PullRequestCheckGroup {
    Attention,
    Running,
    Completed,
}

/// Mergeability status reported by the hosting platform for a pull request.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CreatePullRequestOutcome {
    Created,
    OpenedExisting,
}

/// Latest review state submitted by an individual pull-request reviewer.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PullRequestReviewerState {
    Approved,
    ChangesRequested,
    Commented,
    Dismissed,
    Pending,
}

/// Discriminates in-flight remote delivery operations tracked by the exit and update barriers.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitDeliveryKind {
    Push,
    CreatePullRequest,
}

/// Summary of one in-flight remote push or pull-request creation blocking clean desktop exit.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveGitDeliverySummary {
    pub operation_id: String,
    pub kind: GitDeliveryKind,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub execution_root: String,
    pub branch_name: Option<String>,
    pub remote_name: Option<String>,
}

/// Summary of one local commit awaiting push in `git_preview_push`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitPushCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author_name: String,
    #[ts(type = "number")]
    pub authored_at: i64,
}

/// Request payload for previewing push target resolution and pending commits before pushing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitPushPreviewRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub remote_override: Option<String>,
}

/// Pre-flight push review payload detailing remote, branch mapping, default-branch warning, and commits.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitPushPreview {
    pub available: bool,
    pub failure_kind: Option<GitPushFailureKind>,
    pub message: Option<String>,
    pub local_branch: Option<String>,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub target_branch: Option<String>,
    pub upstream_branch: Option<String>,
    pub set_upstream: bool,
    pub is_default_branch: bool,
    pub default_branch: Option<String>,
    pub available_remotes: Vec<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub commits: Vec<GitPushCommitSummary>,
    pub commits_truncated: bool,
    pub dirty: bool,
    pub forge_kind: PullRequestForgeKind,
}

/// Request payload for executing a controlled, non-force Git branch push.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitPushBranchRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub operation_id: Option<String>,
    pub expected_branch: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub remote_name: Option<String>,
    pub set_upstream: bool,
    #[serde(default)]
    pub confirm_default_branch: bool,
}

/// Structured result of one controlled `git_push_branch` execution including redacted diagnostics.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitPushBranchResult {
    pub ok: bool,
    pub operation_id: String,
    pub failure_kind: Option<GitPushFailureKind>,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub local_branch: Option<String>,
    pub target_branch: Option<String>,
    pub upstream_branch: Option<String>,
    pub set_upstream: bool,
    pub output_excerpt: Option<String>,
    pub output_truncated: bool,
    pub message: Option<String>,
    pub summary: GitStatusSummary,
}

/// One deduplicated CI check run or commit status displayed in the pull-request review panel.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PullRequestReviewer {
    pub login: String,
    pub name: Option<String>,
    pub state: PullRequestReviewerState,
    pub submitted_at: Option<String>,
}

/// Complete aggregated pull-request snapshot including reviews, deduplicated checks, and diff counts.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PullRequestSnapshot {
    pub host: String,
    pub repository_key: String,
    #[ts(type = "number")]
    pub number: u64,
    pub url: String,
    pub title: String,
    pub state: PullRequestState,
    pub is_draft: bool,
    pub head_branch: String,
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
    #[ts(type = "number")]
    pub fetched_at: i64,
}

/// Request payload for querying the current branch's pull-request status and CI checks.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct BranchPullRequestStatusRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub thread_id: Option<Uuid>,
    #[serde(default)]
    pub force_refresh: bool,
}

/// Branch pull-request status response with provider readiness, cached snapshot, or fallback compare URL.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    #[ts(type = "number | null")]
    pub retry_after_ms: Option<i64>,
}

/// Request payload for pre-flight pull-request creation checks and default field suggestions.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PreparePullRequestRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub thread_id: Option<Uuid>,
}

/// Pre-flight pull-request creation readiness payload including existing open PR detection and defaults.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PreparePullRequestResult {
    pub ready: bool,
    pub unavailable_reason: Option<PullRequestUnavailableReason>,
    pub message: Option<String>,
    pub forge_kind: PullRequestForgeKind,
    pub host: Option<String>,
    pub repository_key: Option<String>,
    pub head_branch: Option<String>,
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreatePullRequestRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub thread_id: Option<Uuid>,
    pub base_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// Outcome returned by `pr_create`, distinguishing new creation from `opened_existing`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreatePullRequestResult {
    pub outcome: CreatePullRequestOutcome,
    pub pull_request: PullRequestSnapshot,
}

/// Persisted bidirectional association between a local thread and a remote pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadPullRequestLink {
    pub thread_id: Uuid,
    pub host: String,
    pub repository_key: String,
    #[ts(type = "number")]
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
    #[ts(type = "number")]
    pub linked_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Request payload for reverse-looking up all non-deleted local threads linked to a pull request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PullRequestLinkedThreadsRequest {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub workspace_id: Option<Uuid>,
    pub host: String,
    pub repository_key: String,
    #[ts(type = "number")]
    pub pr_number: u64,
}

/// One non-deleted local thread associated with a pull request for one-click navigation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PullRequestLinkedThread {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub thread_title: Option<String>,
    pub archived: bool,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub source: PullRequestLinkSource,
    #[ts(type = "number")]
    pub linked_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}
