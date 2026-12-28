//! Atomic desktop settings patch application, validation, proxy-build-before-write rollback
//! transaction, and provider catalog invalidation scope calculation.

use pamu_agent_runtime::{
    host_contracts::{
        DesktopSettingsPatch, MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, ProviderDefaultsPatch,
        WorkspaceReasoningEffortPatch,
    },
    normalize_terminal_shell_input, strip_outer_quotes,
};
use pamu_platform::http::{OutboundProxyConfig, configure_outbound_proxy, current_outbound_proxy};

use super::{
    settings::{
        DesktopSettings, SettingsError, SettingsStore, apply_worktrees_directory_update,
        validate_settings,
    },
    transaction::HostConfigEffects,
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
    ProviderInstanceNotFound(String),
    ProxyApplyFailed,
}

impl From<SettingsError> for SettingsPatchError {
    fn from(error: SettingsError) -> Self {
        Self::Settings(error)
    }
}

/// Applies and persists `patch` using the production global outbound proxy builder.
pub(crate) fn commit_desktop_settings_patch(
    settings: &SettingsStore,
    patch: DesktopSettingsPatch,
) -> Result<SettingsPatchCommit, SettingsPatchError> {
    commit_desktop_settings_patch_with_proxy(settings, patch, configure_outbound_proxy)
}

/// Applies, validates, builds any updated outbound proxy client BEFORE atomic disk persistence,
/// rolls back proxy state on disk-write failure, and commits `patch` under the host mutation lock.
pub(crate) fn commit_desktop_settings_patch_with_proxy(
    settings: &SettingsStore,
    patch: DesktopSettingsPatch,
    mut apply_proxy: impl FnMut(OutboundProxyConfig) -> Result<(), String>,
) -> Result<SettingsPatchCommit, SettingsPatchError> {
    super::transaction::execute_locked_settings_mutation(settings, || {
        let catalog_invalidation = resolve_catalog_invalidation(&patch);
        let proxy_changed = patch.outbound_proxy.is_some();
        let prev_proxy = proxy_changed.then(current_outbound_proxy);
        let default_worktrees_base = settings.default_worktrees_base_directory();
        let mut proxy_applied = false;

        let result = settings.try_update::<(), SettingsPatchError>(|current| {
            apply_desktop_settings_patch(current, patch, Some(&default_worktrees_base))?;
            validate_settings(current)?;
            if proxy_changed {
                if apply_proxy(current.outbound_proxy.clone().into()).is_err() {
                    return Err(SettingsPatchError::ProxyApplyFailed);
                }
                proxy_applied = true;
            }
            Ok(())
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
                if proxy_applied && let Some(prev) = prev_proxy {
                    let _ = apply_proxy(prev);
                }
                Err(err)
            }
        }
    })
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

/// Applies a validated `DesktopSettingsPatch`, normalizing `worktreesDirectory` against `default_base_dir`.
pub(crate) fn apply_desktop_settings_patch(
    settings: &mut DesktopSettings,
    patch: DesktopSettingsPatch,
    default_worktrees_base: Option<&std::path::Path>,
) -> Result<(), SettingsPatchError> {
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
    if let Some(auto_download) = patch.auto_download_and_install_updates {
        settings.auto_download_and_install_updates = auto_download;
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
    if let Some(ui_zoom_percent) = patch.ui_zoom_percent {
        settings.ui_zoom_percent = ui_zoom_percent;
    }
    if let Some(ui_font_size) = patch.ui_font_size {
        settings.ui_font_size = ui_font_size;
    }
    if let Some(code_font_size) = patch.code_font_size {
        settings.code_font_size = code_font_size;
    }
    if let Some(editor_update) = patch.preferred_external_editor {
        settings.preferred_external_editor = editor_update
            .as_deref()
            .map(strip_outer_quotes)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
    }
    if let Some(proxy_update) = patch.outbound_proxy {
        settings.outbound_proxy = proxy_update
            .normalize_and_validate()
            .map_err(|_| SettingsPatchError::ProxyApplyFailed)?;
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
    Ok(())
}

/// Applies one bounded `<workspaceId>:<instanceId>` sticky reasoning effort update.
fn apply_workspace_reasoning_effort_patch(
    settings: &mut DesktopSettings,
    patch: WorkspaceReasoningEffortPatch,
) -> Result<(), SettingsPatchError> {
    let scope_key = patch.scope_key.trim();
    if scope_key.is_empty() || scope_key.len() > 256 || scope_key.chars().any(char::is_control) {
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
            if effort.len() > 64 || effort.chars().any(char::is_control) {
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
        entry.last_permission_mode = mode_update;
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
