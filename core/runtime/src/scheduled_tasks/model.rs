//! Public contract DTOs, enums, and runtime policy configuration for local scheduled tasks.

use std::time::Duration;

use pamu_provider_api::{PermissionMode, WorkspaceReference};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    MAX_RUNS_PER_SCHEDULED_TASK, MAX_SCHEDULED_TASKS, SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
    SCHEDULED_TASK_GATE_TIMEOUT_MS, SCHEDULED_TASK_MISFIRE_GRACE_MS,
    SCHEDULED_TASK_RUN_RETENTION_DAYS, SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS,
};

/// Structured trigger specification evaluated via `jiff` without string-based cron parsing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TaskSchedule {
    Once {
        run_at_ms: i64,
    },
    Interval {
        every_ms: i64,
        anchor_ms: i64,
    },
    FixedTime {
        hour: u8,
        minute: u8,
        /// ISO weekday numbers (`1` = Monday through `7` = Sunday).
        weekdays: Vec<u8>,
        /// Optional IANA timezone name; `None` tracks the host local timezone.
        #[serde(default)]
        timezone: Option<String>,
    },
}

impl TaskSchedule {
    /// Returns the canonical `snake_case` discriminator tag matching `schedule_kind`.
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::Once { .. } => "once",
            Self::Interval { .. } => "interval",
            Self::FixedTime { .. } => "fixed_time",
        }
    }
}

/// Controls how each scheduled or manual run maps to a conversation thread.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskDestinationMode {
    #[default]
    FreshSession,
    NewThread,
    ContinueThread,
}

impl ScheduledTaskDestinationMode {
    /// Returns the canonical `snake_case` SQLite column value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FreshSession => "fresh_session",
            Self::NewThread => "new_thread",
            Self::ContinueThread => "continue_thread",
        }
    }

    /// Parses a persisted SQLite column value into its typed destination mode.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "fresh_session" => Some(Self::FreshSession),
            "new_thread" => Some(Self::NewThread),
            "continue_thread" => Some(Self::ContinueThread),
            _ => None,
        }
    }
}

/// Execution-root strategy used whenever a scheduled task launches a run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ScheduledTaskWorktreeConfig {
    #[default]
    WorkspaceRoot,
    ExistingWorktree {
        worktree_path: String,
    },
    NewWorktree {
        #[serde(default)]
        start_ref: Option<String>,
        #[serde(default)]
        branch_name: Option<String>,
    },
}

impl ScheduledTaskWorktreeConfig {
    /// Returns the canonical `snake_case` discriminator tag matching `worktree_mode`.
    pub const fn mode_str(&self) -> &'static str {
        match self {
            Self::WorkspaceRoot => "workspace_root",
            Self::ExistingWorktree { .. } => "existing_worktree",
            Self::NewWorktree { .. } => "new_worktree",
        }
    }
}

/// Persisted lifecycle state for a scheduled task definition.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskLifecycleStatus {
    #[default]
    Active,
    Paused,
    Completed,
}

impl ScheduledTaskLifecycleStatus {
    /// Returns the canonical `snake_case` SQLite column value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Completed => "completed",
        }
    }

    /// Parses a persisted SQLite column value into its typed lifecycle status.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "paused" => Some(Self::Paused),
            "completed" => Some(Self::Completed),
            _ => None,
        }
    }
}

/// Origin of a single scheduled task execution record.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskRunTrigger {
    Scheduled,
    Manual,
}

impl ScheduledTaskRunTrigger {
    /// Returns the canonical `snake_case` SQLite column value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::Manual => "manual",
        }
    }

    /// Parses a persisted SQLite column value into its typed trigger kind.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "scheduled" => Some(Self::Scheduled),
            "manual" => Some(Self::Manual),
            _ => None,
        }
    }
}

/// Terminal or active status of a single scheduled task execution record.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskRunStatus {
    Running,
    Succeeded,
    Failed,
    Skipped,
    Interrupted,
}

impl ScheduledTaskRunStatus {
    /// Returns the canonical `snake_case` SQLite column value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
            Self::Interrupted => "interrupted",
        }
    }

    /// Parses a persisted SQLite column value into its typed run status.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "skipped" => Some(Self::Skipped),
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

/// Structured reason recorded when a scheduled run is skipped without invoking the agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ScheduledTaskSkipReason {
    MissedWindow,
    GateExitNonZero,
    ThreadBusy,
    WorkspaceUnavailable,
    ProviderUnavailable,
}

