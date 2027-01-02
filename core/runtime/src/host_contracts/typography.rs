//! Typography constants, strict font-family allowlist validation, and CSS font-stack formatting
//! shared across desktop settings persistence, tolerant recovery, and host pre-paint injection.

/// Default UI typography base size in CSS pixels (`--ui-font-size`).
pub const DEFAULT_UI_FONT_SIZE: u16 = 14;

/// Minimum allowed UI typography base size in CSS pixels.
pub const MIN_UI_FONT_SIZE: u16 = 10;

/// Maximum allowed UI typography base size in CSS pixels.
pub const MAX_UI_FONT_SIZE: u16 = 36;

/// Default code/diff typography size in CSS pixels (`--code-font-size`).
pub const DEFAULT_CODE_FONT_SIZE: u16 = 13;

/// Minimum allowed code/diff typography size in CSS pixels.
pub const MIN_CODE_FONT_SIZE: u16 = 10;

/// Maximum allowed code/diff typography size in CSS pixels.
pub const MAX_CODE_FONT_SIZE: u16 = 36;

/// Default integrated terminal typography size in CSS pixels (`--terminal-font-size`).
pub const DEFAULT_TERMINAL_FONT_SIZE: u16 = 13;

/// Minimum allowed integrated terminal typography size in CSS pixels.
pub const MIN_TERMINAL_FONT_SIZE: u16 = 10;

/// Maximum allowed integrated terminal typography size in CSS pixels.
pub const MAX_TERMINAL_FONT_SIZE: u16 = 36;

/// Maximum character length for a persisted custom font-family preference.
pub const MAX_FONT_FAMILY_CHARS: usize = 128;

/// Default platform sans-serif fallback stack mirroring `apps/desktop/ui/App.css`.
pub const DEFAULT_UI_FONT_STACK: &str = r#"ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji""#;

/// Default monospace fallback stack with explicit CJK sans fallback mirroring `apps/desktop/ui/App.css`.
pub const DEFAULT_CODE_FONT_STACK: &str = r#""JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", monospace"#;

const CSS_GENERIC_FAMILIES: &[&str] = &[
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
];

/// Returns whether a character is permitted inside one unquoted font-family name.
fn is_allowed_font_family_name_char(ch: char) -> bool {
    ch.is_alphanumeric() || matches!(ch, ' ' | '-' | '_' | '.' | '+')
}

/// Strips at most one matching pair of outer `"` or `'` quotes from a trimmed segment,
/// rejecting unmatched outer quotes or any remaining interior quote characters.
fn strip_matching_outer_quotes(segment: &str) -> Result<&str, &'static str> {
    let unquoted = if let Some(inner) = segment.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
    {
        inner.trim()
    } else if let Some(inner) = segment
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
    {
        inner.trim()
    } else if segment.starts_with(['"', '\'']) || segment.ends_with(['"', '\'']) {
        return Err("Font family contains unmatched quotes");
    } else {
        segment
    };
    if unquoted.contains(['"', '\'']) {
        return Err("Font family contains disallowed interior quotes");
    }
    Ok(unquoted)
}

/// Normalizes and strictly validates an optional custom font-family list.
/// Blank or whitespace-only inputs normalize to `Ok(None)`; accepts standard CSS stacks with at
/// most one matching outer quote pair per comma-separated family name while rejecting unmatched or
/// interior quotes, control characters, CSS/HTML delimiters, empty segments, and inputs exceeding
/// `MAX_FONT_FAMILY_CHARS`.
pub fn normalize_and_validate_font_family(
    raw: Option<&str>,
) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_FONT_FAMILY_CHARS {
        return Err("Font family exceeds maximum character length");
    }
    let mut families = Vec::new();
    for segment in trimmed.split(',') {
        let candidate = segment.trim();
        let family = strip_matching_outer_quotes(candidate)?;
        if !family.chars().all(is_allowed_font_family_name_char) {
            return Err("Font family contains disallowed characters");
        }
        if family.is_empty() || !family.chars().any(char::is_alphanumeric) {
            return Err("Font family contains an empty or non-alphanumeric entry");
        }
        families.push(family);
    }
    let normalized = families.join(", ");
    if normalized.chars().count() > MAX_FONT_FAMILY_CHARS {
        return Err("Font family exceeds maximum character length");
    }
    Ok(Some(normalized))
}

/// Returns whether a stored non-null font-family string satisfies the strict allowlist and cap.
pub fn is_valid_font_family(raw: &str) -> bool {
    normalize_and_validate_font_family(Some(raw))
        .ok()
        .flatten()
        .is_some()
}

/// Formats a validated custom font-family string prepended to `default_stack` for CSS `font-family`.
/// Returns `None` when `custom_family` is blank or fails strict allowlist validation.
pub fn format_css_font_stack(custom_family: &str, default_stack: &str) -> Option<String> {
    let normalized = normalize_and_validate_font_family(Some(custom_family))
        .ok()
        .flatten()?;
    let mut parts = Vec::new();
    for family in normalized.split(',') {
        let family = family.trim();
        let lower = family.to_ascii_lowercase();
        if CSS_GENERIC_FAMILIES.contains(&lower.as_str()) {
            parts.push(lower);
        } else {
            parts.push(format!("\"{family}\""));
        }
    }
    parts.push(default_stack.to_string());
    Some(parts.join(", "))
}
