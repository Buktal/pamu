//! Cross-layer contract DTOs, lifecycle status enums, removal gate blocker summaries,
//! and progress event payloads for `ManagedWorktreeService`.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    host_contracts::CommandFailureCode,
    model::Thread,
    terminal::{TerminalSessionInfo, TerminalStatus},
};

/// Prefix written to Git's `--lock --reason` during managed worktree creation so interrupted
/// checkouts are deterministically classified as `crash_leftover` after an abnormal host exit.
pub const PAMU_CREATE_LOCK_REASON_PREFIX: &str = "pamu-create-";

/// Maximum tail bytes retained in memory for a single worktree creation progress log (32 KiB).
pub const WORKTREE_CREATION_OUTPUT_MAX_BYTES: usize = 32 * 1024;

/// Maximum completed/failed/cancelled creation records kept in memory for UI inspection.
pub const MAX_RETAINED_WORKTREE_CREATIONS: usize = 32;

/// Git status dirty-change counters probed with `-c status.showUntrackedFiles=normal`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDirtySummary {
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub total_count: usize,
    pub is_dirty: bool,
}

/// Lifecycle health classification for one managed worktree entry.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ManagedWorktreeHealth {
    Ready,
    Creating,
    CrashLeftover,
    Orphan,
    Missing,
}

/// Compact thread reference attached to one managed worktree listing entry.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktreeThreadRef {
    pub thread_id: Uuid,
    pub title: Option<String>,
    pub archived: bool,
    pub updated_at: i64,
}

/// Live reconciled snapshot for one Pamu-managed Git worktree belonging to a local workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktreeInfo {
    pub workspace_id: Uuid,
    pub path: String,
    pub execution_path: String,
    pub execution_root_key: String,
    pub bucket: String,
    pub repo_name: String,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub merge_base: Option<String>,
    pub health: ManagedWorktreeHealth,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prunable_reason: Option<String>,
    pub has_submodules: bool,
    pub dirty: Option<WorktreeDirtySummary>,
    #[serde(default)]
    pub merged_into_target: bool,
    #[serde(default)]
    pub probe_pending: bool,
    pub threads: Vec<ManagedWorktreeThreadRef>,
    pub active_operation_id: Option<Uuid>,
    #[serde(default)]
    pub terminal_count: usize,
}

/// Asynchronous dirty and submodule probe result streamed for one verified managed worktree.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeProbeUpdate {
    pub workspace_id: Uuid,
    pub request_seq: u32,
    pub path: String,
    pub dirty: Option<WorktreeDirtySummary>,
    pub has_submodules: bool,
    #[serde(default)]
    pub merged_into_target: bool,
}

/// Reconciled managed worktree listing for one workspace derived directly from local Git metadata.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorktreeListResult {
    pub workspace_id: Uuid,
    pub is_git_repo: bool,
    pub worktrees: Vec<ManagedWorktreeInfo>,
}

/// Current HEAD commit and optional local branch reported as the default start reference.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStartHead {
    pub oid: String,
    pub short_oid: String,
    pub branch: Option<String>,
}

/// Local branches, remote-tracking branches, and HEAD available as start refs without running `git fetch`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStartRefsResult {
    pub workspace_id: Uuid,
    pub is_git_repo: bool,
    pub head: Option<WorktreeStartHead>,
    pub local_branches: Vec<String>,
    pub remote_branches: Vec<String>,
}

/// Request payload for creating one new managed worktree inside a registered local Git workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateManagedWorktreeRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub operation_id: Option<Uuid>,
    #[serde(default)]
    pub start_ref: Option<String>,
    #[serde(default)]
    pub branch_name: Option<String>,
}

/// Discovered `.pamu/worktree-setup.json` hook paired with the workspace auto-run preference.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSetupHookInfo {
    pub command: String,
    pub auto_run_enabled: bool,
}

/// Machine-readable diagnostic reason explaining why `.pamu/worktree-setup.json` was rejected.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeSetupDiagnosticCode {
    SymlinkRejected,
    ConfigTooLarge,
    ReadFailed,
    InvalidJson,
    EmptyCommand,
    CommandTooLong,
    InvalidControlChars,
}

/// Structured diagnostic surfaced when `.pamu/worktree-setup.json` exists but cannot be executed.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSetupDiagnostic {
    pub code: WorktreeSetupDiagnosticCode,
    pub message: String,
}

