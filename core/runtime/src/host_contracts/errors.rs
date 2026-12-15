//! Single-source IPC failure protocol contracts shared by `pamu-agent-runtime`,
//! `apps/desktop/src-tauri`, and `@pamu/contracts` (`packages/contracts/host.ts` and `constants.ts`).
//! Distinguishes stable machine-readable `CommandFailureCode` values from per-incident `Pamu 错误编号` (`errorId`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::HOST_CONTRACTS_FILE;

/// Declares `CommandFailureCode` once to derive its enum, `ALL` slice, and exhaustive `as_str`.
macro_rules! define_command_failure_codes {
    ($( $variant:ident => $wire:literal ),+ $(,)?) => {
        /// Stable machine-readable failure code returned across desktop IPC boundaries.
        /// Drives frontend control-flow branching and bilingual i18n lookup without matching error prose.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
        #[serde(rename_all = "snake_case")]
        #[ts(export_to = HOST_CONTRACTS_FILE)]
        pub enum CommandFailureCode {
            $( $variant, )+
        }

        impl CommandFailureCode {
            /// Exhaustive list of every `CommandFailureCode` variant exported to TypeScript runtime validators.
            pub const ALL: &'static [Self] = &[
                $( Self::$variant, )+
            ];

            /// Returns the canonical `snake_case` wire representation of this failure code.
            pub const fn as_str(self) -> &'static str {
                match self {
                    $( Self::$variant => $wire, )+
                }
            }
        }
    };
}

