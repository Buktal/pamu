//! Cross-provider tool classification and presentation helpers.
//! This module is the single source of truth for mapping native tool names and protocol kinds
//! onto Pamu's seven stable `ToolKind` categories; the Claude TypeScript bridge mirrors these
//! exact rules.

use pamu_provider_api::ToolKind;
use serde_json::Value;

/// Maximum characters preserved for a single-line tool title derived from arguments.
pub(crate) const MAX_TITLE_CHARS: usize = 120;

/// Classifies a single native tool name or protocol kind string into a stable `ToolKind`.
pub fn classify_tool_kind(name_or_kind: &str) -> ToolKind {
    let trimmed = name_or_kind.trim();
    if trimmed.is_empty() {
        return ToolKind::Other;
    }
    let lower = trimmed.to_ascii_lowercase();

    // Check MCP prefixes first so names like `mcp__github__search_code` stay classified as MCP.
    if lower.starts_with("mcp__")
        || lower.starts_with("mcp::")
        || lower.starts_with("mcp_")
        || matches!(
            lower.as_str(),
            "mcp" | "mcptoolcall" | "mcp_tool_call" | "call_mcp_tool"
        )
    {
        return ToolKind::Mcp;
    }

    match lower.as_str() {
        // Command execution tools across Claude Code, Codex, and ACP agents.
        "bash"
        | "shell"
        | "sh"
        | "zsh"
        | "powershell"
        | "pwsh"
        | "cmd"
        | "terminal"
        | "execute"
        | "execute_command"
        | "commandexecution"
        | "command_execution"
        | "run_command"
        | "run_shell_command"
        | "run_terminal_cmd"
        | "exec"
        | "exec_command"
        | "shell_command"
        | "code_execution"
        | "bash_code_execution" => ToolKind::Command,

        // File read / inspection tools.
        "read" | "view" | "read_file" | "view_file" | "view_file_outline" | "view_code_item"
        | "notebookread" | "notebook_read" | "file_read" | "fileread" | "read_many_files"
        | "open_file" | "cat" => ToolKind::FileRead,

        // File mutation tools (edit, write, patch, delete, move).
        "edit"
        | "write"
        | "multiedit"
        | "multi_edit"
        | "notebookedit"
        | "notebook_edit"
        | "filechange"
        | "file_change"
        | "apply_patch"
        | "write_file"
        | "write_to_file"
        | "edit_file"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "create_file"
        | "delete"
        | "delete_file"
        | "remove_file"
        | "move"
        | "move_file"
        | "rename_file"
        | "patch"
        | "str_replace"
        | "str_replace_editor"
        | "text_editor" => ToolKind::FileChange,

        // Workspace and file search / listing tools.
        "grep" | "glob" | "ls" | "find" | "ripgrep" | "rg" | "search" | "find_files"
        | "find_by_name" | "grep_search" | "list_dir" | "list_directory" | "list_files"
        | "code_search" | "file_search" | "search_files" => ToolKind::Search,

        // Web search and remote fetch tools.
        "websearch" | "web_search" | "webfetch" | "web_fetch" | "fetch" | "fetch_url"
        | "read_url_content" | "search_web" | "open_url" | "http_request" => ToolKind::Web,

        _ => ToolKind::Other,
    }
}

/// Classifies a tool using both an optional programmatic name and an optional protocol kind hint.
pub fn classify_tool_kind_with_hint(
    tool_name: Option<&str>,
    protocol_kind: Option<&str>,
) -> ToolKind {
    // Prefer MCP classification from the tool name even when a protocol labels the call `execute` or `other`.
    if let Some(name) = tool_name {
        let from_name = classify_tool_kind(name);
        if from_name == ToolKind::Mcp {
            return ToolKind::Mcp;
        }
        if from_name != ToolKind::Other {
            return from_name;
        }
    }
    if let Some(kind) = protocol_kind {
        let from_kind = classify_tool_kind(kind);
        if from_kind != ToolKind::Other {
            return from_kind;
        }
    }
    ToolKind::Other
}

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
