//! Codex app-server item, reasoning, plan, and structured error translation onto Pamu events.

use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure_with_hint,
    tools::{compact_title, extract_command_from_input, format_json_payload},
    turn::{ToolCallCompletion, ToolCallStart},
};
use pamu_provider_api::{
    PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure, ToolCallStatus, ToolKind,
    classify_tool_kind, classify_tool_kind_with_hint,
};

/// Returns whether a Codex item type represents a tool invocation.
pub(crate) fn is_tool_item_type(item_type: &str) -> bool {
    matches!(
        item_type,
        "commandExecution"
            | "fileChange"
            | "mcpToolCall"
            | "webSearch"
            | "collabToolCall"
            | "dynamicToolCall"
    )
}

/// Extracts reasoning text from a Codex `reasoning` item, honoring the already-streamed channel when present.
pub(crate) fn extract_reasoning_text(item: &Value, prefer_content_only: bool) -> String {
    if prefer_content_only {
        let content = join_string_array(&item["content"]);
        if !content.is_empty() {
            return content;
        }
    }
    let summary = join_string_array(&item["summary"]);
    if !summary.is_empty() {
        return summary;
    }
    join_string_array(&item["content"])
}

/// Builds a `ToolCallStart` descriptor from a Codex tool item payload.
pub(crate) fn parse_started_tool(item: &Value) -> Option<ToolCallStart> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    Some(match item_type {
        "commandExecution" => parse_started_command_tool(call_id, item),
        "fileChange" => {
            let paths = extract_file_change_paths(item);
            ToolCallStart {
                call_id,
                kind: classify_tool_kind("fileChange"),
                tool_name: "fileChange".into(),
                title: summarize_file_paths(&paths),
                command: None,
                input: format_json_payload(&item["changes"]),
            }
        }
        "mcpToolCall" => parse_started_mcp_tool(call_id, item),
        "webSearch" => parse_started_web_search_tool(call_id, item),
        _ => parse_started_generic_tool(call_id, item_type, item),
    })
}

/// Parses a `commandExecution` start item into a `ToolCallStart`.
fn parse_started_command_tool(call_id: String, item: &Value) -> ToolCallStart {
    let command = extract_codex_command(item);
    let title = command
        .as_deref()
        .map(compact_title)
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Command".into());
    ToolCallStart {
        call_id,
        kind: classify_tool_kind("commandExecution"),
        tool_name: "commandExecution".into(),
        title,
        input: build_command_input(item, command.as_deref()),
        command,
    }
}

