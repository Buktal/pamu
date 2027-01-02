//! Atomic desktop settings patch application, validation, proxy-build-before-write rollback
//! transaction, and provider catalog invalidation scope calculation.

use std::{
    collections::HashSet,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    diagnostics::{self, stage},
    host_contracts::{
        DesktopSettingsPatch, MAX_COMMAND_RULES_PER_WORKSPACE, MAX_WORKSPACE_COMMAND_RULE_SCOPES,
        MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, OutboundProxyMode, OutboundProxySettings,
        OutboundProxySettingsPatch, ProviderDefaultsPatch, WorkspaceCommandRule,
        WorkspaceCommandRuleAction, WorkspaceCommandRulesPatch, WorkspaceReasoningEffortPatch,
        normalize_and_validate_font_family,
    },
    normalize_terminal_shell_input, resolve_canonical_repo_root_key, strip_outer_quotes,
};
use pamu_platform::http::{
    OutboundProxyConfig, OutboundProxyCredentials,
    configure_outbound_proxy_with_credentials_and_cache_dir,
    current_outbound_proxy_with_credentials,
};
use pamu_provider_api::PermissionMode;
use uuid::Uuid;

use super::{
    secrets::{InstanceSecretStore, SecretBatchCommit, SecretBatchPatch, SecretStoreError},
    settings::{
        DesktopSettings, SettingsError, SettingsStore, apply_worktrees_directory_update,
        validate_settings,
    },
    transaction::{HostConfigEffects, execute_two_store_mutation_locked, run_locked_host_mutation},
};

/// Committed settings update outcome carrying unified post-commit invalidation effects.
pub(crate) struct SettingsPatchCommit {
    pub updated: DesktopSettings,
    pub effects: HostConfigEffects,
}

/// Typed domain failure produced while validating or committing a `DesktopSettingsPatch`.
#[derive(Debug)]
pub(crate) enum SettingsPatchError {
    Settings(SettingsError),
    SecretStore(SecretStoreError),
    ProviderInstanceNotFound(String),
    ProxyApplyFailed,
    CustomCaApplyFailed(String),
}

impl From<SettingsError> for SettingsPatchError {
    fn from(error: SettingsError) -> Self {
        Self::Settings(error)
    }
}

impl From<SecretStoreError> for SettingsPatchError {
    fn from(error: SecretStoreError) -> Self {
        Self::SecretStore(error)
    }
}

/// Hydrates runtime outbound proxy credentials from `InstanceSecretStore` when configured.
pub(crate) fn hydrate_outbound_proxy_credentials(
    proxy: &OutboundProxySettings,
    secrets: &InstanceSecretStore,
) -> Result<Option<OutboundProxyCredentials>, SecretStoreError> {
    if proxy.mode != OutboundProxyMode::Custom {
        return Ok(None);
    }
    let username = proxy.username.clone().unwrap_or_default();
    let password = match proxy.password_secret_ref.as_deref() {
        Some(secret_ref) => secrets
            .get_many(&[secret_ref.to_string()])?
            .get(secret_ref)
            .map(|value| (**value).clone())
            .unwrap_or_default(),
        None => String::new(),
    };
    if username.is_empty() && password.is_empty() {
        Ok(None)
    } else {
        Ok(Some(OutboundProxyCredentials { username, password }))
    }
}

/// Prepared outbound proxy update carrying staged vault secret mutations and runtime credentials.
struct PreparedProxyPatch {
    settings: OutboundProxySettings,
    credentials: Option<OutboundProxyCredentials>,
}

/// Applies and persists `patch` using the production global outbound proxy builder, host cache
/// directory for merged CA bundles, and secret vault.
pub(crate) fn commit_desktop_settings_patch(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    patch: DesktopSettingsPatch,
) -> Result<SettingsPatchCommit, SettingsPatchError> {
    let cache_dir = settings.data_directory().join("cache");
    commit_desktop_settings_patch_with_proxy(settings, secrets, patch, move |config, creds| {
        configure_outbound_proxy_with_credentials_and_cache_dir(config, creds, Some(&cache_dir))
    })
}

