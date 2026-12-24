//! Cross-provider tool argument presentation helpers shared across Rust adapters.

use pamu_provider_api::ToolKind;
use serde_json::{Map, Value};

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
        _ => serde_json::to_string_pretty(value)
            .ok()
            .filter(|formatted| !formatted.is_empty() && formatted != "{}"),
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

/// Returns the first non-empty trimmed string value found among `keys` in `obj`.
fn first_non_empty_str<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        obj.get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })
}

/// Extracts a shell command line from common JSON argument field names across providers.
pub fn extract_command_from_input(input: &Value) -> Option<String> {
    let obj = input.as_object()?;
    first_non_empty_str(
        obj,
        &[
            "command",
            "CommandLine",
            "command_line",
            "commandLine",
            "cmd",
        ],
    )
    .map(ToOwned::to_owned)
}

/// Derives a concise display title for a tool invocation from its name, classified kind, and input.
pub fn extract_tool_title(tool_name: &str, kind: ToolKind, input: Option<&Value>) -> String {
    extract_tool_title_with_command(tool_name, kind, None, input)
}

/// Derives a concise display title for a tool invocation, honoring an already-extracted command
/// before falling back to kind-aware JSON argument keys and finally `tool_name`.
pub fn extract_tool_title_with_command(
    tool_name: &str,
    kind: ToolKind,
    command: Option<&str>,
    input: Option<&Value>,
) -> String {
    if let Some(cmd) = command.map(str::trim).filter(|cmd| !cmd.is_empty()) {
        return compact_title(cmd);
    }
    let obj = input.and_then(Value::as_object);
    let candidate = obj.and_then(|map| match kind {
        ToolKind::Command => first_non_empty_str(
            map,
            &[
                "command",
                "CommandLine",
                "command_line",
                "commandLine",
                "cmd",
                "description",
            ],
        ),
        ToolKind::FileRead | ToolKind::FileChange => first_non_empty_str(
            map,
            &[
                "filePath",
                "file_path",
                "path",
                "file",
                "notebook_path",
                "target_file",
            ],
        ),
        ToolKind::Search => {
            first_non_empty_str(map, &["pattern", "query", "path", "filePath", "glob"])
        }
        ToolKind::Web => first_non_empty_str(map, &["url", "query", "pattern"]),
        ToolKind::Mcp => first_non_empty_str(map, &["query", "path", "url", "title"]),
        ToolKind::Other => first_non_empty_str(
            map,
            &[
                "description",
                "subject",
                "skill",
                "prompt",
                "path",
                "filePath",
            ],
        ),
    });
    let fallback = if tool_name.trim().is_empty() {
        "Tool"
    } else {
        tool_name
    };
    compact_title(candidate.unwrap_or(fallback))
}
