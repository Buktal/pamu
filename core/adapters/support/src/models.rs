//! Canonical model catalog helpers shared across all provider adapters.

use std::collections::HashSet;

use pamu_provider_api::{CustomModelConfig, ModelInfo};

/// Merges structured user-configured custom models onto `models` without case-insensitive
/// duplicates, skipping blank entries and the reserved `"default"` sentinel while preserving
/// manually edited custom display names, vision flags, and effort levels over discovered models.
pub fn merge_custom_models(models: &mut Vec<ModelInfo>, custom_models: &[CustomModelConfig]) {
    let mut seen_custom = HashSet::new();
    for entry in custom_models {
        let id = entry.id.trim();
        if id.is_empty() || id.eq_ignore_ascii_case("default") {
            continue;
        }
        if !seen_custom.insert(id.to_ascii_lowercase()) {
            continue;
        }

        let custom_display_name = entry
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let effort_levels = normalize_effort_levels(&entry.effort_levels);
        let default_effort =
            resolve_default_effort(entry.default_effort.as_deref(), &effort_levels);

        if let Some(existing) = models
            .iter_mut()
            .find(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            if let Some(name) = custom_display_name {
                existing.display_name = name;
            }
            if entry.supports_vision {
                existing.supports_vision = true;
            }
            if !effort_levels.is_empty() {
                existing.effort_levels = effort_levels;
                existing.default_effort = default_effort;
            } else if let Some(explicit_default) = entry
                .default_effort
                .as_deref()
                .map(|raw| raw.trim().to_ascii_lowercase())
                .filter(|value| !value.is_empty() && existing.effort_levels.contains(value))
            {
                existing.default_effort = Some(explicit_default);
            }
            continue;
        }

        models.push(ModelInfo {
            id: id.to_string(),
            display_name: custom_display_name.unwrap_or_else(|| id.to_string()),
            description: None,
            supports_vision: entry.supports_vision,
            supports_tools: None,
            effort_levels,
            default_effort,
            context_window: None,
        });
    }
}

/// Normalizes and deduplicates raw custom effort level labels in order.
fn normalize_effort_levels(raw_levels: &[String]) -> Vec<String> {
    let mut effort_levels = Vec::new();
    for raw_level in raw_levels {
        let level = raw_level.trim().to_ascii_lowercase();
        if !level.is_empty() && !effort_levels.contains(&level) {
            effort_levels.push(level);
        }
    }
    effort_levels
}

/// Resolves a valid normalized default effort given `effort_levels`.
fn resolve_default_effort(raw_default: Option<&str>, effort_levels: &[String]) -> Option<String> {
    raw_default
        .map(|raw| raw.trim().to_ascii_lowercase())
        .filter(|value| {
            !value.is_empty() && (effort_levels.is_empty() || effort_levels.contains(value))
        })
        .or_else(|| effort_levels.first().cloned())
}