/// Unified bootstrap report returned directly whenever a managed worktree is created or rebuilt.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBootstrapSummary {
    #[serde(default)]
    pub copied_include_files: Vec<String>,
    #[serde(default)]
    pub skipped_include_files_count: usize,
    #[serde(default)]
    pub truncated_by_file_limit: bool,
    #[serde(default)]
    pub truncated_by_byte_limit: bool,
    #[serde(default)]
    pub setup_hook: Option<WorktreeSetupHookInfo>,
    #[serde(default)]
    pub setup_diagnostic: Option<WorktreeSetupDiagnostic>,
}

/// Reason a local branch was kept when `delete_merged_branch` was requested during worktree removal.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeBranchRetentionReason {
    CheckedOutElsewhere,
    TargetRefUnavailable,
    UnmergedCommits,
    DeleteFailed,
}

/// Outcome returned after a managed worktree has been created, configured, and unlocked.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateManagedWorktreeResult {
    pub operation_id: Uuid,
    pub worktree: ManagedWorktreeInfo,
    #[serde(default)]
    pub bootstrap: WorktreeBootstrapSummary,
}

/// Outcome returned by `agent_create_thread`, attaching worktree bootstrap details when created.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateThreadResult {
    pub thread: Thread,
    #[serde(default)]
    pub worktree_bootstrap: Option<WorktreeBootstrapSummary>,
}

/// Request payload launching the discovered `.pamu/worktree-setup.json` script inside a Setup PTY.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StartWorktreeSetupRequest {
    pub workspace_id: Uuid,
    pub worktree_path: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
}

/// Response returned immediately after spawning a dedicated Setup PTY session.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSetupStartResult {
    pub terminal: TerminalSessionInfo,
    pub command: String,
}

/// Authoritative exit outcome returned when waiting on a Setup PTY session to settle.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSetupWaitResult {
    pub terminal_id: Uuid,
    pub status: TerminalStatus,
    pub exit_code: Option<i32>,
    pub exit_signal: Option<String>,
    pub cancelled: bool,
}

/// Lifecycle phase of one in-memory managed worktree creation operation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeCreationPhase {
    Creating,
    Completed,
    Failed,
    Cancelled,
}

/// Live in-memory record describing an active or recently settled managed worktree creation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreationRecord {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub phase: WorktreeCreationPhase,
    pub start_ref: Option<String>,
    pub branch_name: Option<String>,
    pub worktree_path: Option<String>,
    pub execution_path: Option<String>,
    #[serde(default)]
    pub bootstrap: Option<WorktreeBootstrapSummary>,
    pub output: String,
    pub failure_code: Option<CommandFailureCode>,
    pub error_detail: Option<String>,
    pub started_at: i64,
    pub updated_at: i64,
}

/// Event frame pushed over `pamu://worktree-creation-progress` as creation progresses or terminates.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreationProgressEvent {
    pub record: WorktreeCreationRecord,
}

/// Classification of one active resource blocking managed worktree removal.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeRemovalBlockerKind {
    Creating,
    ActiveTurn,
    PendingInteraction,
    Removing,
}

/// Structured occupancy summary describing one category of active resource blocking worktree removal.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemovalBlocker {
    pub kind: WorktreeRemovalBlockerKind,
    pub count: usize,
    pub labels: Vec<String>,
}

/// Request payload for removing one managed worktree through the synchronous removal gate.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoveManagedWorktreeRequest {
    pub workspace_id: Uuid,
    pub worktree_path: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub delete_merged_branch: bool,
}

/// Outcome classification returned by `ManagedWorktreeService::remove` and coupled thread deletion.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum RemoveManagedWorktreeStatus {
    Removed,
    Blocked,
    RequiresForce,
    Failed,
}

/// Structured outcome returned after attempting to remove one managed worktree.
/// Refusals due to live blockers (`blocked`), dirty/locked/submodule state (`requires_force`),
/// or post-deletion cleanup errors (`failed`) carry structured counts, codes, and labels so the UI
/// can explain blockers, prompt for force confirmation, or surface honest failure feedback.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoveManagedWorktreeResult {
    pub status: RemoveManagedWorktreeStatus,
    pub worktree_path: String,
    pub branch_preserved: Option<String>,
    #[serde(default)]
    pub deleted_branch: Option<String>,
    #[serde(default)]
    pub branch_retention_reason: Option<WorktreeBranchRetentionReason>,
    pub failure_code: Option<CommandFailureCode>,
    #[serde(default)]
    pub error_message: Option<String>,
    pub blockers: Vec<WorktreeRemovalBlocker>,
    pub dirty: Option<WorktreeDirtySummary>,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub has_submodules: bool,
}

/// Outcome returned after pruning stale `prunable` worktree metadata records for a workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PruneManagedWorktreesResult {
    pub workspace_id: Uuid,
    pub pruned_count: usize,
}

/// Local merge strategy supported when merging a managed worktree branch back into a target branch.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeMergeStrategy {
    FastForward,
    MergeCommit,
    Squash,
}

