//! Portable `settings.json` export, schema-validated import preview, and atomic import commit.
//! Strips all machine-bound `sec_*` vault references on export and import, omits machine-local
//! window geometry and historical worktree paths on export, preserves local `sec_*` references
//! for matching IDs in `merge` mode, and writes an automatic `settings.json.backup-*` before commit.

use std::{
    collections::{BTreeMap, HashSet},
    io,
    path::Path,
};

use pamu_agent_runtime::{
    MAX_USER_EXTERNAL_MCP_SERVERS, SettingsExportResult, SettingsImportMode, SettingsImportPreview,
    SettingsImportResult,
    diagnostics::{self, stage},
    host_contracts::{
        CURRENT_SETTINGS_VERSION, DesktopSettings, MAX_DISABLED_USER_SKILLS,
        MAX_WORKSPACE_COMMAND_RULE_SCOPES, MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
        OutboundProxyMode,
    },
};
use pamu_platform::{
    fs_atomic::{BoundedFileReadError, read_bounded_regular_file, write_bytes_atomic},
    http::configure_outbound_proxy_with_credentials,
};
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpHeaderEntry, ExternalMcpRemoteTransportConfig,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, MAX_PROVIDER_INSTANCES, ProviderConfig,
    ProviderEnvVarEntry, ProviderInstanceConfig,
};
use serde_json::Value;

use super::{
    secrets::InstanceSecretStore,
    settings::{
        BACKUP_PREFIX, MAX_SETTINGS_BYTES, SettingsError, SettingsStore, make_settings_backup_name,
        validate_settings,
    },
    settings_patch::hydrate_outbound_proxy_credentials,
    settings_recovery::{TolerantParseOutcome, parse_settings_tolerant},
    transaction::{HostConfigEffects, execute_locked_settings_mutation},
};

const OMITTED_EXPORT_KEYS: [&str; 2] = ["window", "previousWorktreesDirectories"];

/// Result of committing a validated settings import alongside live runtime effects.
pub(crate) struct SettingsImportOutcome {
    pub result: SettingsImportResult,
    pub updated: DesktopSettings,
    pub effects: HostConfigEffects,
}

/// Parsed and secret-stripped candidate settings extracted from an import file.
struct ParsedImportCandidate {
    settings: DesktopSettings,
    present_keys: HashSet<String>,
    skipped_keys: Vec<String>,
    skipped_entries: Vec<String>,
    stripped_secret_refs: usize,
}

/// Diff summary counts comparing current settings with computed post-import settings.
struct SettingsDiffCounts {
    changed_preference_count: usize,
    changed_provider_count: usize,
    changed_external_mcp_count: usize,
    changed_shortcut_count: usize,
    changed_command_rule_scope_count: usize,
    changed_external_mcp_ids: Vec<String>,
}

/// Computed post-import settings snapshot paired with preview counters and local ref count.
struct ComputedSettingsImport {
    next: DesktopSettings,
    diff: SettingsDiffCounts,
    preserved_local_secret_refs: usize,
}

/// Clears all opaque `sec_*` references across every secret-bearing settings section.
fn clear_all_secret_refs(settings: &mut DesktopSettings) -> usize {
    let mut cleared = settings.outbound_proxy.clear_secret_refs();
    cleared += settings.local_mcp.clear_secret_refs();
    for instance in settings.provider_instances.values_mut() {
        cleared += instance.clear_secret_refs();
    }
    for server in settings.external_mcp_servers.values_mut() {
        cleared += server.clear_secret_refs();
    }
    cleared
}

/// Builds a secret-redacted, machine-portable `settings.json` payload omitting `window`
/// and `previousWorktreesDirectories`.
pub(crate) fn build_portable_settings_export(
    settings: &DesktopSettings,
) -> Result<(Vec<u8>, usize), SettingsError> {
    let mut export = settings.clone();
    export.version = CURRENT_SETTINGS_VERSION;
    let redacted_secret_refs = clear_all_secret_refs(&mut export);
    export.window = None;
    export.previous_worktrees_directories.clear();

    let mut value = serde_json::to_value(&export)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if let Some(obj) = value.as_object_mut() {
        for key in OMITTED_EXPORT_KEYS {
            obj.remove(key);
        }
    }
    let mut payload = serde_json::to_vec_pretty(&value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    payload.push(b'\n');
    if payload.len() as u64 > MAX_SETTINGS_BYTES {
        return Err(SettingsError::InvalidSettings);
    }
    Ok((payload, redacted_secret_refs))
}

/// Exports the current settings snapshot atomically to `target_path` with all secrets redacted.
pub(crate) fn export_settings_to_path(
    settings: &SettingsStore,
    target_path: &Path,
) -> Result<SettingsExportResult, SettingsError> {
    let (payload, redacted_secret_refs) = build_portable_settings_export(&settings.current())?;
    let bytes_written = payload.len() as u64;
    write_bytes_atomic(target_path, &payload).map_err(SettingsError::from)?;
    Ok(SettingsExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written,
        redacted_secret_refs,
    })
}