/// Parses an `mcpToolCall` start item into a `ToolCallStart`.
fn parse_started_mcp_tool(call_id: String, item: &Value) -> ToolCallStart {
    let server = item["server"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool = item["tool"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool_name = match (server, tool) {
        (Some(s), Some(t)) => format!("mcp__{s}__{t}"),
        (None, Some(t)) => format!("mcp__{t}"),
        _ => "mcpToolCall".into(),
    };
    let title = match (server, tool) {
        (Some(s), Some(t)) => compact_title(&format!("{s}/{t}")),
        (None, Some(t)) => compact_title(t),
        _ => "MCP tool".into(),
    };
    ToolCallStart {
        call_id,
        kind: ToolKind::Mcp,
        tool_name,
        title,
        command: None,
        input: format_json_payload(&item["arguments"]),
    }
}

/// Parses a `webSearch` start item into a `ToolCallStart`.
fn parse_started_web_search_tool(call_id: String, item: &Value) -> ToolCallStart {
    let query = item["query"]
        .as_str()
        .or_else(|| item["action"]["query"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    ToolCallStart {
        call_id,
        kind: classify_tool_kind("webSearch"),
        tool_name: "webSearch".into(),
        title: query
            .map(compact_title)
            .unwrap_or_else(|| "Web search".into()),
        command: None,
        input: format_json_payload(&item["action"]).or_else(|| query.map(str::to_string)),
    }
}

/// Parses a generic Codex tool start item into a `ToolCallStart`.
fn parse_started_generic_tool(call_id: String, item_type: &str, item: &Value) -> ToolCallStart {
    let tool_name = item["tool"]
        .as_str()
        .or_else(|| item["name"].as_str())
        .unwrap_or(item_type)
        .to_string();
    let kind = classify_tool_kind_with_hint(Some(&tool_name), Some(item_type));
    let raw_input = if !item["arguments"].is_null() {
        &item["arguments"]
    } else {
        &item["input"]
    };
    let command = (kind == ToolKind::Command)
        .then(|| extract_command_from_input(raw_input))
        .flatten();
    let title = command
        .as_deref()
        .map(compact_title)
        .unwrap_or_else(|| compact_title(&tool_name));
    ToolCallStart {
        call_id,
        kind,
        tool_name,
        title,
        command,
        input: format_json_payload(raw_input),
    }
}

/// Builds a `ToolCallCompletion` payload from a completed Codex tool item.
pub(crate) fn parse_completed_tool(item: &Value) -> Option<ToolCallCompletion> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    let raw_status = item["status"].as_str();
    let error_msg = extract_item_error(item);

    Some(match item_type {
        "commandExecution" => parse_completed_command_tool(call_id, item, raw_status, error_msg),
        "fileChange" => {
            let status = map_tool_status(raw_status);
            ToolCallCompletion {
                call_id,
                status,
                output: None,
                result: (status != ToolCallStatus::Failed)
                    .then(|| format_file_change_result(item))
                    .flatten(),
                exit_code: None,
                error: (status == ToolCallStatus::Failed)
                    .then(|| error_msg.unwrap_or_else(|| "File change failed".into())),
            }
        }
        "mcpToolCall" => parse_completed_result_tool(
            call_id,
            raw_status,
            error_msg,
            format_json_payload(&item["result"]),
            Some("MCP tool call failed"),
        ),
        "webSearch" => ToolCallCompletion {
            call_id,
            status: map_tool_status(raw_status),
            output: None,
            result: format_json_payload(&item["results"])
                .or_else(|| format_json_payload(&item["action"])),
            exit_code: None,
            error: error_msg,
        },
        _ => parse_completed_result_tool(
            call_id,
            raw_status,
            error_msg,
            format_json_payload(&item["result"]).or_else(|| format_json_payload(&item["output"])),
            None,
        ),
    })
}

/// Parses a completed `commandExecution` item including exit code and aggregated output.
fn parse_completed_command_tool(
    call_id: String,
    item: &Value,
    raw_status: Option<&str>,
    error_msg: Option<String>,
) -> ToolCallCompletion {
    let exit_code = item["exitCode"]
        .as_i64()
        .or_else(|| item["exit_code"].as_i64())
        .and_then(|v| i32::try_from(v).ok());
    let output = item["aggregatedOutput"]
        .as_str()
        .or_else(|| item["output"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut status = map_tool_status(raw_status);
    if status == ToolCallStatus::Completed && exit_code.is_some_and(|code| code != 0) {
        status = ToolCallStatus::Failed;
    }
    let error = (status == ToolCallStatus::Failed)
        .then(|| {
            error_msg.or_else(|| exit_code.map(|code| format!("Command exited with code {code}")))
        })
        .flatten();
    ToolCallCompletion {
        call_id,
        status,
        output,
        result: None,
        exit_code,
        error,
    }
}

/// Parses a completed result-bearing Codex tool item (`mcpToolCall` or fallback item types).
fn parse_completed_result_tool(
    call_id: String,
    raw_status: Option<&str>,
    error_msg: Option<String>,
    result_payload: Option<String>,
    default_error: Option<&str>,
) -> ToolCallCompletion {
    let mut status = map_tool_status(raw_status);
    if error_msg.is_some() && status == ToolCallStatus::Completed {
        status = ToolCallStatus::Failed;
    }
    let failed = status == ToolCallStatus::Failed;
    ToolCallCompletion {
        call_id,
        status,
        output: None,
        result: (!failed).then_some(result_payload).flatten(),
        exit_code: None,
        error: failed
            .then(|| error_msg.or_else(|| default_error.map(str::to_string)))
            .flatten(),
    }
}

/// Translates a Codex `turn/plan/updated` notification payload into `ProviderEvent::PlanUpdated`.
pub(crate) fn parse_plan_update(turn_id: Uuid, params: &Value) -> Option<ProviderEvent> {
    let entries = params["plan"].as_array()?;
    let steps = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            let content = entry["step"]
                .as_str()
                .or_else(|| entry["content"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let id = entry["id"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| (idx + 1).to_string());
            let status = match entry["status"].as_str().unwrap_or("pending") {
                "completed" | "done" => PlanStepStatus::Completed,
                "inProgress" | "in_progress" | "running" => PlanStepStatus::InProgress,
                _ => PlanStepStatus::Pending,
            };
            Some(PlanStep {
                id,
                content: content.to_string(),
                status,
            })
        })
        .collect();
    let explanation = params["explanation"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(ProviderEvent::PlanUpdated {
        turn_id,
        explanation,
        steps,
    })
}

/// Parses a Codex error object (`turn.error` or `error` notification) into a structured `ProviderFailure`.
pub(crate) fn parse_codex_failure(error_value: &Value, fallback_summary: &str) -> ProviderFailure {
    let summary = error_value["message"]
        .as_str()
        .or_else(|| error_value.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_summary)
        .to_string();
    let (code, http_status) = parse_codex_error_info(&error_value["codexErrorInfo"]);
    let detail = error_value["additionalDetails"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| format_json_payload(&error_value["codexErrorInfo"]));
    build_provider_failure_with_hint(code, http_status, summary, detail, Some(error_value))
}

/// Extracts the symbolic error code and optional HTTP status from Codex's `codexErrorInfo` union.
fn parse_codex_error_info(info: &Value) -> (Option<String>, Option<u16>) {
    if let Some(code) = info.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return (Some(code.to_string()), None);
    }
    let Some(map) = info.as_object() else {
        return (None, None);
    };
    let Some((key, body)) = map.iter().next() else {
        return (None, None);
    };
    let http_status = body
        .get("httpStatusCode")
        .or_else(|| body.get("http_status_code"))
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    (Some(key.clone()), http_status)
}

/// Maps Codex item status strings onto Pamu's `ToolCallStatus`.
fn map_tool_status(raw: Option<&str>) -> ToolCallStatus {
    match raw.unwrap_or("completed") {
        "inProgress" | "in_progress" | "running" | "pending" => ToolCallStatus::Running,
        "failed" | "declined" | "error" => ToolCallStatus::Failed,
        "interrupted" | "cancelled" | "canceled" => ToolCallStatus::Interrupted,
        _ => ToolCallStatus::Completed,
    }
}

/// Extracts a shell command line from a Codex `commandExecution` item (string or argv array).
fn extract_codex_command(item: &Value) -> Option<String> {
    if let Some(cmd) = item["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(cmd.to_string());
    }
    if let Some(parts) = item["command"].as_array() {
        let joined: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
        if !joined.is_empty() {
            return Some(joined.join(" "));
        }
    }
    None
}

/// Builds a compact JSON input payload for a `commandExecution` item.
fn build_command_input(item: &Value, command: Option<&str>) -> Option<String> {
    let cwd = item["cwd"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (command, cwd) {
        (Some(cmd), Some(dir)) => format_json_payload(&json!({ "command": cmd, "cwd": dir })),
        (Some(cmd), None) => Some(cmd.to_string()),
        _ => None,
    }
}

/// Extracts unique file paths referenced by a Codex `fileChange` item.
fn extract_file_change_paths(item: &Value) -> Vec<String> {
    item["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|change| {
            change["path"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .collect()
}

/// Produces a concise display title summarizing one or more changed file paths.
fn summarize_file_paths(paths: &[String]) -> String {
    match paths {
        [] => "File change".into(),
        [only] => compact_title(only),
        [first, rest @ ..] => compact_title(&format!("{first} (+{} files)", rest.len())),
    }
}

/// Formats a readable completion result summarizing the patches applied by a `fileChange` item.
fn format_file_change_result(item: &Value) -> Option<String> {
    let changes = item["changes"].as_array()?;
    if changes.is_empty() {
        return None;
    }
    let lines: Vec<String> = changes
        .iter()
        .filter_map(|change| {
            let path = change["path"].as_str()?;
            let kind = change["kind"]
                .as_str()
                .or_else(|| change["kind"]["type"].as_str())
                .unwrap_or("update");
            Some(format!("{kind}: {path}"))
        })
        .collect();
    if lines.is_empty() {
        format_json_payload(&item["changes"])
    } else {
        Some(lines.join("\n"))
    }
}

/// Extracts a human-readable error message from a Codex item's `error` field.
fn extract_item_error(item: &Value) -> Option<String> {
    let err = item.get("error")?;
    if err.is_null() {
        return None;
    }
    err["message"]
        .as_str()
        .or_else(|| err.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| format_json_payload(err))
}

/// Joins non-empty string entries from a JSON array with newline separators.
fn join_string_array(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
