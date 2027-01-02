//! Core runtime domain DTOs, thread snapshots, streaming delta envelopes, workspace metadata,
//! and TypeScript contract exports shared with `@pamu/contracts`.

mod archive;
mod exit;
mod followup;
mod steer;
mod subagent;
mod trace;

pub use archive::{
    ArchivedThreadSort, ArchivedThreadsPage, ArchivedThreadsQuery, ArchivedWorkspaceCount,
    BatchArchiveThreadsResult, BatchDeleteThreadsResult, BatchThreadDeletePreview,
    DEFAULT_ARCHIVED_THREADS_PAGE_SIZE, MAX_ARCHIVED_BATCH_IDS, MAX_ARCHIVED_THREADS_PAGE_SIZE,
};
pub use exit::{
    ActiveTurnSummary, ExitBlockerSource, PendingInteractionKind, PendingInteractionSummary,
    ReconciledTurn, RuntimeExitSummary,
};
pub use followup::{
    EnqueueThreadFollowupInput, FollowupQueuePauseReason, FollowupReorderDirection,
    MAX_EDITING_FOLLOWUP_THREADS, MAX_QUEUED_FOLLOWUPS_PER_THREAD, QueuedFollowupItem,
    ThreadFollowupQueueState, UpdateThreadFollowupInput,
};
pub use steer::{
    MAX_STEERS_PER_TURN, RegenerateTurnInput, SteerStatus, SteerTurnInput, SteerTurnResult,
};
pub use subagent::{
    MAX_CAPSULE_SUBAGENT_ENTRIES, MAX_OPEN_SUBAGENT_TABS, MAX_SUBAGENT_TRACE_ITEM_BYTES,
    MAX_SUBAGENT_TRACE_ITEMS, MAX_SUBAGENT_TRACE_TOTAL_BYTES, SubagentTraceEntry,
};
pub use trace::{
    MAX_THREAD_TRACE_TURNS, MAX_THREAD_TRACE_WATERFALL_SEGMENTS, ThreadTraceSnapshot,
    TurnTraceUsage,
};

use std::path::PathBuf;

use pamu_provider_api::{
    CompactionTrigger, ContextUsage, ExecutionPlan, FailureDetail, InteractionRequest,
    PermissionMode, PlanStep, ProviderAccentColor, ProviderCapabilities, ProviderLaunchSpec,
    ProviderNotice, SkillReference, SubagentStatus, ToolCallStatus, ToolKind, TurnAttachmentMeta,
    TurnStatus, WorkspaceReference,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::checkpoints::TurnCheckpointSummary;
use crate::session_ops::{CompactionStatus, ContextHandoffStrategy, TurnKind};
use crate::worktrees::{
    ExclusiveWorktreeDeletePreview, RemoveManagedWorktreeResult, ThreadWorktreeStrategy,
};

/// Maximum number of closable side-chat tabs retained simultaneously per parent thread.
pub const MAX_OPEN_SIDE_CHAT_TABS: usize = 8;

/// Maximum UTF-16 character length allowed for a single quoted text excerpt.
pub const MAX_SELECTION_QUOTE_CHARS: usize = 8_000;

/// Maximum aggregate UTF-16 character length across all selection quotes attached to one turn.
pub const MAX_SELECTION_QUOTES_TOTAL_CHARS: usize = 16_000;

/// Maximum number of quoted excerpts attached simultaneously to one composer turn.
pub const MAX_SELECTION_QUOTES_PER_TURN: usize = 8;

/// Maximum number of vector annotations held on a single image lightbox session.
pub const MAX_IMAGE_ANNOTATIONS: usize = 200;

/// Maximum number of undo history snapshots retained during image annotation editing.
pub const MAX_IMAGE_ANNOTATION_HISTORY: usize = 64;

/// Maximum natural pixel count (`width * height`) allowed when exporting annotated PNGs.
pub const MAX_IMAGE_ANNOTATION_EXPORT_PIXELS: usize = 32_000_000;

/// Maximum character length allowed for a single text annotation placed on an image.
pub const MAX_IMAGE_ANNOTATION_TEXT_CHARS: usize = 200;

/// Maximum sampled points retained for a single freehand pen stroke on an image annotation.
pub const MAX_IMAGE_ANNOTATION_PEN_POINTS: usize = 2_048;

/// Maximum character length allowed for an optional instruction note attached to a PPTX reference.
pub const MAX_PPTX_ELEMENT_COMMENT_CHARS: usize = 1_000;

/// Persisted per-thread draft snapshot stored in SQLite (`thread_drafts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDraftRecord {
    pub thread_id: Uuid,
    pub prompt: String,
    pub rich_prompt_json: Option<String>,
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    pub is_truncated: bool,
    pub updated_at: i64,
}

