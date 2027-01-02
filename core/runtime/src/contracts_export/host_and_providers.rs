//! Single-source TypeScript constant exports for desktop host IPC events, settings keys,
//! command failure codes, and provider baseline metadata.

use std::fmt::Write as _;

use pamu_provider_api::{ALL_PROVIDER_KINDS, INLINE_CODE_COMMENT_INSTRUCTIONS};

use crate::{
    DEFAULT_PRICING_CATALOG_URL, DEFAULT_RELEASES_PAGE_URL, INTERRUPTED_BY_EXIT_REASON,
    INTERRUPTED_BY_RESTART_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    host_contracts::{
        ACP_REGISTRY_ICON_PREFIX, ACP_REGISTRY_URL, ANTIGRAVITY_AUTH_EVENT,
        AUTO_ARCHIVE_ALLOWED_DAYS, BROWSER_PREVIEW_EVENT, CommandFailureCode,
        EXIT_PROMPT_DISMISSED_EVENT, EXIT_PROMPT_EVENT, EXIT_SETTLING_EVENT, GIT_CHANGED_EVENT,
        MENU_ACTION_EVENT, NOTIFICATION_CLICKED_EVENT, PROVIDER_AUTH_CHANGED_EVENT,
        RUNTIME_QUOTA_UPDATED_EVENT, RUNTIME_THREAD_ACTIVITY_EVENT, SCHEDULED_TASKS_CHANGED_EVENT,
        THREADS_AUTO_ARCHIVED_EVENT, UPDATER_STATE_EVENT, WORKSPACE_DIRS_CHANGED_EVENT,
        WORKTREE_CREATION_PROGRESS_EVENT,
    },
};

/// Appends host string constants, auto-archive options, settings keys, failure codes, and provider baselines.
pub(super) fn push_host_and_provider_consts(out: &mut String) {
    push_host_string_consts(out);
    push_auto_archive_allowed_days(out);
    push_desktop_settings_keys(out);
    push_command_failure_codes(out);
    push_provider_baselines(out);
}

/// Emits shared interruption reasons and desktop IPC event channel names.
fn push_host_string_consts(out: &mut String) {
    let entries: &[(&str, &str)] = &[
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
        ("EXIT_PROMPT_EVENT", EXIT_PROMPT_EVENT),
        ("EXIT_PROMPT_DISMISSED_EVENT", EXIT_PROMPT_DISMISSED_EVENT),
        ("EXIT_SETTLING_EVENT", EXIT_SETTLING_EVENT),
        ("GIT_CHANGED_EVENT", GIT_CHANGED_EVENT),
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
            "WORKTREE_CREATION_PROGRESS_EVENT",
            WORKTREE_CREATION_PROGRESS_EVENT,
        ),
    ];
    for &(name, value) in entries {
        let encoded = serde_json::to_string(value).expect("encode string constant");
        writeln!(out, "export const {name} = {encoded};").expect("write string constant");
    }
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
