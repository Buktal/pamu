//! Renders `packages/contracts/constants.ts` from Rust single-source capacity upper bounds,
//! Session operation bounds, interruption reasons, IPC event channels, and `COMMAND_FAILURE_CODES`.

use std::fmt::Write as _;

use pamu_provider_api::{
    ALL_PROVIDER_KINDS, DEFAULT_COST_MULTIPLIER_BPS, INLINE_CODE_COMMENT_INSTRUCTIONS,
    MAX_COST_MULTIPLIER_BPS, MAX_CUSTOM_MODEL_EFFORT_LEVELS,
    MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION, MAX_CUSTOM_MODELS_PER_INSTANCE,
    MAX_ENV_VARS_PER_INSTANCE, MAX_EXTERNAL_MCP_ENV_VARS, MAX_EXTERNAL_MCP_HEADERS,
    MAX_MODEL_PREFERENCES_PER_INSTANCE, MAX_PROVIDER_INSTANCES, MAX_TURN_SKILLS,
    MIN_COST_MULTIPLIER_BPS, PRICING_CATALOG_TTL_SECS, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS, PROVIDER_CONNECTION_SLOW_LATENCY_MS, USAGE_RAW_MAX_ROWS,
    USAGE_RAW_RETENTION_DAYS,
};

