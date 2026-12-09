//! Workspace checkpoint domain DTOs, lifecycle status enums, explicit capacity bounds,
//! and hidden Git ref naming helpers shared across runtime storage, capture, diff, and IPC contracts.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::model::CONTRACTS_FILE;

/// Maximum wall-clock timeout budget (5 seconds) for capturing a pre-turn baseline checkpoint.
pub const CHECKPOINT_BASELINE_TIMEOUT_MS: u64 = 5_000;

/// Maximum wall-clock timeout budget (30 seconds) for a single checkpoint Git capture or restore subprocess.
pub const CHECKPOINT_GIT_OP_TIMEOUT_MS: u64 = 30_000;

/// Maximum number of retained turn checkpoints per thread before FIFO pruning deletes the oldest refs.
pub const MAX_CHECKPOINTS_PER_THREAD: usize = 64;

/// Maximum number of reusable scratch capture indexes retained per Git repository.
pub const MAX_CAPTURE_INDEXES_PER_REPO: usize = 16;

/// Idle expiration window (14 days) after which unused scratch capture indexes are swept.
pub const CAPTURE_INDEX_IDLE_TTL_MS: u64 = 14 * 24 * 60 * 60 * 1_000;

/// Maximum number of per-file summary entries stored inside a single `TurnCheckpointSummary`.
pub const MAX_CHECKPOINT_FILES_SUMMARY: usize = 500;

/// Hard output byte ceiling (8 MiB) for a single checkpoint diff query before appending truncation marker.
pub const CHECKPOINT_DIFF_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Marker appended to checkpoint diffs that exceed `CHECKPOINT_DIFF_MAX_BYTES`.
pub const CHECKPOINT_DIFF_TRUNCATED_MARKER: &str = "\n\n[truncated]";

/// Root Git reference namespace storing all Pamu workspace checkpoint commits.
pub const CHECKPOINT_REFS_PREFIX: &str = "refs/pamu/checkpoints";

/// Fixed Git author and committer name recorded on every hidden checkpoint commit.
pub const CHECKPOINT_AUTHOR_NAME: &str = "Pamu Checkpoint";

/// Fixed Git author and committer email recorded on every hidden checkpoint commit.
pub const CHECKPOINT_AUTHOR_EMAIL: &str = "checkpoint@pamu.local";

/// Maximum number of `HEAD` reflog entries inspected when attributing changes across `HEAD` movements.
pub const CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT: usize = 512;

/// Maximum number of untracked directory candidates inspected when recovering from uncommitted nested repos.
pub const CHECKPOINT_NESTED_REPO_MAX_CANDIDATES: usize = 64;

/// Wall-clock budget (5 seconds) for scanning and excluding uncommitted nested Git repositories during capture.
pub const CHECKPOINT_NESTED_REPO_BUDGET_MS: u64 = 5_000;

/// Builds the hidden Git reference name for a turn's pre-execution baseline snapshot.
pub fn before_ref_name(thread_id: Uuid, turn_id: Uuid) -> String {
    format!("{CHECKPOINT_REFS_PREFIX}/{thread_id}/{turn_id}/before")
}

/// Builds the hidden Git reference name for a turn's post-execution terminal snapshot.
pub fn after_ref_name(thread_id: Uuid, turn_id: Uuid) -> String {
    format!("{CHECKPOINT_REFS_PREFIX}/{thread_id}/{turn_id}/after")
}

/// Builds the hidden Git reference name for a restore transaction's `pre-restore` rollback snapshot.
pub fn pre_restore_ref_name(thread_id: Uuid, tx_id: Uuid) -> String {
    format!("{CHECKPOINT_REFS_PREFIX}/{thread_id}/pre-restore/{tx_id}")
}

/// Builds the hidden Git reference prefix covering all checkpoints owned by `thread_id`.
pub fn thread_ref_prefix(thread_id: Uuid) -> String {
    format!("{CHECKPOINT_REFS_PREFIX}/{thread_id}/")
}