/// Reads and validates a candidate import file fail-closed on corrupt JSON or higher schema version,
/// stripping all imported `sec_*` references so foreign vault links are never persisted.
fn parse_import_candidate(file_path: &Path) -> Result<ParsedImportCandidate, SettingsError> {
    let bytes = match read_bounded_regular_file(file_path, MAX_SETTINGS_BYTES) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::TooLarge) => return Err(SettingsError::InvalidSettings),
        Err(BoundedFileReadError::NotRegularFile) => return Err(SettingsError::Io),
        Err(BoundedFileReadError::Io(error)) => return Err(error.into()),
    };
    let value =
        serde_json::from_slice::<Value>(&bytes).map_err(|_| SettingsError::InvalidSettings)?;
    let present_keys = value
        .as_object()
        .map(|obj| obj.keys().cloned().collect::<HashSet<_>>())
        .ok_or(SettingsError::InvalidSettings)?;

    let (mut imported, skipped_keys, skipped_entries) = match parse_settings_tolerant(value) {
        TolerantParseOutcome::Ready(settings) => (*settings, Vec::new(), Vec::new()),
        TolerantParseOutcome::Repaired { settings, notice } => {
            (*settings, notice.dropped_keys, notice.dropped_entries)
        }
        TolerantParseOutcome::UnsupportedVersion => return Err(SettingsError::UnsupportedVersion),
        TolerantParseOutcome::Corrupt => return Err(SettingsError::InvalidSettings),
    };
    let stripped_secret_refs = clear_all_secret_refs(&mut imported);
    Ok(ParsedImportCandidate {
        settings: imported,
        present_keys,
        skipped_keys,
        skipped_entries,
        stripped_secret_refs,
    })
}

/// Preserves matching local `sec_*` env var references on a merged `ProviderEnvVarEntry` list.
fn preserve_env_secret_refs(
    existing: &[ProviderEnvVarEntry],
    imported: &mut [ProviderEnvVarEntry],
) -> usize {
    let mut preserved = 0;
    for entry in imported {
        if !entry.sensitive {
            continue;
        }
        if let Some(local_ref) = existing
            .iter()
            .find(|prev| prev.sensitive && prev.name == entry.name)
            .and_then(|prev| prev.secret_ref.as_ref())
        {
            entry.secret_ref = Some(local_ref.clone());
            preserved += 1;
        }
    }
    preserved
}

/// Preserves matching local `sec_*` references when merging an imported provider instance.
fn preserve_provider_secret_refs(
    existing: &ProviderInstanceConfig,
    imported: &mut ProviderInstanceConfig,
) -> usize {
    let mut preserved = match (&existing.config, &mut imported.config) {
        (ProviderConfig::Antigravity(prev), ProviderConfig::Antigravity(next)) => {
            if let Some(secret_ref) = &prev.api_key_secret_ref {
                next.api_key_secret_ref = Some(secret_ref.clone());
                1
            } else {
                0
            }
        }
        (ProviderConfig::OpenCode(prev), ProviderConfig::OpenCode(next)) => {
            if let Some(secret_ref) = &prev.server_password_secret_ref {
                next.server_password_secret_ref = Some(secret_ref.clone());
                1
            } else {
                0
            }
        }
        _ => 0,
    };
    preserved += preserve_env_secret_refs(&existing.environment, &mut imported.environment);
    preserved
}

