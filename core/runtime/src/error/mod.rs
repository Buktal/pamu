//! Subsystem runtime error families and top-level `RuntimeError` aggregator.
//! Each subsystem error maps exhaustively to a stable `CommandFailureCode` and a controlled static
//! summary string so logs and IPC failure envelopes never leak dynamic paths or secrets.

mod detail;
mod storage;

pub use self::storage::StorageError;
use pamu_provider_api::ProviderError;

use crate::host_contracts::CommandFailureCode;
pub use crate::session_ops::SessionOpsError;

/// Failure variants owned by workspace file browsing, reference validation, preview, and editing.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceFileError {
    #[error("Workspace path is outside the workspace boundary or not permitted")]
    InvalidPath,
    #[error("Search query is invalid or exceeds the maximum length")]
    InvalidQuery,
    #[error("Workspace file or directory was not found")]
    EntryNotFound,
    #[error("A workspace file or directory already exists at the target path")]
    EntryAlreadyExists,
    #[error("Target path is not a directory")]
    PathNotDirectory,
    #[error("Target path is not a file")]
    PathNotFile,
    #[error("Workspace file or directory could not be read")]
    EntryUnreadable,
    #[error("Workspace file was modified on disk since it was last read")]
    Conflict,
    #[error("Workspace file exceeds the 8 MiB inline editing limit")]
    FileTooLarge,
    #[error("Workspace file could not be written")]
    EntryUnwritable,
}

impl WorkspaceFileError {
    /// Maps this workspace file error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::InvalidPath => CommandFailureCode::InvalidWorkspacePath,
            Self::InvalidQuery => CommandFailureCode::HostCommandFailed,
            Self::EntryNotFound => CommandFailureCode::WorkspaceEntryNotFound,
            Self::EntryAlreadyExists => CommandFailureCode::WorkspaceEntryAlreadyExists,
            Self::PathNotDirectory => CommandFailureCode::WorkspacePathNotDirectory,
            Self::PathNotFile => CommandFailureCode::WorkspacePathNotFile,
            Self::EntryUnreadable => CommandFailureCode::WorkspaceEntryUnreadable,
            Self::Conflict => CommandFailureCode::WorkspaceFileConflict,
            Self::FileTooLarge => CommandFailureCode::WorkspaceWriteTooLarge,
            Self::EntryUnwritable => CommandFailureCode::WorkspaceEntryUnwritable,
        }
    }

    /// Returns a controlled static English summary safe for diagnostics and IPC fallback display.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::InvalidPath => "Workspace path is invalid or out of bounds",
            Self::InvalidQuery => "Search query is invalid or exceeds the maximum length",
            Self::EntryNotFound => "Workspace file or directory does not exist",
            Self::EntryAlreadyExists => {
                "A workspace file or directory already exists at the target path"
            }
            Self::PathNotDirectory => "Target path is not a directory",
            Self::PathNotFile => "Target path is not a file",
            Self::EntryUnreadable => "Unable to read workspace file or directory",
            Self::Conflict => "Workspace file was modified on disk since it was last read",
            Self::FileTooLarge => "Workspace file exceeds the 8 MiB inline editing limit",
            Self::EntryUnwritable => "Unable to write workspace file",
        }
    }
}

/// Failure variants owned by local Git inspection, staging, commit, and branch mutations.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("Local git CLI is not available in the current environment")]
    Unavailable,
    #[error("Current workspace is not inside a Git repository")]
    NotRepository,
    #[error("Invalid or out-of-bounds Git file path: {0}")]
    InvalidPath(String),
    #[error("Commit message cannot be empty")]
    EmptyCommitMessage,
    #[error("Git index is locked by another process (index.lock); retry shortly")]
    IndexLocked,
    #[error("Git operation failed: {0}")]
    CommandFailed(String),
    #[error("No Git remote is configured for this repository")]
    NoRemote,
    #[error("Cannot push from a detached HEAD state")]
    DetachedHead,
    #[error("Explicit confirmation is required before pushing to the default branch")]
    PushDefaultBranchConfirmationRequired,
    #[error("Git remote authentication failed")]
    PushAuthFailed,
    #[error("Permission denied while pushing to the Git remote")]
    PushPermissionDenied,
    #[error("Remote rejected push because the branch is behind (non-fast-forward)")]
    PushNonFastForward,
    #[error("Remote rejected the Git push")]
    PushRemoteRejected,
    #[error("Git push timed out")]
    PushTimeout,
    #[error("Git push was cancelled")]
    PushCancelled,
    #[error("Git push failed: {0}")]
    PushFailed(String),
}