use crate::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS, CHECKPOINT_BASELINE_TIMEOUT_MS,
    CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    DEFAULT_PRICING_CATALOG_URL, DEFAULT_RELEASES_PAGE_URL, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    EXTERNAL_MCP_PING_TIMEOUT_MS, EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
    EXTERNAL_MCP_PROBE_TIMEOUT_MS, EXTERNAL_MCP_STDERR_MAX_BYTES, HISTORY_PAGE_MAX_BYTES,
    HISTORY_PAGE_MAX_TURNS, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    MAX_ACTIVE_TERMINALS_GLOBAL, MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD,
    MAX_INLINE_EXPAND_TEXT_BYTES, MAX_PREVIOUS_WORKTREE_DIRS, MAX_PROJECT_RULE_PREVIEW_BYTES,
    MAX_RICH_PROMPT_SCAN_DEPTH, MAX_RUNS_PER_SCHEDULED_TASK, MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS,
    MAX_SCHEDULED_TASK_PROMPT_BYTES, MAX_SCHEDULED_TASK_REFERENCES,
    MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES, MAX_SCHEDULED_TASK_TITLE_CHARS, MAX_SCHEDULED_TASKS,
    MAX_SKILL_DESCRIPTION_CHARS, MAX_TERMINAL_SHELL_CHARS, MAX_THREAD_TITLE_CHARS,
    MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS,
    MAX_WORKTREE_INCLUDE_BYTES, MAX_WORKTREE_INCLUDE_FILES, MAX_WORKTREE_SETUP_COMMAND_CHARS,
    MIN_SCHEDULE_INTERVAL_MS, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, PRICING_CATALOG_MAX_BYTES,
    SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES, SCHEDULED_TASK_GATE_TIMEOUT_MS,
    SCHEDULED_TASK_MISFIRE_GRACE_MS, SCHEDULED_TASK_RUN_RETENTION_DAYS,
    SCHEDULED_TASK_WAKE_SETTLE_MS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SNIPPET_MAX_CHARS, TERMINAL_MAX_WRITE_BYTES, TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_LINES,
    TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, USAGE_THREAD_RANKING_LIMIT, WORKSPACE_DIR_MAX_ENTRIES,
    WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
    WORKTREE_CREATE_TIMEOUT_SECS,
    attachments::MAX_STAGING_CONCURRENCY_PER_SCOPE,
    host_contracts::{
        ACP_REGISTRY_FETCH_TIMEOUT_MS, ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_MAX_AGENTS,
        ACP_REGISTRY_MAX_BYTES, ACP_REGISTRY_URL, ANTIGRAVITY_AUTH_EVENT,
        AUTO_ARCHIVE_ALLOWED_DAYS, AUTO_ARCHIVE_MAX_BATCH_THREADS, AUTO_ARCHIVE_SCAN_INTERVAL_MS,
        AUTO_ARCHIVE_STARTUP_DELAY_MS, BROWSER_PREVIEW_EVENT, CURRENT_SETTINGS_VERSION,
        CommandFailureCode, DEEP_LINK_PREVIEW_MAX_CHARS, DEEP_LINK_PREVIEW_MAX_LINES,
        DEEP_LINK_RECEIVED_EVENT, DEFAULT_AUTO_ARCHIVE_AFTER_DAYS, DEFAULT_CODE_FONT_SIZE,
        DEFAULT_TERMINAL_FONT_SIZE, DEFAULT_UI_FONT_SIZE, DEFAULT_UI_ZOOM_PERCENT,
        EXIT_PROMPT_EVENT, EXIT_SETTLING_EVENT, GIT_CHANGED_EVENT, HOST_WAKE_EVENT,
        LOCAL_MCP_MAX_HTTP_PORT, LOCAL_MCP_MIN_HTTP_PORT, LOGIN_SHELL_ENV_TIMEOUT_MS,
        MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
        MARKETPLACE_PROBE_MAX_CONCURRENCY, MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
        MAX_BROWSER_LOCAL_ASSET_BYTES, MAX_BROWSER_URL_CHARS, MAX_CODE_FONT_SIZE,
        MAX_COMMAND_RULE_PATTERN_CHARS, MAX_COMMAND_RULES_PER_WORKSPACE, MAX_CUSTOM_CA_CERT_BYTES,
        MAX_CUSTOM_CA_CERT_PATH_CHARS, MAX_DEEP_LINK_PROMPT_BYTES, MAX_DISABLED_USER_SKILLS,
        MAX_EXTERNAL_EDITOR_CHARS, MAX_FONT_FAMILY_CHARS, MAX_IPC_ERROR_DETAIL_BYTES,
        MAX_LOCAL_MCP_HTTP_SESSIONS, MAX_OPEN_BROWSER_TABS, MAX_PENDING_DEEP_LINKS,
        MAX_TERMINAL_FONT_SIZE, MAX_UI_FONT_SIZE, MAX_UI_ZOOM_PERCENT, MAX_WEB_ELEMENT_HTML_CHARS,
        MAX_WEB_ELEMENT_TEXT_CHARS, MAX_WORKSPACE_COMMAND_RULE_SCOPES,
        MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, MAX_WORKSPACE_RULE_KEY_CHARS, MENU_ACTION_EVENT,
        MIN_CODE_FONT_SIZE, MIN_TERMINAL_FONT_SIZE, MIN_UI_FONT_SIZE, MIN_UI_ZOOM_PERCENT,
        NOTIFICATION_CLICKED_EVENT, PROVIDER_AUTH_CHANGED_EVENT, RUNTIME_QUOTA_UPDATED_EVENT,
        RUNTIME_THREAD_ACTIVITY_EVENT, SCHEDULED_TASKS_CHANGED_EVENT, THREADS_AUTO_ARCHIVED_EVENT,
        UPDATER_STATE_EVENT, WORKSPACE_DIRS_CHANGED_EVENT, WORKSPACE_LAUNCH_REQUESTED_EVENT,
        WORKTREE_CREATION_PROGRESS_EVENT,
    },
    model::{
        MAX_CAPSULE_SUBAGENT_ENTRIES, MAX_EDITING_FOLLOWUP_THREADS,
        MAX_IMAGE_ANNOTATION_EXPORT_PIXELS, MAX_IMAGE_ANNOTATION_HISTORY,
        MAX_IMAGE_ANNOTATION_PEN_POINTS, MAX_IMAGE_ANNOTATION_TEXT_CHARS, MAX_IMAGE_ANNOTATIONS,
        MAX_MCP_CALLER_LABEL_CHARS, MAX_OPEN_SIDE_CHAT_TABS, MAX_OPEN_SUBAGENT_TABS,
        MAX_PPTX_ELEMENT_COMMENT_CHARS, MAX_QUEUED_FOLLOWUPS_PER_THREAD, MAX_SELECTION_QUOTE_CHARS,
        MAX_SELECTION_QUOTES_PER_TURN, MAX_SELECTION_QUOTES_TOTAL_CHARS,
        MAX_SUBAGENT_TRACE_ITEM_BYTES, MAX_SUBAGENT_TRACE_ITEMS, MAX_SUBAGENT_TRACE_TOTAL_BYTES,
        MAX_THREAD_TRACE_TURNS, MAX_THREAD_TRACE_WATERFALL_SEGMENTS,
    },
    runtime::state::MAX_CONNECTION_NOTICES,
    session_ops::{
        CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS, CONTEXT_COMPACTION_TIMEOUT_MS,
        CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW, CONTEXT_HANDOFF_MAX_BYTES,
        CONTEXT_HANDOFF_MAX_MESSAGE_BYTES, CONTEXT_HANDOFF_MAX_TOKENS,
        CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES, CONTEXT_HANDOFF_MIN_RESERVE_TOKENS,
        CONTEXT_HANDOFF_RESERVE_PERCENT, MAX_QUEUED_COMPACTIONS_PER_THREAD,
        MAX_THREAD_SESSION_CURSORS, NATIVE_SESSION_FILE_TIMEOUT_MS,
        NATIVE_SESSION_IMPORT_MAX_BYTES, NATIVE_SESSION_IMPORT_MAX_TURNS,
        NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
        NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE,
        NATIVE_SESSION_SCAN_TIMEOUT_MS, THREAD_FORK_NATIVE_TIMEOUT_MS,
    },
    storage::{
        drafts::{MAX_THREAD_DRAFT_BYTES, MAX_THREAD_DRAFTS},
        search::matching::SEARCH_FTS_MIN_CHARS,
        threads::lifecycle::AUTO_THREAD_TITLE_MAX_CHARS,
    },
    terminal::{
        TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS,
    },
    workspace::worktree_roots::MAX_WORKTREE_DIRECTORY_CHARS,
    workspace_files::MAX_WATCHED_DIRS,
};

/// Formats one numeric TypeScript `export const` declaration.
fn push_number_const(out: &mut String, name: &str, value: impl std::fmt::Display) {
    writeln!(out, "export const {name} = {value};").expect("write number constant");
}

/// Formats one JSON-escaped string TypeScript `export const` declaration.
fn push_string_const(out: &mut String, name: &str, value: &str) {
    let encoded = serde_json::to_string(value).expect("encode string constant");
    writeln!(out, "export const {name} = {encoded};").expect("write string constant");
}

