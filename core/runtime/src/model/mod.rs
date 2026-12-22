//! Core runtime domain DTOs, thread snapshots, streaming delta envelopes, workspace metadata,
//! and TypeScript contract exports shared with `@pamu/contracts`.

mod exit;
mod subagent;

pub use exit::{
    ActiveLocalGitWriteSummary, ActiveMcpToolCallSummary, ActiveTerminalSummary, ActiveTurnSummary,
    LocalGitWriteKind, PendingInteractionKind, PendingInteractionSummary, ReconciledTurn,
    RuntimeExitSummary,
};
pub use subagent::{
    MAX_OPEN_SUBAGENT_TABS, MAX_SUBAGENT_TRACE_ITEM_BYTES, MAX_SUBAGENT_TRACE_ITEMS,
    MAX_SUBAGENT_TRACE_TOTAL_BYTES, SubagentTraceEntry,
};

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::checkpoints::TurnCheckpointSummary;
use crate::session_ops::{CompactionStatus, ContextHandoffStrategy, TurnKind};
use crate::worktrees::{
    ExclusiveWorktreeDeletePreview, RemoveManagedWorktreeResult, ThreadWorktreeStrategy,
};

// Transitional re-export: contract types now live in pamu-provider-api; switch to direct imports once the protocol work packages migrate.
pub use pamu_provider_api::{
    AcpDistributionKind, AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod,
    AntigravityInstanceConfig, BUILTIN_DRIVER_KINDS, ClaudeInstanceConfig, CodexInstanceConfig,
    CompactionTrigger, ContextUsage, CreateProviderInstanceInput, ExecutionPlan,
    ExternalSessionLockStatus, FailureCategory, FailureDetail, InstanceResolveError, Interaction,
    InteractionOption, InteractionReply, InteractionRequest, MAX_ACP_COMMAND_ARGS,
    MAX_CONFIG_PATH_LEN, MAX_CUSTOM_MODELS_PER_INSTANCE, MAX_DISPLAY_NAME_CHARS,
    MAX_ENV_VAR_NAME_LEN, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN, MAX_PROVIDER_INSTANCES,
    ModelInfo, OpenCodeInstanceConfig, PermissionMode, PiInstanceConfig, PlanStep, PlanStepStatus,
    ProviderAccentColor, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderCatalogSnapshot, ProviderDescription, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry,
    ProviderEnvVarPatch, ProviderError, ProviderFailure, ProviderInstanceConfig,
    ProviderInstanceResolver, ProviderLaunchSpec, ProviderNotice, ProviderStatus, Question,
    QuestionAnswer, ResolvedProviderInstance, ResolvedProviderLaunch, ResolvedRuntimeContext,
    SECRET_REF_PREFIX, SecretFieldPatch, SlashCommandInfo, SlashCommandSource, SubagentItemKind,
    SubagentOrigin, SubagentStatus, ToolCallStatus, ToolKind, TurnAttachmentDelivery,
    TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus, UpdateProviderInstanceInput,
    WorkspaceReference, WorkspaceReferenceKind, compute_config_fingerprint,
    default_builtin_instances, is_valid_env_var_name, is_valid_instance_id, is_valid_secret_ref,
    validate_provider_instance_config,
};

// Contract export file name: UI-facing projection types from this crate export into packages/contracts/runtime.ts.
pub(crate) const CONTRACTS_FILE: &str = "runtime.ts";