impl GitError {
    /// Maps this Git error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::Unavailable => CommandFailureCode::GitUnavailable,
            Self::NotRepository => CommandFailureCode::GitNotRepository,
            Self::InvalidPath(_) => CommandFailureCode::GitInvalidPath,
            Self::EmptyCommitMessage => CommandFailureCode::GitEmptyCommitMessage,
            Self::IndexLocked => CommandFailureCode::GitIndexLocked,
            Self::CommandFailed(_) => CommandFailureCode::GitCommandFailed,
            Self::NoRemote => CommandFailureCode::GitPushNoRemote,
            Self::DetachedHead => CommandFailureCode::GitPushDetachedHead,
            Self::PushDefaultBranchConfirmationRequired => {
                CommandFailureCode::GitPushDefaultBranchConfirmationRequired
            }
            Self::PushAuthFailed => CommandFailureCode::GitPushAuthFailed,
            Self::PushPermissionDenied => CommandFailureCode::GitPushPermissionDenied,
            Self::PushNonFastForward => CommandFailureCode::GitPushNonFastForward,
            Self::PushRemoteRejected => CommandFailureCode::GitPushRemoteRejected,
            Self::PushTimeout => CommandFailureCode::GitPushTimeout,
            Self::PushCancelled => CommandFailureCode::GitPushCancelled,
            Self::PushFailed(_) => CommandFailureCode::GitPushFailed,
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths and subprocess output.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::Unavailable => "Local git CLI is unavailable",
            Self::NotRepository => "Workspace is not inside a Git repository",
            Self::InvalidPath(_) => "Invalid or out-of-bounds Git file path",
            Self::EmptyCommitMessage => "Commit message cannot be empty",
            Self::IndexLocked => "Git index is locked (index.lock)",
            Self::CommandFailed(_) => "Git operation failed",
            Self::NoRemote => "No Git remote is configured for this repository",
            Self::DetachedHead => "Cannot push from a detached HEAD state",
            Self::PushDefaultBranchConfirmationRequired => {
                "Explicit confirmation is required before pushing to the default branch"
            }
            Self::PushAuthFailed => "Git remote authentication failed",
            Self::PushPermissionDenied => "Permission denied while pushing to the Git remote",
            Self::PushNonFastForward => "Remote rejected push because the branch is behind",
            Self::PushRemoteRejected => "Remote rejected the Git push",
            Self::PushTimeout => "Git push timed out",
            Self::PushCancelled => "Git push was cancelled",
            Self::PushFailed(_) => "Git push failed",
        }
    }
}

/// Failure variants owned by the integrated PTY terminal manager and session lifecycle.
#[derive(Debug, thiserror::Error)]
pub enum TerminalError {
    #[error("Terminal session not found")]
    NotFound,
    #[error("Terminal session is not currently running")]
    NotRunning,
    #[error(
        "Global active terminal limit reached (max {})",
        crate::MAX_ACTIVE_TERMINALS_GLOBAL
    )]
    GlobalLimitReached,
    #[error("Single terminal write exceeds the 64 KiB limit")]
    WriteTooLarge,
    #[error("Terminal grid dimensions are invalid")]
    InvalidSize,
    #[error("Terminal shell configuration is invalid: {0}")]
    InvalidShell(String),
    #[error("Failed to spawn terminal process: {0}")]
    SpawnFailed(String),
}

impl TerminalError {
    /// Maps this terminal error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::TerminalNotFound,
            Self::NotRunning => CommandFailureCode::TerminalNotRunning,
            Self::GlobalLimitReached => CommandFailureCode::TerminalGlobalLimitReached,
            Self::WriteTooLarge => CommandFailureCode::TerminalWriteTooLarge,
            Self::InvalidSize => CommandFailureCode::TerminalInvalidSize,
            Self::InvalidShell(_) => CommandFailureCode::TerminalInvalidShell,
            Self::SpawnFailed(_) => CommandFailureCode::TerminalSpawnFailed,
        }
    }

    /// Returns a controlled static English summary dropping shell paths and OS spawn diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "Terminal session not found",
            Self::NotRunning => "Terminal session is not running",
            Self::GlobalLimitReached => "Global active terminal limit reached",
            Self::WriteTooLarge => "Terminal input exceeds the 64 KiB limit",
            Self::InvalidSize => "Terminal dimensions are invalid",
            Self::InvalidShell(_) => "Terminal shell configuration is invalid",
            Self::SpawnFailed(_) => "Failed to start terminal process",
        }
    }
}