/// Request payload upserting a per-thread draft into SQLite (`thread_drafts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpsertThreadDraftInput {
    pub thread_id: Uuid,
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
}

/// Payload sent over `agent_create_thread` to open a new thread in a workspace with optional overrides.
/// Exported to TypeScript as `CreateThreadInput` to match existing renderer callers.
#[derive(Clone, Debug, Deserialize, specta::Type)]
#[serde(rename = "CreateThreadInput", rename_all = "camelCase")]
pub struct CreateThread {
    pub workspace: PathBuf,
    #[serde(default)]
    pub worktree_path: Option<PathBuf>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub worktree_strategy: Option<ThreadWorktreeStrategy>,
    pub provider: ProviderLaunchSpec,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub side_chat_parent_thread_id: Option<Uuid>,
}

/// Partial execution settings patch for one thread (`apply_on_next_turn`).
/// Uses double-option fields so JSON distinguishes omitted keys from explicit `null` resets.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadExecutionSettingsPatch {
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, with = "pamu_provider_api::util::double_option")]
    #[specta(optional, type = Option<String>)]
    pub model_id: Option<Option<String>>,
    #[serde(default, with = "pamu_provider_api::util::double_option")]
    #[specta(optional, type = Option<String>)]
    pub reasoning_effort: Option<Option<String>>,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: Uuid,
    pub path: PathBuf,
    pub name: String,
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
    pub last_opened_at: i64,
    #[serde(default)]
    pub default_instance_id: Option<String>,
    #[serde(default)]
    pub default_model_id: Option<String>,
    #[serde(default)]
    pub default_permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub auto_run_worktree_setup: bool,
}

/// Impact summary displayed before removing a registered workspace from Pamu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRemovePreview {
    pub workspace_id: Uuid,
    pub active_thread_count: u64,
    pub archived_thread_count: u64,
    pub scheduled_task_count: u64,
}

/// Maximum character length allowed for an optional MCP caller label stored on a thread.
pub const MAX_MCP_CALLER_LABEL_CHARS: usize = 128;

/// Maximum Unicode scalar character count allowed for a single custom thread tag.
pub const MAX_THREAD_TAG_CHARS: usize = 32;

/// Maximum distinct custom tags persisted on a single thread.
pub const MAX_TAGS_PER_THREAD: usize = 16;

/// Request payload adding and/or removing custom tags across one or more threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateThreadsTagsInput {
    pub thread_ids: Vec<Uuid>,
    #[serde(default)]
    pub add_tags: Vec<String>,
    #[serde(default)]
    pub remove_tags: Vec<String>,
}

/// Provenance indicating how a persisted thread was created.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ThreadOrigin {
    #[default]
    Desktop,
    ScheduledTask,
    McpExternal,
    McpInternal,
}

impl ThreadOrigin {
    /// Returns the canonical SQLite wire representation for this thread origin.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::ScheduledTask => "scheduled_task",
            Self::McpExternal => "mcp_external",
            Self::McpInternal => "mcp_internal",
        }
    }

    /// Parses a persisted SQLite `threads.origin` string into its strongly typed enum variant.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "desktop" => Some(Self::Desktop),
            "scheduled_task" => Some(Self::ScheduledTask),
            "mcp_external" => Some(Self::McpExternal),
            "mcp_internal" => Some(Self::McpInternal),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub workspace: PathBuf,
    #[serde(default)]
    pub worktree_path: Option<PathBuf>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    pub execution_root_available: bool,
    pub provider: ProviderLaunchSpec,
    pub instance_id: String,
    pub instance_display_name: Option<String>,
    pub instance_accent_color: Option<ProviderAccentColor>,
    #[serde(default)]
    pub instance_deleted: bool,
    pub title: Option<String>,
    pub is_title_locked: bool,
    pub native_session_id: Option<String>,
    #[serde(default)]
    pub forked_from_thread_id: Option<Uuid>,
    #[serde(default)]
    pub forked_from_turn_id: Option<Uuid>,
    #[serde(default)]
    pub forked_from_turn_ordinal: Option<u32>,
    #[serde(default)]
    #[specta(optional)]
    pub side_chat_parent_thread_id: Option<Uuid>,
    #[serde(default)]
    #[specta(optional)]
    pub origin: ThreadOrigin,
    #[serde(default)]
    #[specta(optional)]
    pub mcp_caller_label: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub mcp_parent_thread_id: Option<Uuid>,
    #[serde(default)]
    pub import_source_provider_id: Option<String>,
    #[serde(default)]
    pub is_import_history_truncated: bool,
    #[serde(default)]
    pub imported_at: Option<i64>,
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
    #[serde(default)]
    pub is_context_usage_pending: bool,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub pinned_at: Option<i64>,
    pub archived_at: Option<i64>,
    #[serde(default)]
    #[specta(optional)]
    pub tags: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Thread {
    /// Returns the physical execution root directory where this thread runs (either its bound
    /// worktree execution path or its workspace main directory).
    pub fn execution_root(&self) -> &std::path::Path {
        if let Some(worktree) = self.worktree_path.as_deref() {
            // Preserve monorepo subdirectory execution path stored in `self.workspace` when it already
            // sits inside `worktree`, otherwise fall back directly to `worktree`.
            if self.workspace.starts_with(worktree) {
                return &self.workspace;
            }
            return worktree;
        }
        &self.workspace
    }
}

