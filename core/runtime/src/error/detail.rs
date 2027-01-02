//! Dynamic diagnostic detail extractors for runtime error families.
//! Returns `Some(detail)` exclusively for variants carrying dynamic context (subprocess stderr,
//! OS I/O or SQLite error messages, invalid paths/configs, auth or probe reasons) and `None`
//! for pure static state errors.

use super::{
    AttachmentError, CheckpointError, ExtensionsError, GitError, PullRequestError,
    RuntimeCoreError, RuntimeError, SessionOpsError, StorageError, TerminalError,
    WorkspaceFileError, WorktreeError,
};

impl WorkspaceFileError {
    /// Returns optional dynamic diagnostic detail for this workspace file failure.
    pub fn detail(&self) -> Option<String> {
        None
    }
}

impl GitError {
    /// Returns optional dynamic diagnostic detail for this Git failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::InvalidPath(detail) | Self::CommandFailed(detail) | Self::PushFailed(detail) => {
                non_empty(detail)
            }
            Self::Unavailable
            | Self::NotRepository
            | Self::EmptyCommitMessage
            | Self::IndexLocked
            | Self::NoRemote
            | Self::DetachedHead
            | Self::PushDefaultBranchConfirmationRequired
            | Self::PushAuthFailed
            | Self::PushPermissionDenied
            | Self::PushNonFastForward
            | Self::PushRemoteRejected
            | Self::PushTimeout
            | Self::PushCancelled => None,
        }
    }
}

impl TerminalError {
    /// Returns optional dynamic diagnostic detail for this terminal failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::InvalidShell(detail) | Self::SpawnFailed(detail) => non_empty(detail),
            Self::NotFound
            | Self::NotRunning
            | Self::GlobalLimitReached
            | Self::WriteTooLarge
            | Self::InvalidSize => None,
        }
    }
}

impl AttachmentError {
    /// Returns optional dynamic diagnostic detail for this attachment failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::Invalid(detail) => non_empty(detail),
            Self::CountLimitExceeded
            | Self::SizeLimitExceeded
            | Self::NotFound
            | Self::Cancelled => None,
        }
    }
}

impl RuntimeCoreError {
    /// Returns optional dynamic diagnostic detail for this runtime core failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::UnknownProvider(detail)
            | Self::ProviderInstanceNotFound(detail)
            | Self::ProviderInstanceDeleted(detail)
            | Self::ProviderInstanceDisabled(detail)
            | Self::ProviderInstanceInvalid(detail)
            | Self::ProviderAuthFailed(detail) => non_empty(detail),
            Self::ThreadNotFound
            | Self::TurnInProgress
            | Self::TurnNotActive
            | Self::SubagentNotActive
            | Self::SubagentCancelUnsupported
            | Self::TurnNotFound
            | Self::TurnItemNotFound
            | Self::RequestClosed
            | Self::InvalidReply
            | Self::EmptyMessage
            | Self::FollowupQueueFull
            | Self::FollowupNotFound
            | Self::InvalidFollowupPayload
            | Self::SteerNotSupported
            | Self::SteerLimitReached
            | Self::InvalidSteerPayload
            | Self::TextGenerationCancelled
            | Self::EmptyThreadTitle
            | Self::ThreadTitleTooLong
            | Self::InvalidThreadTag
            | Self::ArchivedThreadCannotPin
            | Self::ActiveTurnCannotArchive
            | Self::ArchivedThreadReadOnly
            | Self::CommandConflict
            | Self::WorkspaceNotFound
            | Self::WorkspaceLimitReached
            | Self::InvalidExecutionRoot
            | Self::WorktreeRootUnavailable
            | Self::InvalidServerUrl
            | Self::InvalidPath
            | Self::UnexpectedSession
            | Self::ConnectionUnavailable
            | Self::ShuttingDown => None,
        }
    }
}

impl WorktreeError {
    /// Returns optional dynamic diagnostic detail for this managed worktree failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::RemovalFailed(detail) | Self::SetupHookUnavailable(detail) => non_empty(detail),
            Self::NotManaged
            | Self::InvalidStartRef
            | Self::StartRefMissingSubdir
            | Self::InvalidBranchName
            | Self::BranchAlreadyExists
            | Self::BranchNotFound
            | Self::BranchInUse
            | Self::CreateTimeout
            | Self::CreateCancelled
            | Self::Removing
            | Self::Busy
            | Self::Dirty
            | Self::Locked
            | Self::HasSubmodules => None,
        }
    }
}

impl CheckpointError {
    /// Returns optional dynamic diagnostic detail for this checkpoint failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::RestoreFailed(detail) | Self::Timeout(detail) => non_empty(detail),
            Self::NotFound
            | Self::Unavailable
            | Self::SelectionEmpty
            | Self::ConflictConfirmationRequired
            | Self::RestoreBlocked => None,
        }
    }
}

