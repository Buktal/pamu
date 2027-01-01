//! Shared Git remote-delivery DTOs, forge identifiers, push bounds, and local PR Git context
//! exchanged between `git` and `pull_requests` without circular dependencies.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Hard timeout (5 minutes) for a controlled `git push` subprocess to accommodate slow pre-push hooks.
pub const GIT_PUSH_TIMEOUT_MS: u64 = 300_000;

/// Maximum per-stream output bytes (2 MiB) captured from a `git push` subprocess before truncation.
pub const GIT_PUSH_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Hard timeout (2 minutes) for user-initiated `git fetch` and `git pull` network sync operations.
pub const GIT_REMOTE_SYNC_TIMEOUT_MS: u64 = 120_000;

/// Hard timeout (10 minutes) for user-initiated `git clone --progress` operations.
pub const GIT_CLONE_TIMEOUT_MS: u64 = 600_000;

/// Maximum per-stream output bytes (2 MiB) retained from a `git clone` subprocess before truncation.
pub const GIT_CLONE_MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of pending commit summaries returned by `git_preview_push`.
pub const GIT_PUSH_PREVIEW_MAX_COMMITS: usize = 50;

/// Configurable timeout and per-stream output bounds for controlled `git push` execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GitPushBounds {
    pub timeout: Duration,
    pub max_output_bytes: usize,
}

impl Default for GitPushBounds {
    /// Builds production push bounds (5-minute timeout, 2 MiB per-stream capture ceiling).
    fn default() -> Self {
        Self {
            timeout: Duration::from_millis(GIT_PUSH_TIMEOUT_MS),
            max_output_bytes: GIT_PUSH_MAX_OUTPUT_BYTES,
        }
    }
}

/// Remote URLs and branch names invalidated in PR caches after a controlled push succeeds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PushInvalidationTargets {
    pub remote_urls: Vec<String>,
    pub branches: Vec<String>,
}

/// Stable structured classification for controlled `git push` preview and execution failures.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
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
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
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

/// Discriminates in-flight remote delivery operations tracked by the exit and update barriers.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitDeliveryKind {
    Push,
    Fetch,
    Pull,
    Clone,
    CreatePullRequest,
}

/// Strategy used for the local integration phase of `git_pull`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitPullStrategy {
    #[default]
    FfOnly,
    Merge,
    Rebase,
}

/// Structured outcome status returned by user-initiated `git_fetch` and `git_pull`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitRemoteSyncStatus {
    Ok,
    Diverged,
    Conflict,
    Cancelled,
    Timeout,
    Failed,
}

/// Request payload for user-initiated cancellable `git fetch --prune`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteFetchRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
}

/// Request payload for user-initiated two-phase cancellable `git pull`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitRemotePullRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub strategy: GitPullStrategy,
}

/// Outcome returned by user-initiated `git_fetch` and `git_pull`, including refreshed full status.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteSyncResult {
    pub ok: bool,
    pub status: GitRemoteSyncStatus,
    pub operation_id: String,
    pub failure_kind: Option<GitPushFailureKind>,
    pub message: Option<String>,
    pub output_excerpt: Option<String>,
    pub output_truncated: bool,
    pub summary: crate::git::types::GitStatusSummary,
    pub snapshot: crate::git::types::GitStatusSnapshot,
}

/// Summary of one in-flight remote fetch, pull, push, or pull-request creation blocking clean desktop exit.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitPushCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author_name: String,
    pub authored_at: i64,
}

/// Request payload for previewing push target resolution and pending commits before pushing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitPushPreviewRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub remote_override: Option<String>,
}

/// Pre-flight push review payload detailing remote, branch mapping, default-branch warning, and commits.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitPushBranchRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
    pub expected_branch: String,
    #[serde(default)]
    pub remote_name: Option<String>,
    pub set_upstream: bool,
    #[serde(default)]
    pub confirm_default_branch: bool,
}

/// Pure-local Git repository metadata collected for `PullRequestService` operations.
#[derive(Clone, Debug)]
pub(crate) struct LocalPrGitContext {
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub available_remotes: Vec<String>,
    pub remote_urls: Vec<(String, String)>,
    pub push_remote: Option<String>,
    pub push_remote_url: Option<String>,
    pub pr_target_remote: Option<String>,
    pub pr_target_remote_url: Option<String>,
    pub pushed_remote_branch: Option<String>,
    pub default_branch: Option<String>,
    pub pamu_merge_base: Option<String>,
    pub branch_pushed: bool,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub commits_since_base: Vec<GitPushCommitSummary>,
}

/// Request payload for user-initiated cancellable `git clone --progress`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCloneRepositoryRequest {
    pub remote_url: String,
    pub parent_directory: String,
    #[serde(default)]
    pub folder_name: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
}

/// Outcome status returned by `git_clone_repository`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitCloneStatus {
    Ok,
    Cancelled,
    Timeout,
    Failed,
}

/// Stable structured failure classification for `git_clone_repository`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitCloneFailureKind {
    InvalidUrl,
    InvalidTarget,
    TargetNotEmpty,
    AuthFailed,
    PermissionDenied,
    HostKeyUnverified,
    RemoteUnreachable,
    GitUnavailable,
    Cancelled,
    Timeout,
    Unknown,
}

/// Incremental credential-redacted progress line streamed during `git clone --progress`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCloneProgressEvent {
    pub operation_id: String,
    pub line: String,
}

/// Structured outcome returned by `git_clone_repository`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCloneRepositoryResult {
    pub ok: bool,
    pub status: GitCloneStatus,
    pub operation_id: String,
    pub failure_kind: Option<GitCloneFailureKind>,
    pub target_path: Option<String>,
    pub message: Option<String>,
    pub output_excerpt: Option<String>,
    pub output_truncated: bool,
}