define_command_failure_codes!(
    UnknownProvider => "unknown_provider",
    ProviderInstanceNotFound => "provider_instance_not_found",
    ProviderInstanceDeleted => "provider_instance_deleted",
    ProviderInstanceDisabled => "provider_instance_disabled",
    ProviderInstanceLimitReached => "provider_instance_limit_reached",
    ProviderInstanceInvalid => "provider_instance_invalid",
    ProviderAuthFailed => "provider_auth_failed",
    InvalidServerUrl => "invalid_server_url",
    InvalidPath => "invalid_path",
    UnexpectedSession => "unexpected_session",
    ConnectionUnavailable => "connection_unavailable",
    CommandConflict => "command_conflict",
    DataActionInProgress => "data_action_in_progress",
    ShuttingDown => "shutting_down",
    ThreadNotFound => "thread_not_found",
    TurnInProgress => "turn_in_progress",
    TurnNotActive => "turn_not_active",
    SubagentNotActive => "subagent_not_active",
    SubagentCancelUnsupported => "subagent_cancel_unsupported",
    TurnNotFound => "turn_not_found",
    TurnItemNotFound => "turn_item_not_found",
    RequestClosed => "request_closed",
    InvalidReply => "invalid_reply",
    EmptyMessage => "empty_message",
    EmptyThreadTitle => "empty_thread_title",
    ThreadTitleTooLong => "thread_title_too_long",
    ArchivedThreadCannotPin => "archived_thread_cannot_pin",
    ActiveTurnCannotArchive => "active_turn_cannot_archive",
    ArchivedThreadReadOnly => "archived_thread_read_only",
    WorkspaceNotFound => "workspace_not_found",
    WorkspaceHasThreads => "workspace_has_threads",
    WorkspaceLimitReached => "workspace_limit_reached",
    InvalidWorktreeDirectory => "invalid_worktree_directory",
    InvalidExecutionRoot => "invalid_execution_root",
    WorktreeRootUnavailable => "worktree_root_unavailable",
    WorktreeNotManaged => "worktree_not_managed",
    WorktreeWorkspaceLimitReached => "worktree_workspace_limit_reached",
    WorktreeGlobalLimitReached => "worktree_global_limit_reached",
    WorktreeInvalidStartRef => "worktree_invalid_start_ref",
    WorktreeStartRefMissingSubdir => "worktree_start_ref_missing_subdir",
    WorktreeInvalidBranchName => "worktree_invalid_branch_name",
    WorktreeBranchAlreadyExists => "worktree_branch_already_exists",
    WorktreeBranchNotFound => "worktree_branch_not_found",
    WorktreeBranchInUse => "worktree_branch_in_use",
    WorktreeCreateTimeout => "worktree_create_timeout",
    WorktreeCreateCancelled => "worktree_create_cancelled",
    WorktreeRemoving => "worktree_removing",
    WorktreeBusy => "worktree_busy",
    WorktreeDirty => "worktree_dirty",
    WorktreeLocked => "worktree_locked",
    WorktreeHasSubmodules => "worktree_has_submodules",
    WorktreeRemovalFailed => "worktree_removal_failed",
    DiskFull => "disk_full",
    CorruptDatabase => "corrupt_database",
    InvalidBackup => "invalid_backup",
    UnsafeSnapshotTarget => "unsafe_snapshot_target",
    SnapshotRetentionExceeded => "snapshot_retention_exceeded",
    InvalidHistoryCursor => "invalid_history_cursor",
    DatabaseInUse => "database_in_use",
    UnsupportedDataVersion => "unsupported_data_version",
    DatabaseError => "database_error",
    IoError => "io_error",
    AttachmentCountLimitExceeded => "attachment_count_limit_exceeded",
    AttachmentSizeLimitExceeded => "attachment_size_limit_exceeded",
    AttachmentNotFound => "attachment_not_found",
    AttachmentCancelled => "attachment_cancelled",
    AttachmentInvalid => "attachment_invalid",
    InvalidWorkspaceReference => "invalid_workspace_reference",
    InvalidWorkspacePath => "invalid_workspace_path",
    WorkspaceEntryNotFound => "workspace_entry_not_found",
    WorkspacePathNotDirectory => "workspace_path_not_directory",
    WorkspacePathNotFile => "workspace_path_not_file",
    WorkspaceEntryUnreadable => "workspace_entry_unreadable",
    GitWriteLeaseBusy => "git_write_lease_busy",
    GitUnavailable => "git_unavailable",
    GitNotRepository => "git_not_repository",
    GitInvalidPath => "git_invalid_path",
    GitEmptyCommitMessage => "git_empty_commit_message",
    GitIndexLocked => "git_index_locked",
    GitCommandFailed => "git_command_failed",
    GitPushNoRemote => "git_push_no_remote",
    GitPushDetachedHead => "git_push_detached_head",
    GitPushDefaultBranchConfirmationRequired => "git_push_default_branch_confirmation_required",
    GitPushAuthFailed => "git_push_auth_failed",
    GitPushPermissionDenied => "git_push_permission_denied",
    GitPushNonFastForward => "git_push_non_fast_forward",
    GitPushRemoteRejected => "git_push_remote_rejected",
    GitPushTimeout => "git_push_timeout",
    GitPushCancelled => "git_push_cancelled",
    GitPushFailed => "git_push_failed",
    PullRequestUnsupportedHost => "pull_request_unsupported_host",
    PullRequestGhNotInstalled => "pull_request_gh_not_installed",
    PullRequestGhUnauthenticated => "pull_request_gh_unauthenticated",
    PullRequestPermissionDenied => "pull_request_permission_denied",
    PullRequestBranchNotPushed => "pull_request_branch_not_pushed",
    PullRequestHeadEqualsBase => "pull_request_head_equals_base",
    PullRequestEmptyTitle => "pull_request_empty_title",
    PullRequestTimeout => "pull_request_timeout",
    PullRequestCommandFailed => "pull_request_command_failed",
    CheckpointNotFound => "checkpoint_not_found",
    CheckpointUnavailable => "checkpoint_unavailable",
    CheckpointSelectionEmpty => "checkpoint_selection_empty",
    CheckpointConflictConfirmationRequired => "checkpoint_conflict_confirmation_required",
    CheckpointRestoreBlocked => "checkpoint_restore_blocked",
    CheckpointRestoreFailed => "checkpoint_restore_failed",
    TerminalNotFound => "terminal_not_found",
    TerminalNotRunning => "terminal_not_running",
    TerminalExecutionRootLimitReached => "terminal_execution_root_limit_reached",
    TerminalGlobalLimitReached => "terminal_global_limit_reached",
    TerminalWriteTooLarge => "terminal_write_too_large",
    TerminalInvalidSize => "terminal_invalid_size",
    TerminalInvalidShell => "terminal_invalid_shell",
    TerminalSpawnFailed => "terminal_spawn_failed",
    CompactionUnsupported => "compaction_unsupported",
    CompactionEmptyThread => "compaction_empty_thread",
    CompactionAlreadyQueued => "compaction_already_queued",
    CompactionInProgress => "compaction_in_progress",
    CompactionTimeout => "compaction_timeout",
    CompactionFailed => "compaction_failed",
    ForkUnsupported => "fork_unsupported",
    ForkAtTurnUnsupported => "fork_at_turn_unsupported",
    ForkActiveTurnBlocked => "fork_active_turn_blocked",
    ForkSourceInstanceUnavailable => "fork_source_instance_unavailable",
    ForkSourceBindingMissing => "fork_source_binding_missing",
    ForkTimeout => "fork_timeout",
    ForkFailed => "fork_failed",
    NativeSessionListUnsupported => "native_session_list_unsupported",
    NativeSessionScanTimeout => "native_session_scan_timeout",
    NativeSessionExternalLockHeld => "native_session_external_lock_held",
    NativeSessionNotFound => "native_session_not_found",
    NativeSessionAlreadyBound => "native_session_already_bound",
    NativeSessionImportFailed => "native_session_import_failed",
    ProviderSwitchActiveTurnBlocked => "provider_switch_active_turn_blocked",
    ProviderSwitchTargetUnavailable => "provider_switch_target_unavailable",
    ProviderSwitchFailed => "provider_switch_failed",
    ContextHandoffNotFound => "context_handoff_not_found",
    SessionOperationNotReady => "session_operation_not_ready",
    MarketplaceRegistryUnavailable => "marketplace_registry_unavailable",
    MarketplaceRegistryInvalid => "marketplace_registry_invalid",
    MarketplaceAgentNotFound => "marketplace_agent_not_found",
    AcpAuthMethodUnsupported => "acp_auth_method_unsupported",
    ExternalMcpLimitReached => "external_mcp_limit_reached",
    ExternalMcpNotFound => "external_mcp_not_found",
    ExternalMcpInvalidConfig => "external_mcp_invalid_config",
    ExternalMcpUntrusted => "external_mcp_untrusted",
    ExternalMcpDisabled => "external_mcp_disabled",
    ExternalMcpProbeFailed => "external_mcp_probe_failed",
    ExternalMcpProbeTimeout => "external_mcp_probe_timeout",
    WorkspaceExtensionTrustLimitReached => "workspace_extension_trust_limit_reached",
    WorkspaceExtensionTrustCorrupt => "workspace_extension_trust_corrupt",
    WorkspaceExtensionNotReady => "workspace_extension_not_ready",
    DiagnosticBundleFailed => "diagnostic_bundle_failed",
    DiagnosticBundleBudgetTooSmall => "diagnostic_bundle_budget_too_small",
    MainWindowRequired => "main_window_required",
    InvalidSettings => "invalid_settings",
    SettingsIoError => "settings_io_error",
    InvalidExternalUrl => "invalid_external_url",
    HostOpenFailed => "host_open_failed",
    DialogFailed => "dialog_failed",
    SubscriptionConflict => "subscription_conflict",
    SubscriptionStateUnavailable => "subscription_state_unavailable",
    UpdaterUnavailable => "updater_unavailable",
    HostCommandFailed => "host_command_failed",
    UnknownFailure => "unknown_failure",
);

/// Structured wire payload serialized by the desktop host for every rejected IPC command.
/// Always carries a stable `CommandFailureCode`, the correlated `Pamu 错误编号` (`errorId`),
/// and sanitized fallback text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct CommandFailureEnvelope {
    pub code: CommandFailureCode,
    pub error_id: String,
    pub message: String,
}