/// Emits a table of numeric TypeScript `export const` declarations in deterministic order.
fn push_number_consts(out: &mut String, entries: &[(&str, u128)]) {
    for &(name, value) in entries {
        push_number_const(out, name, value);
    }
}

/// Emits a table of string TypeScript `export const` declarations in deterministic order.
fn push_string_consts(out: &mut String, entries: &[(&str, &str)]) {
    for &(name, value) in entries {
        push_string_const(out, name, value);
    }
}

/// Builds a `(name, value as u128)` entry for `render_constants_ts` tables.
macro_rules! const_u128 {
    ($c:ident) => {
        (stringify!($c), $c as u128)
    };
}

const CORE_STORAGE_AND_TERMINAL_CONSTS: &[(&str, u128)] = &[
    const_u128!(CURRENT_SETTINGS_VERSION),
    const_u128!(DEFAULT_UI_ZOOM_PERCENT),
    const_u128!(MIN_UI_ZOOM_PERCENT),
    const_u128!(MAX_UI_ZOOM_PERCENT),
    const_u128!(DEFAULT_UI_FONT_SIZE),
    const_u128!(MIN_UI_FONT_SIZE),
    const_u128!(MAX_UI_FONT_SIZE),
    const_u128!(DEFAULT_CODE_FONT_SIZE),
    const_u128!(MIN_CODE_FONT_SIZE),
    const_u128!(MAX_CODE_FONT_SIZE),
    const_u128!(DEFAULT_TERMINAL_FONT_SIZE),
    const_u128!(MIN_TERMINAL_FONT_SIZE),
    const_u128!(MAX_TERMINAL_FONT_SIZE),
    const_u128!(MAX_FONT_FAMILY_CHARS),
    const_u128!(MAX_IPC_ERROR_DETAIL_BYTES),
    const_u128!(MAX_DISABLED_USER_SKILLS),
    const_u128!(MAX_WORKSPACE_REASONING_EFFORT_ENTRIES),
    const_u128!(MAX_WORKSPACE_COMMAND_RULE_SCOPES),
    const_u128!(MAX_COMMAND_RULES_PER_WORKSPACE),
    const_u128!(MAX_COMMAND_RULE_PATTERN_CHARS),
    const_u128!(MAX_WORKSPACE_RULE_KEY_CHARS),
    const_u128!(MAX_EXTERNAL_EDITOR_CHARS),
    const_u128!(MAX_CUSTOM_CA_CERT_PATH_CHARS),
    const_u128!(MAX_CUSTOM_CA_CERT_BYTES),
    const_u128!(LOGIN_SHELL_ENV_TIMEOUT_MS),
    const_u128!(LOCAL_MCP_MIN_HTTP_PORT),
    const_u128!(LOCAL_MCP_MAX_HTTP_PORT),
    const_u128!(MAX_LOCAL_MCP_HTTP_SESSIONS),
    const_u128!(MAX_MCP_CALLER_LABEL_CHARS),
    const_u128!(MAX_PROVIDER_INSTANCES),
    const_u128!(PROVIDER_CONNECTION_SLOW_LATENCY_MS),
    const_u128!(MAX_CUSTOM_MODELS_PER_INSTANCE),
    const_u128!(MAX_CUSTOM_MODEL_EFFORT_LEVELS),
    const_u128!(MAX_MODEL_PREFERENCES_PER_INSTANCE),
    const_u128!(MAX_SUBAGENT_TRACE_ITEMS),
    const_u128!(MAX_SUBAGENT_TRACE_ITEM_BYTES),
    const_u128!(MAX_SUBAGENT_TRACE_TOTAL_BYTES),
    const_u128!(MAX_OPEN_SUBAGENT_TABS),
    const_u128!(MAX_OPEN_SIDE_CHAT_TABS),
    const_u128!(MAX_OPEN_BROWSER_TABS),
    const_u128!(MAX_BROWSER_URL_CHARS),
    const_u128!(MAX_WEB_ELEMENT_TEXT_CHARS),
    const_u128!(MAX_WEB_ELEMENT_HTML_CHARS),
    const_u128!(MAX_BROWSER_LOCAL_ASSET_BYTES),
    const_u128!(MAX_SELECTION_QUOTE_CHARS),
    const_u128!(MAX_SELECTION_QUOTES_TOTAL_CHARS),
    const_u128!(MAX_SELECTION_QUOTES_PER_TURN),
    const_u128!(MAX_IMAGE_ANNOTATIONS),
    (
        "MAX_IMAGE_ANNOTATION_HISTORY",
        MAX_IMAGE_ANNOTATION_HISTORY as u128,
    ),
    (
        "MAX_IMAGE_ANNOTATION_EXPORT_PIXELS",
        MAX_IMAGE_ANNOTATION_EXPORT_PIXELS as u128,
    ),
    (
        "MAX_IMAGE_ANNOTATION_TEXT_CHARS",
        MAX_IMAGE_ANNOTATION_TEXT_CHARS as u128,
    ),
    (
        "MAX_IMAGE_ANNOTATION_PEN_POINTS",
        MAX_IMAGE_ANNOTATION_PEN_POINTS as u128,
    ),
    (
        "MAX_PPTX_ELEMENT_COMMENT_CHARS",
        MAX_PPTX_ELEMENT_COMMENT_CHARS as u128,
    ),
    (
        "MAX_CAPSULE_SUBAGENT_ENTRIES",
        MAX_CAPSULE_SUBAGENT_ENTRIES as u128,
    ),
    ("MAX_CONNECTION_NOTICES", MAX_CONNECTION_NOTICES as u128),
    ("MAX_THREAD_TITLE_CHARS", MAX_THREAD_TITLE_CHARS as u128),
    (
        "AUTO_THREAD_TITLE_MAX_CHARS",
        AUTO_THREAD_TITLE_MAX_CHARS as u128,
    ),
    ("HISTORY_PAGE_MAX_TURNS", HISTORY_PAGE_MAX_TURNS as u128),
    ("HISTORY_PAGE_MAX_BYTES", HISTORY_PAGE_MAX_BYTES as u128),
    ("MAX_THREAD_TRACE_TURNS", MAX_THREAD_TRACE_TURNS as u128),
    (
        "MAX_THREAD_TRACE_WATERFALL_SEGMENTS",
        MAX_THREAD_TRACE_WATERFALL_SEGMENTS as u128,
    ),
    ("SEARCH_MAX_QUERY_CHARS", SEARCH_MAX_QUERY_CHARS as u128),
    ("SEARCH_FTS_MIN_CHARS", SEARCH_FTS_MIN_CHARS as u128),
    ("SEARCH_MAX_RESULTS", SEARCH_MAX_RESULTS as u128),
    ("SEARCH_SNIPPET_MAX_CHARS", SEARCH_SNIPPET_MAX_CHARS as u128),
    ("MAX_TURN_ATTACHMENTS", MAX_TURN_ATTACHMENTS as u128),
    (
        "MAX_TURN_ATTACHMENTS_TOTAL_BYTES",
        MAX_TURN_ATTACHMENTS_TOTAL_BYTES as u128,
    ),
    (
        "OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES",
        OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES as u128,
    ),
    (
        "MAX_INLINE_EXPAND_TEXT_BYTES",
        MAX_INLINE_EXPAND_TEXT_BYTES as u128,
    ),
    (
        "MAX_EDITING_FOLLOWUP_THREADS",
        MAX_EDITING_FOLLOWUP_THREADS as u128,
    ),
    (
        "MAX_QUEUED_FOLLOWUPS_PER_THREAD",
        MAX_QUEUED_FOLLOWUPS_PER_THREAD as u128,
    ),
    ("MAX_THREAD_DRAFT_BYTES", MAX_THREAD_DRAFT_BYTES as u128),
    ("MAX_THREAD_DRAFTS", MAX_THREAD_DRAFTS as u128),
    (
        "MAX_STAGING_CONCURRENCY_PER_SCOPE",
        MAX_STAGING_CONCURRENCY_PER_SCOPE as u128,
    ),
    (
        "MAX_ACTIVE_TERMINALS_GLOBAL",
        MAX_ACTIVE_TERMINALS_GLOBAL as u128,
    ),
    (
        "TERMINAL_SCROLLBACK_MAX_LINES",
        TERMINAL_SCROLLBACK_MAX_LINES as u128,
    ),
    (
        "TERMINAL_SCROLLBACK_MAX_BYTES",
        TERMINAL_SCROLLBACK_MAX_BYTES as u128,
    ),
    (
        "TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES",
        TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES as u128,
    ),
    (
        "TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES",
        TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES as u128,
    ),
    ("TERMINAL_MAX_WRITE_BYTES", TERMINAL_MAX_WRITE_BYTES as u128),
    ("MAX_TERMINAL_SHELL_CHARS", MAX_TERMINAL_SHELL_CHARS as u128),
    ("TERMINAL_DEFAULT_COLS", TERMINAL_DEFAULT_COLS as u128),
    ("TERMINAL_DEFAULT_ROWS", TERMINAL_DEFAULT_ROWS as u128),
    ("TERMINAL_MIN_COLS", TERMINAL_MIN_COLS as u128),
    ("TERMINAL_MIN_ROWS", TERMINAL_MIN_ROWS as u128),
    (
        "WORKSPACE_DIR_MAX_ENTRIES",
        WORKSPACE_DIR_MAX_ENTRIES as u128,
    ),
    (
        "WORKSPACE_PREVIEW_MAX_BYTES",
        WORKSPACE_PREVIEW_MAX_BYTES as u128,
    ),
    (
        "WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES",
        WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES as u128,
    ),
    ("MAX_WATCHED_DIRS", MAX_WATCHED_DIRS as u128),
    (
        "WORKTREE_CREATE_TIMEOUT_SECS",
        WORKTREE_CREATE_TIMEOUT_SECS as u128,
    ),
    (
        "MAX_WORKTREE_INCLUDE_FILES",
        MAX_WORKTREE_INCLUDE_FILES as u128,
    ),
    (
        "MAX_WORKTREE_INCLUDE_BYTES",
        MAX_WORKTREE_INCLUDE_BYTES as u128,
    ),
    (
        "MAX_WORKTREE_SETUP_COMMAND_CHARS",
        MAX_WORKTREE_SETUP_COMMAND_CHARS as u128,
    ),
    (
        "MAX_PREVIOUS_WORKTREE_DIRS",
        MAX_PREVIOUS_WORKTREE_DIRS as u128,
    ),
    (
        "MAX_WORKTREE_DIRECTORY_CHARS",
        MAX_WORKTREE_DIRECTORY_CHARS as u128,
    ),
    (
        "CHECKPOINT_BASELINE_TIMEOUT_MS",
        CHECKPOINT_BASELINE_TIMEOUT_MS as u128,
    ),
    (
        "CHECKPOINT_GIT_OP_TIMEOUT_MS",
        CHECKPOINT_GIT_OP_TIMEOUT_MS as u128,
    ),
    (
        "MAX_CHECKPOINTS_PER_THREAD",
        MAX_CHECKPOINTS_PER_THREAD as u128,
    ),
    (
        "MAX_CHECKPOINT_FILES_SUMMARY",
        MAX_CHECKPOINT_FILES_SUMMARY as u128,
    ),
    (
        "CHECKPOINT_DIFF_MAX_BYTES",
        CHECKPOINT_DIFF_MAX_BYTES as u128,
    ),
];

