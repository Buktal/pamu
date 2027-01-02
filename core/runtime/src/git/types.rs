//! Public Git DTOs and event contracts exported to TypeScript via `specta`.
//! Re-exported from `crate::model` so all cross-language contracts stay discoverable in one barrel.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::workspace_files::{WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES};

/// Hard upper bound (8 MiB) for a single-file Git diff payload before truncation.
pub const GIT_DIFF_MAX_BYTES: u64 = WORKSPACE_PREVIEW_MAX_BYTES;

/// Maximum UTF-8 prefix retained (256 KiB) when a single-file diff exceeds `GIT_DIFF_MAX_BYTES`.
pub const GIT_DIFF_TRUNCATED_PREFIX_BYTES: usize = WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES;

/// Structured reason explaining why Git status or branch data is unavailable for a workspace.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitUnavailableReason {
    GitUnavailable,
    NotRepository,
    WorkspaceUnavailable,
}

/// Categorizes the working-tree or index state of one changed file in a Git status snapshot.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
}

/// Identifies an active multi-step Git state-machine operation detected in `.git`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitOperationInProgress {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

/// One changed file entry reported in either the `unstaged` or `staged` section of a status snapshot.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeEntry {
    pub path: String,
    pub workspace_relative_path: Option<String>,
    pub original_path: Option<String>,
    pub kind: GitChangeKind,
    pub additions: u64,
    pub deletions: u64,
    pub is_binary: bool,
    pub staged: bool,
    pub conflicted: bool,
    pub untracked: bool,
}

/// High-level Git repository metadata, counters, and identity for a workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub available: bool,
    pub reason: Option<GitUnavailableReason>,
    pub repo_root: Option<String>,
    pub workspace_prefix: Option<String>,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub head_oid: Option<String>,
    pub upstream_branch: Option<String>,
    pub ahead_count: u32,
    pub behind_count: u32,
    pub default_branch: Option<String>,
    pub remotes: Vec<String>,
    pub dirty: bool,
    pub unstaged_count: usize,
    pub staged_count: usize,
    pub conflicted_count: usize,
    pub total_additions: u64,
    pub total_deletions: u64,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub operation_in_progress: Option<GitOperationInProgress>,
    #[serde(default)]
    pub prepared_commit_message: Option<String>,
    #[serde(default)]
    pub head_commit_message: Option<String>,
}

impl GitStatusSummary {
    /// Builds an unavailable summary populated with the structured unavailability reason.
    pub(crate) fn unavailable(reason: GitUnavailableReason) -> Self {
        Self {
            available: false,
            reason: Some(reason),
            repo_root: None,
            workspace_prefix: None,
            current_branch: None,
            detached_head: false,
            head_oid: None,
            upstream_branch: None,
            ahead_count: 0,
            behind_count: 0,
            default_branch: None,
            remotes: Vec::new(),
            dirty: false,
            unstaged_count: 0,
            staged_count: 0,
            conflicted_count: 0,
            total_additions: 0,
            total_deletions: 0,
            user_name: None,
            user_email: None,
            operation_in_progress: None,
            prepared_commit_message: None,
            head_commit_message: None,
        }
    }
}

/// Complete aggregated status snapshot returned by a single execution-root Git refresh.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSnapshot {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub execution_root_key: String,
    pub summary: GitStatusSummary,
    pub unstaged: Vec<GitChangeEntry>,
    pub staged: Vec<GitChangeEntry>,
}

/// Selects whether a single-file diff inspects unstaged working-tree edits, staged index changes,
/// or cumulative committed changes on the current branch relative to its merge-base.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitDiffScope {
    Unstaged,
    Staged,
    BranchVsBase,
}

/// Structured reason explaining why a cumulative branch-vs-base diff is unavailable.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitBranchDiffUnavailableReason {
    GitUnavailable,
    NotRepository,
    WorkspaceUnavailable,
    NoCommits,
    DetachedHead,
    NoBaseRef,
    NoMergeBase,
}

/// Cumulative committed file changes for `merge-base(base, HEAD)..HEAD` on the current branch.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchDiffFilesResult {
    pub available: bool,
    pub reason: Option<GitBranchDiffUnavailableReason>,
    pub current_branch: Option<String>,
    pub base_ref: Option<String>,
    pub merge_base_oid: Option<String>,
    pub head_oid: Option<String>,
    pub commit_count: u32,
    pub total_additions: u64,
    pub total_deletions: u64,
    pub files: Vec<GitChangeEntry>,
}

