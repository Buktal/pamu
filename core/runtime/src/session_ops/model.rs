//! Cross-layer DTOs for native session operations exported into `packages/contracts/runtime.ts`:
//! multi-binding history, context compaction, thread fork, native session import, read-only subagents,
//! and cross-provider context handoff.

use std::path::PathBuf;

use pamu_provider_api::{
    CompactionTrigger, ExternalSessionLockStatus, SubagentItemKind, SubagentStatus, ToolCallStatus,
    ToolKind,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    host_contracts::CommandFailureCode,
    model::{CONTRACTS_FILE, Thread},
    worktrees::WorktreeStartHead,
};

/// Structural kind of a persisted turn row (`standard` chat, `compaction` maintenance, or `imported`).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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

/// How a `ThreadSessionBinding` row was originally attached to a thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum SessionBindingOrigin {
    #[default]
    Created,
    Imported,
    Forked,
    Switched,
}

impl SessionBindingOrigin {
    /// Returns the stable SQLite and wire tag for this binding origin.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Imported => "imported",
            Self::Forked => "forked",
            Self::Switched => "switched",
        }
    }

    /// Parses a persisted string tag into a `SessionBindingOrigin`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "created" => Some(Self::Created),
            "imported" => Some(Self::Imported),
            "forked" => Some(Self::Forked),
            "switched" => Some(Self::Switched),
            _ => None,
        }
    }
}

/// One persisted native session binding belonging to a thread (active or historical).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSessionBinding {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub instance_id: String,
    pub provider: String,
    pub continuation_identity: Option<String>,
    pub native_session: String,
    pub origin: SessionBindingOrigin,
    pub is_active: bool,
    pub last_seen_turn_ordinal: u32,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Lifecycle state of one context compaction operation or compaction divider item.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CompactThreadRequest {
    pub thread_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub custom_instructions: Option<String>,
    #[serde(default)]
    pub trigger: CompactionTrigger,
}

/// IPC response summarizing an accepted or queued context compaction request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CompactThreadResult {
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub status: CompactionStatus,
    pub queued: bool,
}

/// Summary of one in-flight or queued context compaction enrolled in the desktop exit barrier.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveCompactionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub turn_id: Option<Uuid>,
    pub status: CompactionStatus,
}

/// Execution root destination selected when forking an existing thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ForkThreadTarget {
    #[default]
    CurrentRoot,
    NewWorktree,
}

/// IPC request payload to fork a thread at its latest stable point or at a specific historical turn.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ForkThreadRequest {
    pub source_thread_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub up_to_turn_id: Option<Uuid>,
    #[serde(default)]
    pub target: ForkThreadTarget,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_start_head: Option<WorktreeStartHead>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_branch_name: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
}

/// IPC response returned after creating a forked child thread with a newly bound native session.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ForkThreadResult {
    pub thread: Thread,
    pub source_thread_id: Uuid,
    pub source_turn_id: Option<Uuid>,
    pub source_turn_ordinal: Option<u32>,
    pub created_worktree: bool,
}

/// IPC request payload scanning external native sessions belonging to one provider instance.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ListNativeSessionsRequest {
    pub instance_id: String,
    #[serde(default)]
    #[ts(optional = nullable, type = "string | null")]
    pub workspace_path: Option<PathBuf>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

/// Enriched external native session candidate annotated with local dedup ownership and live lock status.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct NativeSessionImportCandidate {
    pub native_session: String,
    pub instance_id: String,
    pub provider: String,
    pub title: Option<String>,
    pub preview: Option<String>,
    #[ts(type = "string | null")]
    pub workspace_path: Option<PathBuf>,
    #[ts(type = "number | null")]
    pub updated_at: Option<i64>,
    #[ts(type = "number | null")]
    pub created_at: Option<i64>,
    pub message_count: Option<u32>,
    pub model_id: Option<String>,
    pub existing_thread_id: Option<Uuid>,
    pub existing_thread_archived: bool,
    pub external_lock: ExternalSessionLockStatus,
}

/// Paginated IPC response returned by `list_native_sessions`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ListNativeSessionsResult {
    pub instance_id: String,
    pub sessions: Vec<NativeSessionImportCandidate>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

/// One external native session selected for batch import into Pamu.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ImportNativeSessionItem {
    pub native_session: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    #[ts(optional = nullable, type = "string | null")]
    pub workspace_path: Option<PathBuf>,
    #[serde(default)]
    pub import_as_copy: bool,
}

/// IPC request payload batch-importing one or more external native sessions for an instance.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ImportNativeSessionsRequest {
    pub instance_id: String,
    pub items: Vec<ImportNativeSessionItem>,
}

/// Per-item disposition produced during batch native session import.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ImportNativeSessionOutcomeKind {
    Imported,
    AlreadyImported,
    Skipped,
    Failed,
}

/// Detailed result for one item inside an `ImportNativeSessionsResult` batch.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ImportNativeSessionOutcome {
    pub native_session: String,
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
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ImportNativeSessionsResult {
    pub outcomes: Vec<ImportNativeSessionOutcome>,
    pub imported_count: u32,
    pub skipped_count: u32,
    pub failed_count: u32,
}

