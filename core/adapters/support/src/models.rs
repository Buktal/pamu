//! Canonical model catalog helpers shared across all provider adapters.

use pamu_provider_api::{CustomModelConfig, ModelInfo};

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