/// Prepares `OutboundProxySettings` + `SecretBatchPatch` for an incoming proxy patch.
fn prepare_proxy_patch(
    current: &OutboundProxySettings,
    secrets: &InstanceSecretStore,
    patch: OutboundProxySettingsPatch,
) -> Result<(SecretBatchPatch, Vec<String>, PreparedProxyPatch), SettingsPatchError> {
    let mut batch = SecretBatchPatch::default();
    let mut obsolete_refs = Vec::new();
    let mut next_secret_ref = current.password_secret_ref.clone();
    let next_password = match patch.password {
        None if patch.mode != OutboundProxyMode::Custom => String::new(),
        None => match next_secret_ref.as_deref() {
            Some(existing_ref) => secrets
                .get_many(&[existing_ref.to_string()])?
                .get(existing_ref)
                .map(|val| (**val).clone())
                .unwrap_or_default(),
            None => String::new(),
        },
        Some(None) => {
            if let Some(old_ref) = next_secret_ref.take() {
                obsolete_refs.push(old_ref);
            }
            String::new()
        }
        Some(Some(raw_password)) => {
            if let Some(old_ref) = next_secret_ref.take() {
                obsolete_refs.push(old_ref);
            }
            if raw_password.is_empty() {
                String::new()
            } else {
                next_secret_ref = Some(batch.stage_put(&raw_password)?);
                raw_password
            }
        }
    };
    let next_custom_ca_cert_path = match patch.custom_ca_cert_path {
        None => current.custom_ca_cert_path.clone(),
        Some(updated) => updated,
    };
    let next_settings = OutboundProxySettings {
        mode: patch.mode,
        custom_url: patch.custom_url,
        no_proxy: patch.no_proxy,
        username: patch.username,
        password_secret_ref: next_secret_ref,
        custom_ca_cert_path: next_custom_ca_cert_path,
    }
    .normalize_and_validate()
    .map_err(|detail| {
        if detail.contains("CA certificate") || detail.contains("CA bundle") {
            SettingsPatchError::CustomCaApplyFailed(detail)
        } else {
            SettingsPatchError::ProxyApplyFailed
        }
    })?;
    let username = next_settings.username.clone().unwrap_or_default();
    let credentials = if next_settings.mode != OutboundProxyMode::Custom
        || (username.is_empty() && next_password.is_empty())
    {
        None
    } else {
        Some(OutboundProxyCredentials {
            username,
            password: next_password,
        })
    };
    Ok((
        batch,
        obsolete_refs,
        PreparedProxyPatch {
            settings: next_settings,
            credentials,
        },
    ))
}

