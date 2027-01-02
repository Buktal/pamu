//! Cross-layer DTOs for native session operations exported into `packages/contracts/bindings.ts`:
//! context compaction, thread fork, native session import, and cross-provider context handoff.

use std::path::PathBuf;

use pamu_provider_api::{CompactionTrigger, ExternalSessionLockStatus};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    attachments::StagedAttachment,
    checkpoints::{CheckpointRestoreScope, RestoreCheckpointResult},
    host_contracts::CommandFailureCode,
    model::Thread,
    worktrees::{WorktreeBootstrapSummary, WorktreeStartHead},
};

/// Structural kind of a persisted turn row (`standard` chat, `compaction` maintenance, or `imported`).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum TurnKind {
    #[default]
    Standard,
    Compaction,
    Imported,
}

impl TurnKind {
    /// Returns the stable SQLite and wire tag for this turn kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Compaction => "compaction",
            Self::Imported => "imported",
        }
    }

    /// Parses a persisted string tag into a `TurnKind`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "standard" => Some(Self::Standard),
            "compaction" => Some(Self::Compaction),
            "imported" => Some(Self::Imported),
            _ => None,
        }
    }
}

/// Lifecycle state of one context compaction operation or compaction divider item.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CompactionStatus {
    #[default]
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl CompactionStatus {
    /// Returns the stable SQLite and wire tag for this compaction status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parses a persisted string tag into a `CompactionStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "queued" => Some(Self::Queued),
            "running" => Some(Self::Running),
            "completed" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

/// IPC request payload triggering context compaction on an existing thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CompactThreadRequest {
    pub thread_id: Uuid,
    #[serde(default)]
    pub custom_instructions: Option<String>,
    #[serde(default)]
    pub trigger: CompactionTrigger,
}

/// IPC response summarizing an accepted or queued context compaction request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CompactThreadResult {
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub status: CompactionStatus,
    pub queued: bool,
}

/// Summary of one in-flight or queued context compaction enrolled in the desktop exit barrier.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCompactionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub turn_id: Option<Uuid>,
    pub status: CompactionStatus,
}

/// Execution root destination selected when forking an existing thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ForkThreadTarget {
    #[default]
    CurrentRoot,
    NewWorktree,
}

/// IPC request payload to fork a thread at its latest stable point or at a specific historical turn.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ForkThreadRequest {
    pub source_thread_id: Uuid,
    #[serde(default)]
    pub up_to_turn_id: Option<Uuid>,
    #[serde(default)]
    pub target: ForkThreadTarget,
    #[serde(default)]
    pub carry_uncommitted_changes: bool,
    #[serde(default)]
    pub worktree_start_head: Option<WorktreeStartHead>,
    #[serde(default)]
    pub worktree_branch_name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

/// IPC response returned after creating a forked child thread with a newly bound native session.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ForkThreadResult {
    pub thread: Thread,
    pub source_thread_id: Uuid,
    pub source_turn_id: Option<Uuid>,
    pub source_turn_ordinal: Option<u32>,
    pub created_worktree: bool,
    #[serde(default)]
    pub worktree_bootstrap: Option<WorktreeBootstrapSummary>,
}

/// Recovery mode executed by `agent_rewind_thread`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum RewindThreadMode {
    #[default]
    ConversationAndFiles,
    ConversationOnly,
}

/// Optional cumulative or turn-scoped checkpoint restore parameters paired with a conversation rewind.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RewindCheckpointOptions {
    pub checkpoint_turn_id: Uuid,
    #[serde(default)]
    pub scope: CheckpointRestoreScope,
    pub selected_paths: Vec<String>,
    #[serde(default)]
    pub allow_overwrite_conflicts: bool,
}

/// IPC request payload to rewind conversation history (and optionally workspace files)
/// non-destructively into a new child thread starting before `target_turn_id`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RewindThreadRequest {
    pub source_thread_id: Uuid,
    pub target_turn_id: Uuid,
    #[serde(default)]
    pub mode: RewindThreadMode,
    #[serde(default)]
    pub target: ForkThreadTarget,
    #[serde(default)]
    pub checkpoint: Option<RewindCheckpointOptions>,
    #[serde(default)]
    pub worktree_start_head: Option<WorktreeStartHead>,
    #[serde(default)]
    pub worktree_branch_name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

/// IPC response returned after a non-destructive rewind creates a child thread and optionally restores files.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RewindThreadResult {
    pub thread: Thread,
    pub source_thread_id: Uuid,
    pub target_turn_id: Uuid,
    pub source_turn_id: Option<Uuid>,
    pub source_turn_ordinal: Option<u32>,
    pub created_worktree: bool,
    #[serde(default)]
    pub worktree_bootstrap: Option<WorktreeBootstrapSummary>,
    #[serde(default)]
    pub restore_result: Option<RestoreCheckpointResult>,
    #[serde(default)]
    pub staged_attachments: Vec<StagedAttachment>,
    pub skipped_attachment_count: u32,
}