impl ScheduledTaskSkipReason {
    /// Returns the canonical `snake_case` SQLite column value.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MissedWindow => "missed_window",
            Self::GateExitNonZero => "gate_exit_non_zero",
            Self::ThreadBusy => "thread_busy",
            Self::WorkspaceUnavailable => "workspace_unavailable",
            Self::ProviderUnavailable => "provider_unavailable",
        }
    }

    /// Parses a persisted SQLite column value into its typed skip reason.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "missed_window" => Some(Self::MissedWindow),
            "gate_exit_non_zero" => Some(Self::GateExitNonZero),
            "thread_busy" => Some(Self::ThreadBusy),
            "workspace_unavailable" => Some(Self::WorkspaceUnavailable),
            "provider_unavailable" => Some(Self::ProviderUnavailable),
            _ => None,
        }
    }
}

/// Persisted scheduled task definition enriched with its owning workspace name and path.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: String,
    pub workspace_path: String,
    pub title: String,
    pub prompt: String,
    pub rich_prompt_json: Option<String>,
    pub references: Vec<WorkspaceReference>,
    pub enabled: bool,
    pub lifecycle_status: ScheduledTaskLifecycleStatus,
    pub schedule: TaskSchedule,
    pub destination_mode: ScheduledTaskDestinationMode,
    pub bound_thread_id: Option<Uuid>,
    pub worktree_config: ScheduledTaskWorktreeConfig,
    pub provider: String,
    pub instance_id: String,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub permission_mode: PermissionMode,
    pub gate_command: Option<String>,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_run_status: Option<ScheduledTaskRunStatus>,
    pub last_run_error_message: Option<String>,
    pub scheduled_run_count: u64,
    pub manual_run_count: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Persisted run ledger row joined with optional token usage and elapsed duration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskRun {
    pub id: Uuid,
    pub task_id: Uuid,
    pub trigger_kind: ScheduledTaskRunTrigger,
    pub scheduled_at: Option<i64>,
    pub status: ScheduledTaskRunStatus,
    pub skip_reason: Option<ScheduledTaskSkipReason>,
    pub gate_exit_code: Option<i32>,
    pub gate_output: Option<String>,
    pub error_message: Option<String>,
    pub thread_id: Option<Uuid>,
    pub turn_id: Option<Uuid>,
    pub total_tokens: Option<u64>,
    pub duration_ms: Option<u64>,
    pub started_at: i64,
    pub completed_at: Option<i64>,
}

/// Request payload creating a new local scheduled task.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduledTaskInput {
    pub workspace_id: Uuid,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    pub schedule: TaskSchedule,
    #[serde(default)]
    pub destination_mode: ScheduledTaskDestinationMode,
    #[serde(default)]
    pub worktree_config: ScheduledTaskWorktreeConfig,
    pub instance_id: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub gate_command: Option<String>,
    #[serde(default = "default_enabled_true")]
    pub enabled: bool,
}

/// Request payload updating an existing local scheduled task definition.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScheduledTaskInput {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    pub schedule: TaskSchedule,
    #[serde(default)]
    pub destination_mode: ScheduledTaskDestinationMode,
    #[serde(default)]
    pub worktree_config: ScheduledTaskWorktreeConfig,
    pub instance_id: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub gate_command: Option<String>,
    #[serde(default = "default_enabled_true")]
    pub enabled: bool,
}

/// Returns `true` as the default value for `enabled` fields in create/update inputs.
const fn default_enabled_true() -> bool {
    true
}

/// Configurable bounds and timeouts injected into `ScheduledTaskService` (tests may tighten limits).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScheduledTaskPolicy {
    pub max_tasks: usize,
    pub max_runs_per_task: usize,
    pub retention_days: i64,
    pub misfire_grace_ms: i64,
    pub gate_timeout: Duration,
    pub worktree_setup_timeout: Duration,
    pub gate_output_max_bytes: usize,
}

impl Default for ScheduledTaskPolicy {
    /// Returns the production scheduled-task limits and timeouts defined in ADR 0020.
    fn default() -> Self {
        Self {
            max_tasks: MAX_SCHEDULED_TASKS,
            max_runs_per_task: MAX_RUNS_PER_SCHEDULED_TASK,
            retention_days: SCHEDULED_TASK_RUN_RETENTION_DAYS,
            misfire_grace_ms: SCHEDULED_TASK_MISFIRE_GRACE_MS,
            gate_timeout: Duration::from_millis(SCHEDULED_TASK_GATE_TIMEOUT_MS),
            worktree_setup_timeout: Duration::from_millis(SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS),
            gate_output_max_bytes: SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
        }
    }
}