/// Impact summary displayed before permanently deleting a local thread.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDeletePreview {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub local_turn_count: u64,
    pub has_active_turn: bool,
    pub pending_interaction_count: usize,
    pub has_native_session: bool,
    pub is_archived: bool,
    #[serde(default)]
    pub exclusive_worktree: Option<ExclusiveWorktreeDeletePreview>,
}

/// Outcome reported after permanently deleting a local thread and running incremental vacuum.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DeleteThreadResult {
    pub thread_id: Uuid,
    pub stopped_active_turn: bool,
    pub closed_pending_interactions: usize,
    pub reclaimed_pages: u64,
    #[serde(default)]
    pub worktree_removal: Option<RemoveManagedWorktreeResult>,
}

/// One styled text span produced by Rust's single-pass `vte` ANSI parser for tool/command output.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AnsiSpan {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub dim: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strikethrough: bool,
}

/// Ordered execution item within a turn.
/// For completed tool and reasoning items inside `ThreadSnapshot`, large text fields are capped
/// to compact previews (`<= 4 KiB`) and `has_more_detail` signals on-demand IPC loading.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TurnItem {
    AssistantText {
        id: String,
        text: String,
        created_at: i64,
    },
    Reasoning {
        id: String,
        text: String,
        truncated: bool,
        has_more_detail: bool,
        created_at: i64,
        completed_at: Option<i64>,
    },
    ToolCall {
        id: String,
        call_id: String,
        tool_kind: ToolKind,
        tool_name: String,
        title: String,
        status: ToolCallStatus,
        command: Option<String>,
        input: Option<String>,
        input_truncated: bool,
        output: Option<String>,
        #[serde(default)]
        output_spans: Vec<AnsiSpan>,
        output_truncated: bool,
        result: Option<String>,
        result_truncated: bool,
        exit_code: Option<i32>,
        error: Option<String>,
        has_more_detail: bool,
        started_at: i64,
        completed_at: Option<i64>,
    },
    PlanUpdate {
        id: String,
        explanation: Option<String>,
        steps: Vec<PlanStep>,
        created_at: i64,
    },
    Failure {
        id: String,
        detail: FailureDetail,
        created_at: i64,
    },
    Compaction {
        id: String,
        trigger: CompactionTrigger,
        status: CompactionStatus,
        summary: Option<String>,
        tokens_before: Option<u32>,
        tokens_after: Option<u32>,
        custom_instructions: Option<String>,
        error: Option<String>,
        created_at: i64,
        completed_at: Option<i64>,
    },
    Handoff {
        id: String,
        handoff_id: Uuid,
        from_instance_id: String,
        from_provider_id: String,
        to_instance_id: String,
        to_provider_id: String,
        strategy: ContextHandoffStrategy,
        carried_turn_count: u32,
        omitted_turn_count: u32,
        created_at: i64,
    },
    ForkNotice {
        id: String,
        source_thread_id: Uuid,
        source_thread_title: Option<String>,
        source_turn_id: Option<Uuid>,
        source_turn_ordinal: Option<u32>,
        created_at: i64,
    },
    SubagentSummary {
        id: String,
        subagent_id: Uuid,
        native_subagent_id: String,
        name: String,
        role: Option<String>,
        task_title: Option<String>,
        #[serde(default)]
        prompt_preview: Option<String>,
        status: SubagentStatus,
        #[serde(default)]
        can_cancel: bool,
        #[serde(default)]
        has_detailed_stream: bool,
        summary: Option<String>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        trace_items: Vec<SubagentTraceEntry>,
        #[serde(default)]
        trace_omitted_count: u32,
        started_at: i64,
        ended_at: Option<i64>,
    },
    PermissionRuleAudit {
        id: String,
        effect: crate::host_contracts::CommandRuleEffect,
        pattern: String,
        command: String,
        created_at: i64,
    },
    UserSteer {
        id: String,
        prompt: String,
        #[serde(default)]
        attachments: Vec<TurnAttachmentMeta>,
        #[serde(default)]
        references: Vec<WorkspaceReference>,
        status: SteerStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        created_at: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        settled_at: Option<i64>,
    },
}