/// Lifecycle state of one turn's workspace checkpoint persisted in `turn_checkpoints`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointStatus {
    Capturing,
    Ready,
    Empty,
    NonGit,
    SkippedTimeout,
    Error,
    Restored,
    PartiallyRestored,
    Pruned,
}

impl CheckpointStatus {
    /// Returns the canonical lowercase persistence tag for this checkpoint status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Capturing => "capturing",
            Self::Ready => "ready",
            Self::Empty => "empty",
            Self::NonGit => "non_git",
            Self::SkippedTimeout => "skipped_timeout",
            Self::Error => "error",
            Self::Restored => "restored",
            Self::PartiallyRestored => "partially_restored",
            Self::Pruned => "pruned",
        }
    }

    /// Parses a persisted checkpoint status tag back into `CheckpointStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "capturing" => Some(Self::Capturing),
            "ready" => Some(Self::Ready),
            "empty" => Some(Self::Empty),
            "non_git" => Some(Self::NonGit),
            "skipped_timeout" => Some(Self::SkippedTimeout),
            "error" => Some(Self::Error),
            "restored" => Some(Self::Restored),
            "partially_restored" => Some(Self::PartiallyRestored),
            "pruned" => Some(Self::Pruned),
            _ => None,
        }
    }
}

/// Lifecycle state of one transactional checkpoint restore persisted in `checkpoint_restore_txs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointRestoreTxStatus {
    Applying,
    Completed,
    RolledBack,
    Interrupted,
    Failed,
    Dismissed,
}

impl CheckpointRestoreTxStatus {
    /// Returns the canonical lowercase persistence tag for this restore transaction status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Applying => "applying",
            Self::Completed => "completed",
            Self::RolledBack => "rolled_back",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
            Self::Dismissed => "dismissed",
        }
    }

    /// Parses a persisted restore transaction status tag back into `CheckpointRestoreTxStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "applying" => Some(Self::Applying),
            "completed" => Some(Self::Completed),
            "rolled_back" => Some(Self::RolledBack),
            "interrupted" => Some(Self::Interrupted),
            "failed" => Some(Self::Failed),
            "dismissed" => Some(Self::Dismissed),
            _ => None,
        }
    }
}

/// File change classification attributed to a turn between its `before` and `after` snapshots.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointFileChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
}

/// Per-file summary metadata stored inside `turn_checkpoints.files_json` and projected to the UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CheckpointFileSummary {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
    pub kind: CheckpointFileChangeKind,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    #[serde(default)]
    pub before_blob: Option<String>,
    #[serde(default)]
    pub after_blob: Option<String>,
}

/// UI-facing turn checkpoint summary embedded inside `Turn` and broadcast via `ThreadChange::TurnCheckpointUpdated`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnCheckpointSummary {
    pub turn_id: Uuid,
    pub status: CheckpointStatus,
    pub execution_root: String,
    pub files: Vec<CheckpointFileSummary>,
    pub total_files: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub files_truncated: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    #[ts(type = "number | null")]
    pub restored_at: Option<i64>,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Scope of paths considered when previewing or executing a checkpoint restore.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointRestoreScope {
    #[default]
    Turn,
    Cumulative,
}

impl CheckpointRestoreScope {
    /// Returns the canonical lowercase persistence tag for this restore scope.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Turn => "turn",
            Self::Cumulative => "cumulative",
        }
    }

    /// Parses a persisted restore scope tag back into `CheckpointRestoreScope`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "turn" => Some(Self::Turn),
            "cumulative" => Some(Self::Cumulative),
            _ => None,
        }
    }
}

/// Per-file safety classification computed during `preview_checkpoint_restore` and re-verified before write.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointRestoreFileClassification {
    Safe,
    ExternalModified,
    UnsavedInEditor,
    Unavailable,
}

/// Structured reason explaining why a previewed checkpoint file has a conflict or is unavailable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointRestoreFileReason {
    ModifiedOnDisk,
    DeletedOnDisk,
    RecreatedOnDisk,
    UnsavedInEditor,
    InvalidPath,
    CheckpointRefMissing,
    SubmoduleUnsupported,
    UnreadableDiskEntry,
    TypeIncompatible,
}

