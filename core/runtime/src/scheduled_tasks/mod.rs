//! Host-independent sibling `ScheduledTaskService` owning persistent local scheduled tasks,
//! `jiff`-backed trigger evaluation, supervised pre-check execution, three-mode thread dispatch,
//! bounded run history, and clean ephemeral worktree reclamation.

mod error;
mod execution_target;
mod gate;
mod model;
mod runner;
mod schedule;
mod service;

#[cfg(test)]
mod tests;

pub use self::error::ScheduledTaskError;
pub use self::gate::{GateOutcome, run_gate_command};
pub use self::model::{
    CreateScheduledTaskInput, ScheduledTask, ScheduledTaskDestinationMode,
    ScheduledTaskLifecycleStatus, ScheduledTaskPolicy, ScheduledTaskRun, ScheduledTaskRunStatus,
    ScheduledTaskRunTrigger, ScheduledTaskSkipReason, ScheduledTaskWorktreeConfig, TaskSchedule,
    UpdateScheduledTaskInput,
};
pub use self::schedule::{
    compute_next_run_at, current_local_timezone_signature, normalize_and_validate_gate_command,
    normalize_and_validate_schedule, normalize_and_validate_task_title, validate_task_prompt,
    validate_task_rich_payload,
};
pub use self::service::ScheduledTaskService;

/// Maximum persisted scheduled task definitions across all workspaces.
pub const MAX_SCHEDULED_TASKS: usize = 100;

/// Maximum run history records retained per scheduled task.
pub const MAX_RUNS_PER_SCHEDULED_TASK: usize = 100;

/// Maximum age in days for persisted scheduled task run history records.
pub const SCHEDULED_TASK_RUN_RETENTION_DAYS: i64 = 90;

/// Minimum allowed recurring interval between scheduled task triggers (60 seconds).
pub const MIN_SCHEDULE_INTERVAL_MS: i64 = 60_000;

/// Maximum lateness allowed for catching up one missed scheduled run (15 minutes).
pub const SCHEDULED_TASK_MISFIRE_GRACE_MS: i64 = 900_000;

/// Stabilization delay after OS sleep/wake jumps before launching scheduled runs (15 seconds).
pub const SCHEDULED_TASK_WAKE_SETTLE_MS: u64 = 15_000;

/// Execution timeout enforced on optional pre-check commands (60 seconds).
pub const SCHEDULED_TASK_GATE_TIMEOUT_MS: u64 = 60_000;

/// Execution timeout enforced on ephemeral managed worktree setup hooks (120 seconds).
pub const SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS: u64 = 120_000;

/// Maximum captured UTF-8 bytes of scrubbed pre-check command output (8 KiB).
pub const SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES: usize = 8_192;

/// Maximum Unicode scalar characters permitted in a scheduled task title.
pub const MAX_SCHEDULED_TASK_TITLE_CHARS: usize = 120;

/// Maximum UTF-8 bytes permitted in a scheduled task prompt body.
pub const MAX_SCHEDULED_TASK_PROMPT_BYTES: usize = 262_144;

/// Maximum UTF-8 bytes permitted in a serialized Lexical rich prompt document.
pub const MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES: usize = 524_288;

/// Maximum workspace `@` references stored on a single scheduled task.
pub const MAX_SCHEDULED_TASK_REFERENCES: usize = 64;

/// Maximum JSON recursion depth when scanning scheduled-task Lexical drafts for skill pills.
pub const MAX_RICH_PROMPT_SCAN_DEPTH: usize = 32;

/// Maximum Unicode scalar characters permitted in a pre-check shell command.
pub const MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS: usize = 2_048;