/// Applies, validates, stages any proxy secret changes into `secrets.enc`, builds any updated
/// outbound proxy client BEFORE atomic disk persistence, rolls back proxy state on failure,
/// and commits `patch` under the host mutation lock.
pub(crate) fn commit_desktop_settings_patch_with_proxy(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    mut patch: DesktopSettingsPatch,
    mut apply_proxy: impl FnMut(
        OutboundProxyConfig,
        Option<OutboundProxyCredentials>,
    ) -> Result<(), String>,
) -> Result<SettingsPatchCommit, SettingsPatchError> {
    let catalog_invalidation = resolve_catalog_invalidation(&patch);
    let proxy_patch = patch.outbound_proxy.take();
    let default_worktrees_base = settings.default_worktrees_base_directory();
    // Precompute canonical repository root outside the mutation/write lock when not already stored.
    let precomputed_rule_scope_key = patch
        .workspace_command_rules
        .as_ref()
        .map(|rules_patch| rules_patch.workspace_path.trim())
        .filter(|trimmed| !trimmed.is_empty() && !trimmed.chars().any(char::is_control))
        .filter(|trimmed| {
            !settings
                .current()
                .workspace_command_rules
                .contains_key(*trimmed)
        })
        .map(|trimmed| {
            (
                trimmed.to_string(),
                resolve_canonical_repo_root_key(Path::new(trimmed)),
            )
        });

    let result = run_locked_host_mutation(settings, |mutation_guard| {
        let prev_proxy = proxy_patch
            .as_ref()
            .map(|_| current_outbound_proxy_with_credentials());
        let mut proxy_applied = false;
        let outcome = execute_two_store_mutation_locked(
            mutation_guard,
            settings,
            secrets,
            |snapshot| match proxy_patch {
                Some(ref proxy_update) => {
                    prepare_proxy_patch(&snapshot.outbound_proxy, secrets, proxy_update.clone())
                        .map(|(batch, obsolete, prepared)| (batch, obsolete, Some(prepared)))
                }
                None => Ok((SecretBatchPatch::default(), Vec::new(), None)),
            },
            |current, _commit: &SecretBatchCommit, prepared_proxy: Option<PreparedProxyPatch>| {
                apply_desktop_settings_patch(
                    current,
                    patch,
                    Some(&default_worktrees_base),
                    precomputed_rule_scope_key.as_ref(),
                )?;
                if let Some(prepared) = prepared_proxy {
                    current.outbound_proxy = prepared.settings;
                    validate_settings(current)?;
                    if let Err(detail) =
                        apply_proxy(current.outbound_proxy.clone().into(), prepared.credentials)
                    {
                        return Err(
                            if detail.contains("CA certificate") || detail.contains("CA bundle") {
                                SettingsPatchError::CustomCaApplyFailed(detail)
                            } else {
                                SettingsPatchError::ProxyApplyFailed
                            },
                        );
                    }
                    proxy_applied = true;
                } else {
                    validate_settings(current)?;
                }
                Ok(())
            },
        );
        if outcome.is_err()
            && proxy_applied
            && let Some((prev_cfg, prev_creds)) = prev_proxy
        {
            let _ = apply_proxy(prev_cfg, prev_creds);
        }
        outcome
    });

    match result {
        Ok((updated, ())) => {
            let effects = match catalog_invalidation {
                Some(Some(id)) => HostConfigEffects::default().invalidate_instance(id),
                Some(None) => HostConfigEffects::default().invalidate_all_catalogs(),
                None => HostConfigEffects::default(),
            };
            Ok(SettingsPatchCommit { updated, effects })
        }
        Err(err) => {
            diagnostics::info(stage::HOST, "桌面设置更新失败，已回滚");
            Err(err)
        }
    }
}

/// Determines which provider catalog cache entry (or all entries) must be invalidated for `patch`.
fn resolve_catalog_invalidation(patch: &DesktopSettingsPatch) -> Option<Option<String>> {
    let mut targets: Vec<Option<String>> = Vec::new();
    if let Some(defaults_patch) = &patch.provider_defaults {
        targets.push(Some(defaults_patch.instance_id.trim().to_string()));
    }
    if let Some(default_id) = &patch.default_provider_instance_id {
        let trimmed = default_id.trim();
        targets.push((!trimmed.is_empty()).then(|| trimmed.to_string()));
    }
    let first = targets.first()?.clone();
    if targets.iter().all(|target| target == &first) {
        Some(first)
    } else {
        Some(None)
    }
}

/// Applies appearance, typography, and global default code word-wrap fields from `patch`.
fn apply_appearance_settings_patch(
    settings: &mut DesktopSettings,
    patch: &DesktopSettingsPatch,
) -> Result<(), SettingsPatchError> {
    if let Some(ui_zoom_percent) = patch.ui_zoom_percent {
        settings.ui_zoom_percent = ui_zoom_percent;
    }
    if let Some(ui_font_size) = patch.ui_font_size {
        settings.ui_font_size = ui_font_size;
    }
    if let Some(ui_font_family_update) = &patch.ui_font_family {
        settings.ui_font_family =
            normalize_and_validate_font_family(ui_font_family_update.as_deref())
                .map_err(|_| SettingsError::InvalidSettings)?;
    }
    if let Some(code_font_size) = patch.code_font_size {
        settings.code_font_size = code_font_size;
    }
    if let Some(code_font_family_update) = &patch.code_font_family {
        settings.code_font_family =
            normalize_and_validate_font_family(code_font_family_update.as_deref())
                .map_err(|_| SettingsError::InvalidSettings)?;
    }
    if let Some(code_word_wrap) = patch.code_word_wrap {
        settings.code_word_wrap = code_word_wrap;
    }
    if let Some(terminal_font_size) = patch.terminal_font_size {
        settings.terminal_font_size = terminal_font_size;
    }
    if let Some(terminal_font_family_update) = &patch.terminal_font_family {
        settings.terminal_font_family =
            normalize_and_validate_font_family(terminal_font_family_update.as_deref())
                .map_err(|_| SettingsError::InvalidSettings)?;
    }
    Ok(())
}