const CORE_GIT_AND_HOST_CONSTS: &[(&str, u128)] = &[
    (
        "DIAGNOSTIC_BUNDLE_MAX_BYTES",
        DIAGNOSTIC_BUNDLE_MAX_BYTES as u128,
    ),
    (
        "MAX_DEEP_LINK_PROMPT_BYTES",
        MAX_DEEP_LINK_PROMPT_BYTES as u128,
    ),
    ("MAX_PENDING_DEEP_LINKS", MAX_PENDING_DEEP_LINKS as u128),
    (
        "DEEP_LINK_PREVIEW_MAX_CHARS",
        DEEP_LINK_PREVIEW_MAX_CHARS as u128,
    ),
    (
        "DEEP_LINK_PREVIEW_MAX_LINES",
        DEEP_LINK_PREVIEW_MAX_LINES as u128,
    ),
    (
        "AUTO_UPDATE_STARTUP_DELAY_MS",
        AUTO_UPDATE_STARTUP_DELAY_MS as u128,
    ),
    (
        "AUTO_UPDATE_CHECK_INTERVAL_MS",
        AUTO_UPDATE_CHECK_INTERVAL_MS as u128,
    ),
    (
        "DEFAULT_AUTO_ARCHIVE_AFTER_DAYS",
        DEFAULT_AUTO_ARCHIVE_AFTER_DAYS as u128,
    ),
    (
        "AUTO_ARCHIVE_STARTUP_DELAY_MS",
        AUTO_ARCHIVE_STARTUP_DELAY_MS as u128,
    ),
    (
        "AUTO_ARCHIVE_SCAN_INTERVAL_MS",
        AUTO_ARCHIVE_SCAN_INTERVAL_MS as u128,
    ),
    (
        "AUTO_ARCHIVE_MAX_BATCH_THREADS",
        AUTO_ARCHIVE_MAX_BATCH_THREADS as u128,
    ),
    ("MAX_SCHEDULED_TASKS", MAX_SCHEDULED_TASKS as u128),
    (
        "MAX_RUNS_PER_SCHEDULED_TASK",
        MAX_RUNS_PER_SCHEDULED_TASK as u128,
    ),
    (
        "SCHEDULED_TASK_RUN_RETENTION_DAYS",
        SCHEDULED_TASK_RUN_RETENTION_DAYS as u128,
    ),
    ("MIN_SCHEDULE_INTERVAL_MS", MIN_SCHEDULE_INTERVAL_MS as u128),
    (
        "SCHEDULED_TASK_MISFIRE_GRACE_MS",
        SCHEDULED_TASK_MISFIRE_GRACE_MS as u128,
    ),
    (
        "SCHEDULED_TASK_WAKE_SETTLE_MS",
        SCHEDULED_TASK_WAKE_SETTLE_MS as u128,
    ),
    (
        "SCHEDULED_TASK_GATE_TIMEOUT_MS",
        SCHEDULED_TASK_GATE_TIMEOUT_MS as u128,
    ),
    (
        "SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES",
        SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES as u128,
    ),
    (
        "MAX_SCHEDULED_TASK_TITLE_CHARS",
        MAX_SCHEDULED_TASK_TITLE_CHARS as u128,
    ),
    (
        "MAX_SCHEDULED_TASK_PROMPT_BYTES",
        MAX_SCHEDULED_TASK_PROMPT_BYTES as u128,
    ),
    (
        "MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES",
        MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES as u128,
    ),
    (
        "MAX_SCHEDULED_TASK_REFERENCES",
        MAX_SCHEDULED_TASK_REFERENCES as u128,
    ),
    (
        "MAX_RICH_PROMPT_SCAN_DEPTH",
        MAX_RICH_PROMPT_SCAN_DEPTH as u128,
    ),
    (
        "MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS",
        MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS as u128,
    ),
];

