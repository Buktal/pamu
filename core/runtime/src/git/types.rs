//! Public Git DTOs and event contracts exported to TypeScript via `ts-rs`.
//! Re-exported from `crate::model` so all cross-language contracts stay discoverable in one barrel.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    model::CONTRACTS_FILE,
    workspace_files::{WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES},
};

/// Hard upper bound (8 MiB) for a single-file Git diff payload before truncation.
pub const GIT_DIFF_MAX_BYTES: u64 = WORKSPACE_PREVIEW_MAX_BYTES;

/// Maximum UTF-8 prefix retained (256 KiB) when a single-file diff exceeds `GIT_DIFF_MAX_BYTES`.
pub const GIT_DIFF_TRUNCATED_PREFIX_BYTES: usize = WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES;

/// Structured reason explaining why Git status or branch data is unavailable for a workspace.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitUnavailableReason {
    GitUnavailable,
    NotRepository,
    WorkspaceUnavailable,
}

/// Categorizes the working-tree or index state of one changed file in a Git status snapshot.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
}

/// Identifies an active multi-step Git state-machine operation detected in `.git`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitOperationInProgress {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Bisect,
}

/// One changed file entry reported in either the `unstaged` or `staged` section of a status snapshot.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitChangeEntry {
    pub path: String,
    pub workspace_relative_path: Option<String>,
    pub original_path: Option<String>,
    pub kind: GitChangeKind,
    #[ts(type = "number")]
    pub additions: u64,
    #[ts(type = "number")]
    pub deletions: u64,
    pub is_binary: bool,
    pub staged: bool,
    pub conflicted: bool,
    pub untracked: bool,
}

/// High-level Git repository metadata, counters, identity, and write-lease availability for a workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    #[ts(type = "number")]
    pub total_additions: u64,
    #[ts(type = "number")]
    pub total_deletions: u64,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub operation_in_progress: Option<GitOperationInProgress>,
    pub write_lease_busy: bool,
}

impl GitStatusSummary {
    /// Builds an unavailable summary populated with the structured unavailability reason.
    pub(crate) fn unavailable(reason: GitUnavailableReason, write_lease_busy: bool) -> Self {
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
            write_lease_busy,
        }
    }
}

/// Complete aggregated status snapshot returned by a single execution-root Git refresh.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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

/// Selects whether a single-file diff inspects unstaged working-tree edits or staged index changes.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitDiffScope {
    Unstaged,
    Staged,
}

/// Bounded single-file unified diff payload enforcing the 8 MiB hard cap and optional full-file context pair.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitDiffResult {
    pub path: String,
    pub scope: GitDiffScope,
    pub patch: String,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub is_binary: bool,
    pub truncated: bool,
    #[ts(type = "number")]
    pub byte_length: u64,
    #[ts(type = "number")]
    pub limit_bytes: u64,
}

/// Request payload for creating a local Git commit with explicit staged-only vs include-unstaged scope.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitCommitRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    pub message: String,
    pub include_unstaged: bool,
    pub paths: Option<Vec<String>>,
}

/// Outcome returned after a local Git commit succeeds, including the refreshed repository summary.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitCommitResult {
    pub commit_oid: String,
    pub branch: Option<String>,
    pub summary: GitStatusSummary,
}

/// Metadata for one local Git branch returned by `GitService::list_branches`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitLocalBranch {
    pub name: String,
    pub is_current: bool,
    pub head_oid: Option<String>,
    #[ts(type = "number | null")]
    pub last_commit_timestamp: Option<i64>,
}

/// Sorted list of local branches for a workspace alongside current HEAD orientation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitBranchListResult {
    pub available: bool,
    pub reason: Option<GitUnavailableReason>,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub branches: Vec<GitLocalBranch>,
}

/// Stable structured classification for branch switch and branch creation outcomes.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum GitBranchMutationKind {
    Ok,
    TrackedChangesWouldBeOverwritten,
    UntrackedChangesWouldBeOverwritten,
    ConflictsPresent,
    OperationInProgress,
    BranchAlreadyExists,
    TargetBranchNotFound,
    BranchInOtherWorktree,
    InvalidBranchName,
    WriteLeaseBusy,
    Error,
}

/// Structured result returned by `GitService::switch_branch` and `GitService::create_branch`, including conflict paths.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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

/// Debounced change event emitted when the watched Git metadata directories observe external or local updates.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct GitChangedEvent {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub execution_root_key: String,
    pub repo_root: String,
    pub current_branch: Option<String>,
    pub detached_head: bool,
    #[ts(type = "number")]
    pub revision: u64,
}