impl TurnItem {
    /// Returns the stable item identifier within its parent turn.
    pub fn id(&self) -> &str {
        match self {
            Self::AssistantText { id, .. }
            | Self::Reasoning { id, .. }
            | Self::ToolCall { id, .. }
            | Self::PlanUpdate { id, .. }
            | Self::Failure { id, .. }
            | Self::Compaction { id, .. }
            | Self::Handoff { id, .. }
            | Self::ForkNotice { id, .. }
            | Self::SubagentSummary { id, .. }
            | Self::PermissionRuleAudit { id, .. }
            | Self::UserSteer { id, .. } => id,
        }
    }

    /// Returns the persisted lowercase kind tag matching `TurnItem`'s serde discriminator.
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::AssistantText { .. } => "assistant_text",
            Self::Reasoning { .. } => "reasoning",
            Self::ToolCall { .. } => "tool_call",
            Self::PlanUpdate { .. } => "plan_update",
            Self::Failure { .. } => "failure",
            Self::Compaction { .. } => "compaction",
            Self::Handoff { .. } => "handoff",
            Self::ForkNotice { .. } => "fork_notice",
            Self::SubagentSummary { .. } => "subagent_summary",
            Self::PermissionRuleAudit { .. } => "permission_rule_audit",
            Self::UserSteer { .. } => "user_steer",
        }
    }

    /// Returns the creation/start epoch millisecond timestamp for this item.
    pub fn created_at(&self) -> i64 {
        match self {
            Self::AssistantText { created_at, .. }
            | Self::Reasoning { created_at, .. }
            | Self::PlanUpdate { created_at, .. }
            | Self::Failure { created_at, .. }
            | Self::Compaction { created_at, .. }
            | Self::Handoff { created_at, .. }
            | Self::ForkNotice { created_at, .. }
            | Self::PermissionRuleAudit { created_at, .. }
            | Self::UserSteer { created_at, .. } => *created_at,
            Self::ToolCall { started_at, .. } | Self::SubagentSummary { started_at, .. } => {
                *started_at
            }
        }
    }

    /// Returns the optional completion epoch millisecond timestamp for this item.
    pub fn completed_at(&self) -> Option<i64> {
        match self {
            Self::Reasoning { completed_at, .. }
            | Self::ToolCall { completed_at, .. }
            | Self::Compaction { completed_at, .. } => *completed_at,
            Self::SubagentSummary { ended_at, .. } => *ended_at,
            Self::UserSteer { settled_at, .. } => *settled_at,
            Self::AssistantText { .. }
            | Self::PlanUpdate { .. }
            | Self::Failure { .. }
            | Self::Handoff { .. }
            | Self::ForkNotice { .. }
            | Self::PermissionRuleAudit { .. } => None,
        }
    }

    /// Returns the persisted lifecycle status string for tool/compaction/subagent/steer items, or `None`.
    pub fn status_str(&self) -> Option<&'static str> {
        match self {
            Self::ToolCall { status, .. } => Some(status.as_str()),
            Self::Compaction { status, .. } => Some(status.as_str()),
            Self::SubagentSummary { status, .. } => Some(status.as_str()),
            Self::UserSteer { status, .. } => Some(status.as_str()),
            _ => None,
        }
    }
}

/// Full retained payload for one historical reasoning or tool item fetched via `get_turn_item_detail`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TurnItemDetail {
    Reasoning {
        item_id: String,
        text: String,
        truncated: bool,
    },
    ToolCall {
        item_id: String,
        input: Option<String>,
        input_truncated: bool,
        output: Option<String>,
        #[serde(default)]
        output_spans: Vec<AnsiSpan>,
        output_truncated: bool,
        result: Option<String>,
        result_truncated: bool,
        error: Option<String>,
    },
}