/// Preserves matching local `sec_*` references on remote MCP headers and auth config.
fn preserve_remote_mcp_secret_refs(
    existing: &ExternalMcpRemoteTransportConfig,
    imported: &mut ExternalMcpRemoteTransportConfig,
) -> usize {
    let mut preserved = 0;
    for header in &mut imported.headers {
        if !header.sensitive {
            continue;
        }
        if let Some(local_ref) = existing
            .headers
            .iter()
            .find(|prev: &&ExternalMcpHeaderEntry| {
                prev.sensitive && prev.name.eq_ignore_ascii_case(&header.name)
            })
            .and_then(|prev| prev.secret_ref.as_ref())
        {
            header.secret_ref = Some(local_ref.clone());
            preserved += 1;
        }
    }
    match (&existing.auth, &mut imported.auth) {
        (
            ExternalMcpAuthConfig::Bearer {
                token_secret_ref: Some(prev_ref),
            },
            ExternalMcpAuthConfig::Bearer { token_secret_ref },
        ) => {
            *token_secret_ref = Some(prev_ref.clone());
            preserved += 1;
        }
        (
            ExternalMcpAuthConfig::OAuth {
                client_secret_ref: prev_client,
                credentials_secret_ref: prev_creds,
                ..
            },
            ExternalMcpAuthConfig::OAuth {
                client_secret_ref,
                credentials_secret_ref,
                ..
            },
        ) => {
            if let Some(secret_ref) = prev_client {
                *client_secret_ref = Some(secret_ref.clone());
                preserved += 1;
            }
            if let Some(secret_ref) = prev_creds {
                *credentials_secret_ref = Some(secret_ref.clone());
                preserved += 1;
            }
        }
        _ => {}
    }
    preserved
}

/// Preserves matching local `sec_*` references when merging an imported external MCP server.
fn preserve_external_mcp_secret_refs(
    existing: &ExternalMcpServerConfig,
    imported: &mut ExternalMcpServerConfig,
) -> usize {
    match (&existing.transport, &mut imported.transport) {
        (
            ExternalMcpTransportConfig::Stdio { env: prev_env, .. },
            ExternalMcpTransportConfig::Stdio { env: next_env, .. },
        ) => preserve_env_secret_refs(prev_env, next_env),
        (
            ExternalMcpTransportConfig::StreamableHttp(prev),
            ExternalMcpTransportConfig::StreamableHttp(next),
        )
        | (ExternalMcpTransportConfig::Sse(prev), ExternalMcpTransportConfig::Sse(next)) => {
            preserve_remote_mcp_secret_refs(prev, next)
        }
        _ => 0,
    }
}

/// Applies imported scalar preferences present in `candidate.present_keys` onto `next`.
fn merge_scalar_preferences(
    current: &DesktopSettings,
    candidate: &ParsedImportCandidate,
    next: &mut DesktopSettings,
) -> usize {
    let keys = &candidate.present_keys;
    let src = &candidate.settings;
    if keys.contains("theme") {
        next.theme = src.theme;
    }
    if keys.contains("language") {
        next.language = src.language;
    }
    if keys.contains("defaultProviderInstanceId") {
        next.default_provider_instance_id = src.default_provider_instance_id.clone();
    }
    if keys.contains("onboardingDismissed") {
        next.onboarding_dismissed = src.onboarding_dismissed;
    }
    if keys.contains("terminalShell") {
        next.terminal_shell = src.terminal_shell.clone();
    }
    if keys.contains("autoCheckUpdates") {
        next.auto_check_updates = src.auto_check_updates;
    }
    if keys.contains("autoDownloadUpdates") {
        next.auto_download_updates = src.auto_download_updates;
    }
    if keys.contains("autoArchiveEnabled") {
        next.auto_archive_enabled = src.auto_archive_enabled;
    }
    if keys.contains("autoArchiveAfterDays") {
        next.auto_archive_after_days = src.auto_archive_after_days;
    }
    if keys.contains("worktreesDirectory") {
        next.worktrees_directory = src.worktrees_directory.clone();
    }
    if keys.contains("closeToTray") {
        next.close_to_tray = src.close_to_tray;
    }
    if keys.contains("launchAtLogin") {
        next.launch_at_login = src.launch_at_login;
    }
    if keys.contains("startMinimizedToTray") {
        next.start_minimized_to_tray = src.start_minimized_to_tray;
    }
    if keys.contains("uiZoomPercent") {
        next.ui_zoom_percent = src.ui_zoom_percent;
    }
    if keys.contains("uiFontSize") {
        next.ui_font_size = src.ui_font_size;
    }
    if keys.contains("uiFontFamily") {
        next.ui_font_family = src.ui_font_family.clone();
    }
    if keys.contains("codeFontSize") {
        next.code_font_size = src.code_font_size;
    }
    if keys.contains("codeFontFamily") {
        next.code_font_family = src.code_font_family.clone();
    }
    if keys.contains("codeWordWrap") {
        next.code_word_wrap = src.code_word_wrap;
    }
    if keys.contains("terminalFontSize") {
        next.terminal_font_size = src.terminal_font_size;
    }
    if keys.contains("terminalFontFamily") {
        next.terminal_font_family = src.terminal_font_family.clone();
    }
    if keys.contains("preferredExternalEditor") {
        next.preferred_external_editor = src.preferred_external_editor.clone();
    }
    if keys.contains("composerSendKey") {
        next.composer_send_key = src.composer_send_key;
    }
    let mut preserved = 0;
    if keys.contains("outboundProxy") {
        next.outbound_proxy = src.outbound_proxy.clone();
        if next.outbound_proxy.mode == OutboundProxyMode::Custom
            && current.outbound_proxy.custom_url == next.outbound_proxy.custom_url
            && current.outbound_proxy.username == next.outbound_proxy.username
            && let Some(secret_ref) = &current.outbound_proxy.password_secret_ref
        {
            next.outbound_proxy.password_secret_ref = Some(secret_ref.clone());
            preserved += 1;
        }
    }
    if keys.contains("localMcp") {
        next.local_mcp = src.local_mcp.clone();
        if let Some(secret_ref) = &current.local_mcp.http_auth_token_secret_ref {
            next.local_mcp.http_auth_token_secret_ref = Some(secret_ref.clone());
            preserved += 1;
        }
    }
    preserved
}