impl GitBranchDiffFilesResult {
    /// Builds an unavailable branch-diff result populated with the structured unavailability reason.
    pub(crate) fn unavailable(
        reason: GitBranchDiffUnavailableReason,
        current_branch: Option<String>,
    ) -> Self {
        Self {
            available: false,
            reason: Some(reason),
            current_branch,
            base_ref: None,
            merge_base_oid: None,
            head_oid: None,
            commit_count: 0,
            total_additions: 0,
            total_deletions: 0,
            files: Vec::new(),
        }
    }
}

/// Bounded single-file unified diff payload enforcing the 8 MiB hard cap and optional full-file context pair.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResult {
    pub path: String,
    pub scope: GitDiffScope,
    pub patch: String,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub is_binary: bool,
    pub truncated: bool,
    pub byte_length: u64,
    pub limit_bytes: u64,
}

/// Request payload for creating a local Git commit with explicit staged-only vs include-unstaged scope.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub message: String,
    pub include_unstaged: bool,
    pub paths: Option<Vec<String>>,
    #[serde(default)]
    pub amend: bool,
}

/// Outcome returned after a local Git commit succeeds, including the refreshed repository summary.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub commit_oid: String,
    pub branch: Option<String>,
    pub summary: GitStatusSummary,
}

/// Metadata for one local Git branch returned by `GitService::list_branches`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitLocalBranch {
    pub name: String,
    pub is_current: bool,
    pub head_oid: Option<String>,
    pub last_commit_timestamp: Option<i64>,
}

/// Sorted list of local branches for a workspace alongside current HEAD orientation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchListResult {
    pub available: bool,
    pub reason: Option<GitUnavailableReason>,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub branches: Vec<GitLocalBranch>,
}

/// Stable structured classification for branch switch and branch creation outcomes.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GitBranchMutationKind {
    Ok,
    TrackedChangesWouldBeOverwritten,
    UntrackedChangesWouldBeOverwritten,
    ConflictsPresent,
    OperationInProgress,
    BranchAlreadyExists,
    TargetBranchNotFound,
    BranchInOtherWorktree,
    BranchNotMerged,
    CannotDeleteCurrentBranch,
    InvalidBranchName,
    Error,
}

/// Structured result returned by `GitService::switch_branch` and `GitService::create_branch`, including conflict paths.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchMutationResult {
    pub ok: bool,
    pub kind: GitBranchMutationKind,
    pub branch_name: Option<String>,
    pub created: bool,
    pub did_change: bool,
    pub affected_paths: Vec<String>,
    pub message: Option<String>,
    pub detail: Option<String>,
    pub summary: GitStatusSummary,
}

use crate::git_delivery::GitPushFailureKind;

/// Structured result of one controlled `git_push_branch` execution including redacted diagnostics.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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

/// Debounced change event emitted when the watched Git metadata directories observe external or local updates.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedEvent {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub execution_root_key: String,
    pub repo_root: String,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub revision: u64,
}

/// Summary metadata for one commit in linear current-branch history.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitSummary {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub author_name: String,
    pub authored_at: i64,
    pub parent_oids: Vec<String>,
}

/// Cursor-paginated page of recent commits returned by `GitService::log`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitLogPage {
    pub commits: Vec<GitCommitSummary>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

/// One changed file entry inside a historical commit returned by `GitService::commit_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFileEntry {
    pub path: String,
    pub workspace_relative_path: Option<String>,
    pub original_path: Option<String>,
    pub kind: GitChangeKind,
    pub additions: u64,
    pub deletions: u64,
    pub is_binary: bool,
}

/// List of files changed in a specific commit.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFilesResult {
    pub commit_oid: String,
    pub files: Vec<GitCommitFileEntry>,
}

/// Bounded 8 MiB single-file unified diff payload for a historical commit.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDiffResult {
    pub commit_oid: String,
    pub path: String,
    pub patch: String,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub is_binary: bool,
    pub truncated: bool,
    pub byte_length: u64,
    pub limit_bytes: u64,
}