/// Failure variants owned by turn attachment staging, claiming, and preview lookup.
#[derive(Debug, thiserror::Error)]
pub enum AttachmentError {
    #[error("A single submission can include at most 32 attachments")]
    CountLimitExceeded,
    #[error("Total attachment size for a single submission cannot exceed 50 MiB")]
    SizeLimitExceeded,
    #[error("Pending attachment does not exist or has expired")]
    NotFound,
    #[error("Attachment staging was cancelled")]
    Cancelled,
    #[error("Invalid attachment: {0}")]
    Invalid(String),
}

impl AttachmentError {
    /// Maps this attachment error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::CountLimitExceeded => CommandFailureCode::AttachmentCountLimitExceeded,
            Self::SizeLimitExceeded => CommandFailureCode::AttachmentSizeLimitExceeded,
            Self::NotFound => CommandFailureCode::AttachmentNotFound,
            Self::Cancelled => CommandFailureCode::AttachmentCancelled,
            Self::Invalid(_) => CommandFailureCode::AttachmentInvalid,
        }
    }

    /// Returns a controlled static English summary dropping local filenames and OS error text.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::CountLimitExceeded => "Attachment count limit exceeded (max 32)",
            Self::SizeLimitExceeded => "Total attachment size exceeds the 50 MiB limit",
            Self::NotFound => "Pending attachment does not exist or has expired",
            Self::Cancelled => "Attachment staging was cancelled",
            Self::Invalid(_) => "Attachment is invalid or unreadable",
        }
    }
}

/// Failure variants owned by runtime core orchestration: providers, workspaces, threads, turns, and interactions.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeCoreError {
    #[error("Provider is not registered: {0}")]
    UnknownProvider(String),
    #[error("Provider instance not found: {0}")]
    ProviderInstanceNotFound(String),
    #[error(
        "Provider instance ({0}) bound to this thread has been deleted; history remains read-only"
    )]
    ProviderInstanceDeleted(String),
    #[error("Provider instance ({0}) is disabled; enable it in settings before sending messages")]
    ProviderInstanceDisabled(String),
    #[error("Provider instance configuration is invalid: {0}")]
    ProviderInstanceInvalid(String),
    #[error("Provider authentication failed: {0}")]
    ProviderAuthFailed(String),
    #[error("Thread not found")]
    ThreadNotFound,
    #[error("Thread already has an active turn in progress")]
    TurnInProgress,
    #[error("Turn has already finished or does not exist")]
    TurnNotActive,
    #[error("Subagent has already finished or does not exist")]
    SubagentNotActive,
    #[error("This provider or subagent does not support individual cancellation")]
    SubagentCancelUnsupported,
    #[error("Turn not found")]
    TurnNotFound,
    #[error("Turn item not found or has no on-demand detail")]
    TurnItemNotFound,
    #[error("Interaction request is already closed or does not exist")]
    RequestClosed,
    #[error("Reply does not match the pending interaction request")]
    InvalidReply,
    #[error("Message cannot be empty")]
    EmptyMessage,
    #[error("Follow-up queue limit reached (max 64)")]
    FollowupQueueFull,
    #[error("Queued follow-up message not found")]
    FollowupNotFound,
    #[error("Follow-up message payload is invalid or exceeds size limits")]
    InvalidFollowupPayload,
    #[error("This provider does not support mid-turn steering")]
    SteerNotSupported,
    #[error("Mid-turn guidance limit reached for this turn (max 16)")]
    SteerLimitReached,
    #[error("Mid-turn guidance payload is invalid or exceeds size limits")]
    InvalidSteerPayload,
    #[error("AI text generation was cancelled")]
    TextGenerationCancelled,
    #[error("Thread title cannot be empty")]
    EmptyThreadTitle,
    #[error("Thread title cannot exceed 120 characters")]
    ThreadTitleTooLong,
    #[error("Archived threads cannot be pinned")]
    ArchivedThreadCannotPin,
    #[error("Cannot archive a thread with an active turn or pending interaction")]
    ActiveTurnCannotArchive,
    #[error("Archived threads are read-only; restore the thread before sending messages")]
    ArchivedThreadReadOnly,
    #[error("Command ID was already used for a different message")]
    CommandConflict,
    #[error("Workspace directory not found or invalid")]
    WorkspaceNotFound,
    #[error("Registered workspace limit has been reached")]
    WorkspaceLimitReached,
    #[error("Execution root is invalid or does not belong to the workspace")]
    InvalidExecutionRoot,
    #[error("Worktree execution root is no longer available on disk")]
    WorktreeRootUnavailable,
    #[error("Server URL must be a valid HTTP or HTTPS endpoint supported by this provider")]
    InvalidServerUrl,
    #[error("Path cannot be represented as UTF-8")]
    InvalidPath,
    #[error("Received native session does not match the current thread binding")]
    UnexpectedSession,
    #[error("Provider connection cannot accept commands right now")]
    ConnectionUnavailable,
    #[error("Pamu is shutting down")]
    ShuttingDown,
}