/// Merges imported collections and registries onto `next`, preserving local `sec_*` refs on matching IDs.
fn merge_collections_and_registries(
    current: &DesktopSettings,
    candidate: &ParsedImportCandidate,
    next: &mut DesktopSettings,
) -> usize {
    let keys = &candidate.present_keys;
    let src = &candidate.settings;
    let mut preserved = 0;
    if keys.contains("disabledUserSkills") {
        let mut seen: HashSet<String> = next.disabled_user_skills.iter().cloned().collect();
        for skill in &src.disabled_user_skills {
            if next.disabled_user_skills.len() >= MAX_DISABLED_USER_SKILLS {
                break;
            }
            if seen.insert(skill.clone()) {
                next.disabled_user_skills.push(skill.clone());
            }
        }
    }
    if keys.contains("workspaceReasoningEfforts") {
        for (k, v) in &src.workspace_reasoning_efforts {
            if !next.workspace_reasoning_efforts.contains_key(k)
                && next.workspace_reasoning_efforts.len() >= MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
            {
                break;
            }
            next.workspace_reasoning_efforts
                .insert(k.clone(), v.clone());
        }
    }
    if keys.contains("workspaceCommandRules") {
        for (scope, rules) in &src.workspace_command_rules {
            if !next.workspace_command_rules.contains_key(scope)
                && next.workspace_command_rules.len() >= MAX_WORKSPACE_COMMAND_RULE_SCOPES
            {
                break;
            }
            next.workspace_command_rules
                .insert(scope.clone(), rules.clone());
        }
    }
    if keys.contains("shortcutOverrides") {
        for (id, binding) in &src.shortcut_overrides {
            next.shortcut_overrides.insert(id.clone(), binding.clone());
        }
    }
    if keys.contains("providerInstances") {
        for (id, imported_inst) in &src.provider_instances {
            if !next.provider_instances.contains_key(id)
                && next.provider_instances.len() >= MAX_PROVIDER_INSTANCES
            {
                break;
            }
            let mut merged_inst = imported_inst.clone();
            if let Some(existing_inst) = current.provider_instances.get(id) {
                preserved += preserve_provider_secret_refs(existing_inst, &mut merged_inst);
            }
            next.provider_instances.insert(id.clone(), merged_inst);
        }
    }
    if keys.contains("externalMcpServers") {
        for (id, imported_srv) in &src.external_mcp_servers {
            if !next.external_mcp_servers.contains_key(id)
                && next.external_mcp_servers.len() >= MAX_USER_EXTERNAL_MCP_SERVERS
            {
                break;
            }
            let mut merged_srv = imported_srv.clone();
            if let Some(existing_srv) = current.external_mcp_servers.get(id) {
                preserved += preserve_external_mcp_secret_refs(existing_srv, &mut merged_srv);
            }
            next.external_mcp_servers.insert(id.clone(), merged_srv);
        }
    }
    preserved
}

