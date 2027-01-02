//! Normalization and validation for persisted desktop keyboard shortcut overrides.
//! Mirrors the rebindable action set defined in `apps/desktop/ui/lib/shortcuts.ts`.

use std::collections::BTreeMap;

use pamu_agent_runtime::host_contracts::ShortcutBindingOverride;

use super::settings::SettingsError;

/// Rebindable desktop shortcut identifiers mirroring `APP_SHORTCUTS` in `apps/desktop/ui/lib/shortcuts.ts` (excluding locked `close-view`).
const REBINDABLE_SHORTCUT_IDS: &[&str] = &[
    "new-thread",
    "search-threads",
    "previous-thread",
    "next-thread",
    "navigate-thread-back",
    "navigate-thread-forward",
    "toggle-sidebar",
    "toggle-side-pane",
    "reopen-closed-side-pane-tab",
    "toggle-terminal",
    "find-in-thread",
    "open-model-picker",
    "cycle-reasoning-effort",
    "cycle-permission-mode",
    "zoom-in",
    "zoom-out",
    "zoom-reset",
    "open-settings",
    "quit-app",
    "submit-diff-review",
];

/// Maximum character length for a persisted shortcut key token (e.g. `ArrowDown`, `Backspace`).
const MAX_SHORTCUT_KEY_CHARS: usize = 16;

/// Returns whether `key` is a function key (`F1`–`F12`) that may be bound without a `Mod` modifier.
fn is_function_key(key: &str) -> bool {
    key.strip_prefix('F')
        .and_then(|rest| rest.parse::<u8>().ok())
        .is_some_and(|num| (1..=12).contains(&num))
}

/// Returns whether `key` is a disallowed standalone modifier, IME, or Escape key token.
fn is_disallowed_shortcut_key(key: &str) -> bool {
    matches!(
        key,
        "Escape"
            | "Shift"
            | "Control"
            | "Meta"
            | "Alt"
            | "OS"
            | "Process"
            | "Dead"
            | "Unidentified"
    )
}

/// Normalizes and validates user shortcut overrides, rejecting unknown/locked IDs, bare keys, and reserved OS chords.
pub(super) fn normalize_and_validate_shortcut_overrides(
    overrides: &BTreeMap<String, ShortcutBindingOverride>,
) -> Result<BTreeMap<String, ShortcutBindingOverride>, SettingsError> {
    let mut normalized = BTreeMap::new();
    for (raw_id, binding) in overrides {
        let id = raw_id.trim();
        if !REBINDABLE_SHORTCUT_IDS.contains(&id) {
            return Err(SettingsError::InvalidSettings);
        }
        let trimmed_key = binding.key.trim();
        let key_chars = trimmed_key.chars().count();
        if trimmed_key.is_empty()
            || key_chars > MAX_SHORTCUT_KEY_CHARS
            || trimmed_key.chars().any(char::is_control)
            || is_disallowed_shortcut_key(trimmed_key)
        {
            return Err(SettingsError::InvalidSettings);
        }
        let canonical_key = if key_chars == 1 {
            trimmed_key.to_lowercase()
        } else {
            trimmed_key.to_string()
        };
        if !binding.requires_mod && (binding.requires_alt || !is_function_key(&canonical_key)) {
            return Err(SettingsError::InvalidSettings);
        }
        // Reject Windows Alt+F4 and reserve Mod+Q for quit-app so other actions cannot shadow OS chords.
        if binding.requires_alt && canonical_key.eq_ignore_ascii_case("f4") {
            return Err(SettingsError::InvalidSettings);
        }
        if id != "quit-app"
            && binding.requires_mod
            && !binding.requires_alt
            && !binding.requires_shift
            && canonical_key == "q"
        {
            return Err(SettingsError::InvalidSettings);
        }
        normalized.insert(
            id.to_string(),
            ShortcutBindingOverride {
                key: canonical_key,
                requires_mod: binding.requires_mod,
                requires_alt: binding.requires_alt,
                requires_shift: binding.requires_shift,
            },
        );
    }
    Ok(normalized)
}