impl RuntimeCoreError {
    /// Maps this runtime core error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::UnknownProvider(_) => CommandFailureCode::UnknownProvider,
            Self::ProviderInstanceNotFound(_) => CommandFailureCode::ProviderInstanceNotFound,
            Self::ProviderInstanceDeleted(_) => CommandFailureCode::ProviderInstanceDeleted,
            Self::ProviderInstanceDisabled(_) => CommandFailureCode::ProviderInstanceDisabled,
            Self::ProviderInstanceInvalid(_) => CommandFailureCode::ProviderInstanceInvalid,
            Self::ProviderAuthFailed(_) => CommandFailureCode::ProviderAuthFailed,
            Self::ThreadNotFound => CommandFailureCode::ThreadNotFound,
            Self::TurnInProgress => CommandFailureCode::TurnInProgress,
            Self::TurnNotActive => CommandFailureCode::TurnNotActive,
            Self::SubagentNotActive => CommandFailureCode::SubagentNotActive,
            Self::SubagentCancelUnsupported => CommandFailureCode::SubagentCancelUnsupported,
            Self::TurnNotFound => CommandFailureCode::TurnNotFound,
            Self::TurnItemNotFound => CommandFailureCode::TurnItemNotFound,
            Self::RequestClosed => CommandFailureCode::RequestClosed,
            Self::InvalidReply => CommandFailureCode::InvalidReply,
            Self::EmptyMessage => CommandFailureCode::EmptyMessage,
            Self::FollowupQueueFull => CommandFailureCode::FollowupQueueFull,
            Self::FollowupNotFound => CommandFailureCode::FollowupNotFound,
            Self::InvalidFollowupPayload => CommandFailureCode::InvalidFollowupPayload,
            Self::SteerNotSupported => CommandFailureCode::SteerNotSupported,
            Self::SteerLimitReached => CommandFailureCode::SteerLimitReached,
            Self::InvalidSteerPayload => CommandFailureCode::InvalidSteerPayload,
            Self::TextGenerationCancelled => CommandFailureCode::TextGenerationCancelled,
            Self::EmptyThreadTitle => CommandFailureCode::EmptyThreadTitle,
            Self::ThreadTitleTooLong => CommandFailureCode::ThreadTitleTooLong,
            Self::ArchivedThreadCannotPin => CommandFailureCode::ArchivedThreadCannotPin,
            Self::ActiveTurnCannotArchive => CommandFailureCode::ActiveTurnCannotArchive,
            Self::ArchivedThreadReadOnly => CommandFailureCode::ArchivedThreadReadOnly,
            Self::CommandConflict => CommandFailureCode::CommandConflict,
            Self::WorkspaceNotFound => CommandFailureCode::WorkspaceNotFound,
            Self::WorkspaceLimitReached => CommandFailureCode::WorkspaceLimitReached,
            Self::InvalidExecutionRoot => CommandFailureCode::InvalidExecutionRoot,
            Self::WorktreeRootUnavailable => CommandFailureCode::WorktreeRootUnavailable,
            Self::InvalidServerUrl => CommandFailureCode::InvalidServerUrl,
            Self::InvalidPath => CommandFailureCode::InvalidPath,
            Self::UnexpectedSession => CommandFailureCode::UnexpectedSession,
            Self::ConnectionUnavailable => CommandFailureCode::ConnectionUnavailable,
            Self::ShuttingDown => CommandFailureCode::ShuttingDown,
        }
    }

    /// Returns a controlled static English summary dropping dynamic identifiers and paths.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::UnknownProvider(_) => "Provider is not registered",
            Self::ProviderInstanceNotFound(_) => "Provider instance not found",
            Self::ProviderInstanceDeleted(_) => {
                "Provider instance bound to this thread was deleted; thread is read-only"
            }
            Self::ProviderInstanceDisabled(_) => {
                "Provider instance bound to this thread is disabled"
            }
            Self::ProviderInstanceInvalid(_) => "Provider instance configuration is invalid",
            Self::ProviderAuthFailed(_) => "Provider authentication failed",
            Self::ThreadNotFound => "Thread not found",
            Self::TurnInProgress => "Thread already has an active turn",
            Self::TurnNotActive => "Turn has already finished or does not exist",
            Self::SubagentNotActive => "Subagent has already finished or does not exist",
            Self::SubagentCancelUnsupported => {
                "This provider or subagent does not support individual cancellation"
            }
            Self::TurnNotFound => "Turn not found",
            Self::TurnItemNotFound => "Turn item not found or has no detail",
            Self::RequestClosed => "Interaction request is closed or does not exist",
            Self::InvalidReply => "Reply does not match the interaction request",
            Self::EmptyMessage => "Message cannot be empty",
            Self::FollowupQueueFull => "Follow-up queue limit reached (max 64)",
            Self::FollowupNotFound => "Queued follow-up message not found",
            Self::InvalidFollowupPayload => {
                "Follow-up message payload is invalid or exceeds size limits"
            }
            Self::SteerNotSupported => "This provider does not support mid-turn steering",
            Self::SteerLimitReached => "Mid-turn guidance limit reached for this turn (max 16)",
            Self::InvalidSteerPayload => {
                "Mid-turn guidance payload is invalid or exceeds size limits"
            }
            Self::TextGenerationCancelled => "AI text generation was cancelled",
            Self::EmptyThreadTitle => "Thread title cannot be empty",
            Self::ThreadTitleTooLong => "Thread title cannot exceed 120 characters",
            Self::ArchivedThreadCannotPin => "Archived threads cannot be pinned",
            Self::ActiveTurnCannotArchive => {
                "Cannot archive a thread with an active turn or pending interaction"
            }
            Self::ArchivedThreadReadOnly => "Archived threads are read-only",
            Self::CommandConflict => "Command ID was already used for another message",
            Self::WorkspaceNotFound => "Workspace directory not found or invalid",
            Self::WorkspaceLimitReached => "Registered workspace limit reached",
            Self::InvalidExecutionRoot => "Execution root is invalid for this workspace",
            Self::WorktreeRootUnavailable => "Worktree execution root is unavailable on disk",
            Self::InvalidServerUrl => "Invalid provider server URL",
            Self::InvalidPath => "Path is not valid UTF-8",
            Self::UnexpectedSession => "Native session does not match thread binding",
            Self::ConnectionUnavailable => "Provider connection is unavailable",
            Self::ShuttingDown => "Pamu is shutting down",
        }
    }

    /// Maps a typed `ProviderError` exhaustively into its corresponding `RuntimeCoreError`.
    pub fn from_provider_error(error: ProviderError) -> Self {
        match error {
            ProviderError::UnsupportedServerUrl | ProviderError::InvalidServerUrl(_) => {
                Self::InvalidServerUrl
            }
            ProviderError::InvalidConfig(msg)
            | ProviderError::ExecutableNotFound(msg)
            | ProviderError::ConnectionFailed(msg)
            | ProviderError::Protocol(msg) => Self::ProviderInstanceInvalid(msg),
            ProviderError::AuthFailed(msg) | ProviderError::UnsupportedAuthMethod(msg) => {
                Self::ProviderAuthFailed(msg)
            }
        }
    }
}