/// Applies a validated `DesktopSettingsPatch`, reusing an optional off-lock canonical repo root key.
pub(crate) fn apply_desktop_settings_patch(
    settings: &mut DesktopSettings,
    patch: DesktopSettingsPatch,
    default_worktrees_base: Option<&std::path::Path>,
    precomputed_rule_scope: Option<&(String, String)>,
) -> Result<(), SettingsPatchError> {
    apply_appearance_settings_patch(settings, &patch)?;
    if let Some(theme) = patch.theme {
        settings.theme = theme;
    }
    if let Some(language) = patch.language {
        settings.language = language;
    }
    if let Some(defaults_patch) = patch.provider_defaults {
        apply_provider_defaults_patch(settings, defaults_patch)?;
    }
    if let Some(default_id) = patch.default_provider_instance_id {
        let trimmed = default_id.trim();
        if trimmed.is_empty() {
            settings.default_provider_instance_id = None;
        } else if !settings.provider_instances.contains_key(trimmed) {
            return Err(SettingsPatchError::ProviderInstanceNotFound(
                trimmed.to_string(),
            ));
        } else {
            settings.default_provider_instance_id = Some(trimmed.to_string());
        }
    }
    if let Some(dismissed) = patch.onboarding_dismissed {
        settings.onboarding_dismissed = dismissed;
    }
    if let Some(terminal_shell_update) = patch.terminal_shell {
        settings.terminal_shell = normalize_terminal_shell_input(terminal_shell_update.as_deref())
            .map_err(|_| SettingsError::InvalidSettings)?;
    }
    if let Some(auto_check_updates) = patch.auto_check_updates {
        settings.auto_check_updates = auto_check_updates;
    }
    if let Some(auto_download) = patch.auto_download_updates {
        settings.auto_download_updates = auto_download;
    }
    if let Some(auto_archive_enabled) = patch.auto_archive_enabled {
        settings.auto_archive_enabled = auto_archive_enabled;
    }
    if let Some(auto_archive_after_days) = patch.auto_archive_after_days {
        settings.auto_archive_after_days = auto_archive_after_days;
    }
    if let Some(worktrees_dir_update) = patch.worktrees_directory {
        apply_worktrees_directory_update(
            settings,
            worktrees_dir_update.as_deref(),
            default_worktrees_base,
        )?;
    }
    if let Some(close_to_tray) = patch.close_to_tray {
        settings.close_to_tray = close_to_tray;
    }
    if let Some(launch_at_login) = patch.launch_at_login {
        settings.launch_at_login = launch_at_login;
    }
    if let Some(start_minimized_to_tray) = patch.start_minimized_to_tray {
        settings.start_minimized_to_tray = start_minimized_to_tray;
    }
    if let Some(editor_update) = patch.preferred_external_editor {
        settings.preferred_external_editor = editor_update
            .as_deref()
            .map(strip_outer_quotes)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
    }
    if let Some(disabled_skills) = patch.disabled_user_skills {
        let mut normalized: Vec<String> = disabled_skills
            .into_iter()
            .map(|entry| entry.trim().to_string())
            .filter(|entry| !entry.is_empty())
            .collect();
        normalized.sort();
        normalized.dedup();
        settings.disabled_user_skills = normalized;
    }
    if let Some(effort_patch) = patch.workspace_reasoning_effort {
        apply_workspace_reasoning_effort_patch(settings, effort_patch)?;
    }
    if let Some(command_rules_patch) = patch.workspace_command_rules {
        apply_workspace_command_rules_patch(settings, command_rules_patch, precomputed_rule_scope)?;
    }
    if let Some(send_key) = patch.composer_send_key {
        settings.composer_send_key = send_key;
    }
    if let Some(shortcut_overrides) = patch.shortcut_overrides {
        settings.shortcut_overrides =
            super::settings_shortcuts::normalize_and_validate_shortcut_overrides(
                &shortcut_overrides,
            )?;
    }
    Ok(())
}

