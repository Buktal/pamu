//! Shared native session operation contracts across providers: context compaction,
//! context usage reporting, native session discovery/import, native session forking, external
//! process lock checks, history injection, and native subagent streaming.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::turn::{PermissionMode, ToolCallStatus, ToolKind};

/// Single-source default and maximum single-page size when scanning external native sessions.
pub const NATIVE_SESSION_SCAN_PAGE_SIZE: u32 = 100;

/// Single-source hard upper bound on total external native sessions scanned across paginated requests.
pub const NATIVE_SESSION_SCAN_MAX_TOTAL: u32 = 500;

/// Single-source maximum leading JSONL lines inspected during fast metadata pre-reads.
pub const NATIVE_SESSION_META_MAX_LINES: usize = 16;

/// Single-source maximum leading UTF-8 bytes inspected during fast metadata pre-reads (64 KiB).
pub const NATIVE_SESSION_META_MAX_BYTES: usize = 64 * 1024;

/// Single-source per-file parsing timeout when scanning external native session files (5 seconds).
pub const NATIVE_SESSION_FILE_TIMEOUT_MS: u64 = 5_000;

/// Single-source total wall-clock timeout across one external native session scan invocation (30 seconds).
pub const NATIVE_SESSION_SCAN_TIMEOUT_MS: u64 = 30_000;

/// Single-source maximum recent turns retained when importing an external native session (ADR 0014).
pub const NATIVE_SESSION_IMPORT_MAX_TURNS: usize = 200;

/// Single-source maximum cumulative UTF-8 text bytes retained when importing one native session (4 MiB, ADR 0014).
pub const NATIVE_SESSION_IMPORT_MAX_BYTES: usize = 4 * 1024 * 1024;

/// Maximum compact tool summaries retained per imported turn during read-side collection.
pub const MAX_IMPORTED_TOOLS_PER_TURN: usize = 64;

/// Reported context window consumption for a native provider session.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub used_tokens: u64,
    #[serde(default)]
    pub max_tokens: Option<u64>,
}

/// Origin that triggered a context compaction operation.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CompactionTrigger {
    #[default]
    Manual,
    SlashCommand,
    Auto,
}

impl CompactionTrigger {
    /// Returns the stable wire and SQLite representation of this compaction trigger.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::SlashCommand => "slash_command",
            Self::Auto => "auto",
        }
    }

    /// Parses a persisted string value into a `CompactionTrigger`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "manual" => Some(Self::Manual),
            "slash_command" => Some(Self::SlashCommand),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }
}

/// Unified 8-state lifecycle for a provider-native read-only subagent.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SubagentStatus {
    #[default]
    Pending,
    Running,
    Waiting,
    Idle,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

impl SubagentStatus {
    /// Returns the stable wire and SQLite representation of this subagent status.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    /// Parses a persisted status string into a `SubagentStatus`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "running" => Some(Self::Running),
            "waiting" => Some(Self::Waiting),
            "idle" => Some(Self::Idle),
            "completed" => Some(Self::Completed),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }

    /// Returns true while the subagent is actively working or waiting on user interaction,
    /// protecting the parent CLI connection from idle reclamation.
    pub const fn is_active(self) -> bool {
        matches!(self, Self::Pending | Self::Running | Self::Waiting)
    }

    /// Returns true once the subagent has reached a final terminal outcome.
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }
}

/// Metadata identifying the subagent that bubbled up a parent-thread interaction request.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubagentOrigin {
    pub subagent_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

/// Lifecycle update emitted by an adapter when a native subagent spawns, progresses, or finishes.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubagentLifecycleUpdate {
    pub native_subagent_id: String,
    #[serde(default)]
    pub parent_tool_call_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub task_title: Option<String>,
    #[serde(default)]
    pub prompt_preview: Option<String>,
    pub status: SubagentStatus,
    #[serde(default)]
    pub can_cancel: bool,
    #[serde(default)]
    pub has_detailed_stream: bool,
    #[serde(default)]
    pub current_step_summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Classification of one read-only trace entry inside a native subagent detail stream.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SubagentItemKind {
    AssistantText,
    Reasoning,
    ToolCall,
    PlanUpdate,
    Failure,
}