const SESSION_OPS_AND_EXT_CONSTS: &[(&str, u128)] = &[
    (
        "MAX_THREAD_SESSION_CURSORS",
        MAX_THREAD_SESSION_CURSORS as u128,
    ),
    (
        "CONTEXT_HANDOFF_MAX_TOKENS",
        CONTEXT_HANDOFF_MAX_TOKENS as u128,
    ),
    (
        "CONTEXT_HANDOFF_MAX_BYTES",
        CONTEXT_HANDOFF_MAX_BYTES as u128,
    ),
    (
        "CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW",
        CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW as u128,
    ),
    (
        "CONTEXT_HANDOFF_MIN_RESERVE_TOKENS",
        CONTEXT_HANDOFF_MIN_RESERVE_TOKENS as u128,
    ),
    (
        "CONTEXT_HANDOFF_RESERVE_PERCENT",
        CONTEXT_HANDOFF_RESERVE_PERCENT as u128,
    ),
    (
        "CONTEXT_HANDOFF_MAX_MESSAGE_BYTES",
        CONTEXT_HANDOFF_MAX_MESSAGE_BYTES as u128,
    ),
    (
        "CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES",
        CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES as u128,
    ),
    (
        "NATIVE_SESSION_SCAN_PAGE_SIZE",
        NATIVE_SESSION_SCAN_PAGE_SIZE as u128,
    ),
    (
        "NATIVE_SESSION_SCAN_MAX_TOTAL",
        NATIVE_SESSION_SCAN_MAX_TOTAL as u128,
    ),
    (
        "NATIVE_SESSION_META_MAX_LINES",
        NATIVE_SESSION_META_MAX_LINES as u128,
    ),
    (
        "NATIVE_SESSION_META_MAX_BYTES",
        NATIVE_SESSION_META_MAX_BYTES as u128,
    ),
    (
        "NATIVE_SESSION_FILE_TIMEOUT_MS",
        NATIVE_SESSION_FILE_TIMEOUT_MS as u128,
    ),
    (
        "NATIVE_SESSION_SCAN_TIMEOUT_MS",
        NATIVE_SESSION_SCAN_TIMEOUT_MS as u128,
    ),
    (
        "NATIVE_SESSION_IMPORT_MAX_TURNS",
        NATIVE_SESSION_IMPORT_MAX_TURNS as u128,
    ),
    (
        "NATIVE_SESSION_IMPORT_MAX_BYTES",
        NATIVE_SESSION_IMPORT_MAX_BYTES as u128,
    ),
    (
        "CONTEXT_COMPACTION_TIMEOUT_MS",
        CONTEXT_COMPACTION_TIMEOUT_MS as u128,
    ),
    (
        "CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS",
        CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS as u128,
    ),
    (
        "MAX_QUEUED_COMPACTIONS_PER_THREAD",
        MAX_QUEUED_COMPACTIONS_PER_THREAD as u128,
    ),
    (
        "THREAD_FORK_NATIVE_TIMEOUT_MS",
        THREAD_FORK_NATIVE_TIMEOUT_MS as u128,
    ),
    ("ACP_REGISTRY_MAX_BYTES", ACP_REGISTRY_MAX_BYTES as u128),
    ("ACP_REGISTRY_MAX_AGENTS", ACP_REGISTRY_MAX_AGENTS as u128),
    (
        "ACP_REGISTRY_FETCH_TIMEOUT_MS",
        ACP_REGISTRY_FETCH_TIMEOUT_MS as u128,
    ),
    ("MARKETPLACE_CACHE_TTL_MS", MARKETPLACE_CACHE_TTL_MS as u128),
    (
        "MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS",
        MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS as u128,
    ),
    (
        "MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS",
        MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS as u128,
    ),
    (
        "MARKETPLACE_PROBE_MAX_CONCURRENCY",
        MARKETPLACE_PROBE_MAX_CONCURRENCY as u128,
    ),
    (
        "MAX_USER_EXTERNAL_MCP_SERVERS",
        MAX_USER_EXTERNAL_MCP_SERVERS as u128,
    ),
    (
        "MAX_EXTERNAL_MCP_ENV_VARS",
        MAX_EXTERNAL_MCP_ENV_VARS as u128,
    ),
    ("MAX_EXTERNAL_MCP_HEADERS", MAX_EXTERNAL_MCP_HEADERS as u128),
    (
        "MAX_ENV_VARS_PER_INSTANCE",
        MAX_ENV_VARS_PER_INSTANCE as u128,
    ),
    (
        "MAX_WORKSPACE_EXTERNAL_MCP_SERVERS",
        MAX_WORKSPACE_EXTERNAL_MCP_SERVERS as u128,
    ),
    (
        "MAX_WORKSPACE_PROJECT_RULES",
        MAX_WORKSPACE_PROJECT_RULES as u128,
    ),
    (
        "MAX_PROJECT_RULE_PREVIEW_BYTES",
        MAX_PROJECT_RULE_PREVIEW_BYTES as u128,
    ),
    ("MAX_WORKSPACE_SKILLS", MAX_WORKSPACE_SKILLS as u128),
    ("MAX_TURN_SKILLS", MAX_TURN_SKILLS as u128),
    (
        "MAX_SKILL_DESCRIPTION_CHARS",
        MAX_SKILL_DESCRIPTION_CHARS as u128,
    ),
    (
        "EXTERNAL_MCP_STDERR_MAX_BYTES",
        EXTERNAL_MCP_STDERR_MAX_BYTES as u128,
    ),
    (
        "EXTERNAL_MCP_PROBE_TIMEOUT_MS",
        EXTERNAL_MCP_PROBE_TIMEOUT_MS as u128,
    ),
    (
        "EXTERNAL_MCP_PING_TIMEOUT_MS",
        EXTERNAL_MCP_PING_TIMEOUT_MS as u128,
    ),
    (
        "EXTERNAL_MCP_PROBE_MAX_CONCURRENCY",
        EXTERNAL_MCP_PROBE_MAX_CONCURRENCY as u128,
    ),
    ("USAGE_RAW_RETENTION_DAYS", USAGE_RAW_RETENTION_DAYS as u128),
    ("USAGE_RAW_MAX_ROWS", USAGE_RAW_MAX_ROWS as u128),
    (
        "USAGE_THREAD_RANKING_LIMIT",
        USAGE_THREAD_RANKING_LIMIT as u128,
    ),
    (
        "PRICING_CATALOG_MAX_BYTES",
        PRICING_CATALOG_MAX_BYTES as u128,
    ),
    ("PRICING_CATALOG_TTL_SECS", PRICING_CATALOG_TTL_SECS as u128),
    (
        "PRICING_SYNC_COOLDOWN_SECS",
        PRICING_SYNC_COOLDOWN_SECS as u128,
    ),
    (
        "PRICING_FETCH_TIMEOUT_SECS",
        PRICING_FETCH_TIMEOUT_SECS as u128,
    ),
    (
        "DEFAULT_COST_MULTIPLIER_BPS",
        DEFAULT_COST_MULTIPLIER_BPS as u128,
    ),
    ("MIN_COST_MULTIPLIER_BPS", MIN_COST_MULTIPLIER_BPS as u128),
    ("MAX_COST_MULTIPLIER_BPS", MAX_COST_MULTIPLIER_BPS as u128),
    (
        "MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION",
        MAX_CUSTOM_MODEL_RATE_NANODOLLARS_PER_MILLION as u128,
    ),
];

