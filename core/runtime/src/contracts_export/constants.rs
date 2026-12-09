//! Renders `packages/contracts/constants.ts` from Rust single-source capacity upper bounds,
//! Session operation bounds, interruption reasons, IPC event channels, and `COMMAND_FAILURE_CODES`.

use std::fmt::Write as _;

use crate::{
    AUTO_THREAD_TITLE_MAX_CHARS, AUTO_UPDATE_STARTUP_DELAY_MS, CHECKPOINT_BASELINE_TIMEOUT_MS,
    CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    CONTEXT_COMPACTION_INTERRUPT_WATCHDOG_MS, CONTEXT_COMPACTION_TIMEOUT_MS,
    CONTEXT_HANDOFF_DEFAULT_CONTEXT_WINDOW, CONTEXT_HANDOFF_MAX_BYTES,
    CONTEXT_HANDOFF_MAX_MESSAGE_BYTES, CONTEXT_HANDOFF_MAX_TOKENS,
    CONTEXT_HANDOFF_MAX_TOOL_SUMMARY_BYTES, CONTEXT_HANDOFF_MIN_RESERVE_TOKENS,
    CONTEXT_HANDOFF_RESERVE_PERCENT, DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_PRICING_CATALOG_URL,
    DEFAULT_RELEASES_PAGE_URL, DEFAULT_WARNING_THRESHOLD_PERCENT, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES, EXTERNAL_MCP_PING_TIMEOUT_MS,
    EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, EXTERNAL_MCP_PROBE_TIMEOUT_MS,
    EXTERNAL_MCP_STDERR_MAX_BYTES, EXTERNAL_SCAN_CHUNK_BYTES, EXTERNAL_SCAN_CONCURRENCY,
    EXTERNAL_SCAN_TIMEOUT_SECS, GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS,
    GIT_PUSH_MAX_OUTPUT_BYTES, GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS,
    HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, INTERRUPTED_BY_EXIT_REASON,
    INTERRUPTED_BY_RESTART_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON, MAX_ACTIVE_TERMINALS_GLOBAL,
    MAX_CACHED_ENDED_SUBAGENTS_UI, MAX_CAPTURE_INDEXES_PER_REPO, MAX_CHECKPOINT_FILES_SUMMARY,
    MAX_CHECKPOINTS_PER_THREAD, MAX_ITEMS_PER_SUBAGENT, MAX_MANAGED_WORKTREES_GLOBAL,
    MAX_MANAGED_WORKTREES_PER_WORKSPACE, MAX_PREVIOUS_WORKTREE_DIRS,
    MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_PULL_REQUESTS_PER_THREAD,
    MAX_QUEUED_COMPACTIONS_PER_THREAD, MAX_SESSION_BINDINGS_PER_THREAD,
    MAX_SKILL_DESCRIPTION_CHARS, MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_SUBAGENT_ITEM_TEXT_BYTES,
    MAX_SUBAGENTS_PER_THREAD, MAX_TERMINAL_SHELL_CHARS, MAX_TERMINALS_PER_WORKSPACE,
    MAX_THREAD_TITLE_CHARS, MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
    MAX_UNSAVED_EXIT_BUFFERS, MAX_USER_EXTERNAL_MCP_SERVERS, MAX_WATCHED_DIRS,
    MAX_WORKSPACE_EXTENSION_TRUST_RECORDS, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS, MAX_WORKTREE_DIRECTORY_CHARS,
    NATIVE_SESSION_FILE_TIMEOUT_MS, NATIVE_SESSION_IMPORT_MAX_BYTES,
    NATIVE_SESSION_IMPORT_MAX_TURNS, NATIVE_SESSION_META_MAX_BYTES, NATIVE_SESSION_META_MAX_LINES,
    NATIVE_SESSION_SCAN_MAX_TOTAL, NATIVE_SESSION_SCAN_PAGE_SIZE, NATIVE_SESSION_SCAN_TIMEOUT_MS,
    OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
    PRICING_CATALOG_MAX_BYTES, PRICING_CATALOG_TTL_SECS, PRICING_FETCH_TIMEOUT_SECS,
    PRICING_SYNC_COOLDOWN_SECS, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SNIPPET_MAX_CHARS, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS, TERMINAL_SCROLLBACK_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
    THREAD_FORK_NATIVE_TIMEOUT_MS, USAGE_RAW_MAX_ROWS, USAGE_RAW_RETENTION_DAYS,
    USAGE_THREAD_RANKING_LIMIT, WORKSPACE_DIR_MAX_ENTRIES, WORKSPACE_EDIT_MAX_BYTES,
    WORKSPACE_PREVIEW_MAX_BYTES, WORKTREE_CREATE_TIMEOUT_SECS,
    host_contracts::{
        ACP_REGISTRY_FETCH_TIMEOUT_MS, ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_MAX_AGENTS,
        ACP_REGISTRY_MAX_BYTES, ACP_REGISTRY_URL, ANTIGRAVITY_AUTH_EVENT, CURRENT_SETTINGS_VERSION,
        CommandFailureCode, DISK_FULL_EVENT, EXIT_PROMPT_EVENT, EXIT_SETTLING_EVENT,
        GIT_CHANGED_EVENT, MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
        MARKETPLACE_PROBE_MAX_CONCURRENCY, MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
        MAX_DETECTED_CLI_LOCATIONS, MENU_ACTION_EVENT, PROVIDER_AUTH_CHANGED_EVENT,
        PROVIDER_INSTALL_PROGRESS_EVENT, STORAGE_QUOTA_EVENT, UPDATER_STATE_EVENT,
        WORKSPACE_DIRS_CHANGED_EVENT, WORKTREE_CREATION_PROGRESS_EVENT,
    },
    model::MAX_PROVIDER_INSTANCES,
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

/// Emits core storage, terminal, workspace, worktree, checkpoint, Git/PR, and host numeric constants.
fn push_core_number_consts(out: &mut String) {
    push_number_consts(
        out,
        &[
            ("CURRENT_SETTINGS_VERSION", CURRENT_SETTINGS_VERSION as u128),
            ("MAX_PROVIDER_INSTANCES", MAX_PROVIDER_INSTANCES as u128),
            ("MAX_THREAD_TITLE_CHARS", MAX_THREAD_TITLE_CHARS as u128),
            (
                "AUTO_THREAD_TITLE_MAX_CHARS",
                AUTO_THREAD_TITLE_MAX_CHARS as u128,
            ),
            ("HISTORY_PAGE_MAX_TURNS", HISTORY_PAGE_MAX_TURNS as u128),
            ("HISTORY_PAGE_MAX_BYTES", HISTORY_PAGE_MAX_BYTES as u128),
            ("SEARCH_MAX_QUERY_CHARS", SEARCH_MAX_QUERY_CHARS as u128),
            ("SEARCH_FTS_MIN_CHARS", SEARCH_FTS_MIN_CHARS as u128),
            ("SEARCH_MAX_RESULTS", SEARCH_MAX_RESULTS as u128),
            ("SEARCH_SNIPPET_MAX_CHARS", SEARCH_SNIPPET_MAX_CHARS as u128),
            (
                "DEFAULT_HISTORY_QUOTA_BYTES",
                DEFAULT_HISTORY_QUOTA_BYTES as u128,
            ),
            (
                "DEFAULT_WARNING_THRESHOLD_PERCENT",
                DEFAULT_WARNING_THRESHOLD_PERCENT as u128,
            ),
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
                "MAX_STAGING_CONCURRENCY_PER_SCOPE",
                MAX_STAGING_CONCURRENCY_PER_SCOPE as u128,
            ),
            (
                "MAX_TERMINALS_PER_WORKSPACE",
                MAX_TERMINALS_PER_WORKSPACE as u128,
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
            ("WORKSPACE_EDIT_MAX_BYTES", WORKSPACE_EDIT_MAX_BYTES as u128),
            ("MAX_WATCHED_DIRS", MAX_WATCHED_DIRS as u128),
            (
                "MAX_MANAGED_WORKTREES_PER_WORKSPACE",
                MAX_MANAGED_WORKTREES_PER_WORKSPACE as u128,
            ),
            (
                "MAX_MANAGED_WORKTREES_GLOBAL",
                MAX_MANAGED_WORKTREES_GLOBAL as u128,
            ),
            (
                "WORKTREE_CREATE_TIMEOUT_SECS",
                WORKTREE_CREATE_TIMEOUT_SECS as u128,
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
                "MAX_CAPTURE_INDEXES_PER_REPO",
                MAX_CAPTURE_INDEXES_PER_REPO as u128,
            ),
            (
                "MAX_CHECKPOINT_FILES_SUMMARY",
                MAX_CHECKPOINT_FILES_SUMMARY as u128,
            ),
            (
                "CHECKPOINT_DIFF_MAX_BYTES",
                CHECKPOINT_DIFF_MAX_BYTES as u128,
            ),
        ],
    );
    push_string_const(
        out,
        "CHECKPOINT_DIFF_TRUNCATED_MARKER",
        CHECKPOINT_DIFF_TRUNCATED_MARKER,
    );
    push_number_consts(
        out,
        &[
            ("GIT_PUSH_TIMEOUT_MS", GIT_PUSH_TIMEOUT_MS as u128),
            (
                "GIT_PUSH_MAX_OUTPUT_BYTES",
                GIT_PUSH_MAX_OUTPUT_BYTES as u128,
            ),
            (
                "GIT_PUSH_PREVIEW_MAX_COMMITS",
                GIT_PUSH_PREVIEW_MAX_COMMITS as u128,
            ),
            ("GH_CLI_TIMEOUT_MS", GH_CLI_TIMEOUT_MS as u128),
            ("GH_CLI_MAX_CONCURRENCY", GH_CLI_MAX_CONCURRENCY as u128),
            ("PR_CACHE_MAX_ENTRIES", PR_CACHE_MAX_ENTRIES as u128),
            ("PR_CACHE_TTL_MS", PR_CACHE_TTL_MS as u128),
            (
                "MAX_PULL_REQUESTS_PER_THREAD",
                MAX_PULL_REQUESTS_PER_THREAD as u128,
            ),
            (
                "DIAGNOSTIC_BUNDLE_MAX_BYTES",
                DIAGNOSTIC_BUNDLE_MAX_BYTES as u128,
            ),
            (
                "DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES",
                DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES as u128,
            ),
            ("MAX_UNSAVED_EXIT_BUFFERS", MAX_UNSAVED_EXIT_BUFFERS as u128),
            (
                "AUTO_UPDATE_STARTUP_DELAY_MS",
                AUTO_UPDATE_STARTUP_DELAY_MS as u128,
            ),
        ],
    );
}

/// Emits native session operation upper-bound constants (ADR 0014).
fn push_session_ops_number_consts(out: &mut String) {
    push_number_consts(
        out,
        &[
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
            (
                "MAX_SESSION_BINDINGS_PER_THREAD",
                MAX_SESSION_BINDINGS_PER_THREAD as u128,
            ),
            ("MAX_SUBAGENTS_PER_THREAD", MAX_SUBAGENTS_PER_THREAD as u128),
            ("MAX_ITEMS_PER_SUBAGENT", MAX_ITEMS_PER_SUBAGENT as u128),
            (
                "MAX_SUBAGENT_ITEM_TEXT_BYTES",
                MAX_SUBAGENT_ITEM_TEXT_BYTES as u128,
            ),
            (
                "MAX_CACHED_ENDED_SUBAGENTS_UI",
                MAX_CACHED_ENDED_SUBAGENTS_UI as u128,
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
                "MAX_DETECTED_CLI_LOCATIONS",
                MAX_DETECTED_CLI_LOCATIONS as u128,
            ),
            (
                "MAX_USER_EXTERNAL_MCP_SERVERS",
                MAX_USER_EXTERNAL_MCP_SERVERS as u128,
            ),
            (
                "MAX_WORKSPACE_EXTERNAL_MCP_SERVERS",
                MAX_WORKSPACE_EXTERNAL_MCP_SERVERS as u128,
            ),
            (
                "MAX_WORKSPACE_EXTENSION_TRUST_RECORDS",
                MAX_WORKSPACE_EXTENSION_TRUST_RECORDS as u128,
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
                "EXTERNAL_SCAN_CONCURRENCY",
                EXTERNAL_SCAN_CONCURRENCY as u128,
            ),
            (
                "EXTERNAL_SCAN_TIMEOUT_SECS",
                EXTERNAL_SCAN_TIMEOUT_SECS as u128,
            ),
            (
                "EXTERNAL_SCAN_CHUNK_BYTES",
                EXTERNAL_SCAN_CHUNK_BYTES as u128,
            ),
        ],
    );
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
            ("EXIT_PROMPT_EVENT", EXIT_PROMPT_EVENT),
            ("EXIT_SETTLING_EVENT", EXIT_SETTLING_EVENT),
            ("GIT_CHANGED_EVENT", GIT_CHANGED_EVENT),
            ("MENU_ACTION_EVENT", MENU_ACTION_EVENT),
            ("PROVIDER_AUTH_CHANGED_EVENT", PROVIDER_AUTH_CHANGED_EVENT),
            (
                "PROVIDER_INSTALL_PROGRESS_EVENT",
                PROVIDER_INSTALL_PROGRESS_EVENT,
            ),
            ("STORAGE_QUOTA_EVENT", STORAGE_QUOTA_EVENT),
            ("DISK_FULL_EVENT", DISK_FULL_EVENT),
            ("UPDATER_STATE_EVENT", UPDATER_STATE_EVENT),
            ("WORKSPACE_DIRS_CHANGED_EVENT", WORKSPACE_DIRS_CHANGED_EVENT),
            (
                "WORKTREE_CREATION_PROGRESS_EVENT",
                WORKTREE_CREATION_PROGRESS_EVENT,
            ),
        ],
    );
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

/// Renders `packages/contracts/constants.ts` from Rust single-source capacity bounds,
/// interruption reasons, and IPC event channel names.
pub(super) fn render_constants_ts() -> String {
    let mut out = String::from(
        "// This file was generated from Rust single-source constants. Do not edit this file manually.\n\n",
    );
    push_core_number_consts(&mut out);
    push_session_ops_number_consts(&mut out);
    push_host_string_consts(&mut out);
    push_command_failure_codes(&mut out);
    out
}
