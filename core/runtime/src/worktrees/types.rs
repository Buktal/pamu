//! Cross-layer contract DTOs, lifecycle status enums, removal gate blocker summaries,
//! and progress event payloads for `ManagedWorktreeService`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    extensions::WorkspaceExtensionTrustStatus,
    host_contracts::CommandFailureCode,
    model::{CONTRACTS_FILE, Thread},
};

/// Prefix written to Git's `--lock --reason` during managed worktree creation so interrupted
/// checkouts are deterministically classified as `crash_leftover` after an abnormal host exit.
pub const PAMU_CREATE_LOCK_REASON_PREFIX: &str = "pamu-create-";

/// Maximum tail bytes retained in memory for a single worktree creation progress log (32 KiB).
pub const WORKTREE_CREATION_OUTPUT_MAX_BYTES: usize = 32 * 1024;

/// Maximum completed/failed/cancelled creation records kept in memory for UI inspection.
pub const MAX_RETAINED_WORKTREE_CREATIONS: usize = 32;

/// Git status dirty-change counters probed with `-c status.showUntrackedFiles=normal`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeDirtySummary {
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub total_count: usize,
    pub is_dirty: bool,
}

/// Lifecycle health classification for one managed worktree entry.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ManagedWorktreeHealth {
    Ready,
    Creating,
    CrashLeftover,
    Orphan,
    Missing,
}

/// Compact thread reference attached to one managed worktree listing entry.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ManagedWorktreeThreadRef {
    pub thread_id: Uuid,
    pub title: Option<String>,
    pub archived: bool,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Live reconciled snapshot for one Pamu-managed Git worktree belonging to a local workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    pub threads: Vec<ManagedWorktreeThreadRef>,
    pub active_operation_id: Option<Uuid>,
}

/// Reconciled managed worktree listing for one workspace derived directly from local Git metadata.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ManagedWorktreeListResult {
    pub workspace_id: Uuid,
    pub is_git_repo: bool,
    pub worktrees: Vec<ManagedWorktreeInfo>,
}

/// Current HEAD commit and optional local branch reported as the default start reference.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeStartHead {
    pub oid: String,
    pub short_oid: String,
    pub branch: Option<String>,
}

/// Local branches, remote-tracking branches, and HEAD available as start refs without running `git fetch`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeStartRefsResult {
    pub workspace_id: Uuid,
    pub is_git_repo: bool,
    pub head: Option<WorktreeStartHead>,
    pub local_branches: Vec<String>,
    pub remote_branches: Vec<String>,
}

/// Request payload for creating one new managed worktree inside a registered local Git workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreateManagedWorktreeRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub operation_id: Option<Uuid>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub start_ref: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub branch_name: Option<String>,
}

/// Discovered `.pamu/worktree-setup.json` hook paired with its SHA-256 digest and trust status.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeSetupHookInfo {
    pub item_key: String,
    pub command: String,
    pub declaration_digest: String,
    pub trust_status: WorkspaceExtensionTrustStatus,
}

/// Outcome returned after a managed worktree has been created, configured, and unlocked.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CreateManagedWorktreeResult {
    pub operation_id: Uuid,
    pub worktree: ManagedWorktreeInfo,
    #[serde(default)]
    pub copied_include_files: Vec<String>,
    #[serde(default)]
    pub setup_hook: Option<WorktreeSetupHookInfo>,
}

/// Lifecycle phase of one in-memory managed worktree creation operation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorktreeCreationPhase {
    Creating,
    Completed,
    Failed,
    Cancelled,
}

/// Live in-memory record describing an active or recently settled managed worktree creation.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeCreationRecord {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub phase: WorktreeCreationPhase,
    pub start_ref: Option<String>,
    pub branch_name: Option<String>,
    pub worktree_path: Option<String>,
    pub execution_path: Option<String>,
    #[serde(default)]
    pub copied_include_files: Vec<String>,
    #[serde(default)]
    pub setup_hook: Option<WorktreeSetupHookInfo>,
    pub output: String,
    pub failure_code: Option<CommandFailureCode>,
    pub error_detail: Option<String>,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Event frame pushed over `pamu://worktree-creation-progress` as creation progresses or terminates.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeCreationProgressEvent {
    pub record: WorktreeCreationRecord,
}

/// Classification of one active resource blocking managed worktree removal.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorktreeRemovalBlockerKind {
    Creating,
    ActiveTurn,
    QueuedTurn,
    PendingInteraction,
    ActiveTerminal,
    Removing,
}

/// Structured occupancy summary describing one category of active resource blocking worktree removal.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorktreeRemovalBlocker {
    pub kind: WorktreeRemovalBlockerKind,
    pub count: usize,
    pub labels: Vec<String>,
}

/// Request payload for removing one managed worktree through the synchronous removal gate.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RemoveManagedWorktreeRequest {
    pub workspace_id: Uuid,
    pub worktree_path: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub delete_merged_branch: bool,
}

/// Outcome classification returned by `ManagedWorktreeService::remove` and coupled thread deletion.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RemoveManagedWorktreeResult {
    pub status: RemoveManagedWorktreeStatus,
    pub worktree_path: String,
    pub branch_preserved: Option<String>,
    #[serde(default)]
    pub deleted_branch: Option<String>,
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PruneManagedWorktreesResult {
    pub workspace_id: Uuid,
    pub pruned_count: usize,
}

/// Outcome returned after explicitly rebuilding a missing managed worktree from a thread's preserved branch.
#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RebuildThreadWorktreeResult {
    pub thread: Thread,
    pub worktree: ManagedWorktreeInfo,
}

/// Exclusive managed worktree summary attached to `ThreadDeletePreview` when the target thread
/// is the sole remaining thread (active or archived) bound to that managed worktree.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
}

/// Optional flags controlling coupled managed worktree cleanup during single-thread deletion.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DeleteThreadOptions {
    #[serde(default)]
    pub remove_worktree: bool,
    #[serde(default)]
    pub force_remove_worktree: bool,
}

/// Three-mode worktree placement strategy accepted by `CreateThread` (`workspace_root`, `new_worktree`,
/// or `existing_worktree`).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadWorktreeStrategy {
    WorkspaceRoot,
    NewWorktree {
        #[serde(default)]
        #[ts(optional = nullable)]
        operation_id: Option<Uuid>,
        #[serde(default)]
        #[ts(optional = nullable)]
        start_ref: Option<String>,
        #[serde(default)]
        #[ts(optional = nullable)]
        branch_name: Option<String>,
    },
    ExistingWorktree {
        worktree_path: String,
    },
}

/// Summary of one in-flight managed worktree creation reported to the desktop exit and update barriers.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveWorktreeCreationSummary {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub branch_name: Option<String>,
    pub worktree_path: Option<String>,
}