/// Failure variants owned by managed Git worktree lifecycle, removal gates, and recovery.
#[derive(Debug, thiserror::Error)]
pub enum WorktreeError {
    #[error("Target path is not a managed worktree of this workspace")]
    NotManaged,
    #[error("Selected start branch or commit is invalid for worktree creation")]
    InvalidStartRef,
    #[error("Selected start commit does not contain the workspace subdirectory")]
    StartRefMissingSubdir,
    #[error("Custom branch name does not satisfy Git branch naming rules")]
    InvalidBranchName,
    #[error("Target branch already exists or conflicts with an existing branch namespace")]
    BranchAlreadyExists,
    #[error("Local branch recorded for this thread no longer exists")]
    BranchNotFound,
    #[error("Local branch is already checked out in another worktree")]
    BranchInUse,
    #[error(
        "Managed worktree creation timed out after {} seconds and was rolled back",
        crate::WORKTREE_CREATE_TIMEOUT_SECS
    )]
    CreateTimeout,
    #[error("Managed worktree creation was cancelled")]
    CreateCancelled,
    #[error("Managed worktree is currently being removed")]
    Removing,
    #[error("Managed worktree is busy with an active turn or pending operation")]
    Busy,
    #[error("Managed worktree has uncommitted or untracked changes; force confirmation required")]
    Dirty,
    #[error("Managed worktree is locked; force confirmation required")]
    Locked,
    #[error("Managed worktree contains initialized submodules; force confirmation required")]
    HasSubmodules,
    #[error("Worktree setup script is unavailable or invalid: {0}")]
    SetupHookUnavailable(String),
    #[error("Failed to remove managed worktree: {0}")]
    RemovalFailed(String),
}

