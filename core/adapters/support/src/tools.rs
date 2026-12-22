//! Cross-provider tool argument presentation helpers shared across Rust adapters.

use serde_json::Value;

/// Maximum characters preserved for a single-line tool title derived from arguments.
pub(crate) const MAX_TITLE_CHARS: usize = 120;

/// Formats a JSON value as a concise string for structured tool input or result fields.
pub fn format_json_payload(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => {
            if text.is_empty() {
                None
            } else {
                Some(text.clone())
            }
        }
        _ => serde_json::to_string_pretty(value).ok(),
    }
}

/// Collapses whitespace and truncates a candidate title to a single concise display line.
pub fn compact_title(raw: &str) -> String {
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(MAX_TITLE_CHARS).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

/// Extracts a shell command line from common JSON argument field names across providers.
pub fn extract_command_from_input(input: &Value) -> Option<String> {
    let obj = input.as_object()?;
    for key in [
        "command",
        "CommandLine",
        "command_line",
        "commandLine",
        "cmd",
    ] {
        if let Some(cmd) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(cmd.to_string());
        }
    }
    None
}