/// Applies one bounded `<workspaceId>:<instanceId>` sticky reasoning effort update.
fn apply_workspace_reasoning_effort_patch(
    settings: &mut DesktopSettings,
    patch: WorkspaceReasoningEffortPatch,
) -> Result<(), SettingsPatchError> {
    let scope_key = patch.scope_key.trim();
    if !super::settings::is_valid_trimmed_token(scope_key, super::settings::MAX_SETTINGS_KEY_BYTES)
    {
        return Err(SettingsError::InvalidSettings.into());
    }
    let next_effort = patch
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match next_effort {
        None => {
            settings.workspace_reasoning_efforts.remove(scope_key);
        }
        Some(effort) => {
            if !super::settings::is_valid_trimmed_token(
                effort,
                super::settings::MAX_REASONING_EFFORT_BYTES,
            ) {
                return Err(SettingsError::InvalidSettings.into());
            }
            settings
                .workspace_reasoning_efforts
                .insert(scope_key.to_string(), effort.to_string());
            if settings.workspace_reasoning_efforts.len() > MAX_WORKSPACE_REASONING_EFFORT_ENTRIES {
                let stale_keys: Vec<String> = settings
                    .workspace_reasoning_efforts
                    .keys()
                    .filter(|key| {
                        key.as_str() != scope_key
                            && key.rsplit_once(':').is_some_and(|(_, inst_id)| {
                                !settings.provider_instances.contains_key(inst_id)
                            })
                    })
                    .cloned()
                    .collect();
                for stale in stale_keys {
                    settings.workspace_reasoning_efforts.remove(&stale);
                }
            }
            while settings.workspace_reasoning_efforts.len()
                > MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
            {
                let Some(victim) = settings
                    .workspace_reasoning_efforts
                    .keys()
                    .find(|key| key.as_str() != scope_key)
                    .cloned()
                else {
                    break;
                };
                settings.workspace_reasoning_efforts.remove(&victim);
            }
        }
    }
    Ok(())
}

/// Normalizes a command rule before persistence, trimming fields and minting an ID/timestamp when omitted.
fn normalize_command_rule(
    mut rule: WorkspaceCommandRule,
) -> Result<WorkspaceCommandRule, SettingsError> {
    rule.id = rule.id.trim().to_string();
    if rule.id.is_empty() {
        rule.id = Uuid::new_v4().to_string();
    }
    rule.pattern = rule.pattern.trim().to_string();
    if rule.created_at <= 0 {
        rule.created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_millis() as i64);
    }
    if !super::settings::is_valid_workspace_command_rule(&rule) {
        return Err(SettingsError::InvalidSettings);
    }
    Ok(rule)
}

/// Resolves the canonical repository root key for a workspace command rule mutation,
/// preserving an existing stored key when the caller addresses a previously saved scope directly.
fn resolve_command_rule_scope_key(
    settings: &DesktopSettings,
    raw_workspace_path: &str,
    precomputed: Option<&(String, String)>,
) -> Result<String, SettingsError> {
    let trimmed = raw_workspace_path.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(SettingsError::InvalidSettings);
    }
    let key = if settings.workspace_command_rules.contains_key(trimmed) {
        trimmed.to_string()
    } else if let Some((cached_raw, cached_key)) = precomputed
        && cached_raw == trimmed
    {
        cached_key.clone()
    } else {
        resolve_canonical_repo_root_key(Path::new(trimmed))
    };
    if !super::settings::is_valid_workspace_rule_scope_key(&key) {
        return Err(SettingsError::InvalidSettings);
    }
    Ok(key)
}

