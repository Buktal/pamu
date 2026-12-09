//! Structured failure enum for native session operations (compaction, forking,
//! native session import, read-only subagent control, and provider instance switching).

use uuid::Uuid;

use crate::host_contracts::CommandFailureCode;

/// Failures raised by native session operations, mapped exhaustively to stable `CommandFailureCode`s.
#[derive(Debug, thiserror::Error)]
pub enum SessionOpsError {
    #[error("Provider does not support context compaction")]
    CompactionUnsupported,
    #[error("Cannot compact a thread with no completed conversation history")]
    CompactionEmptyThread,
    #[error("A context compaction is already queued for this thread")]
    CompactionAlreadyQueued,
    #[error("A context compaction is already in progress for this thread")]
    CompactionInProgress,
    #[error("Context compaction timed out: {0}")]
    CompactionTimeout(String),
    #[error("Context compaction failed: {0}")]
    CompactionFailed(String),

    #[error("Provider does not support native session forking")]
    ForkUnsupported,
    #[error("Provider does not support forking at an earlier historical turn")]
    ForkAtTurnUnsupported,
    #[error("Cannot fork a thread while a turn is still active")]
    ForkActiveTurnBlocked,
    #[error("Original provider instance for the selected turn is unavailable or deleted")]
    ForkSourceInstanceUnavailable,
    #[error("Original native session binding for the selected turn is missing")]
    ForkSourceBindingMissing,
    #[error("Native session fork timed out: {0}")]
    ForkTimeout(String),
    #[error("Native session fork failed: {0}")]
    ForkFailed(String),

    #[error("Provider does not support listing external native sessions")]
    NativeSessionListUnsupported,
    #[error("External native session scan timed out: {0}")]
    NativeSessionScanTimeout(String),
    #[error("External native session is currently held by another process")]
    NativeSessionExternalLockHeld {
        pid: Option<u32>,
        process_name: Option<String>,
    },
    #[error("Native session not found: {0}")]
    NativeSessionNotFound(String),
    #[error("Native session is already owned by thread {thread_id}")]
    NativeSessionAlreadyBound { thread_id: Uuid },
    #[error("Native session import failed: {0}")]
    NativeSessionImportFailed(String),

    #[error("Subagent record not found")]
    SubagentNotFound,
    #[error("Provider does not support cancelling individual subagents")]
    SubagentCancelUnsupported,
    #[error("Subagent is no longer running")]
    SubagentNotRunning,

    #[error("Cannot switch provider instance while a turn or interaction request is active")]
    ProviderSwitchActiveTurnBlocked,
    #[error("Target provider instance is unavailable or disabled")]
    ProviderSwitchTargetUnavailable,
    #[error("Provider instance switch failed: {0}")]
    ProviderSwitchFailed(String),

    #[error("Context handoff record not found")]
    ContextHandoffNotFound,