/// Counts keys whose value differs across two `BTreeMap` registries and returns changed keys.
fn diff_map_keys<V: PartialEq>(
    before: &BTreeMap<String, V>,
    after: &BTreeMap<String, V>,
) -> Vec<String> {
    let mut keys: Vec<String> = before
        .keys()
        .chain(after.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .filter(|key| before.get(key) != after.get(key))
        .collect();
    keys.sort();
    keys
}

/// Computes structured diff counts between `current` and `next`.
fn compute_diff_counts(current: &DesktopSettings, next: &DesktopSettings) -> SettingsDiffCounts {
    let scalar_changes = [
        current.theme != next.theme,
        current.language != next.language,
        current.default_provider_instance_id != next.default_provider_instance_id,
        current.onboarding_dismissed != next.onboarding_dismissed,
        current.terminal_shell != next.terminal_shell,
        current.auto_check_updates != next.auto_check_updates,
        current.auto_download_updates != next.auto_download_updates,
        current.auto_archive_enabled != next.auto_archive_enabled,
        current.auto_archive_after_days != next.auto_archive_after_days,
        current.worktrees_directory != next.worktrees_directory,
        current.close_to_tray != next.close_to_tray,
        current.launch_at_login != next.launch_at_login,
        current.start_minimized_to_tray != next.start_minimized_to_tray,
        current.ui_zoom_percent != next.ui_zoom_percent,
        current.ui_font_size != next.ui_font_size,
        current.ui_font_family != next.ui_font_family,
        current.code_font_size != next.code_font_size,
        current.code_font_family != next.code_font_family,
        current.code_word_wrap != next.code_word_wrap,
        current.terminal_font_size != next.terminal_font_size,
        current.terminal_font_family != next.terminal_font_family,
        current.preferred_external_editor != next.preferred_external_editor,
        current.composer_send_key != next.composer_send_key,
        current.outbound_proxy != next.outbound_proxy,
        current.local_mcp != next.local_mcp,
        current.disabled_user_skills != next.disabled_user_skills,
        current.workspace_reasoning_efforts != next.workspace_reasoning_efforts,
    ];
    let changed_preference_count = scalar_changes
        .into_iter()
        .filter(|changed| *changed)
        .count();
    let changed_provider_count =
        diff_map_keys(&current.provider_instances, &next.provider_instances).len();
    let changed_external_mcp_ids =
        diff_map_keys(&current.external_mcp_servers, &next.external_mcp_servers);
    let changed_external_mcp_count = changed_external_mcp_ids.len();
    let changed_shortcut_count =
        diff_map_keys(&current.shortcut_overrides, &next.shortcut_overrides).len();
    let changed_command_rule_scope_count = diff_map_keys(
        &current.workspace_command_rules,
        &next.workspace_command_rules,
    )
    .len();

    SettingsDiffCounts {
        changed_preference_count,
        changed_provider_count,
        changed_external_mcp_count,
        changed_shortcut_count,
        changed_command_rule_scope_count,
        changed_external_mcp_ids,
    }
}

/// Computes and validates the post-import `DesktopSettings` for `merge` or `replace` mode.
fn compute_imported_settings(
    current: &DesktopSettings,
    candidate: &ParsedImportCandidate,
    mode: SettingsImportMode,
) -> Result<ComputedSettingsImport, SettingsError> {
    let (mut next, preserved_local_secret_refs) = match mode {
        SettingsImportMode::Replace => {
            let mut replaced = candidate.settings.clone();
            if !candidate.present_keys.contains("window") {
                replaced.window = current.window;
            }
            if !candidate
                .present_keys
                .contains("previousWorktreesDirectories")
            {
                replaced.previous_worktrees_directories =
                    current.previous_worktrees_directories.clone();
            }
            (replaced, 0)
        }
        SettingsImportMode::Merge => {
            let mut merged = current.clone();
            let mut preserved = merge_scalar_preferences(current, candidate, &mut merged);
            preserved += merge_collections_and_registries(current, candidate, &mut merged);
            (merged, preserved)
        }
    };
    next.version = CURRENT_SETTINGS_VERSION;
    validate_settings(&next)?;
    let diff = compute_diff_counts(current, &next);
    Ok(ComputedSettingsImport {
        next,
        diff,
        preserved_local_secret_refs,
    })
}

/// Validates a candidate settings JSON file read-only and returns a structured preview for `mode`.
pub(crate) fn preview_settings_import(
    settings: &SettingsStore,
    file_path: &Path,
    mode: SettingsImportMode,
) -> Result<SettingsImportPreview, SettingsError> {
    let candidate = parse_import_candidate(file_path)?;
    let current = settings.current();
    let computed = compute_imported_settings(&current, &candidate, mode)?;
    Ok(SettingsImportPreview {
        file_path: file_path.to_string_lossy().into_owned(),
        mode,
        changed_preference_count: computed.diff.changed_preference_count,
        changed_provider_count: computed.diff.changed_provider_count,
        changed_external_mcp_count: computed.diff.changed_external_mcp_count,
        changed_shortcut_count: computed.diff.changed_shortcut_count,
        changed_command_rule_scope_count: computed.diff.changed_command_rule_scope_count,
        skipped_keys: candidate.skipped_keys,
        skipped_entries: candidate.skipped_entries,
        stripped_secret_refs: candidate.stripped_secret_refs,
        preserved_local_secret_refs: computed.preserved_local_secret_refs,
    })
}

/// Writes an atomic timestamped `settings.json.backup-*` snapshot from the current on-disk file
/// (or serialized in-memory settings when `settings.json` does not yet exist).
fn write_pre_import_backup(
    settings: &SettingsStore,
    current: &DesktopSettings,
) -> Result<String, SettingsError> {
    let settings_path = settings.settings_path();
    let backup_bytes = match read_bounded_regular_file(&settings_path, MAX_SETTINGS_BYTES) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::Io(err)) if err.kind() == io::ErrorKind::NotFound => {
            let mut payload = serde_json::to_vec_pretty(current)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            payload.push(b'\n');
            payload
        }
        Err(BoundedFileReadError::TooLarge) => return Err(SettingsError::InvalidSettings),
        Err(BoundedFileReadError::NotRegularFile) => return Err(SettingsError::Io),
        Err(BoundedFileReadError::Io(error)) => return Err(error.into()),
    };
    let backup_name = make_settings_backup_name(BACKUP_PREFIX);
    let backup_path = settings_path.with_file_name(&backup_name);
    write_bytes_atomic(&backup_path, &backup_bytes).map_err(SettingsError::from)?;
    Ok(backup_name)
}