/// Applies an upsert, delete, or full replacement mutation to one canonical repository root's command rules.
fn apply_workspace_command_rules_patch(
    settings: &mut DesktopSettings,
    patch: WorkspaceCommandRulesPatch,
    precomputed: Option<&(String, String)>,
) -> Result<(), SettingsPatchError> {
    let scope_key = resolve_command_rule_scope_key(settings, &patch.workspace_path, precomputed)?;
    match patch.action {
        WorkspaceCommandRuleAction::Upsert { rule } => {
            let normalized = normalize_command_rule(rule)?;
            if !settings.workspace_command_rules.contains_key(&scope_key)
                && settings.workspace_command_rules.len() >= MAX_WORKSPACE_COMMAND_RULE_SCOPES
            {
                return Err(SettingsError::InvalidSettings.into());
            }
            let entry = settings
                .workspace_command_rules
                .entry(scope_key)
                .or_default();
            if let Some(existing) = entry.iter_mut().find(|item| item.id == normalized.id) {
                *existing = normalized.clone();
                entry.retain(|item| {
                    item.id == normalized.id
                        || item.effect != normalized.effect
                        || item.pattern != normalized.pattern
                });
            } else if let Some(dup) = entry
                .iter_mut()
                .find(|item| item.effect == normalized.effect && item.pattern == normalized.pattern)
            {
                dup.created_at = normalized.created_at;
            } else {
                if entry.len() >= MAX_COMMAND_RULES_PER_WORKSPACE {
                    return Err(SettingsError::InvalidSettings.into());
                }
                entry.push(normalized);
            }
        }
        WorkspaceCommandRuleAction::Delete { rule_id } => {
            let target_id = rule_id.trim();
            if target_id.is_empty() {
                return Err(SettingsError::InvalidSettings.into());
            }
            if let Some(entry) = settings.workspace_command_rules.get_mut(&scope_key) {
                entry.retain(|item| item.id != target_id);
                if entry.is_empty() {
                    settings.workspace_command_rules.remove(&scope_key);
                }
            }
        }
        WorkspaceCommandRuleAction::Replace { rules } => {
            let mut normalized_rules = Vec::with_capacity(rules.len());
            let mut seen_ids = HashSet::with_capacity(rules.len());
            for rule in rules {
                let normalized = normalize_command_rule(rule)?;
                if !seen_ids.insert(normalized.id.clone()) {
                    return Err(SettingsError::InvalidSettings.into());
                }
                if normalized_rules.iter().any(|item: &WorkspaceCommandRule| {
                    item.effect == normalized.effect && item.pattern == normalized.pattern
                }) {
                    continue;
                }
                normalized_rules.push(normalized);
            }
            if normalized_rules.len() > MAX_COMMAND_RULES_PER_WORKSPACE {
                return Err(SettingsError::InvalidSettings.into());
            }
            if normalized_rules.is_empty() {
                settings.workspace_command_rules.remove(&scope_key);
            } else {
                if !settings.workspace_command_rules.contains_key(&scope_key)
                    && settings.workspace_command_rules.len() >= MAX_WORKSPACE_COMMAND_RULE_SCOPES
                {
                    return Err(SettingsError::InvalidSettings.into());
                }
                settings
                    .workspace_command_rules
                    .insert(scope_key, normalized_rules);
            }
        }
    }
    Ok(())
}

/// Applies per-instance last successful turn defaults (permission mode, model, reasoning effort).
pub(crate) fn apply_provider_defaults_patch(
    settings: &mut DesktopSettings,
    patch: ProviderDefaultsPatch,
) -> Result<(), SettingsPatchError> {
    let instance_id = patch.instance_id.trim();
    let Some(entry) = settings.provider_instances.get_mut(instance_id) else {
        return Err(SettingsPatchError::ProviderInstanceNotFound(
            instance_id.to_string(),
        ));
    };
    if let Some(mode_update) = patch.last_permission_mode {
        entry.last_permission_mode = mode_update.map(|mode| {
            if mode == PermissionMode::FullAccess {
                PermissionMode::Ask
            } else {
                mode
            }
        });
    }
    if let Some(model_update) = patch.last_model_id {
        entry.last_model_id = model_update.and_then(|model_id| {
            let trimmed = model_id.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    if let Some(effort_update) = patch.last_reasoning_effort {
        entry.last_reasoning_effort = effort_update.and_then(|effort| {
            let trimmed = effort.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    Ok(())
}