    #[error("Session operation runtime handler is not yet enabled: {0}")]
    NotReady(&'static str),
}

impl SessionOpsError {
    /// Maps this error exhaustively to its stable machine-readable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::CompactionUnsupported => CommandFailureCode::CompactionUnsupported,
            Self::CompactionEmptyThread => CommandFailureCode::CompactionEmptyThread,
            Self::CompactionAlreadyQueued => CommandFailureCode::CompactionAlreadyQueued,
            Self::CompactionInProgress => CommandFailureCode::CompactionInProgress,
            Self::CompactionTimeout(_) => CommandFailureCode::CompactionTimeout,
            Self::CompactionFailed(_) => CommandFailureCode::CompactionFailed,
            Self::ForkUnsupported => CommandFailureCode::ForkUnsupported,
            Self::ForkAtTurnUnsupported => CommandFailureCode::ForkAtTurnUnsupported,
            Self::ForkActiveTurnBlocked => CommandFailureCode::ForkActiveTurnBlocked,
            Self::ForkSourceInstanceUnavailable => {
                CommandFailureCode::ForkSourceInstanceUnavailable
            }
            Self::ForkSourceBindingMissing => CommandFailureCode::ForkSourceBindingMissing,
            Self::ForkTimeout(_) => CommandFailureCode::ForkTimeout,
            Self::ForkFailed(_) => CommandFailureCode::ForkFailed,
            Self::NativeSessionListUnsupported => CommandFailureCode::NativeSessionListUnsupported,
            Self::NativeSessionScanTimeout(_) => CommandFailureCode::NativeSessionScanTimeout,
            Self::NativeSessionExternalLockHeld { .. } => {
                CommandFailureCode::NativeSessionExternalLockHeld
            }
            Self::NativeSessionNotFound(_) => CommandFailureCode::NativeSessionNotFound,
            Self::NativeSessionAlreadyBound { .. } => CommandFailureCode::NativeSessionAlreadyBound,
            Self::NativeSessionImportFailed(_) => CommandFailureCode::NativeSessionImportFailed,
            Self::SubagentNotFound => CommandFailureCode::SubagentNotFound,
            Self::SubagentCancelUnsupported => CommandFailureCode::SubagentCancelUnsupported,
            Self::SubagentNotRunning => CommandFailureCode::SubagentNotRunning,
            Self::ProviderSwitchActiveTurnBlocked => {
                CommandFailureCode::ProviderSwitchActiveTurnBlocked
            }
            Self::ProviderSwitchTargetUnavailable => {
                CommandFailureCode::ProviderSwitchTargetUnavailable
            }
            Self::ProviderSwitchFailed(_) => CommandFailureCode::ProviderSwitchFailed,
            Self::ContextHandoffNotFound => CommandFailureCode::ContextHandoffNotFound,
            Self::NotReady(_) => CommandFailureCode::SessionOperationNotReady,
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths, identifiers, and subprocess prose.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::CompactionUnsupported => "Provider does not support context compaction",
            Self::CompactionEmptyThread => "Cannot compact an empty thread",
            Self::CompactionAlreadyQueued => "Context compaction is already queued for this thread",
            Self::CompactionInProgress => "Context compaction is already in progress",
            Self::CompactionTimeout(_) => "Context compaction timed out",
            Self::CompactionFailed(_) => "Context compaction failed",
            Self::ForkUnsupported => "Provider does not support native session forking",
            Self::ForkAtTurnUnsupported => {
                "Provider does not support forking from a historical turn"
            }
            Self::ForkActiveTurnBlocked => "Cannot fork while a turn is active",
            Self::ForkSourceInstanceUnavailable => {
                "Original provider instance for the selected turn is unavailable"
            }
            Self::ForkSourceBindingMissing => {
                "Original native session binding for the selected turn is missing"
            }
            Self::ForkTimeout(_) => "Native session fork timed out",
            Self::ForkFailed(_) => "Native session fork failed",
            Self::NativeSessionListUnsupported => {
                "Provider does not support listing external native sessions"
            }
            Self::NativeSessionScanTimeout(_) => "External native session scan timed out",
            Self::NativeSessionExternalLockHeld { .. } => {
                "External native session is currently held by another process"
            }
            Self::NativeSessionNotFound(_) => "External native session not found",
            Self::NativeSessionAlreadyBound { .. } => {
                "Native session is already bound to another thread"
            }
            Self::NativeSessionImportFailed(_) => "Failed to import external native session",
            Self::SubagentNotFound => "Subagent record not found",
            Self::SubagentCancelUnsupported => {
                "Provider does not support cancelling individual subagents"
            }
            Self::SubagentNotRunning => "Subagent is no longer running",
            Self::ProviderSwitchActiveTurnBlocked => {
                "Cannot switch provider while a turn or interaction is active"
            }
            Self::ProviderSwitchTargetUnavailable => {
                "Target provider instance is unavailable or disabled"
            }
            Self::ProviderSwitchFailed(_) => "Failed to switch provider instance",
            Self::ContextHandoffNotFound => "Context handoff record not found",
            Self::NotReady(_) => "Session operation is not yet enabled",
        }
    }
}
