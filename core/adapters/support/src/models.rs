//! Canonical model catalog helpers shared across all provider adapters.

use pamu_provider_api::{
    CustomModelConfig, ModelInfo, ProviderCatalog, ProviderError, SlashCommandInfo,
};

use crate::auth::ApiEndpointError;

/// Merges additive models discovered from remote `/v1/models` endpoints onto a native CLI base catalog.
/// Existing native entries retain their rich metadata (effort levels, vision, display name, description,
/// context window) while filling missing fields from remote data; unseen model IDs are appended.
pub fn merge_api_discovered_models(base: &mut Vec<ModelInfo>, discovered: Vec<ModelInfo>) {
    for remote in discovered {
        if let Some(existing) = base
            .iter_mut()
            .find(|item| item.id.eq_ignore_ascii_case(&remote.id))
        {
            existing.supports_vision |= remote.supports_vision;
            if existing.effort_levels.is_empty() && !remote.effort_levels.is_empty() {
                existing.effort_levels = remote.effort_levels;
                existing.default_effort = remote.default_effort;
            }
            if existing.description.is_none() {
                existing.description = remote.description;
            }
            if existing.context_window.is_none() {
                existing.context_window = remote.context_window;
            }
            if existing.display_name.eq_ignore_ascii_case(&existing.id)
                && !remote.display_name.eq_ignore_ascii_case(&remote.id)
            {
                existing.display_name = remote.display_name;
            }
        } else {
            base.push(remote);
        }
    }
}

/// Reconciles an optional native CLI catalog with additive remote `/v1/models` probe results
/// and user-configured `custom_models` without losing native slash commands or model capabilities.
pub fn reconcile_api_key_catalog(
    native_result: Result<ProviderCatalog, ProviderError>,
    endpoint_results: Vec<Result<Vec<ModelInfo>, ApiEndpointError>>,
    custom_models: &[CustomModelConfig],
    fallback_slash_commands: Vec<SlashCommandInfo>,
) -> Result<ProviderCatalog, ProviderError> {
    let mut discovered = Vec::new();
    let mut any_endpoint_ok = false;
    let mut first_unauthorized: Option<ApiEndpointError> = None;
    let mut first_error: Option<ApiEndpointError> = None;

    for outcome in endpoint_results {
        match outcome {
            Ok(models) => {
                any_endpoint_ok = true;
                discovered.extend(models);
            }
            Err(err @ ApiEndpointError::Unauthorized(_)) => {
                if first_unauthorized.is_none() {
                    first_unauthorized = Some(err.clone());
                }
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
    }

    if !any_endpoint_ok && let Some(unauth) = first_unauthorized {
        return Err(unauth.into_provider_error());
    }

    match native_result {
        Ok(mut catalog) => {
            merge_api_discovered_models(&mut catalog.models, discovered);
            merge_custom_models(&mut catalog.models, custom_models);
            Ok(catalog)
        }
        Err(native_err) => {
            if any_endpoint_ok {
                let mut models = Vec::new();
                merge_api_discovered_models(&mut models, discovered);
                merge_custom_models(&mut models, custom_models);
                return Ok(ProviderCatalog {
                    models,
                    slash_commands: fallback_slash_commands,
                });
            }
            match first_error {
                Some(ApiEndpointError::HttpStatus(404 | 405)) | None => Err(native_err),
                Some(err) => Err(err.into_provider_error()),
            }
        }
    }
}

/// Appends structured user-configured custom model entries onto `models` without case-insensitive
/// duplicates, skipping blank entries and the reserved `"default"` sentinel.
pub fn merge_custom_models(models: &mut Vec<ModelInfo>, custom_models: &[CustomModelConfig]) {
    for entry in custom_models {
        let id = entry.id.trim();
        if id.is_empty()
            || id.eq_ignore_ascii_case("default")
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        let display_name = entry
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(id)
            .to_string();

        let mut effort_levels: Vec<String> = Vec::new();
        for raw_level in &entry.effort_levels {
            let level = raw_level.trim().to_ascii_lowercase();
            if !level.is_empty() && !effort_levels.contains(&level) {
                effort_levels.push(level);
            }
        }
        let default_effort = entry
            .default_effort
            .as_deref()
            .map(|raw| raw.trim().to_ascii_lowercase())
            .filter(|value| {
                !value.is_empty() && (effort_levels.is_empty() || effort_levels.contains(value))
            })
            .or_else(|| effort_levels.first().cloned());

        models.push(ModelInfo {
            id: id.to_string(),
            display_name,
            description: None,
            supports_vision: entry.supports_vision,
            effort_levels,
            default_effort,
            context_window: None,
        });
    }
}