impl SubagentItemKind {
    /// Returns the stable wire and SQLite representation of this subagent trace item kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AssistantText => "assistant_text",
            Self::Reasoning => "reasoning",
            Self::ToolCall => "tool_call",
            Self::PlanUpdate => "plan_update",
            Self::Failure => "failure",
        }
    }

    /// Parses a persisted string value into a `SubagentItemKind`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "assistant_text" => Some(Self::AssistantText),
            "reasoning" => Some(Self::Reasoning),
            "tool_call" => Some(Self::ToolCall),
            "plan_update" => Some(Self::PlanUpdate),
            "failure" => Some(Self::Failure),
            _ => None,
        }
    }
}

/// Incremental trace update emitted for one item inside a native subagent's detail stream.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SubagentItemDelta {
    pub native_subagent_id: String,
    pub item_id: String,
    pub kind: SubagentItemKind,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub tool_kind: Option<ToolKind>,
    #[serde(default)]
    pub status: Option<ToolCallStatus>,
    #[serde(default)]
    pub text_delta: Option<String>,
    #[serde(default)]
    pub input_preview: Option<String>,
    #[serde(default)]
    pub output_delta: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub completed: bool,
}

/// Query passed to `ProviderAdapter::list_native_sessions` for bounded paginated discovery.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NativeSessionListRequest {
    pub workspace: Option<PathBuf>,
    pub limit: u32,
    pub cursor: Option<String>,
}

/// One discovered external native session returned by a provider adapter scan.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionSummary {
    pub native_session_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub preview: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<PathBuf>,
    #[serde(default)]
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub message_count: Option<u32>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub external_lock_pid: Option<u32>,
}

/// One bounded page of discovered external native sessions returned by a provider adapter.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionListPage {
    pub sessions: Vec<NativeSessionSummary>,
    #[serde(default)]
    pub next_cursor: Option<String>,
    #[serde(default)]
    pub truncated: bool,
}

/// Lightweight tool summary retained when importing an external native session turn.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ImportedToolSummary {
    pub tool_name: String,
    pub title: String,
    pub summary: Option<String>,
}

/// One normalized historical turn read from an external provider session for read-only import.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ImportedTurnRecord {
    pub prompt: String,
    pub response: String,
    pub tool_summaries: Vec<ImportedToolSummary>,
    pub native_turn_ref: Option<String>,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
}

/// Bounded read-only history snapshot read from an external native session before import.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NativeSessionHistory {
    pub native_session_id: String,
    pub title: Option<String>,
    pub workspace_path: Option<PathBuf>,
    pub turns: Vec<ImportedTurnRecord>,
    pub truncated: bool,
    pub omitted_turns: u32,
    pub source_permission_mode: Option<PermissionMode>,
}

/// Parameters passed to `ProviderAdapter::fork_native_session` for immediate native forking.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkNativeSessionRequest {
    pub source_native_session_id: String,
    pub workspace: PathBuf,
    pub target_workspace: Option<PathBuf>,
    pub up_to_turn_ordinal: Option<u32>,
    pub up_to_native_ref: Option<String>,
    pub title: Option<String>,
}

/// Result returned by `ProviderAdapter::fork_native_session` carrying the newly allocated native session ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkNativeSessionResult {
    pub native_session_id: String,
    pub continuation_identity: Option<String>,
    pub title: Option<String>,
}

/// Live external-process lock status detected before importing a native session directly.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ExternalSessionLockStatus {
    #[default]
    Free,
    Held {
        #[serde(default)]
        pid: Option<u32>,
        #[serde(default)]
        process_name: Option<String>,
    },
}