/// Emits core storage, terminal, workspace, worktree, checkpoint, Git/PR, and host numeric constants.
fn push_core_number_consts(out: &mut String) {
    push_number_consts(out, CORE_STORAGE_AND_TERMINAL_CONSTS);
    push_string_const(
        out,
        "CHECKPOINT_DIFF_TRUNCATED_MARKER",
        CHECKPOINT_DIFF_TRUNCATED_MARKER,
    );
    super::git_delivery::push_git_delivery_and_pr_consts(out);
    push_number_consts(out, CORE_GIT_AND_HOST_CONSTS);
}

/// Emits native session operation, marketplace, extension, and usage upper-bound constants.
fn push_session_ops_number_consts(out: &mut String) {
    push_number_consts(out, SESSION_OPS_AND_EXT_CONSTS);
}

/// Emits shared interruption reasons and desktop IPC event channel names.
fn push_host_string_consts(out: &mut String) {
    push_string_consts(
        out,
        &[
            ("ACP_REGISTRY_URL", ACP_REGISTRY_URL),
            ("ACP_REGISTRY_ICON_PREFIX", ACP_REGISTRY_ICON_PREFIX),
            ("DEFAULT_PRICING_CATALOG_URL", DEFAULT_PRICING_CATALOG_URL),
            ("DEFAULT_RELEASES_PAGE_URL", DEFAULT_RELEASES_PAGE_URL),
            (
                "INLINE_CODE_COMMENT_INSTRUCTIONS",
                INLINE_CODE_COMMENT_INSTRUCTIONS,
            ),
            (
                "INTERRUPTED_BY_RESTART_REASON",
                INTERRUPTED_BY_RESTART_REASON,
            ),
            (
                "INTERRUPTED_UNSTARTED_BY_RESTART_REASON",
                INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
            ),
            ("INTERRUPTED_BY_EXIT_REASON", INTERRUPTED_BY_EXIT_REASON),
            (
                "INTERRUPTED_UNSTARTED_BY_EXIT_REASON",
                INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
            ),
            ("ANTIGRAVITY_AUTH_EVENT", ANTIGRAVITY_AUTH_EVENT),
            ("BROWSER_PREVIEW_EVENT", BROWSER_PREVIEW_EVENT),
            ("DEEP_LINK_RECEIVED_EVENT", DEEP_LINK_RECEIVED_EVENT),
            ("EXIT_PROMPT_EVENT", EXIT_PROMPT_EVENT),
            ("EXIT_SETTLING_EVENT", EXIT_SETTLING_EVENT),
            ("GIT_CHANGED_EVENT", GIT_CHANGED_EVENT),
            ("HOST_WAKE_EVENT", HOST_WAKE_EVENT),
            ("MENU_ACTION_EVENT", MENU_ACTION_EVENT),
            ("NOTIFICATION_CLICKED_EVENT", NOTIFICATION_CLICKED_EVENT),
            ("PROVIDER_AUTH_CHANGED_EVENT", PROVIDER_AUTH_CHANGED_EVENT),
            ("RUNTIME_QUOTA_UPDATED_EVENT", RUNTIME_QUOTA_UPDATED_EVENT),
            (
                "RUNTIME_THREAD_ACTIVITY_EVENT",
                RUNTIME_THREAD_ACTIVITY_EVENT,
            ),
            (
                "SCHEDULED_TASKS_CHANGED_EVENT",
                SCHEDULED_TASKS_CHANGED_EVENT,
            ),
            ("THREADS_AUTO_ARCHIVED_EVENT", THREADS_AUTO_ARCHIVED_EVENT),
            ("UPDATER_STATE_EVENT", UPDATER_STATE_EVENT),
            ("WORKSPACE_DIRS_CHANGED_EVENT", WORKSPACE_DIRS_CHANGED_EVENT),
            (
                "WORKSPACE_LAUNCH_REQUESTED_EVENT",
                WORKSPACE_LAUNCH_REQUESTED_EVENT,
            ),
            (
                "WORKTREE_CREATION_PROGRESS_EVENT",
                WORKTREE_CREATION_PROGRESS_EVENT,
            ),
        ],
    );
}