/// Structured reason explaining why a checkpoint restore preview cannot be applied right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointRestoreBlockedReason {
    TurnActive,
    TurnQueued,
    PendingInteraction,
    WriteLeaseBusy,
    RestoreInProgress,
    WorktreeUnavailable,
    CheckpointUnavailable,
    InterruptedRestorePending,
}

/// Diff comparison mode supported by `agent_get_checkpoint_diff`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum CheckpointDiffMode {
    Turn,
    RestorePreview,
}

/// Request payload for `agent_get_checkpoint_diff`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CheckpointDiffRequest {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub mode: CheckpointDiffMode,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scope: Option<CheckpointRestoreScope>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub path: Option<String>,
}

/// Bounded unified diff response returned by `agent_get_checkpoint_diff`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CheckpointDiffResult {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub mode: CheckpointDiffMode,
    pub path: Option<String>,
    pub diff: String,
    pub truncated: bool,
    #[ts(type = "number")]
    pub total_bytes: u64,
}

/// Per-file restore preview row carrying classification, default selection, and optional unavailability reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CheckpointRestorePreviewFile {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: CheckpointFileChangeKind,
    pub classification: CheckpointRestoreFileClassification,
    pub default_selected: bool,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
    pub reason: Option<CheckpointRestoreFileReason>,
    pub source_turn_id: Uuid,
}

/// Request payload for `agent_preview_checkpoint_restore`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PreviewCheckpointRestoreRequest {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    #[serde(default)]
    pub scope: CheckpointRestoreScope,
    #[serde(default)]
    pub unsaved_paths: Vec<String>,
}

/// Pre-flight classification preview returned by `agent_preview_checkpoint_restore`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CheckpointRestorePreview {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub scope: CheckpointRestoreScope,
    pub execution_root: String,
    pub included_turn_ids: Vec<Uuid>,
    pub files: Vec<CheckpointRestorePreviewFile>,
    pub safe_count: u32,
    pub external_modified_count: u32,
    pub unsaved_in_editor_count: u32,
    pub unavailable_count: u32,
    pub can_apply: bool,
    pub blocked_reason: Option<CheckpointRestoreBlockedReason>,
}

/// Request payload for `agent_restore_checkpoint`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RestoreCheckpointRequest {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    #[serde(default)]
    pub scope: CheckpointRestoreScope,
    pub selected_paths: Vec<String>,
    #[serde(default)]
    pub allow_overwrite_conflicts: bool,
    #[serde(default)]
    pub unsaved_paths: Vec<String>,
}

/// Outcome returned after a transactional checkpoint restore commits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RestoreCheckpointResult {
    pub tx_id: Uuid,
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub scope: CheckpointRestoreScope,
    pub status: CheckpointStatus,
    pub restored_paths: Vec<String>,
    pub skipped_paths: Vec<String>,
    #[ts(type = "number")]
    pub restored_at: i64,
}

/// Reconciled interrupted restore transaction surfaced on `ThreadSnapshot` for explicit user resolution.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct InterruptedCheckpointRestore {
    pub tx_id: Uuid,
    pub thread_id: Uuid,
    pub target_turn_id: Uuid,
    pub scope: CheckpointRestoreScope,
    pub execution_root: String,
    pub selected_paths: Vec<String>,
    pub pre_restore_ref_available: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub finished_at: Option<i64>,
}

/// Outcome returned after rolling back an interrupted checkpoint restore to its `pre-restore` snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RollbackInterruptedRestoreResult {
    pub tx_id: Uuid,
    pub thread_id: Uuid,
    pub restored_paths: Vec<String>,
    #[ts(type = "number")]
    pub finished_at: i64,
}

/// Summary of one in-flight checkpoint restore operation reported to the desktop exit and update barriers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveCheckpointRestoreSummary {
    pub tx_id: Uuid,
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub target_turn_id: Uuid,
    pub execution_root: String,
    pub selected_file_count: u32,
}