/// Structured failure returned by inactive `ProviderAdapter` native session operations.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum NativeSessionOpError {
    #[error("provider does not support this native session operation")]
    Unsupported,
    #[error("native session not found: {0}")]
    NotFound(String),
    #[error("{}", format_external_lock_held(*pid, process_name.as_deref()))]
    ExternalLockHeld {
        pid: Option<u32>,
        process_name: Option<String>,
    },
    #[error("native session operation timed out: {0}")]
    Timeout(String),
    #[error("native session I/O failure: {0}")]
    Io(String),
    #[error("native session protocol failure: {0}")]
    Protocol(String),
}

/// Computes the cumulative UTF-8 byte footprint of one `ImportedTurnRecord`.
pub fn imported_turn_utf8_bytes(turn: &ImportedTurnRecord) -> usize {
    let tool_bytes: usize = turn
        .tool_summaries
        .iter()
        .map(|tool| {
            tool.tool_name.len() + tool.title.len() + tool.summary.as_deref().map_or(0, str::len)
        })
        .sum();
    turn.prompt.len() + turn.response.len() + tool_bytes
}

/// Clamps a single oversized imported turn in place so its UTF-8 text fits within `max_bytes`.
pub fn clamp_imported_turn_to_bytes(
    mut turn: ImportedTurnRecord,
    max_bytes: usize,
) -> ImportedTurnRecord {
    turn.tool_summaries.clear();
    let prompt_cut = turn
        .prompt
        .floor_char_boundary((max_bytes / 2).min(turn.prompt.len()));
    turn.prompt.truncate(prompt_cut);
    let remaining = max_bytes.saturating_sub(turn.prompt.len());
    let response_cut = turn
        .response
        .floor_char_boundary(remaining.min(turn.response.len()));
    turn.response.truncate(response_cut);
    turn
}

/// Retains the newest `max_turns` within `max_bytes` UTF-8 bytes, returning `(kept, truncated, omitted_turns)`.
pub fn apply_history_import_budget(
    turns: Vec<ImportedTurnRecord>,
    max_turns: usize,
    max_bytes: usize,
) -> (Vec<ImportedTurnRecord>, bool, u32) {
    if turns.is_empty() {
        return (Vec::new(), false, 0);
    }
    let total = turns.len();
    if max_turns == 0 || max_bytes == 0 {
        return (Vec::new(), true, u32::try_from(total).unwrap_or(u32::MAX));
    }

    let mut kept_rev: Vec<ImportedTurnRecord> = Vec::with_capacity(total.min(max_turns));
    let mut used_bytes = 0usize;
    let mut truncated = false;

    for mut turn in turns.into_iter().rev() {
        if kept_rev.len() >= max_turns {
            truncated = true;
            break;
        }
        if turn.tool_summaries.len() > MAX_IMPORTED_TOOLS_PER_TURN {
            turn.tool_summaries.truncate(MAX_IMPORTED_TOOLS_PER_TURN);
            truncated = true;
        }
        let cost = imported_turn_utf8_bytes(&turn);
        if used_bytes.saturating_add(cost) > max_bytes {
            if kept_rev.is_empty() {
                kept_rev.push(clamp_imported_turn_to_bytes(turn, max_bytes));
            }
            truncated = true;
            break;
        }
        used_bytes = used_bytes.saturating_add(cost);
        kept_rev.push(turn);
    }

    let omitted = u32::try_from(total.saturating_sub(kept_rev.len())).unwrap_or(u32::MAX);
    kept_rev.reverse();
    (kept_rev, truncated, omitted)
}

/// Formats the `NativeSessionOpError::ExternalLockHeld` message for optional PID and process name.
fn format_external_lock_held(pid: Option<u32>, process_name: Option<&str>) -> String {
    match (pid, process_name) {
        (Some(pid), Some(name)) => {
            format!("native session is currently held by {name} (PID {pid})")
        }
        (Some(pid), None) => {
            format!("native session is currently held by external process PID {pid}")
        }
        _ => "native session is currently held by an external process".to_string(),
    }
}