/// Appends the allowed inactivity retention day options for automatic thread archiving.
fn push_auto_archive_allowed_days(out: &mut String) {
    let items: Vec<String> = AUTO_ARCHIVE_ALLOWED_DAYS
        .iter()
        .map(|day| day.to_string())
        .collect();
    writeln!(
        out,
        "export const AUTO_ARCHIVE_ALLOWED_DAYS = [{}] as const;",
        items.join(", ")
    )
    .expect("write AUTO_ARCHIVE_ALLOWED_DAYS");
}

/// Appends the canonical camelCase `DesktopSettings` field names derived from `DesktopSettings::default()`.
fn push_desktop_settings_keys(out: &mut String) {
    let serialized = serde_json::to_value(crate::host_contracts::DesktopSettings::default())
        .expect("serialize default DesktopSettings");
    let map = serialized
        .as_object()
        .expect("DesktopSettings must serialize as a JSON object");
    let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
    keys.sort_unstable();
    writeln!(out, "export const DESKTOP_SETTINGS_KEYS = [")
        .expect("write DESKTOP_SETTINGS_KEYS header");
    for key in keys {
        let encoded = serde_json::to_string(key).expect("encode settings key");
        writeln!(out, "  {encoded},").expect("write settings key element");
    }
    writeln!(out, "] as const;").expect("write DESKTOP_SETTINGS_KEYS footer");
}