impl PullRequestError {
    /// Returns optional dynamic diagnostic detail for this pull request failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::Timeout(detail) | Self::CommandFailed(detail) => non_empty(detail),
            Self::UnsupportedHost
            | Self::GhNotInstalled
            | Self::GhUnauthenticated
            | Self::GlabNotInstalled
            | Self::GlabUnauthenticated
            | Self::PermissionDenied
            | Self::BranchNotPushed
            | Self::HeadEqualsBase
            | Self::EmptyTitle
            | Self::InvalidReference
            | Self::NotFound
            | Self::RepositoryMismatch => None,
        }
    }
}

impl ExtensionsError {
    /// Returns optional dynamic diagnostic detail for this extensions/MCP failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::NotFound(detail)
            | Self::InvalidConfig(detail)
            | Self::ProbeFailed(detail)
            | Self::SkillNotFound(detail)
            | Self::SkillPackageInvalid(detail)
            | Self::SkillUnsafePath(detail)
            | Self::SkillTrashFailed(detail)
            | Self::SkillRegistryUnavailable(detail)
            | Self::SkillRemoteSourceInvalid(detail)
            | Self::SkillRemoteTargetBlocked(detail)
            | Self::SkillRemoteDownloadFailed(detail) => non_empty(detail),
            Self::ExternalMcpLimitReached
            | Self::Disabled
            | Self::ProbeTimeout
            | Self::NotReady
            | Self::SkillArchiveTooLarge
            | Self::SkillUnpackedTooLarge
            | Self::SkillTooManyFiles
            | Self::SkillDepthExceeded => None,
        }
    }
}

impl SessionOpsError {
    /// Returns optional dynamic diagnostic detail for this session operation failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::CompactionTimeout(detail)
            | Self::CompactionFailed(detail)
            | Self::ForkTimeout(detail)
            | Self::ForkFailed(detail)
            | Self::NativeSessionScanTimeout(detail)
            | Self::NativeSessionNotFound(detail)
            | Self::NativeSessionImportFailed(detail)
            | Self::ProviderSwitchFailed(detail) => non_empty(detail),
            Self::NativeSessionExternalLockHeld { pid, process_name } => {
                match (pid, process_name) {
                    (Some(p), Some(name)) => Some(format!("{name} (PID {p})")),
                    (Some(p), None) => Some(format!("PID {p}")),
                    (None, Some(name)) => non_empty(name),
                    (None, None) => None,
                }
            }
            Self::NativeSessionAlreadyBound { thread_id } => Some(thread_id.to_string()),
            Self::NotReady(reason) => non_empty(reason),
            Self::CompactionUnsupported
            | Self::CompactionEmptyThread
            | Self::CompactionAlreadyQueued
            | Self::CompactionInProgress
            | Self::ForkUnsupported
            | Self::ForkAtTurnUnsupported
            | Self::ForkActiveTurnBlocked
            | Self::ForkGitOperationInProgress
            | Self::ForkDirtySubmodulesBlocked
            | Self::ForkSourceInstanceUnavailable
            | Self::ForkSourceBindingMissing
            | Self::NativeSessionListUnsupported
            | Self::ProviderSwitchActiveTurnBlocked
            | Self::ProviderSwitchTargetUnavailable
            | Self::ContextHandoffNotFound => None,
        }
    }
}

impl StorageError {
    /// Returns optional dynamic diagnostic detail for this storage failure.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::Io(err) => non_empty(&err.to_string()),
            Self::Database(err) => non_empty(&err.to_string()),
            Self::OpenFailed(failure) => non_empty(&failure.summary),
            Self::DiskFull
            | Self::CorruptDatabase
            | Self::InvalidBackup(_)
            | Self::UnsafeSnapshotTarget
            | Self::SnapshotRetentionExceeded
            | Self::InvalidHistoryCursor
            | Self::UnsupportedDatabaseVersion => None,
        }
    }
}

impl RuntimeError {
    /// Returns optional dynamic diagnostic detail safe for redaction, logging, and IPC display.
    pub fn detail(&self) -> Option<String> {
        match self {
            Self::WorkspaceFile(error) => error.detail(),
            Self::Git(error) => error.detail(),
            Self::PullRequest(error) => error.detail(),
            Self::Worktree(error) => error.detail(),
            Self::Checkpoint(error) => error.detail(),
            Self::Terminal(error) => error.detail(),
            Self::Attachment(error) => error.detail(),
            Self::SessionOps(error) => error.detail(),
            Self::Extensions(error) => error.detail(),
            Self::ScheduledTask(_) => None,
            Self::Storage(error) => error.detail(),
            Self::Core(error) => error.detail(),
        }
    }
}

/// Returns a trimmed owned copy when `raw` contains non-whitespace characters.
fn non_empty(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}