/// Validates, backs up `settings.json`, commits imported settings atomically, updates outbound
/// proxy credentials live, and returns unified `HostConfigEffects`.
pub(crate) fn commit_settings_import(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    file_path: &Path,
    mode: SettingsImportMode,
) -> Result<SettingsImportOutcome, SettingsError> {
    execute_locked_settings_mutation(settings, || {
        // Parse and validate fail-closed before touching disk or writing any backup file.
        let candidate = parse_import_candidate(file_path)?;
        let current = settings.current();
        let computed = compute_imported_settings(&current, &candidate, mode)?;
        let backup_file = write_pre_import_backup(settings, &current)?;

        let next_for_write = computed.next.clone();
        let (updated, ()) = settings.try_update::<(), SettingsError>(|cfg| {
            *cfg = next_for_write;
            Ok(())
        })?;

        let proxy_creds =
            hydrate_outbound_proxy_credentials(&updated.outbound_proxy, secrets).unwrap_or(None);
        let _ = configure_outbound_proxy_with_credentials(
            updated.outbound_proxy.clone().into(),
            proxy_creds,
        );

        let mut effects = HostConfigEffects::default()
            .with_codex_watcher()
            .invalidate_all_catalogs();
        for server_id in computed.diff.changed_external_mcp_ids {
            effects = effects.notify_external_mcp(server_id);
        }
        if current.local_mcp != updated.local_mcp && !updated.local_mcp.http_enabled {
            effects = effects.disconnect_local_mcp_and_oauth();
        }

        diagnostics::info(stage::STORAGE, "已完成便携设置导入并保留导入前备份");
        Ok(SettingsImportOutcome {
            result: SettingsImportResult {
                imported: true,
                mode,
                backup_file: Some(backup_file),
                changed_preference_count: computed.diff.changed_preference_count,
                changed_provider_count: computed.diff.changed_provider_count,
                changed_external_mcp_count: computed.diff.changed_external_mcp_count,
                changed_shortcut_count: computed.diff.changed_shortcut_count,
                changed_command_rule_scope_count: computed.diff.changed_command_rule_scope_count,
                skipped_keys: candidate.skipped_keys,
                skipped_entries: candidate.skipped_entries,
                stripped_secret_refs: candidate.stripped_secret_refs,
                preserved_local_secret_refs: computed.preserved_local_secret_refs,
            },
            updated,
            effects,
        })
    })
}