/// Appends the exhaustive machine-readable IPC command failure codes for runtime envelope validation.
fn push_command_failure_codes(out: &mut String) {
    writeln!(out, "export const COMMAND_FAILURE_CODES = [")
        .expect("write COMMAND_FAILURE_CODES header");
    for code in CommandFailureCode::ALL {
        let encoded = serde_json::to_string(code.as_str()).expect("encode failure code");
        writeln!(out, "  {encoded},").expect("write failure code element");
    }
    writeln!(out, "] as const;").expect("write COMMAND_FAILURE_CODES footer");
}

/// Emits shared provider default accent presets and baseline capabilities generated from `ProviderKind`.
fn push_provider_baselines(out: &mut String) {
    writeln!(
        out,
        "export const DEFAULT_PROVIDER_ACCENT_COLOR: Readonly<\n  Record<ProviderKind, ProviderAccentColor>\n> = {{"
    )
    .expect("write DEFAULT_PROVIDER_ACCENT_COLOR header");
    for &provider_kind in ALL_PROVIDER_KINDS {
        writeln!(
            out,
            "  {}: {},",
            provider_kind.as_str(),
            serde_json::to_string(provider_kind.default_accent_color().as_str())
                .expect("encode accent color"),
        )
        .expect("write accent color entry");
    }
    writeln!(out, "}};").expect("write DEFAULT_PROVIDER_ACCENT_COLOR footer");

    writeln!(
        out,
        "export const DEFAULT_PROVIDER_CAPABILITIES: Readonly<\n  Record<ProviderKind, ProviderCapabilities>\n> = {{"
    )
    .expect("write DEFAULT_PROVIDER_CAPABILITIES header");
    for &provider_kind in ALL_PROVIDER_KINDS {
        let pretty = serde_json::to_string_pretty(&provider_kind.baseline_capabilities())
            .expect("serialize baseline capabilities");
        let mut lines = pretty.lines();
        let first = lines.next().unwrap_or("{}");
        writeln!(out, "  {}: {first}", provider_kind.as_str()).expect("write capabilities opener");
        for line in lines {
            if line == "}" {
                writeln!(out, "  }},").expect("write capabilities closer");
            } else if let Some((raw_key, raw_val)) =
                line.trim().trim_end_matches(',').split_once(": ")
            {
                let key = raw_key.trim_matches('"');
                writeln!(out, "    {key}: {raw_val},").expect("write capabilities field");
            }
        }
    }
    writeln!(out, "}};").expect("write DEFAULT_PROVIDER_CAPABILITIES footer");
}

/// Renders `packages/contracts/constants.ts` from Rust single-source capacity bounds,
/// provider baseline defaults, interruption reasons, and IPC event channel names.
pub fn render_constants_ts() -> String {
    let mut out = String::from(
        "// This file was generated from Rust single-source constants. Do not edit this file manually.\n\nimport type {\n  ProviderAccentColor,\n  ProviderCapabilities,\n  ProviderKind,\n} from \"./bindings\";\n\n",
    );
    push_core_number_consts(&mut out);
    push_session_ops_number_consts(&mut out);
    super::skills::push_skills_consts(&mut out);
    super::text_gen::push_text_gen_and_steer_consts(&mut out);
    push_host_string_consts(&mut out);
    push_auto_archive_allowed_days(&mut out);
    push_desktop_settings_keys(&mut out);
    push_command_failure_codes(&mut out);
    push_provider_baselines(&mut out);
    out
}
