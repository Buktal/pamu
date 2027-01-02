//! Host-independent Rust agent runtime crate owning workspace registration, thread orchestration,
//! live turn streaming, SQLite persistence, FTS5 search, thread export,
//! and sibling services for integrated terminals, local Git, workspace files, and attachments.

pub mod attachments;
pub mod checkpoints;
#[cfg(feature = "contracts-export")]
pub mod contracts_export;
pub mod diagnostics;
pub mod diagnostics_bundle;
mod error;
pub mod export;
pub mod extensions;
pub mod git;
pub mod git_delivery;
pub mod host_contracts;
pub mod marketplace;
pub mod mcp;
pub mod model;
pub mod pull_requests;
pub use pamu_provider_api::redaction;
mod runtime;
pub mod scheduled_tasks;
pub mod session_ops;
mod storage;
mod support;
pub mod terminal;
#[cfg(test)]
mod tests;
pub mod text_generation;
mod turn;
pub mod usage;
mod workspace;
pub mod workspace_files;
pub mod worktrees;

pub use attachments::{
    AttachmentService, MAX_INLINE_EXPAND_TEXT_BYTES, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
};
pub use checkpoints::{
    CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER,
    CHECKPOINT_GIT_OP_TIMEOUT_MS, CheckpointPolicy, CheckpointService,
    MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD,
};
pub use diagnostics_bundle::{
    DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleError,
    DiagnosticBundleExportResult, DiagnosticBundleInput, DiagnosticBundleWriteSummary,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
    format_suggested_file_name,
};
pub use error::{
    AttachmentError, CheckpointError, ExtensionsError, GitError, PullRequestError,
    RuntimeCoreError, RuntimeError, SessionOpsError, StorageError, TerminalError,
    WorkspaceFileError, WorktreeError,
};
pub use extensions::{
    DEFAULT_SKILLS_REGISTRY_URL, DisabledUserSkillsProvider, MAX_MANAGED_SKILL_RECORDS,
    MAX_SKILL_ARCHIVE_BYTES, MAX_SKILL_DIRECTORY_DEPTH, MAX_SKILL_FILES, MAX_SKILL_UNPACKED_BYTES,
    SKILLS_REGISTRY_MAX_RESPONSE_BYTES, SKILLS_REGISTRY_MAX_RESULTS,
    SKILLS_REGISTRY_SEARCH_TIMEOUT_MS, SKILLS_REGISTRY_URL_ENV_VAR,
    SKILLS_REMOTE_ARCHIVE_TIMEOUT_MS, SKILLS_REMOTE_MAX_REDIRECTS,
};
pub use git::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBinaryPolicy, GitPushBounds, GitService,
};
pub use host_contracts::updater;
pub use host_contracts::updater::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS, DEFAULT_RELEASES_PAGE_URL,
    DEFAULT_UPDATE_ENDPOINT, UPDATER_STATE_EVENT,
};
pub use host_contracts::{
    ACTIVE_DEEP_LINK_SCHEME, CommandFailureCode, CommandFailureEnvelope,
    CredentialsVaultResetResult, DEEP_LINK_DEV_SCHEME, DEEP_LINK_PREVIEW_MAX_CHARS,
    DEEP_LINK_PREVIEW_MAX_LINES, DEEP_LINK_RECEIVED_EVENT, DEEP_LINK_RELEASE_SCHEME,
    DataExportResult, DatabaseRestoreRequest, DatabaseRestoreResult, DeepLinkParseError,
    DeepLinkRoute, DeepLinkWorkspaceTarget, HOST_WAKE_EVENT, HostWakeEvent, LocalStorageInfo,
    MAX_DEEP_LINK_PROMPT_BYTES, MAX_DEEP_LINK_RAW_URL_BYTES, MAX_PENDING_DEEP_LINKS,
    NOTIFICATION_CLICKED_EVENT, NotificationClickedEvent, OpenInExternalEditorRequest,
    PendingDeepLinkEvent, RUNTIME_THREAD_ACTIVITY_EVENT, SCHEDULED_TASKS_CHANGED_EVENT,
    SettingsExportResult, SettingsImportMode, SettingsImportPreview, SettingsImportPreviewRequest,
    SettingsImportRequest, SettingsImportResult, deep_link_scheme_for_build,
    format_thread_deep_link, is_pre_stat_network_path, parse_deep_link_url,
    redact_deep_link_for_log,
};
pub use marketplace::{
    AcpRegistryCache, RegistryValidationError, current_epoch_ms, parse_and_validate_registry,
    parse_and_validate_registry_for_targets, registry_executable_candidates, validate_https_url,
};
pub use model::{ExitBlockerSource, MAX_MCP_CALLER_LABEL_CHARS, ThreadOrigin};
pub use pamu_platform::paths::{
    MCP_SCRATCH_DIR_NAME, ensure_mcp_scratch_dir, mcp_scratch_dir_for_data_dir,
};
pub use pamu_provider_api::{
    DEFAULT_PRICING_CATALOG_URL, EXTERNAL_MCP_PING_TIMEOUT_MS, EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
    EXTERNAL_MCP_PROBE_TIMEOUT_MS, EXTERNAL_MCP_STDERR_MAX_BYTES, ExternalMcpResolver,
    MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_SKILL_DESCRIPTION_CHARS, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS,
    PRICING_CATALOG_MAX_BYTES, TEXT_GENERATION_MAX_OUTPUT_BYTES, TEXT_GENERATION_MAX_PROMPT_BYTES,
    TEXT_GENERATION_TIMEOUT_MS, USAGE_THREAD_RANKING_LIMIT,
};
pub use pull_requests::{
    GH_CLI_MAX_CONCURRENCY, GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS,
    GITLAB_MAX_CHILD_PIPELINES, GITLAB_PIPELINE_FETCH_CONCURRENCY, GLAB_CLI_MAX_CONCURRENCY,
    GLAB_CLI_TIMEOUT_MS, GitHubCliProvider, GitLabCliProvider, PR_CACHE_MAX_ENTRIES,
    PR_CACHE_TTL_MS, PullRequestProvider, PullRequestProviderRegistry, PullRequestService,
};
pub use redaction::{REDACTED_MARKER, redact_absolute_paths, redact_secrets};
pub use runtime::{
    AgentRuntime, CatalogCachePolicy, CompactionPolicy, DefaultProviderInstanceResolver,
    ForkPolicy, INTERRUPT_DEADLINE, ImportPolicy, MAX_CATALOG_PROVIDER_BUCKETS,
    NoopWorkspaceCommandRulesProvider, RUNTIME_SHUTDOWN_DEADLINE, RuntimeBuilder, RuntimeOptions,
    RuntimeServices, RuntimeServicesOptions, SUBSCRIPTION_BUFFER_CAPACITY, ThreadProvenance,
    ThreadSubscription, WorkspaceCommandRulesProvider, rewind_thread_with_services,
};
pub use scheduled_tasks::{
    MAX_RICH_PROMPT_SCAN_DEPTH, MAX_RUNS_PER_SCHEDULED_TASK, MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS,
    MAX_SCHEDULED_TASK_PROMPT_BYTES, MAX_SCHEDULED_TASK_REFERENCES,
    MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES, MAX_SCHEDULED_TASK_TITLE_CHARS, MAX_SCHEDULED_TASKS,
    MIN_SCHEDULE_INTERVAL_MS, SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES, SCHEDULED_TASK_GATE_TIMEOUT_MS,
    SCHEDULED_TASK_MISFIRE_GRACE_MS, SCHEDULED_TASK_RUN_RETENTION_DAYS,
    SCHEDULED_TASK_WAKE_SETTLE_MS, SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS, ScheduledTaskPolicy,
    ScheduledTaskService,
};
pub use storage::{
    BACKUP_TEMP_PREFIX, BackupValidationErrorKind, CURRENT_SCHEMA_VERSION,
    HEAVY_HISTORY_READ_MAX_CONCURRENCY, HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS,
    HistoryPagePolicy, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES, MAX_THREAD_TITLE_CHARS, NewUsageRecordInput,
    ORPHAN_TEMP_MAX_AGE, SEARCH_CANDIDATE_LIMIT, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy, StorageFailureKind,
    StorageOpenFailure, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
    ThreadSearchResponse, backups_dir_for_data_dir, create_database_snapshot_from_conn,
    prepare_database_restore, prune_backups, quarantine_database_files, sweep_orphan_backup_temps,
    validate_restore_snapshot,
};
pub use support::time::{
    format_utc_compact_timestamp, format_utc_iso8601_timestamp, now_epoch_millis,
};
pub use terminal::{
    MAX_ACTIVE_TERMINALS_GLOBAL, MAX_TERMINAL_SHELL_CHARS, ScrollbackBuffer,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalManager,
    TerminalPolicy, TerminalSubscription, is_valid_terminal_shell, normalize_terminal_shell_input,
    resolve_terminal_shell, strip_outer_quotes,
};
pub use text_generation::{
    GIT_AI_COMMIT_LOG_MAX_BYTES, GIT_AI_DIFF_MAX_BYTES, GIT_AI_PR_TEMPLATE_MAX_BYTES,
    GIT_AI_RECENT_SUBJECTS_LIMIT, GIT_AI_STAT_MAX_BYTES, GenerateCommitMessageRequest,
    GeneratePullRequestDraftRequest, GeneratedCommitMessage, GeneratedPullRequestDraft,
    MAX_CONCURRENT_TEXT_GENERATIONS, MAX_GENERATED_COMMIT_MESSAGE_BYTES,
    MAX_GENERATED_PR_BODY_BYTES, MAX_GENERATED_PR_TITLE_CHARS, TextGenerationService,
};
pub use turn::{StreamingConfig, truncate_utf8_head_str as truncate_utf8_head};
pub use workspace::roots as workspace_roots;
pub use workspace::{
    ExecutionRoot, MAX_PREVIOUS_WORKTREE_DIRS, ManagedWorktreeRootsProvider,
    StaticManagedWorktreeRoots, WORKTREE_CREATE_TIMEOUT_SECS, WorkspaceRoots,
    default_worktrees_directory, is_valid_worktrees_directory, managed_worktree_roots_union,
    normalize_and_validate_worktrees_directory, normalize_identity_key,
    resolve_canonical_repo_root_key,
};
pub use workspace_files::{
    WORKSPACE_DIR_MAX_ENTRIES, WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
    WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES, WorkspaceFilesService, WorkspaceGrepRequest,
    WorkspaceGrepResponse, WorkspaceReferenceIssue, resolve_contained_workspace_file,
};
pub use worktrees::{
    MAX_WORKTREE_INCLUDE_BYTES, MAX_WORKTREE_INCLUDE_FILES, MAX_WORKTREE_SETUP_COMMAND_CHARS,
    ManagedWorktreeService, WorktreePolicy,
};