impl WorktreeError {
    /// Maps this managed worktree error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotManaged => CommandFailureCode::WorktreeNotManaged,
            Self::InvalidStartRef => CommandFailureCode::WorktreeInvalidStartRef,
            Self::StartRefMissingSubdir => CommandFailureCode::WorktreeStartRefMissingSubdir,
            Self::InvalidBranchName => CommandFailureCode::WorktreeInvalidBranchName,
            Self::BranchAlreadyExists => CommandFailureCode::WorktreeBranchAlreadyExists,
            Self::BranchNotFound => CommandFailureCode::WorktreeBranchNotFound,
            Self::BranchInUse => CommandFailureCode::WorktreeBranchInUse,
            Self::CreateTimeout => CommandFailureCode::WorktreeCreateTimeout,
            Self::CreateCancelled => CommandFailureCode::WorktreeCreateCancelled,
            Self::Removing => CommandFailureCode::WorktreeRemoving,
            Self::Busy => CommandFailureCode::WorktreeBusy,
            Self::Dirty => CommandFailureCode::WorktreeDirty,
            Self::Locked => CommandFailureCode::WorktreeLocked,
            Self::HasSubmodules => CommandFailureCode::WorktreeHasSubmodules,
            Self::SetupHookUnavailable(_) => CommandFailureCode::WorktreeSetupUnavailable,
            Self::RemovalFailed(_) => CommandFailureCode::WorktreeRemovalFailed,
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths and OS error strings.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotManaged => "Target path is not a managed worktree of this workspace",
            Self::InvalidStartRef => "Selected start branch or commit is invalid",
            Self::StartRefMissingSubdir => {
                "Start commit does not contain the workspace subdirectory"
            }
            Self::InvalidBranchName => "Custom branch name is invalid",
            Self::BranchAlreadyExists => "Target branch already exists or conflicts",
            Self::BranchNotFound => "Recorded local branch no longer exists",
            Self::BranchInUse => "Local branch is already checked out in another worktree",
            Self::CreateTimeout => "Managed worktree creation timed out and was rolled back",
            Self::CreateCancelled => "Managed worktree creation was cancelled",
            Self::Removing => "Managed worktree is being removed",
            Self::Busy => "Managed worktree is busy and cannot be removed",
            Self::Dirty => "Managed worktree has uncommitted changes",
            Self::Locked => "Managed worktree is locked",
            Self::HasSubmodules => "Managed worktree contains initialized submodules",
            Self::SetupHookUnavailable(_) => "Worktree setup script is unavailable or invalid",
            Self::RemovalFailed(_) => "Failed to remove managed worktree",
        }
    }
}

/// Failure variants owned by workspace checkpoint inspection, restore preview, and transactional restore.
#[derive(Debug, thiserror::Error)]
pub enum CheckpointError {
    #[error("Workspace checkpoint record not found")]
    NotFound,
    #[error("Workspace checkpoint for this turn is unavailable or has been pruned")]
    Unavailable,
    #[error("Select at least one file before restoring a checkpoint")]
    SelectionEmpty,
    #[error("Selected files have external modifications; explicit overwrite confirmation required")]
    ConflictConfirmationRequired,
    #[error("Checkpoint restore is blocked by active work in the thread or execution root")]
    RestoreBlocked,
    #[error("Workspace checkpoint restore failed: {0}")]
    RestoreFailed(String),
    #[error("Workspace checkpoint operation timed out: {0}")]
    Timeout(String),
}

