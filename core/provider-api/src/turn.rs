//! Shared turn execution contracts: permission modes, turn inputs, attachments, workspace
//! references, turn lifecycle states, tool classifications, execution plans, and structured failures.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Controls read/write boundaries and approval enforcement for turns executed on a thread.
/// New threads default to `Ask` so writes require explicit user confirmation unless elevated.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    #[default]
    Ask,
    AutoEdit,
    FullAccess,
}

impl PermissionMode {
    /// Returns the persisted lowercase snake_case identifier for this permission mode.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Ask => "ask",
            Self::AutoEdit => "auto_edit",
            Self::FullAccess => "full_access",
        }
    }

    /// Restores a permission mode from its persisted string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read_only" => Some(Self::ReadOnly),
            "ask" => Some(Self::Ask),
            "auto_edit" => Some(Self::AutoEdit),
            "full_access" => Some(Self::FullAccess),
            _ => None,
        }
    }

    /// Returns whether turns executing under this permission mode may mutate workspace files.
    pub fn allows_writes(self) -> bool {
        !matches!(self, Self::ReadOnly)
    }
}

/// Origin of a turn attachment staged by the user.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum TurnAttachmentSource {
    #[default]
    Picker,
    Drop,
    Paste,
    OversizedText,
}

/// Delivery strategy used to transmit a claimed attachment to the provider.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum TurnAttachmentDelivery {
    InlineImage,
    InlinePdf,
    #[default]
    PathReference,
}

/// Lightweight metadata describing one claimed turn attachment without storing raw binary payloads in SQLite.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TurnAttachmentMeta {
    pub id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub source: TurnAttachmentSource,
    #[serde(default)]
    pub delivery: TurnAttachmentDelivery,
    #[serde(default)]
    pub claimed_path: Option<String>,
    #[serde(default)]
    pub thumbnail_data_url: Option<String>,
}

/// Discriminates whether a structured workspace reference targets a file, directory, or virtual context.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceReferenceKind {
    #[default]
    File,
    Directory,
    GitDiff,
    GitBranch,
    Terminal,
}

impl WorkspaceReferenceKind {
    /// Returns whether this reference targets virtual context rather than a filesystem path.
    pub fn is_virtual(self) -> bool {
        matches!(self, Self::GitDiff | Self::GitBranch | Self::Terminal)
    }
}

/// Lightweight structured reference pointing to a validated file or directory inside the thread workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReference {
    pub relative_path: String,
    pub label: String,
    #[serde(default)]
    pub kind: WorkspaceReferenceKind,
}

/// Maximum number of structured skill references accepted on a single turn input.
pub const MAX_TURN_SKILLS: usize = 16;

/// Structured reference to a skill explicitly invoked by the user on a turn.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillReference {
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub resolved_path: Option<String>,
    #[serde(default)]
    pub user_invocation_only: bool,
}

/// Unified per-turn execution input carrying prompt text, attachments, workspace references,
/// structured skill invocations, optional runtime-staged handoff context, effective permission mode,
/// and optional model/reasoning overrides.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TurnInput {
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub handoff_context: Option<String>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Lifecycle state of a single conversation turn across execution and settlement.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    Starting,
    Running,
    Stopping,
    Completed,
    Interrupted,
    Failed,
}

impl TurnStatus {
    /// Returns whether this is a terminal turn state; no further events are accepted afterwards.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Interrupted | Self::Failed)
    }

    /// Returns the persisted lowercase identifier shared by SQLite storage and the wire protocol.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
        }
    }

    /// Restores a turn status from its persisted string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "starting" => Some(Self::Starting),
            "running" => Some(Self::Running),
            "stopping" => Some(Self::Stopping),
            "completed" => Some(Self::Completed),
            "interrupted" => Some(Self::Interrupted),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Stable cross-provider tool classification used for grouping, icons, and summary copy.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Command,
    FileRead,
    FileChange,
    Search,
    Web,
    Mcp,
    Other,
}

/// Lifecycle state of a single tool invocation within a turn.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
}

impl ToolCallStatus {
    /// Returns the persisted lowercase identifier for this tool call status.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

/// Progress state of one step in a thread-level execution plan.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum PlanStepStatus {
    Pending,
    InProgress,
    Completed,
}

/// One step in a thread-level execution plan maintained across turns.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub content: String,
    pub status: PlanStepStatus,
}

/// Thread-level structured execution plan persisted across turns.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlan {
    pub explanation: Option<String>,
    pub steps: Vec<PlanStep>,
    pub updated_at: i64,
}

/// Structured category for a turn-level failure.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum FailureCategory {
    Auth,
    RateLimit,
    Network,
    Provider,
    Process,
    Internal,
    Unknown,
}

/// Provider-reported structured failure payload prior to runtime redaction and error numbering.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProviderFailure {
    pub category: FailureCategory,
    pub code: Option<String>,
    pub summary: String,
    pub detail: Option<String>,
    pub retryable: bool,
    #[serde(default)]
    pub reset_at_ms: Option<i64>,
    #[serde(default)]
    pub retry_after_ms: Option<u64>,
}

/// Runtime-normalized, redacted, and error-numbered diagnostic record for a turn-level failure.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct FailureDetail {
    pub category: FailureCategory,
    pub code: Option<String>,
    pub summary: String,
    pub error_id: Uuid,
    pub retryable: bool,
    pub raw_detail: Option<String>,
    pub raw_detail_truncated: bool,
    #[serde(default)]
    pub reset_at_ms: Option<i64>,
    #[serde(default)]
    pub retry_after_ms: Option<u64>,
}

/// Shared developer guidance enabling structured inline code review comment cards.
pub const INLINE_CODE_COMMENT_INSTRUCTIONS: &str = "When attaching code review feedback directly to specific lines of an existing workspace file, emit one ::code-comment{title=\"...\" body=\"...\" file=\"...\" start=10 end=12 priority=1} directive per finding on its own line outside Markdown code fences alongside your summary prose. Use 1-based start/end line numbers, workspace-relative or absolute file paths, and optional priority 0-3 (0 critical, 1 high). Omit directives when there are no line-specific findings.";