/// IPC request payload scanning external native sessions belonging to one provider instance.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ListNativeSessionsRequest {
    pub instance_id: String,
    #[serde(default)]
    pub workspace_path: Option<PathBuf>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// Enriched external native session candidate annotated with local dedup ownership and live lock status.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionImportCandidate {
    pub native_session_id: String,
    pub instance_id: String,
    pub provider: String,
    pub title: Option<String>,
    pub preview: Option<String>,
    pub workspace_path: Option<PathBuf>,
    pub updated_at: Option<i64>,
    pub created_at: Option<i64>,
    pub message_count: Option<u32>,
    pub model_id: Option<String>,
    pub existing_thread_id: Option<Uuid>,
    pub existing_thread_archived: bool,
    pub external_lock: ExternalSessionLockStatus,
}

/// Paginated IPC response returned by `list_native_sessions`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ListNativeSessionsResult {
    pub instance_id: String,
    pub sessions: Vec<NativeSessionImportCandidate>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

/// One external native session selected for batch import into Pamu.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeSessionItem {
    pub native_session_id: String,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    pub workspace_path: Option<PathBuf>,
    #[serde(default)]
    pub import_as_copy: bool,
}

/// IPC request payload batch-importing one or more external native sessions for an instance.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeSessionsRequest {
    pub instance_id: String,
    pub items: Vec<ImportNativeSessionItem>,
}

/// Per-item disposition produced during batch native session import.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ImportNativeSessionOutcomeKind {
    Imported,
    AlreadyImported,
    Skipped,
    Failed,
}

/// Detailed result for one item inside an `ImportNativeSessionsResult` batch.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeSessionOutcome {
    pub native_session_id: String,
    pub kind: ImportNativeSessionOutcomeKind,
    pub thread: Option<Thread>,
    pub existing_thread_id: Option<Uuid>,
    pub imported_turn_count: u32,
    pub history_truncated: bool,
    pub permission_clamped: bool,
    pub failure_code: Option<CommandFailureCode>,
    pub message: Option<String>,
}

/// Aggregated three-state summary returned by `import_native_sessions`.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportNativeSessionsResult {
    pub outcomes: Vec<ImportNativeSessionOutcome>,
    pub imported_count: u32,
    pub skipped_count: u32,
    pub failed_count: u32,
}

/// Strategy chosen when switching a thread to another provider instance.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ContextHandoffStrategy {
    #[default]
    FullSummary,
    DeltaResume,
    FreshStart,
    SameIdentityResume,
}

impl ContextHandoffStrategy {
    /// Returns the stable SQLite and wire tag for this handoff strategy.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FullSummary => "full_summary",
            Self::DeltaResume => "delta_resume",
            Self::FreshStart => "fresh_start",
            Self::SameIdentityResume => "same_identity_resume",
        }
    }

    /// Parses a persisted string tag into a `ContextHandoffStrategy`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "full_summary" => Some(Self::FullSummary),
            "delta_resume" => Some(Self::DeltaResume),
            "fresh_start" => Some(Self::FreshStart),
            "same_identity_resume" => Some(Self::SameIdentityResume),
            _ => None,
        }
    }
}

/// Lifecycle status of a cross-provider context handoff snapshot.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ContextHandoffStatus {
    #[default]
    Pending,
    Delivered,
    Failed,
}

impl ContextHandoffStatus {
    /// Returns the stable SQLite and wire tag for this handoff status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Delivered => "delivered",
            Self::Failed => "failed",
        }
    }

    /// Parses a persisted string tag into a `ContextHandoffStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "delivered" => Some(Self::Delivered),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Persisted audit record of one cross-provider context handoff, including verbatim `carried_text`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadContextHandoffRecord {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub from_instance_id: String,
    pub from_provider_id: String,
    pub from_model_id: Option<String>,
    pub to_instance_id: String,
    pub to_provider_id: String,
    pub to_model_id: Option<String>,
    pub strategy: ContextHandoffStrategy,
    pub status: ContextHandoffStatus,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: String,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

/// IPC request previewing how switching a thread to `target_instance_id` will route and carry context.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSwitchPreviewRequest {
    pub thread_id: Uuid,
    pub target_instance_id: String,
    #[serde(default)]
    pub target_model_id: Option<String>,
    #[serde(default)]
    pub carry_context: bool,
}

/// Non-destructive preview rendered in `SwitchStrip` before the user sends a turn on the new provider.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSwitchPreview {
    pub thread_id: Uuid,
    pub from_instance_id: String,
    pub from_provider_id: String,
    pub to_instance_id: String,
    pub to_provider_id: String,
    pub strategy: ContextHandoffStrategy,
    pub estimated_carried_turns: u32,
    pub estimated_omitted_turns: u32,
    pub same_continuation_identity: bool,
}

/// IPC request atomically committing a pending provider instance switch on a thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitProviderSwitchRequest {
    pub thread_id: Uuid,
    pub target_instance_id: String,
    #[serde(default)]
    pub target_model_id: Option<String>,
    #[serde(default)]
    pub target_reasoning_effort: Option<String>,
    #[serde(default)]
    pub carry_context: bool,
}

/// Outcome returned after atomically committing a provider instance switch on a thread.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitProviderSwitchResult {
    pub thread: Thread,
    pub handoff: Option<ThreadContextHandoffRecord>,
}