impl CheckpointError {
    /// Maps this checkpoint error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::CheckpointNotFound,
            Self::Unavailable => CommandFailureCode::CheckpointUnavailable,
            Self::SelectionEmpty => CommandFailureCode::CheckpointSelectionEmpty,
            Self::ConflictConfirmationRequired => {
                CommandFailureCode::CheckpointConflictConfirmationRequired
            }
            Self::RestoreBlocked => CommandFailureCode::CheckpointRestoreBlocked,
            Self::RestoreFailed(_) | Self::Timeout(_) => {
                CommandFailureCode::CheckpointRestoreFailed
            }
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths and subprocess diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "Workspace checkpoint record not found",
            Self::Unavailable => "Workspace checkpoint for this turn is unavailable",
            Self::SelectionEmpty => "No files were selected for checkpoint restore",
            Self::ConflictConfirmationRequired => {
                "Selected files have external modifications and require overwrite confirmation"
            }
            Self::RestoreBlocked => "Checkpoint restore is blocked by active work",
            Self::RestoreFailed(_) => "Workspace checkpoint restore failed",
            Self::Timeout(_) => "Workspace checkpoint operation timed out",
        }
    }
}

/// Failure variants owned by pull request delivery, review/check queries, and thread linking.
#[derive(Debug, thiserror::Error)]
pub enum PullRequestError {
    #[error("Pull request integration is not supported for this remote host")]
    UnsupportedHost,
    #[error("GitHub CLI (gh) is not installed on this machine")]
    GhNotInstalled,
    #[error("GitHub CLI (gh) is not authenticated for this host")]
    GhUnauthenticated,
    #[error("GitLab CLI (glab) is not installed on this machine")]
    GlabNotInstalled,
    #[error("GitLab CLI (glab) is not authenticated for this host")]
    GlabUnauthenticated,
    #[error("Hosting CLI lacks permission for this pull request operation")]
    PermissionDenied,
    #[error("Branch must be pushed to a remote before creating a pull request")]
    BranchNotPushed,
    #[error("Pull request head branch cannot match the target base branch")]
    HeadEqualsBase,
    #[error("Pull request title cannot be empty")]
    EmptyTitle,
    #[error("Pull request provider command timed out: {0}")]
    Timeout(String),
    #[error("Pull request provider command failed: {0}")]
    CommandFailed(String),
}

impl PullRequestError {
    /// Maps this pull request error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::UnsupportedHost => CommandFailureCode::PullRequestUnsupportedHost,
            Self::GhNotInstalled => CommandFailureCode::PullRequestGhNotInstalled,
            Self::GhUnauthenticated => CommandFailureCode::PullRequestGhUnauthenticated,
            Self::GlabNotInstalled => CommandFailureCode::PullRequestGlabNotInstalled,
            Self::GlabUnauthenticated => CommandFailureCode::PullRequestGlabUnauthenticated,
            Self::PermissionDenied => CommandFailureCode::PullRequestPermissionDenied,
            Self::BranchNotPushed => CommandFailureCode::PullRequestBranchNotPushed,
            Self::HeadEqualsBase => CommandFailureCode::PullRequestHeadEqualsBase,
            Self::EmptyTitle => CommandFailureCode::PullRequestEmptyTitle,
            Self::Timeout(_) => CommandFailureCode::PullRequestTimeout,
            Self::CommandFailed(_) => CommandFailureCode::PullRequestCommandFailed,
        }
    }

    /// Returns a controlled static English summary dropping dynamic paths and subprocess diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::UnsupportedHost => "Pull request integration is not supported for this host",
            Self::GhNotInstalled => "GitHub CLI (gh) is not installed",
            Self::GhUnauthenticated => "GitHub CLI (gh) is not authenticated for this host",
            Self::GlabNotInstalled => "GitLab CLI (glab) is not installed",
            Self::GlabUnauthenticated => "GitLab CLI (glab) is not authenticated for this host",
            Self::PermissionDenied => "Hosting CLI lacks permission for this operation",
            Self::BranchNotPushed => "Branch must be pushed before creating a pull request",
            Self::HeadEqualsBase => "Pull request head branch cannot match base branch",
            Self::EmptyTitle => "Pull request title cannot be empty",
            Self::Timeout(_) => "Pull request command timed out",
            Self::CommandFailed(_) => "Pull request command failed",
        }
    }
}

