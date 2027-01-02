//! Per-key and per-entry tolerant startup parser for `settings.json` (schema v1).
//! Preserves valid settings, clamps out-of-range numeric preferences, drops only broken
//! `providerInstances` / `externalMcpServers` entries, and enforces Fail-Closed rejection
//! on unsupported higher schema versions (`version > CURRENT_SETTINGS_VERSION`).

use std::collections::{BTreeMap, HashSet};

use pamu_agent_runtime::{
    MAX_PREVIOUS_WORKTREE_DIRS, MAX_USER_EXTERNAL_MCP_SERVERS,
    host_contracts::{
        AUTO_ARCHIVE_ALLOWED_DAYS, CURRENT_SETTINGS_VERSION, ComposerSendKey, DesktopSettings,
        LanguagePreference, LocalMcpSettings, MAX_CODE_FONT_SIZE, MAX_COMMAND_RULES_PER_WORKSPACE,
        MAX_DISABLED_USER_SKILLS, MAX_EXTERNAL_EDITOR_CHARS, MAX_TERMINAL_FONT_SIZE,
        MAX_UI_FONT_SIZE, MAX_UI_ZOOM_PERCENT, MAX_WORKSPACE_COMMAND_RULE_SCOPES,
        MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, MIN_CODE_FONT_SIZE, MIN_TERMINAL_FONT_SIZE,
        MIN_UI_FONT_SIZE, MIN_UI_ZOOM_PERCENT, OutboundProxySettings, SettingsRecoveryKind,
        SettingsRecoveryNotice, ShortcutBindingOverride, ThemePreference, WindowState,
        WorkspaceCommandRule, normalize_and_validate_font_family,
    },
    is_valid_terminal_shell, is_valid_worktrees_directory,
};
use pamu_provider_api::{
    ExternalMcpServerConfig, MAX_PROVIDER_INSTANCES, ProviderInstanceConfig, is_valid_instance_id,
    validate_external_mcp_config, validate_provider_instance_config,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

const VERSION_FIELD: &str = "version";

/// Outcome of tolerant startup parsing for `settings.json`.
pub(super) enum TolerantParseOutcome {
    Ready(Box<DesktopSettings>),
    Repaired {
        settings: Box<DesktopSettings>,
        notice: SettingsRecoveryNotice,
    },
    UnsupportedVersion,
    Corrupt,
}

/// Collects dropped keys/entries while building a recovered `DesktopSettings` value.
#[derive(Default)]
struct RecoveryTracker {
    dropped_keys: Vec<String>,
    dropped_entries: Vec<String>,
    seen_secret_refs: HashSet<String>,
}

impl RecoveryTracker {
    fn drop_key(&mut self, key: &str) {
        self.dropped_keys.push(key.to_string());
    }

    fn drop_entry(&mut self, entry: String) {
        self.dropped_entries.push(entry);
    }

    fn is_clean(&self) -> bool {
        self.dropped_keys.is_empty() && self.dropped_entries.is_empty()
    }
}

/// Parses `settings.json` tolerantly per key and per map entry without relaxing `version > CURRENT`
/// fail-closed protection or 1:1 `secretRef` ownership.
pub(super) fn parse_settings_tolerant(value: Value) -> TolerantParseOutcome {
    let Some(map) = value.as_object() else {
        return TolerantParseOutcome::Corrupt;
    };
    let Some(version) = map.get(VERSION_FIELD).and_then(Value::as_u64) else {
        return TolerantParseOutcome::Corrupt;
    };
    if version == 0 {
        return TolerantParseOutcome::Corrupt;
    }
    if version > u64::from(CURRENT_SETTINGS_VERSION) {
        return TolerantParseOutcome::UnsupportedVersion;
    }

    let mut settings = DesktopSettings::default();
    let mut tracker = RecoveryTracker::default();
    apply_scalar_fields(map, &mut settings, &mut tracker);
    apply_collection_fields(map, &mut settings, &mut tracker);

    if let Some(default_id) = settings.default_provider_instance_id.as_deref()
        && !is_valid_instance_id(default_id)
    {
        settings.default_provider_instance_id = None;
        tracker.drop_key("defaultProviderInstanceId");
    }

    if tracker.is_clean() {
        TolerantParseOutcome::Ready(Box::new(settings))
    } else {
        TolerantParseOutcome::Repaired {
            settings: Box::new(settings),
            notice: SettingsRecoveryNotice {
                kind: SettingsRecoveryKind::RepairedPartial,
                dropped_keys: tracker.dropped_keys,
                dropped_entries: tracker.dropped_entries,
                backup_file: None,
            },
        }
    }
}

/// Reads and deserializes one optional field, recording `key` in `tracker` only when present and invalid.
fn decode_field<T: DeserializeOwned>(
    map: &Map<String, Value>,
    key: &str,
    tracker: &mut RecoveryTracker,
) -> Option<T> {
    let raw = map.get(key)?;
    match serde_json::from_value::<T>(raw.clone()) {
        Ok(value) => Some(value),
        Err(_) => {
            tracker.drop_key(key);
            None
        }
    }
}

/// Reads one `u16` field and clamps out-of-range values into `min..=max`, recording repair when changed.
fn decode_clamped_u16(
    map: &Map<String, Value>,
    key: &str,
    min: u16,
    max: u16,
    fallback: u16,
    tracker: &mut RecoveryTracker,
) -> u16 {
    let Some(raw) = map.get(key) else {
        return fallback;
    };
    let Some(parsed) = raw.as_u64() else {
        tracker.drop_key(key);
        return fallback;
    };
    let clamped = parsed.clamp(u64::from(min), u64::from(max)) as u16;
    if u64::from(clamped) != parsed {
        tracker.drop_key(key);
    }
    clamped
}

/// Reads `autoArchiveAfterDays`, accepting only values in `AUTO_ARCHIVE_ALLOWED_DAYS` and
/// falling back to `fallback` while recording key repair for any other value.
fn decode_auto_archive_after_days(
    map: &Map<String, Value>,
    fallback: u16,
    tracker: &mut RecoveryTracker,
) -> u16 {
    let Some(raw) = map.get("autoArchiveAfterDays") else {
        return fallback;
    };
    let Some(parsed) = raw.as_u64().and_then(|v| u16::try_from(v).ok()) else {
        tracker.drop_key("autoArchiveAfterDays");
        return fallback;
    };
    if AUTO_ARCHIVE_ALLOWED_DAYS.contains(&parsed) {
        parsed
    } else {
        tracker.drop_key("autoArchiveAfterDays");
        fallback
    }
}

/// Applies all scalar desktop shell preferences with per-key fallback and numeric clamping.
fn apply_scalar_fields(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    apply_shell_preferences(map, settings, tracker);
    apply_appearance_and_proxy(map, settings, tracker);
}

/// Applies theme, locale, window, provider default, shell, updates, archive, and worktree scalars.
fn apply_shell_preferences(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    if let Some(theme) = decode_field::<ThemePreference>(map, "theme", tracker) {
        settings.theme = theme;
    }
    if let Some(language) = decode_field::<LanguagePreference>(map, "language", tracker) {
        settings.language = language;
    }
    if let Some(window) = decode_field::<Option<WindowState>>(map, "window", tracker) {
        if window.is_none_or(|w| w.width > 0 && w.height > 0) {
            settings.window = window;
        } else {
            tracker.drop_key("window");
        }
    }
    if let Some(default_id) =
        decode_field::<Option<String>>(map, "defaultProviderInstanceId", tracker)
    {
        settings.default_provider_instance_id = default_id;
    }
    if let Some(dismissed) = decode_field::<bool>(map, "onboardingDismissed", tracker) {
        settings.onboarding_dismissed = dismissed;
    }
    if let Some(shell) = decode_field::<Option<String>>(map, "terminalShell", tracker) {
        if shell.as_deref().is_none_or(is_valid_terminal_shell) {
            settings.terminal_shell = shell;
        } else {
            tracker.drop_key("terminalShell");
        }
    }
    if let Some(v) = decode_field::<bool>(map, "autoCheckUpdates", tracker) {
        settings.auto_check_updates = v;
    }
    if let Some(v) = decode_field::<bool>(map, "autoDownloadUpdates", tracker) {
        settings.auto_download_updates = v;
    }
    if let Some(v) = decode_field::<bool>(map, "autoArchiveEnabled", tracker) {
        settings.auto_archive_enabled = v;
    }
    settings.auto_archive_after_days =
        decode_auto_archive_after_days(map, settings.auto_archive_after_days, tracker);
    if let Some(dir) = decode_field::<Option<String>>(map, "worktreesDirectory", tracker) {
        if dir.as_deref().is_none_or(is_valid_worktrees_directory) {
            settings.worktrees_directory = dir;
        } else {
            tracker.drop_key("worktreesDirectory");
        }
    }
    if let Some(v) = decode_field::<bool>(map, "closeToTray", tracker) {
        settings.close_to_tray = v;
    }
    if let Some(v) = decode_field::<bool>(map, "launchAtLogin", tracker) {
        settings.launch_at_login = v;
    }
    if let Some(v) = decode_field::<bool>(map, "startMinimizedToTray", tracker) {
        settings.start_minimized_to_tray = v;
    }
    if let Some(send_key) = decode_field::<ComposerSendKey>(map, "composerSendKey", tracker) {
        settings.composer_send_key = send_key;
    }
}

/// Reads one optional custom font-family field, dropping invalid types, blank strings, or disallowed chars.
fn decode_optional_font_family(
    map: &Map<String, Value>,
    key: &str,
    tracker: &mut RecoveryTracker,
) -> Option<String> {
    let raw = map.get(key)?;
    if raw.is_null() {
        return None;
    }
    let Some(text) = raw.as_str() else {
        tracker.drop_key(key);
        return None;
    };
    match normalize_and_validate_font_family(Some(text)) {
        Ok(Some(normalized)) => {
            if normalized != text {
                tracker.drop_key(key);
            }
            Some(normalized)
        }
        _ => {
            tracker.drop_key(key);
            None
        }
    }
}

/// Applies clamped zoom/typography, preferred external editor, and outbound proxy settings.
fn apply_appearance_and_proxy(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    settings.ui_zoom_percent = decode_clamped_u16(
        map,
        "uiZoomPercent",
        MIN_UI_ZOOM_PERCENT,
        MAX_UI_ZOOM_PERCENT,
        settings.ui_zoom_percent,
        tracker,
    );
    settings.ui_font_size = decode_clamped_u16(
        map,
        "uiFontSize",
        MIN_UI_FONT_SIZE,
        MAX_UI_FONT_SIZE,
        settings.ui_font_size,
        tracker,
    );
    settings.ui_font_family = decode_optional_font_family(map, "uiFontFamily", tracker);
    settings.code_font_size = decode_clamped_u16(
        map,
        "codeFontSize",
        MIN_CODE_FONT_SIZE,
        MAX_CODE_FONT_SIZE,
        settings.code_font_size,
        tracker,
    );
    settings.code_font_family = decode_optional_font_family(map, "codeFontFamily", tracker);
    if let Some(code_word_wrap) = decode_field::<bool>(map, "codeWordWrap", tracker) {
        settings.code_word_wrap = code_word_wrap;
    }
    settings.terminal_font_size = decode_clamped_u16(
        map,
        "terminalFontSize",
        MIN_TERMINAL_FONT_SIZE,
        MAX_TERMINAL_FONT_SIZE,
        settings.terminal_font_size,
        tracker,
    );
    settings.terminal_font_family = decode_optional_font_family(map, "terminalFontFamily", tracker);
    if let Some(editor) = decode_field::<Option<String>>(map, "preferredExternalEditor", tracker) {
        let valid = editor.as_deref().is_none_or(|raw| {
            let trimmed = raw.trim();
            !trimmed.is_empty()
                && trimmed.chars().count() <= MAX_EXTERNAL_EDITOR_CHARS
                && !trimmed.chars().any(char::is_control)
        });
        if valid {
            settings.preferred_external_editor = editor;
        } else {
            tracker.drop_key("preferredExternalEditor");
        }
    }
    if let Some(proxy) = decode_field::<OutboundProxySettings>(map, "outboundProxy", tracker) {
        match proxy.normalize_and_validate() {
            Ok(normalized) => {
                for secret_ref in normalized.owned_secret_refs() {
                    tracker.seen_secret_refs.insert(secret_ref);
                }
                settings.outbound_proxy = normalized;
            }
            Err(_) => tracker.drop_key("outboundProxy"),
        }
    }
    if let Some(local_mcp) = decode_field::<LocalMcpSettings>(map, "localMcp", tracker) {
        match local_mcp.normalize_and_validate() {
            Ok(normalized) => {
                let refs = normalized.owned_secret_refs();
                if refs
                    .iter()
                    .any(|secret_ref| tracker.seen_secret_refs.contains(secret_ref))
                {
                    tracker.drop_key("localMcp");
                } else {
                    for secret_ref in refs {
                        tracker.seen_secret_refs.insert(secret_ref);
                    }
                    settings.local_mcp = normalized;
                }
            }
            Err(_) => tracker.drop_key("localMcp"),
        }
    }
}

/// Applies array and map fields with per-entry validation and 1:1 `secretRef` ownership.
fn apply_collection_fields(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    parse_previous_worktree_dirs(map, settings, tracker);
    parse_disabled_user_skills(map, settings, tracker);
    parse_workspace_reasoning_efforts(map, settings, tracker);
    parse_workspace_command_rules(map, settings, tracker);
    parse_shortcut_overrides(map, settings, tracker);
    settings.provider_instances =
        parse_provider_instances(map, settings.provider_instances.clone(), tracker);
    settings.external_mcp_servers = parse_external_mcp_servers(map, tracker);
}

/// Filters `shortcutOverrides` entries, keeping only valid rebindable chords and recording drops.
fn parse_shortcut_overrides(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    let Some(raw) = map.get("shortcutOverrides") else {
        return;
    };
    let Some(obj) = raw.as_object() else {
        tracker.drop_key("shortcutOverrides");
        return;
    };
    let mut kept = BTreeMap::new();
    let mut dropped_any = false;
    for (id, entry) in obj {
        let Ok(binding) = serde_json::from_value::<ShortcutBindingOverride>(entry.clone()) else {
            dropped_any = true;
            continue;
        };
        let mut single = BTreeMap::new();
        single.insert(id.clone(), binding);
        match super::settings_shortcuts::normalize_and_validate_shortcut_overrides(&single) {
            Ok(mut normalized) => {
                kept.append(&mut normalized);
            }
            Err(_) => {
                dropped_any = true;
            }
        }
    }
    settings.shortcut_overrides = kept;
    if dropped_any {
        tracker.drop_key("shortcutOverrides");
    }
}

/// Filters `previousWorktreesDirectories` entries and enforces `MAX_PREVIOUS_WORKTREE_DIRS`.
fn parse_previous_worktree_dirs(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    let Some(raw_prev) = map.get("previousWorktreesDirectories") else {
        return;
    };
    let Some(arr) = raw_prev.as_array() else {
        tracker.drop_key("previousWorktreesDirectories");
        return;
    };
    let mut kept = Vec::new();
    let mut dropped_any = false;
    for item in arr {
        if kept.len() >= MAX_PREVIOUS_WORKTREE_DIRS {
            dropped_any = true;
            break;
        }
        if let Some(s) = item.as_str()
            && is_valid_worktrees_directory(s)
        {
            kept.push(s.to_string());
        } else {
            dropped_any = true;
        }
    }
    settings.previous_worktrees_directories = kept;
    if dropped_any {
        tracker.drop_key("previousWorktreesDirectories");
    }
}

/// Filters `disabledUserSkills` entries and enforces `MAX_DISABLED_USER_SKILLS`.
fn parse_disabled_user_skills(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    let Some(raw_skills) = map.get("disabledUserSkills") else {
        return;
    };
    let Some(arr) = raw_skills.as_array() else {
        tracker.drop_key("disabledUserSkills");
        return;
    };
    let mut kept = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut dropped_any = false;
    for item in arr {
        if kept.len() >= MAX_DISABLED_USER_SKILLS {
            dropped_any = true;
            break;
        }
        if let Some(s) = item.as_str()
            && super::settings::is_valid_trimmed_token(s, super::settings::MAX_SETTINGS_KEY_BYTES)
        {
            let trimmed = s.trim();
            if trimmed.len() != s.len() {
                dropped_any = true;
            }
            if seen.insert(trimmed.to_string()) {
                kept.push(trimmed.to_string());
            } else {
                dropped_any = true;
            }
            continue;
        }
        dropped_any = true;
    }
    settings.disabled_user_skills = kept;
    if dropped_any {
        tracker.drop_key("disabledUserSkills");
    }
}

/// Filters `workspaceReasoningEfforts` entries and enforces `MAX_WORKSPACE_REASONING_EFFORT_ENTRIES`.
fn parse_workspace_reasoning_efforts(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    let Some(raw_efforts) = map.get("workspaceReasoningEfforts") else {
        return;
    };
    let Some(obj) = raw_efforts.as_object() else {
        tracker.drop_key("workspaceReasoningEfforts");
        return;
    };
    let mut kept = BTreeMap::new();
    for (k, v) in obj {
        if kept.len() >= MAX_WORKSPACE_REASONING_EFFORT_ENTRIES {
            tracker.drop_entry(format!("workspaceReasoningEfforts.{k}"));
            continue;
        }
        if let Some(vs) = v.as_str()
            && super::settings::is_valid_trimmed_token(k, super::settings::MAX_SETTINGS_KEY_BYTES)
            && super::settings::is_valid_trimmed_token(
                vs,
                super::settings::MAX_REASONING_EFFORT_BYTES,
            )
        {
            let trimmed_key = k.trim();
            let trimmed_val = vs.trim();
            let modified = trimmed_key.len() != k.len() || trimmed_val.len() != vs.len();
            let overwritten = kept
                .insert(trimmed_key.to_string(), trimmed_val.to_string())
                .is_some();
            if modified || overwritten {
                tracker.drop_entry(format!("workspaceReasoningEfforts.{k}"));
            }
            continue;
        }
        tracker.drop_entry(format!("workspaceReasoningEfforts.{k}"));
    }
    settings.workspace_reasoning_efforts = kept;
}

/// Filters `workspaceCommandRules` per scope and per rule, enforcing scope and rule caps.
fn parse_workspace_command_rules(
    map: &Map<String, Value>,
    settings: &mut DesktopSettings,
    tracker: &mut RecoveryTracker,
) {
    let Some(raw_scopes) = map.get("workspaceCommandRules") else {
        return;
    };
    let Some(obj) = raw_scopes.as_object() else {
        tracker.drop_key("workspaceCommandRules");
        return;
    };
    let mut kept_scopes = BTreeMap::new();
    for (scope_key, raw_rules) in obj {
        if kept_scopes.len() >= MAX_WORKSPACE_COMMAND_RULE_SCOPES
            || !super::settings::is_valid_workspace_rule_scope_key(scope_key)
        {
            tracker.drop_entry(format!("workspaceCommandRules.{scope_key}"));
            continue;
        }
        let Some(arr) = raw_rules.as_array() else {
            tracker.drop_entry(format!("workspaceCommandRules.{scope_key}"));
            continue;
        };
        let mut kept_rules = Vec::new();
        let mut seen_ids = HashSet::new();
        let mut dropped_any = false;
        for raw_rule in arr {
            if kept_rules.len() >= MAX_COMMAND_RULES_PER_WORKSPACE {
                dropped_any = true;
                break;
            }
            let Ok(rule) = serde_json::from_value::<WorkspaceCommandRule>(raw_rule.clone()) else {
                dropped_any = true;
                continue;
            };
            if let Some(normalized) = super::settings::normalize_valid_command_rule(rule)
                && seen_ids.insert(normalized.id.clone())
                && !kept_rules.iter().any(|existing: &WorkspaceCommandRule| {
                    existing.effect == normalized.effect && existing.pattern == normalized.pattern
                })
            {
                kept_rules.push(normalized);
            } else {
                dropped_any = true;
            }
        }
        if dropped_any {
            tracker.drop_entry(format!("workspaceCommandRules.{scope_key}"));
        }
        if !kept_rules.is_empty() {
            kept_scopes.insert(scope_key.clone(), kept_rules);
        }
    }
    settings.workspace_command_rules = kept_scopes;
}

/// Parses `providerInstances` per entry, skipping invalid or duplicate-secretRef entries only.
fn parse_provider_instances(
    map: &Map<String, Value>,
    defaults: BTreeMap<String, ProviderInstanceConfig>,
    tracker: &mut RecoveryTracker,
) -> BTreeMap<String, ProviderInstanceConfig> {
    let Some(raw) = map.get("providerInstances") else {
        return defaults;
    };
    let Some(obj) = raw.as_object() else {
        tracker.drop_key("providerInstances");
        return defaults;
    };
    let mut kept = BTreeMap::new();
    for (key, val) in obj {
        if kept.len() >= MAX_PROVIDER_INSTANCES {
            tracker.drop_entry(format!("providerInstances.{key}"));
            continue;
        }
        let Ok(mut instance) = serde_json::from_value::<ProviderInstanceConfig>(val.clone()) else {
            tracker.drop_entry(format!("providerInstances.{key}"));
            continue;
        };
        if key != &instance.id || validate_provider_instance_config(&instance).is_err() {
            tracker.drop_entry(format!("providerInstances.{key}"));
            continue;
        }
        // Clamp persisted global `full_access` seed to `ask` and record an explicit recovery notice.
        if instance.last_permission_mode == Some(pamu_provider_api::PermissionMode::FullAccess) {
            instance.last_permission_mode = Some(pamu_provider_api::PermissionMode::Ask);
            tracker.drop_entry(format!("providerInstances.{key}.lastPermissionMode"));
        }
        let refs = instance.owned_secret_refs();
        let mut entry_refs = HashSet::with_capacity(refs.len());
        let has_dup = refs.iter().any(|secret_ref| {
            !entry_refs.insert(secret_ref.as_str()) || tracker.seen_secret_refs.contains(secret_ref)
        });
        if has_dup {
            tracker.drop_entry(format!("providerInstances.{key}"));
            continue;
        }
        for secret_ref in refs {
            tracker.seen_secret_refs.insert(secret_ref);
        }
        kept.insert(key.clone(), instance);
    }
    kept
}

/// Parses `externalMcpServers` per entry, skipping invalid or duplicate-secretRef entries only.
fn parse_external_mcp_servers(
    map: &Map<String, Value>,
    tracker: &mut RecoveryTracker,
) -> BTreeMap<String, ExternalMcpServerConfig> {
    let Some(raw) = map.get("externalMcpServers") else {
        return BTreeMap::new();
    };
    let Some(obj) = raw.as_object() else {
        tracker.drop_key("externalMcpServers");
        return BTreeMap::new();
    };
    let mut kept = BTreeMap::new();
    for (key, val) in obj {
        if kept.len() >= MAX_USER_EXTERNAL_MCP_SERVERS {
            tracker.drop_entry(format!("externalMcpServers.{key}"));
            continue;
        }
        let Ok(server) = serde_json::from_value::<ExternalMcpServerConfig>(val.clone()) else {
            tracker.drop_entry(format!("externalMcpServers.{key}"));
            continue;
        };
        if key != &server.id || validate_external_mcp_config(&server).is_err() {
            tracker.drop_entry(format!("externalMcpServers.{key}"));
            continue;
        }
        let refs = server.owned_secret_refs();
        let mut entry_refs = HashSet::with_capacity(refs.len());
        let has_dup = refs.iter().any(|secret_ref| {
            !entry_refs.insert(secret_ref.as_str()) || tracker.seen_secret_refs.contains(secret_ref)
        });
        if has_dup {
            tracker.drop_entry(format!("externalMcpServers.{key}"));
            continue;
        }
        for secret_ref in refs {
            tracker.seen_secret_refs.insert(secret_ref);
        }
        kept.insert(key.clone(), server);
    }
    kept
}
