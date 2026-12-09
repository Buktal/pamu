//! Host-independent Rust agent runtime crate owning workspace registration, thread orchestration,
//! live turn streaming, SQLite persistence, FTS5 search, storage quota gating, thread export,
//! and sibling services for integrated terminals, local Git, workspace files, and attachments.

pub mod attachments;
pub mod checkpoints;
#[cfg(test)]
mod contracts_export;
pub mod diagnostics;
pub mod diagnostics_bundle;
mod error;
pub mod export;
pub mod extensions;
pub mod git;
pub mod host_contracts;
pub mod marketplace;
pub mod model;
pub mod pull_requests;
pub mod redaction;
mod runtime;
pub mod session_ops;
mod storage;
mod support;
pub mod terminal;
#[cfg(test)]
mod tests;
mod turn;
pub mod usage;
mod workspace;
pub mod workspace_files;
pub mod worktrees;

pub use attachments::{
    AttachmentService, MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, STAGED_FILE_TTL,
    STAGED_PART_TTL,
};
pub use checkpoints::{
    CAPTURE_INDEX_IDLE_TTL_MS, CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME,
    CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER,
    CHECKPOINT_GIT_OP_TIMEOUT_MS, CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT,
    CHECKPOINT_NESTED_REPO_BUDGET_MS, CHECKPOINT_NESTED_REPO_MAX_CANDIDATES,
    CHECKPOINT_REFS_PREFIX, CheckpointPolicy, CheckpointService, MAX_CAPTURE_INDEXES_PER_REPO,
    MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD,
};
pub use diagnostics_bundle::{
    BuiltDiagnosticBundle, DIAGNOSTIC_BUNDLE_EXCLUDED_STORES, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES, DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
    DiagnosticBundleBuilder, DiagnosticBundleError, DiagnosticBundleExportResult,
    DiagnosticBundleFileEntry, DiagnosticBundleFileExcerpt, DiagnosticBundleInput,
    DiagnosticBundleManifest, DiagnosticBundlePreview, DiagnosticBundleRedactionSummary,
    DiagnosticBundleTimeRange, DiagnosticEnvironmentReport, DiagnosticProviderEnvSnapshot,
    DiagnosticProviderProbeSummary, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
};
pub use error::{
    AttachmentError, CheckpointError, ExtensionsError, GitError, PullRequestError,
    RuntimeCoreError, RuntimeError, SessionOpsError, StorageError, TerminalError,
    WorkspaceFileError, WorktreeError,
};
pub use git::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBinaryPolicy, GitPushBounds, GitService,
};
pub use host_contracts::updater;
pub use host_contracts::updater::{
    AUTO_UPDATE_STARTUP_DELAY_MS, DEFAULT_RELEASES_PAGE_URL, DEFAULT_UPDATE_ENDPOINT,
    UPDATER_STATE_EVENT,
};
pub use host_contracts::{
    CommandFailureCode, CommandFailureEnvelope, DISK_FULL_EVENT, DataExportResult,
    DatabaseRestoreRequest, DatabaseRestoreResult, LocalStorageOverview,
    PreUninstallCleanupRequest, PreUninstallCleanupResult, QuarantineFreshStartResult,
    QuickCleanupResult, QuickCleanupTarget, StartupRecoveryState, StorageBucketSummary,
    StorageDirectoryCategory,
};
pub use marketplace::{
    ACP_REGISTRY_CACHE_FILENAME, AcpRegistryCache, CachedAcpRegistry, LoadedAcpRegistry,
    RegistryValidationError, ValidatedRegistryIndex, builtin_driver_for_registry_id,
    current_epoch_ms, current_registry_platform_targets, is_builtin_deduped_registry_id,
    is_valid_registry_agent_id, is_valid_registry_version, parse_and_validate_registry,
    parse_and_validate_registry_for_targets, parse_npm_package_spec, parse_pypi_package_spec,
    registry_executable_candidates, validate_https_url, validate_registry_icon_url,
};
pub use model::MAX_UNSAVED_EXIT_BUFFERS;
pub use pamu_provider_api::{
    DEFAULT_PRICING_CATALOG_URL, DefaultExternalMcpResolver, EXTERNAL_MCP_PING_TIMEOUT_MS,
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS,
    EXTERNAL_MCP_STDERR_MAX_BYTES, EXTERNAL_SCAN_CHUNK_BYTES, EXTERNAL_SCAN_CONCURRENCY,
    EXTERNAL_SCAN_TIMEOUT_SECS, ExternalMcpResolver, MAX_PROJECT_RULE_PREVIEW_BYTES,
    MAX_SKILL_DESCRIPTION_CHARS, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTENSION_TRUST_RECORDS, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS, PRICING_CATALOG_MAX_BYTES,
    PRICING_CATALOG_TTL_SECS, PRICING_CATALOG_URL_ENV_VAR, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS, USAGE_RAW_MAX_ROWS, USAGE_RAW_RETENTION_DAYS,
    USAGE_THREAD_RANKING_LIMIT,
};
pub use pull_requests::{
    GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS, GIT_PUSH_MAX_OUTPUT_BYTES,
    GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS, GitHubCliProvider,
    MAX_PULL_REQUESTS_PER_THREAD, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS, PullRequestProvider,
    PullRequestService,
};
pub use redaction::{
    REDACTED_MARKER, is_sensitive_key, redact_absolute_paths, redact_secrets,
    redact_secrets_with_values,
};
pub use runtime::{
    AgentRuntime, CatalogCachePolicy, CompactionPolicy, DEFAULT_CATALOG_TTL,
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT,
    DefaultProviderInstanceResolver, ForkPolicy, HISTORY_QUOTA_ENV_VAR, INTERRUPT_DEADLINE,
    ImportPolicy, MAX_CATALOG_WORKSPACES_PER_PROVIDER, RUNTIME_SHUTDOWN_DEADLINE, RuntimeOptions,
    RuntimeServices, RuntimeServicesOptions, SUBSCRIPTION_BUFFER_CAPACITY, ShutdownOutcome,
    StorageQuotaConfig, StorageQuotaLevel, StorageQuotaStatus, ThreadSubscription,
};
pub use session_ops::{
    CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS, CONTEXT_COMPACTION_TIMEOUT_MS,
    CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW, CONTEXT_HANDOFF_MAX_BYTES,
    CONTEXT_HANDOFF_MAX_MESSAGE_BYTES, CONTEXT_HANDOFF_MAX_TOKENS,
    CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES, CONTEXT_HANDOFF_MIN_RESERVE_TOKENS,
    CONTEXT_HANDOFF_RESERVE_PERCENT, MAX_CACHED_ENDED_SUBAGENTS_UI, MAX_ITEMS_PER_SUBAGENT,
    MAX_QUEUED_COMPACTIONS_PER_THREAD, MAX_SESSION_BINDINGS_PER_THREAD,
    MAX_SUBAGENT_ITEM_TEXT_BYTES, MAX_SUBAGENTS_PER_THREAD, NATIVE_SESSION_FILE_TIMEOUT_MS,
    NATIVE_SESSION_IMPORT_MAX_BYTES, NATIVE_SESSION_IMPORT_MAX_TURNS,
    NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES, NATIVE_SESSION_SCAN_MAX_TOTAL,
    NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS, THREAD_FORK_NATIVE_TIMEOUT_MS,
};
pub use storage::{
    AUTO_THREAD_TITLE_MAX_CHARS, BACKUP_DIR_NAME, BACKUP_TEMP_PREFIX, CURRENT_SCHEMA_VERSION,
    DatabaseBackupEntry, DatabaseBackupReason, DiskSpaceProbe, HISTORY_PAGE_MAX_BYTES,
    HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy, INTERRUPTED_BY_EXIT_REASON,
    INTERRUPTED_BY_RESTART_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON, MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES,
    MAX_RESTORE_SNAPSHOT_BYTES, MAX_THREAD_TITLE_CHARS, MIGRATION_FREE_SPACE_MARGIN_BYTES,
    NewUsageRecordInput, ORPHAN_TEMP_MAX_AGE, ReplaceDatabaseOutcome, RuntimeDiskFullStatus,
    SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy, StorageFailureKind,
    StorageOpenFailure, SystemDiskSpaceProbe, ThreadSearchHit, ThreadSearchMatchKind,
    ThreadSearchMode, ThreadSearchQuery, ThreadSearchResponse, UsageRollupOutcome, UsageScanCursor,
    ValidatedSnapshotInfo, backups_dir_for_data_dir, check_free_space,
    create_database_snapshot_from_conn, create_managed_backup_from_conn, database_footprint_bytes,
    delete_managed_backup, export_database_snapshot_from_path, list_managed_backups, prune_backups,
    quarantine_database_files, replace_database_from_snapshot, required_migration_free_bytes,
    resolve_managed_backup_path, sweep_orphan_backup_temps, validate_restore_snapshot,
};
pub use support::fs_atomic;
pub use support::time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp};
pub use terminal::{
    MAX_ACTIVE_TERMINALS_GLOBAL, MAX_TERMINAL_SHELL_CHARS, MAX_TERMINALS_PER_WORKSPACE,
    ScrollbackBuffer, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_WRITE_BYTES,
    TERMINAL_MICRO_BATCH_WINDOW_MS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS,
    TERMINAL_SCROLLBACK_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SHELL_ENV_VAR,
    TERMINAL_STOP_GRACE_MS, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalManager, TerminalPolicy,
    TerminalSubscription, is_valid_terminal_shell, normalize_terminal_shell_input,
    resolve_terminal_shell, resolve_terminal_shell_with, strip_outer_quotes,
};
pub use turn::{
    MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    SNAPSHOT_PREVIEW_BYTES_LIMIT as MAX_SNAPSHOT_PREVIEW_BYTES, STREAM_BATCH_INTERVAL,
    STREAM_CHECKPOINT_INTERVAL, StreamingConfig, truncate_utf8_head_str as truncate_utf8_head,
};
pub use workspace::roots as workspace_roots;
pub use workspace::{
    DEFAULT_WORKTREES_DIR_NAME, ExecutionRoot, InMemoryWorkspaceRoots,
    MAX_MANAGED_WORKTREES_GLOBAL, MAX_MANAGED_WORKTREES_PER_WORKSPACE, MAX_PREVIOUS_WORKTREE_DIRS,
    MAX_WORKTREE_DIRECTORY_CHARS, ManagedWorktreeRootsProvider, ResolvedExecutionRoot,
    StaticManagedWorktreeRoots, VerifiedLinkedWorktree, WORKTREE_CREATE_TIMEOUT_SECS,
    WorkspaceRootResolver, WorkspaceRoots, default_worktrees_directory,
    extract_managed_worktree_parts, is_managed_worktree_layout, is_valid_worktrees_directory,
    managed_worktree_roots_union, normalize_and_validate_worktrees_directory,
    normalize_identity_key, verify_linked_git_worktree,
};
pub use workspace_files::{
    MAX_WATCHED_DIRS, WORKSPACE_DIR_MAX_ENTRIES, WORKSPACE_EDIT_MAX_BYTES,
    WORKSPACE_INDEX_MAX_CACHED_WORKSPACES, WORKSPACE_INDEX_MAX_ENTRIES, WORKSPACE_INDEX_TTL,
    WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    WORKSPACE_SEARCH_DEFAULT_LIMIT, WORKSPACE_SEARCH_MAX_LIMIT, WorkspaceFilesService,
};
pub use worktrees::{
    ManagedWorktreeService, NoopUnsavedBuffersProvider, WorktreePolicy, WorktreeRemovalGate,
    WorktreeUnsavedBuffersProvider,
};
