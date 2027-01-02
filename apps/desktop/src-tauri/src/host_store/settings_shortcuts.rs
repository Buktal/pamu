//! Normalization and validation for persisted desktop keyboard shortcut overrides.
//! Mirrors the rebindable action set and default chords defined in `apps/desktop/ui/lib/shortcuts.ts`.

use std::collections::{BTreeMap, HashSet};

use pamu_agent_runtime::host_contracts::ShortcutBindingOverride;

use super::settings::SettingsError;

/// Default rebindable desktop shortcut chords `(id, key, requires_mod, requires_alt, requires_shift)`
/// mirroring `APP_SHORTCUTS` in `apps/desktop/ui/lib/shortcuts.ts` (excluding locked `close-view`).
const DEFAULT_REBINDABLE_SHORTCUTS: &[(&str, &str, bool, bool, bool)] = &[
    ("new-thread", "n", true, false, false),
    ("search-threads", "k", true, false, false),
    ("previous-thread", "ArrowUp", true, true, false),
    ("next-thread", "ArrowDown", true, true, false),
    ("navigate-thread-back", "[", true, false, false),
    ("navigate-thread-forward", "]", true, false, false),
    ("toggle-sidebar", "b", true, false, false),
    ("toggle-side-pane", "e", true, false, true),
    ("reopen-closed-side-pane-tab", "t", true, false, true),
    ("toggle-terminal", "j", true, false, false),
    ("find-in-thread", "f", true, false, false),
    ("open-model-picker", "/", true, false, false),
    ("cycle-reasoning-effort", "t", true, false, false),
    ("cycle-permission-mode", "m", true, false, true),
    ("zoom-in", "=", true, false, false),
    ("zoom-out", "-", true, false, false),
    ("zoom-reset", "0", true, false, false),
    ("open-settings", ",", true, false, false),
    ("quit-app", "q", true, false, cfg!(target_os = "windows")),
    ("submit-diff-review", "Enter", true, false, false),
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

/// Returns whether a binding matches a reserved OS editing/window chord (`Alt+F4`, `Mod+C/V/X/A/Z/W`, or non-quit `Mod+Q`).
fn is_reserved_shortcut_chord(
    id: &str,
    canonical_key: &str,
    binding: &ShortcutBindingOverride,
) -> bool {
    if binding.requires_alt && canonical_key.eq_ignore_ascii_case("f4") {
        return true;
    }
    if binding.requires_mod && !binding.requires_alt && !binding.requires_shift {
        if matches!(canonical_key, "c" | "v" | "x" | "a" | "z" | "w") {
            return true;
        }
        if id != "quit-app" && canonical_key == "q" {
            return true;
        }
    }
    false
}

/// Normalizes and validates user shortcut overrides, rejecting unknown/locked IDs, bare keys,
/// reserved OS editing/window chords, and duplicate effective bindings.
pub(super) fn normalize_and_validate_shortcut_overrides(
    overrides: &BTreeMap<String, ShortcutBindingOverride>,
) -> Result<BTreeMap<String, ShortcutBindingOverride>, SettingsError> {
    let mut normalized = BTreeMap::new();
    for (raw_id, binding) in overrides {
        let id = raw_id.trim();
        if !DEFAULT_REBINDABLE_SHORTCUTS
            .iter()
            .any(|&(known, _, _, _, _)| known == id)
        {
            return Err(SettingsError::InvalidSettings);
        }
        let trimmed_key = if binding.key == " " {
            "Space"
        } else {
            binding.key.trim()
        };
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
        } else if trimmed_key.eq_ignore_ascii_case("space") {
            "Space".to_string()
        } else {
            trimmed_key.to_string()
        };
        if !binding.requires_mod && (binding.requires_alt || !is_function_key(&canonical_key)) {
            return Err(SettingsError::InvalidSettings);
        }
        if is_reserved_shortcut_chord(id, &canonical_key, binding) {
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

    let mut seen_chords = HashSet::with_capacity(DEFAULT_REBINDABLE_SHORTCUTS.len());
    for &(id, def_key, def_mod, def_alt, def_shift) in DEFAULT_REBINDABLE_SHORTCUTS {
        let chord = match normalized.get(id) {
            Some(binding) => (
                binding.key.as_str(),
                binding.requires_mod,
                binding.requires_alt,
                binding.requires_shift,
            ),
            None => (def_key, def_mod, def_alt, def_shift),
        };
        if !seen_chords.insert(chord) {
            return Err(SettingsError::InvalidSettings);
        }
    }
    Ok(normalized)
}