/// Persisted per-thread composer draft snapshot stored in SQLite (`composer_drafts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ComposerDraftRecord {
    pub thread_id: Uuid,
    pub text: String,
    pub rich_doc_json: Option<String>,
    pub references_json: Option<String>,
    pub truncated: bool,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Request payload upserting a per-thread composer draft into SQLite (`composer_drafts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UpsertComposerDraftInput {
    pub thread_id: Uuid,
    pub text: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub rich_doc_json: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub references_json: Option<String>,
}

/// Payload sent over `agent_create_thread` to open a new thread in a workspace with optional overrides.
/// Exported to TypeScript as `CreateThreadInput` to match existing renderer callers.
#[derive(Clone, Debug, Deserialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(rename = "CreateThreadInput", export_to = CONTRACTS_FILE)]
pub struct CreateThread {
    #[ts(type = "string")]
    pub workspace: PathBuf,
    #[serde(default)]
    #[ts(optional = nullable, type = "string | null")]
    pub worktree_path: Option<PathBuf>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_strategy: Option<ThreadWorktreeStrategy>,
    pub provider: ProviderLaunchSpec,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub instance_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
}

/// Partial execution settings patch for one thread (`apply_on_next_turn`).
/// Uses double-option fields so JSON distinguishes omitted keys from explicit `null` resets.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadExecutionSettingsPatch {
    #[serde(default)]
    #[ts(optional)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, with = "pamu_provider_api::util::double_option")]
    #[ts(optional, type = "string | null")]
    pub model_id: Option<Option<String>>,
    #[serde(default, with = "pamu_provider_api::util::double_option")]
    #[ts(optional, type = "string | null")]
    pub reasoning_effort: Option<Option<String>>,
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Workspace {
    pub id: Uuid,
    #[ts(type = "string")]
    pub path: PathBuf,
    pub name: String,
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
    #[ts(type = "number")]
    pub last_opened_at: i64,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_instance_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_permission_mode: Option<PermissionMode>,
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Thread {
    pub id: Uuid,
    pub workspace_id: Option<Uuid>,
    #[ts(type = "string")]
    pub workspace: PathBuf,
    #[serde(default)]
    #[ts(type = "string | null")]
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
    pub title_locked: bool,
    pub native_session: Option<String>,
    #[serde(default)]
    pub forked_from_thread_id: Option<Uuid>,
    #[serde(default)]
    pub forked_from_turn_id: Option<Uuid>,
    #[serde(default)]
    pub forked_from_turn_ordinal: Option<u32>,
    #[serde(default)]
    pub imported_from_native: bool,
    #[serde(default)]
    pub import_source_provider: Option<String>,
    #[serde(default)]
    pub import_history_truncated: bool,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub imported_at: Option<i64>,
    #[serde(default)]
    pub context_usage: Option<ContextUsage>,
    #[serde(default)]
    pub context_usage_pending: bool,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    #[ts(type = "number | null")]
    pub pinned_at: Option<i64>,
    #[ts(type = "number | null")]
    pub archived_at: Option<i64>,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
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
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadDeletePreview {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    #[ts(type = "number")]
    pub local_turn_count: u64,
    pub has_active_turn: bool,
    pub pending_interaction_count: usize,
    pub has_native_session: bool,
    pub is_archived: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub exclusive_worktree: Option<ExclusiveWorktreeDeletePreview>,
}

/// Outcome reported after permanently deleting a local thread and running incremental vacuum.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DeleteThreadResult {
    pub thread_id: Uuid,
    pub stopped_active_turn: bool,
    pub closed_pending_interactions: usize,
    #[ts(type = "number")]
    pub reclaimed_pages: u64,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_removal: Option<RemoveManagedWorktreeResult>,
}

/// Sort order supported when listing archived threads in Archive Management.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ArchivedThreadSort {
    #[default]
    UpdatedAt,
    CreatedAt,
}

/// Filter and ordering parameters for listing archived threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ArchivedThreadsQuery {
    pub workspace_id: Option<Uuid>,
    pub query: Option<String>,
    #[serde(default)]
    pub sort: ArchivedThreadSort,
}

/// Aggregated impact summary displayed before permanently deleting a batch of threads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct BatchThreadDeletePreview {
    pub thread_count: usize,
    #[ts(type = "number")]
    pub total_local_turn_count: u64,
    pub native_session_count: usize,
    pub active_turn_count: usize,
    pub pending_interaction_count: usize,
}

/// Outcome reported after batch-deleting archived threads and reclaiming freed SQLite pages.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct BatchDeleteThreadsResult {
    pub deleted_thread_ids: Vec<Uuid>,
    pub skipped_thread_ids: Vec<Uuid>,
    #[ts(type = "number")]
    pub reclaimed_pages: u64,
}

/// One styled text span produced by Rust's single-pass `vte` ANSI parser for tool/command output.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct AnsiSpan {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnItem {
    AssistantText {
        id: String,
        text: String,
        #[ts(type = "number")]
        created_at: i64,
    },
    Reasoning {
        id: String,
        text: String,
        truncated: bool,
        has_more_detail: bool,
        #[ts(type = "number")]
        created_at: i64,
        #[ts(type = "number | null")]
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
        #[ts(type = "number")]
        started_at: i64,
        #[ts(type = "number | null")]
        completed_at: Option<i64>,
    },
    PlanUpdate {
        id: String,
        explanation: Option<String>,
        steps: Vec<PlanStep>,
        #[ts(type = "number")]
        created_at: i64,
    },
    Failure {
        id: String,
        detail: FailureDetail,
        #[ts(type = "number")]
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
        #[ts(type = "number")]
        created_at: i64,
        #[ts(type = "number | null")]
        completed_at: Option<i64>,
    },
    Handoff {
        id: String,
        handoff_id: Uuid,
        from_instance_id: String,
        from_provider: String,
        to_instance_id: String,
        to_provider: String,
        strategy: ContextHandoffStrategy,
        carried_turn_count: u32,
        omitted_turn_count: u32,
        #[ts(type = "number")]
        created_at: i64,
    },
    ForkNotice {
        id: String,
        source_thread_id: Uuid,
        source_thread_title: Option<String>,
        source_turn_id: Option<Uuid>,
        source_turn_ordinal: Option<u32>,
        #[ts(type = "number")]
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
        #[ts(type = "number")]
        started_at: i64,
        #[ts(type = "number | null")]
        ended_at: Option<i64>,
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
            | Self::SubagentSummary { id, .. } => id,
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
            | Self::ForkNotice { created_at, .. } => *created_at,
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
            Self::AssistantText { .. }
            | Self::PlanUpdate { .. }
            | Self::Failure { .. }
            | Self::Handoff { .. }
            | Self::ForkNotice { .. } => None,
        }
    }

    /// Returns the persisted lifecycle status string for tool/compaction/subagent items, or `None`.
    pub fn status_str(&self) -> Option<&'static str> {
        match self {
            Self::ToolCall { status, .. } => Some(status.as_str()),
            Self::Compaction { status, .. } => Some(status.as_str()),
            Self::SubagentSummary { status, .. } => Some(status.as_str()),
            _ => None,
        }
    }
}

/// Full retained payload for one historical reasoning or tool item fetched via `get_turn_item_detail`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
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
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnItemDeltaField {
    ReasoningText,
    ToolOutput,
}

/// Identifies the active workspace owner blocking a `Queued` mutating turn.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnQueueBlocker {
    Thread {
        thread_id: Uuid,
        thread_title: Option<String>,
    },
    LocalGit,
}

/// Live queue metadata describing a `Queued` turn waiting on a workspace write lease.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnQueueSummary {
    pub position: usize,
    pub blocker: TurnQueueBlocker,
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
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
    #[ts(optional = nullable)]
    pub model_id: Option<String>,
    pub prompt: String,
    pub response: String,
    pub status: TurnStatus,
    pub permission_mode: PermissionMode,
    pub attachments: Vec<TurnAttachmentMeta>,
    pub references: Vec<WorkspaceReference>,
    pub queue: Option<TurnQueueSummary>,
    pub error: Option<String>,
    pub items: Vec<TurnItem>,
    pub failure: Option<FailureDetail>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub checkpoint: Option<Box<TurnCheckpointSummary>>,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub completed_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSnapshot {
    pub thread: Thread,
    // Sequence numbers travel as JSON numbers; override ts-rs's default bigint mapping for i64.
    #[ts(type = "number")]
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub requests: Vec<InteractionRequest>,
    pub plan: Option<ExecutionPlan>,
    #[serde(default)]
    pub capabilities: Option<ProviderCapabilities>,
    #[serde(default)]
    pub notices: Vec<ProviderNotice>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    #[ts(type = "number")]
    pub total_turn_count: u64,
}

/// Direction for cursor-based thread history pagination.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum HistoryPageDirection {
    #[default]
    Older,
    Newer,
}

/// One bounded page or target-anchored window of historical turns for a thread.
#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadHistoryPage {
    pub thread_id: Uuid,
    #[ts(type = "number")]
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    pub newer_cursor: Option<String>,
    pub has_newer_history: bool,
    #[ts(type = "number")]
    pub total_turn_count: u64,
    pub anchor_turn_id: Option<Uuid>,
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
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
        #[ts(optional)]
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
        queue: Option<TurnQueueSummary>,
        error: Option<String>,
        failure: Option<FailureDetail>,
        #[ts(type = "number | null")]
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
        title_locked: bool,
        #[ts(type = "number | null")]
        pinned_at: Option<i64>,
        #[ts(type = "number | null")]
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
        native_session: Option<String>,
    },
}

#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadEvent {
    #[ts(type = "number")]
    pub seq: i64,
    pub change: ThreadChange,
}

/// Tagged stream frame pushed from runtime IPC subscriptions to the desktop UI.
#[derive(Clone, Debug, Serialize, TS, specta::Type)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
#[allow(clippy::large_enum_variant)]
pub enum StreamMessage {
    Snapshot { snapshot: ThreadSnapshot },
    Event(ThreadEvent),
}