/// Failure variants owned by workspace extension discovery and external MCP control plane.
#[derive(Debug, thiserror::Error)]
pub enum ExtensionsError {
    #[error("User external MCP configuration limit reached (max 64)")]
    ExternalMcpLimitReached,
    #[error("External MCP server not found: {0}")]
    NotFound(String),
    #[error("External MCP or extension configuration is invalid: {0}")]
    InvalidConfig(String),
    #[error("External MCP server is disabled; enable it before retrying")]
    Disabled,
    #[error("External MCP probe failed: {0}")]
    ProbeFailed(String),
    #[error("External MCP probe timed out")]
    ProbeTimeout,
    #[error("External MCP control plane is not ready")]
    NotReady,
}

impl ExtensionsError {
    /// Maps this extensions error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::ExternalMcpLimitReached => CommandFailureCode::ExternalMcpLimitReached,
            Self::NotFound(_) => CommandFailureCode::ExternalMcpNotFound,
            Self::InvalidConfig(_) => CommandFailureCode::ExternalMcpInvalidConfig,
            Self::Disabled => CommandFailureCode::ExternalMcpDisabled,
            Self::ProbeFailed(_) => CommandFailureCode::ExternalMcpProbeFailed,
            Self::ProbeTimeout => CommandFailureCode::ExternalMcpProbeTimeout,
            Self::NotReady => CommandFailureCode::WorkspaceExtensionNotReady,
        }
    }

    /// Returns a controlled static English summary dropping dynamic identifiers, paths, and raw stderr.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::ExternalMcpLimitReached => "External MCP configuration limit reached",
            Self::NotFound(_) => "External MCP server not found",
            Self::InvalidConfig(_) => "External MCP or extension configuration is invalid",
            Self::Disabled => "External MCP server is disabled",
            Self::ProbeFailed(_) => "External MCP probe failed",
            Self::ProbeTimeout => "External MCP probe timed out",
            Self::NotReady => "External MCP control plane is not ready",
        }
    }
}

/// Top-level runtime error aggregating every subsystem error family exposed by `AgentRuntime`.
/// Delegates stable `CommandFailureCode` classification and controlled summaries to each subsystem.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    WorkspaceFile(#[from] WorkspaceFileError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    PullRequest(#[from] PullRequestError),
    #[error(transparent)]
    Worktree(#[from] WorktreeError),
    #[error(transparent)]
    Checkpoint(#[from] CheckpointError),
    #[error(transparent)]
    Terminal(#[from] TerminalError),
    #[error(transparent)]
    Attachment(#[from] AttachmentError),
    #[error(transparent)]
    SessionOps(#[from] SessionOpsError),
    #[error(transparent)]
    Extensions(#[from] ExtensionsError),
    #[error(transparent)]
    ScheduledTask(#[from] crate::scheduled_tasks::ScheduledTaskError),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Core(#[from] RuntimeCoreError),
}

impl From<std::io::Error> for RuntimeError {
    /// Converts a low-level I/O error into `StorageError::Io`.
    fn from(error: std::io::Error) -> Self {
        Self::Storage(StorageError::Io(error))
    }
}

impl From<rusqlite::Error> for RuntimeError {
    /// Converts a SQLite driver error into `StorageError::Database`.
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(StorageError::Database(error))
    }
}

impl RuntimeError {
    /// Returns the stable machine-readable `CommandFailureCode` for this failure.
    pub fn code(&self) -> CommandFailureCode {
        match self {
            Self::WorkspaceFile(error) => error.code(),
            Self::Git(error) => error.code(),
            Self::PullRequest(error) => error.code(),
            Self::Worktree(error) => error.code(),
            Self::Checkpoint(error) => error.code(),
            Self::Terminal(error) => error.code(),
            Self::Attachment(error) => error.code(),
            Self::SessionOps(error) => error.code(),
            Self::Extensions(error) => error.code(),
            Self::ScheduledTask(error) => error.code(),
            Self::Storage(error) => error.code(),
            Self::Core(error) => error.code(),
        }
    }

    /// Returns the controlled static summary for diagnostics and IPC fallback messages,
    /// dropping all dynamic paths, identifiers, and subprocess payloads.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::WorkspaceFile(error) => error.summary(),
            Self::Git(error) => error.summary(),
            Self::PullRequest(error) => error.summary(),
            Self::Worktree(error) => error.summary(),
            Self::Checkpoint(error) => error.summary(),
            Self::Terminal(error) => error.summary(),
            Self::Attachment(error) => error.summary(),
            Self::SessionOps(error) => error.summary(),
            Self::Extensions(error) => error.summary(),
            Self::ScheduledTask(error) => error.summary(),
            Self::Storage(error) => error.summary(),
            Self::Core(error) => error.summary(),
        }
    }
}