/// Persisted lightweight summary of one provider-native read-only subagent belonging to a thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSubagentSummary {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub parent_turn_id: Uuid,
    pub parent_tool_call_id: Option<String>,
    pub native_subagent_id: String,
    pub name: String,
    pub role: Option<String>,
    pub task_title: Option<String>,
    pub prompt_preview: Option<String>,
    pub status: SubagentStatus,
    pub can_cancel: bool,
    pub has_detailed_stream: bool,
    pub current_step_summary: Option<String>,
    pub details_pruned: bool,
    pub item_count: u32,
    pub items_truncated: bool,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub ended_at: Option<i64>,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// One persisted read-only trace entry inside a native subagent detail pane.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct SubagentDetailItem {
    pub item_id: String,
    #[ts(type = "number")]
    pub ordinal: i64,
    pub kind: SubagentItemKind,
    pub title: Option<String>,
    pub tool_name: Option<String>,
    pub tool_kind: Option<ToolKind>,
    pub status: Option<ToolCallStatus>,
    pub text: Option<String>,
    pub input_preview: Option<String>,
    pub output: Option<String>,
    pub output_truncated: bool,
    pub error: Option<String>,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub completed_at: Option<i64>,
}

/// Full read-only detail payload returned by `get_thread_subagent_detail`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSubagentDetail {
    pub subagent: ThreadSubagentSummary,
    pub items: Vec<SubagentDetailItem>,
}

/// Response returned by `list_thread_subagents` preserving total count even after 128-subagent FIFO pruning.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ListThreadSubagentsResult {
    pub thread_id: Uuid,
    pub total_count: u32,
    pub subagents: Vec<ThreadSubagentSummary>,
}

/// IPC request payload cancelling one active native subagent when supported by the provider.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CancelSubagentRequest {
    pub thread_id: Uuid,
    pub subagent_id: Uuid,
}

/// Strategy chosen when switching a thread to another provider instance.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ContextHandoffStrategy {
    #[default]
    FullSummary,
    DeltaSinceLastSeen,
    FreshStart,
    SameIdentityResume,
}

impl ContextHandoffStrategy {
    /// Returns the stable SQLite and wire tag for this handoff strategy.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FullSummary => "full_summary",
            Self::DeltaSinceLastSeen => "delta_since_last_seen",
            Self::FreshStart => "fresh_start",
            Self::SameIdentityResume => "same_identity_resume",
        }
    }

    /// Parses a persisted string tag into a `ContextHandoffStrategy`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "full_summary" => Some(Self::FullSummary),
            "delta_since_last_seen" => Some(Self::DeltaSinceLastSeen),
            "fresh_start" => Some(Self::FreshStart),
            "same_identity_resume" => Some(Self::SameIdentityResume),
            _ => None,
        }
    }
}

/// Transport mechanism used to deliver carried context to the target provider instance.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ContextHandoffDeliveryMode {
    NativeInject,
    InlinePrepend,
    #[default]
    None,
}

impl ContextHandoffDeliveryMode {
    /// Returns the stable SQLite and wire tag for this delivery mode.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NativeInject => "native_inject",
            Self::InlinePrepend => "inline_prepend",
            Self::None => "none",
        }
    }

    /// Parses a persisted string tag into a `ContextHandoffDeliveryMode`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "native_inject" => Some(Self::NativeInject),
            "inline_prepend" => Some(Self::InlinePrepend),
            "none" => Some(Self::None),
            _ => None,
        }
    }
}

/// Two-phase delivery tracking state preventing duplicate native history injections on retry.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ContextHandoffDeliveryStatus {
    #[default]
    Pending,
    Injected,
    Inline,
    Failed,
}

impl ContextHandoffDeliveryStatus {
    /// Returns the stable SQLite and wire tag for this delivery status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Injected => "injected",
            Self::Inline => "inline",
            Self::Failed => "failed",
        }
    }

    /// Parses a persisted string tag into a `ContextHandoffDeliveryStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "injected" => Some(Self::Injected),
            "inline" => Some(Self::Inline),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Persisted audit record of one cross-provider context handoff, including verbatim `carried_text`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadContextHandoffRecord {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub turn_id: Option<Uuid>,
    pub from_instance_id: String,
    pub from_provider: String,
    pub from_model_id: Option<String>,
    pub to_instance_id: String,
    pub to_provider: String,
    pub to_model_id: Option<String>,
    pub strategy: ContextHandoffStrategy,
    pub delivery_mode: ContextHandoffDeliveryMode,
    pub delivery_status: ContextHandoffDeliveryStatus,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: String,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number | null")]
    pub completed_at: Option<i64>,
}

/// IPC request previewing how switching a thread to `target_instance_id` will route and carry context.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderSwitchPreviewRequest {
    pub thread_id: Uuid,
    pub target_instance_id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub target_model_id: Option<String>,
    #[serde(default)]
    pub carry_context: bool,
}

/// Non-destructive preview rendered in `SwitchStrip` before the user sends a turn on the new provider.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderSwitchPreview {
    pub thread_id: Uuid,
    pub from_instance_id: String,
    pub from_provider: String,
    pub to_instance_id: String,
    pub to_provider: String,
    pub strategy: ContextHandoffStrategy,
    pub will_reuse_existing_binding: bool,
    pub active_subagent_count: u32,
    pub estimated_carried_turns: u32,
    pub estimated_omitted_turns: u32,
    pub same_continuation_identity: bool,
}

/// IPC request atomically committing a pending provider instance switch on a thread.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CommitProviderSwitchRequest {
    pub thread_id: Uuid,
    pub target_instance_id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub target_model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub target_reasoning_effort: Option<String>,
    #[serde(default)]
    pub carry_context: bool,
    #[serde(default)]
    pub force_cancel_subagents: bool,
}

/// Outcome returned after atomically committing a provider instance switch on a thread.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct CommitProviderSwitchResult {
    pub thread: Thread,
    pub binding: Option<ThreadSessionBinding>,
    pub handoff: Option<ThreadContextHandoffRecord>,
}