/// Identifies which streaming text field on a turn item is targeted by `ThreadChange::TurnItemDelta`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum TurnItemDeltaField {
    ReasoningText,
    ToolOutput,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: Uuid,
    #[serde(default)]
    pub kind: TurnKind,
    #[serde(default)]
    pub ordinal: u32,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    pub prompt: String,
    pub response: String,
    pub status: TurnStatus,
    pub permission_mode: PermissionMode,
    pub attachments: Vec<TurnAttachmentMeta>,
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    pub error: Option<String>,
    pub items: Vec<TurnItem>,
    pub failure: Option<FailureDetail>,
    #[serde(default)]
    pub checkpoint: Option<Box<TurnCheckpointSummary>>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSnapshot {
    pub thread: Thread,
    // Sequence numbers travel as JSON numbers (`specta` maps `i64` to TypeScript `number`).
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub requests: Vec<InteractionRequest>,
    pub plan: Option<ExecutionPlan>,
    #[serde(default)]
    pub capabilities: Option<ProviderCapabilities>,
    #[serde(default)]
    pub notices: Vec<ProviderNotice>,
    #[serde(default)]
    pub compaction_starting: bool,
    #[serde(default)]
    pub queued_followups: Vec<QueuedFollowupItem>,
    #[serde(default)]
    pub followup_pause_reason: Option<FollowupQueuePauseReason>,
    #[serde(default)]
    pub pending_immediate_followup_id: Option<Uuid>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    pub total_turn_count: u64,
}

/// Direction for cursor-based thread history pagination.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum HistoryPageDirection {
    #[default]
    Older,
    Newer,
}

/// One bounded page or target-anchored window of historical turns for a thread.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHistoryPage {
    pub thread_id: Uuid,
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    pub newer_cursor: Option<String>,
    pub has_newer_history: bool,
    pub total_turn_count: u64,
    pub anchor_turn_id: Option<Uuid>,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ThreadChange {
    TurnAdded {
        turn: Turn,
    },
    TextDelta {
        turn_id: Uuid,
        item_id: String,
        text: String,
    },
    TurnItemUpserted {
        turn_id: Uuid,
        item: TurnItem,
    },
    TurnItemDelta {
        turn_id: Uuid,
        item_id: String,
        field: TurnItemDeltaField,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        spans: Option<Vec<AnsiSpan>>,
        replace: bool,
        truncated: bool,
    },
    PlanUpdated {
        plan: ExecutionPlan,
    },
    TurnState {
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
    ThreadMetadataUpdated {
        title: Option<String>,
        is_title_locked: bool,
        pinned_at: Option<i64>,
        archived_at: Option<i64>,
        permission_mode: PermissionMode,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
    },
    CapabilitiesUpdated {
        capabilities: ProviderCapabilities,
    },
    ProviderNotice {
        #[serde(default)]
        turn_id: Option<Uuid>,
        notice: ProviderNotice,
    },
    TurnCheckpointUpdated {
        turn_id: Uuid,
        checkpoint: Option<Box<TurnCheckpointSummary>>,
    },
    ContextUsageUpdated {
        usage: Option<ContextUsage>,
        pending: bool,
    },
    ProviderBindingUpdated {
        provider: ProviderLaunchSpec,
        instance_id: String,
        instance_display_name: Option<String>,
        instance_accent_color: Option<ProviderAccentColor>,
        instance_deleted: bool,
        native_session_id: Option<String>,
    },
    CompactionStateUpdated {
        starting: bool,
    },
    FollowupQueueUpdated {
        items: Vec<QueuedFollowupItem>,
        pause_reason: Option<FollowupQueuePauseReason>,
        pending_immediate_item_id: Option<Uuid>,
    },
}

/// Reason a live IPC thread event subscription terminated on the host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum StreamCloseReason {
    Shutdown,
    ThreadDeleted,
    LaggedResyncFailed,
    ChannelClosed,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEvent {
    pub seq: i64,
    pub change: ThreadChange,
}

/// Tagged stream frame pushed from runtime IPC subscriptions to the desktop UI.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(tag = "type", rename_all = "camelCase")]
#[expect(
    clippy::large_enum_variant,
    reason = "runtime stream event enum carries full turn payloads directly on the hot path"
)]
pub enum StreamMessage {
    Snapshot { snapshot: ThreadSnapshot },
    Event(ThreadEvent),
    Closed { reason: StreamCloseReason },
}