/// Request payload for merging a managed worktree branch locally back into a target branch.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MergeBackManagedWorktreeRequest {
    pub workspace_id: Uuid,
    pub worktree_path: String,
    #[serde(default)]
    pub target_branch: Option<String>,
    pub strategy: WorktreeMergeStrategy,
    #[serde(default)]
    pub remove_after_merge: bool,
}

/// Outcome classification returned by `ManagedWorktreeService::merge_back`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum MergeBackWorktreeStatus {
    Merged,
    AlreadyMerged,
    MainCheckoutDirty,
    Conflicts,
    FastForwardNotPossible,
    WorktreeDirty,
    Blocked,
    InvalidTarget,
    Failed,
}

/// Structured outcome returned after attempting to merge a managed worktree branch back locally.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MergeBackManagedWorktreeResult {
    pub status: MergeBackWorktreeStatus,
    pub worktree_path: String,
    pub source_branch: Option<String>,
    pub target_branch: Option<String>,
    pub strategy: WorktreeMergeStrategy,
    pub merged_commit_oid: Option<String>,
    #[serde(default)]
    pub removed_worktree: bool,
    #[serde(default)]
    pub deleted_branch: Option<String>,
    #[serde(default)]
    pub branch_retention_reason: Option<WorktreeBranchRetentionReason>,
    #[serde(default)]
    pub conflict_files: Vec<String>,
    #[serde(default)]
    pub blockers: Vec<WorktreeRemovalBlocker>,
    pub dirty: Option<WorktreeDirtySummary>,
    pub main_dirty: Option<WorktreeDirtySummary>,
    pub failure_code: Option<CommandFailureCode>,
    #[serde(default)]
    pub error_message: Option<String>,
}

/// Request payload for cleaning up all eligible merged, unlinked, and missing worktrees in one workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BulkCleanupManagedWorktreesRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub delete_merged_branches: bool,
}

/// Reason one managed worktree candidate was skipped during bulk cleanup.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum BulkCleanupSkipReason {
    Busy,
    Dirty,
    Locked,
    HasSubmodules,
    Removing,
    Failed,
}

/// Per-worktree skip entry reported inside `BulkCleanupManagedWorktreesResult`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BulkCleanupSkippedItem {
    pub path: String,
    pub branch: Option<String>,
    pub reason: BulkCleanupSkipReason,
    #[serde(default)]
    pub error_message: Option<String>,
}

/// Aggregated outcome returned by `ManagedWorktreeService::bulk_cleanup`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BulkCleanupManagedWorktreesResult {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub removed_paths: Vec<String>,
    #[serde(default)]
    pub pruned_paths: Vec<String>,
    #[serde(default)]
    pub deleted_branches: Vec<String>,
    #[serde(default)]
    pub skipped: Vec<BulkCleanupSkippedItem>,
}

/// Outcome returned after explicitly rebuilding a missing managed worktree from a thread's preserved branch.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RebuildThreadWorktreeResult {
    pub thread: Thread,
    pub worktree: ManagedWorktreeInfo,
    pub bootstrap: WorktreeBootstrapSummary,
}

/// Exclusive managed worktree summary attached to `ThreadDeletePreview` when the target thread
/// is the sole remaining thread (active or archived) bound to that managed worktree.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExclusiveWorktreeDeletePreview {
    pub workspace_id: Uuid,
    pub worktree_path: String,
    pub branch: Option<String>,
    pub exists_on_disk: bool,
    pub dirty: Option<WorktreeDirtySummary>,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub has_submodules: bool,
    pub blockers: Vec<WorktreeRemovalBlocker>,
    pub default_remove_checked: bool,
    #[serde(default)]
    pub terminal_count: usize,
}

/// Optional flags controlling coupled managed worktree cleanup during single-thread deletion.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DeleteThreadOptions {
    #[serde(default)]
    pub remove_worktree: bool,
    #[serde(default)]
    pub force_remove_worktree: bool,
}

/// Three-mode worktree placement strategy accepted by `CreateThread` (`workspace_root`, `new_worktree`,
/// or `existing_worktree`).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ThreadWorktreeStrategy {
    WorkspaceRoot,
    NewWorktree {
        #[serde(default)]
        operation_id: Option<Uuid>,
        #[serde(default)]
        start_ref: Option<String>,
        #[serde(default)]
        branch_name: Option<String>,
    },
    ExistingWorktree {
        worktree_path: String,
    },
}

/// Summary of one in-flight managed worktree creation reported to the desktop exit and update barriers.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveWorktreeCreationSummary {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub branch_name: Option<String>,
    pub worktree_path: Option<String>,
}
