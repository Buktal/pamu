//! Canonical model catalog helpers shared across all provider adapters.

use pamu_provider_api::ModelInfo;

/// Appends user-configured custom model identifiers onto `models` without case-insensitive duplicates,
/// skipping blank entries and the reserved `"default"` sentinel.
pub fn merge_custom_models(models: &mut Vec<ModelInfo>, custom_models: &[String]) {
    for raw in custom_models {
        let id = raw.trim();
        if id.is_empty()
            || id.eq_ignore_ascii_case("default")
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision: false,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }
}
