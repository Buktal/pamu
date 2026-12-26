//! Typed error domain for local scheduled tasks mapped exhaustively to `CommandFailureCode`.

use crate::host_contracts::CommandFailureCode;

/// Failure variants owned by `ScheduledTaskService` and scheduled-task SQLite persistence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ScheduledTaskError {
    #[error("Scheduled task not found")]
    NotFound,
    #[error("Scheduled task limit reached (max {})", crate::MAX_SCHEDULED_TASKS)]
    LimitReached,
    #[error("Scheduled task title cannot be empty")]
    EmptyTitle,
    #[error(
        "Scheduled task title cannot exceed {} characters",
        crate::MAX_SCHEDULED_TASK_TITLE_CHARS
    )]
    TitleTooLong,
    #[error("Scheduled task prompt or schedule configuration is invalid")]
    InvalidSchedule,
    #[error("One-time scheduled task must be set in the future")]
    PastOnceTime,
    #[error("Pre-check command is invalid or exceeds the maximum length")]
    InvalidGateCommand,
    #[error("Scheduled task is already executing")]
    AlreadyRunning,
}

impl ScheduledTaskError {
    /// Maps this error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::ScheduledTaskNotFound,
            Self::LimitReached => CommandFailureCode::ScheduledTaskLimitReached,
            Self::EmptyTitle => CommandFailureCode::ScheduledTaskEmptyTitle,
            Self::TitleTooLong => CommandFailureCode::ScheduledTaskTitleTooLong,
            Self::InvalidSchedule => CommandFailureCode::ScheduledTaskInvalidSchedule,
            Self::PastOnceTime => CommandFailureCode::ScheduledTaskPastOnceTime,
            Self::InvalidGateCommand => CommandFailureCode::ScheduledTaskInvalidGateCommand,
            Self::AlreadyRunning => CommandFailureCode::ScheduledTaskAlreadyRunning,
        }
    }

    /// Returns a controlled static English summary safe for logs and IPC failure envelopes.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "Scheduled task not found",
            Self::LimitReached => "Scheduled task limit reached (max 100)",
            Self::EmptyTitle => "Scheduled task title cannot be empty",
            Self::TitleTooLong => "Scheduled task title cannot exceed 120 characters",
            Self::InvalidSchedule => "Scheduled task schedule or prompt is invalid",
            Self::PastOnceTime => "One-time scheduled task must be set in the future",
            Self::InvalidGateCommand => "Pre-check command is invalid or too long",
            Self::AlreadyRunning => "Scheduled task is already running",
        }
    }
}
