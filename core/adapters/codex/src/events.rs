//! Codex app-server structured event translation: maps reasoning deltas, tool item lifecycles
//! (`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`, dynamic/collab tools),
//! `turn/plan/updated` plans, and `codexErrorInfo` failures onto Pamu `ProviderEvent`s.

use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure_with_hint,
    tools::{
        classify_tool_kind, classify_tool_kind_with_hint, compact_title,
        extract_command_from_input, format_json_payload,
    },
    turn::{ToolCallCompletion, ToolCallStart},
};
use pamu_provider_api::{
    ContextUsage, PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure, ToolCallStatus,
    ToolKind, TurnUsageReport,
};

/// Returns whether a Codex item type represents a tool invocation.
pub(super) fn is_tool_item_type(item_type: &str) -> bool {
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
pub(super) fn extract_reasoning_text(item: &Value, prefer_content_only: bool) -> String {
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
pub(super) fn parse_started_tool(item: &Value) -> Option<ToolCallStart> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    match item_type {
        "commandExecution" => {
            let command = extract_codex_command(item);
            let title = command
                .as_deref()
                .map(compact_title)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| "Command".into());
            let input = build_command_input(item, command.as_deref());
            Some(ToolCallStart {
                call_id,
                kind: classify_tool_kind("commandExecution"),
                tool_name: "commandExecution".into(),
                title,
                command,
                input,
            })
        }
        "fileChange" => {
            let paths = extract_file_change_paths(item);
            let title = summarize_file_paths(&paths);
            let input = format_json_payload(&item["changes"]);
            Some(ToolCallStart {
                call_id,
                kind: classify_tool_kind("fileChange"),
                tool_name: "fileChange".into(),
                title,
                command: None,
                input,
            })
        }
        "mcpToolCall" => {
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
            let input = format_json_payload(&item["arguments"]);
            Some(ToolCallStart {
                call_id,
                kind: ToolKind::Mcp,
                tool_name,
                title,
                command: None,
                input,
            })
        }
        "webSearch" => {
            let query = item["query"]
                .as_str()
                .or_else(|| item["action"]["query"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let title = query
                .map(compact_title)
                .unwrap_or_else(|| "Web search".into());
            let input = format_json_payload(&item["action"]).or_else(|| query.map(str::to_string));
            Some(ToolCallStart {
                call_id,
                kind: classify_tool_kind("webSearch"),
                tool_name: "webSearch".into(),
                title,
                command: None,
                input,
            })
        }
        _ => {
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
            let command = if kind == ToolKind::Command {
                extract_command_from_input(raw_input)
            } else {
                None
            };
            let title = command
                .as_deref()
                .map(compact_title)
                .unwrap_or_else(|| compact_title(&tool_name));
            Some(ToolCallStart {
                call_id,
                kind,
                tool_name,
                title,
                command,
                input: format_json_payload(raw_input),
            })
        }
    }
}

/// Builds a `ToolCallCompletion` payload from a completed Codex tool item.
pub(super) fn parse_completed_tool(item: &Value) -> Option<ToolCallCompletion> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    let raw_status = item["status"].as_str();
    let error_msg = extract_item_error(item);

    match item_type {
        "commandExecution" => {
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
            let error = if status == ToolCallStatus::Failed {
                error_msg.or_else(|| exit_code.map(|code| format!("命令退出码 {code}")))
            } else {
                None
            };
            Some(ToolCallCompletion {
                call_id,
                status,
                output,
                result: None,
                exit_code,
                error,
            })
        }
        "fileChange" => {
            let status = map_tool_status(raw_status);
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_file_change_result(item)
            };
            let error = if status == ToolCallStatus::Failed {
                error_msg.or_else(|| Some("文件修改失败".into()))
            } else {
                None
            };
            Some(ToolCallCompletion {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error,
            })
        }
        "mcpToolCall" => {
            let mut status = map_tool_status(raw_status);
            if error_msg.is_some() && status == ToolCallStatus::Completed {
                status = ToolCallStatus::Failed;
            }
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_json_payload(&item["result"])
            };
            Some(ToolCallCompletion {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: if status == ToolCallStatus::Failed {
                    error_msg.or_else(|| Some("MCP 工具调用失败".into()))
                } else {
                    None
                },
            })
        }
        "webSearch" => {
            let status = map_tool_status(raw_status);
            let result = format_json_payload(&item["results"])
                .or_else(|| format_json_payload(&item["action"]));
            Some(ToolCallCompletion {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: error_msg,
            })
        }
        _ => {
            let mut status = map_tool_status(raw_status);
            if error_msg.is_some() && status == ToolCallStatus::Completed {
                status = ToolCallStatus::Failed;
            }
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_json_payload(&item["result"])
                    .or_else(|| format_json_payload(&item["output"]))
            };
            Some(ToolCallCompletion {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: if status == ToolCallStatus::Failed {
                    error_msg
                } else {
                    None
                },
            })
        }
    }
}

/// Non-overlapping five-bucket token snapshot extracted from Codex `thread/tokenUsage/updated`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct CodexTokenBreakdown {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
}

impl CodexTokenBreakdown {
    /// Returns whether every bucket is zero.
    pub(super) fn is_zero(self) -> bool {
        self.input_tokens == 0
            && self.output_tokens == 0
            && self.cache_read_tokens == 0
            && self.cache_write_tokens == 0
            && self.reasoning_tokens == 0
    }

    /// Computes saturating per-bucket delta `self - previous`.
    pub(super) fn saturating_sub(self, prev: Self) -> Self {
        Self {
            input_tokens: self.input_tokens.saturating_sub(prev.input_tokens),
            output_tokens: self.output_tokens.saturating_sub(prev.output_tokens),
            cache_read_tokens: self
                .cache_read_tokens
                .saturating_sub(prev.cache_read_tokens),
            cache_write_tokens: self
                .cache_write_tokens
                .saturating_sub(prev.cache_write_tokens),
            reasoning_tokens: self.reasoning_tokens.saturating_sub(prev.reasoning_tokens),
        }
    }

    /// Accumulates another delta into `self`.
    pub(super) fn add_assign(&mut self, delta: Self) {
        self.input_tokens = self.input_tokens.saturating_add(delta.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(delta.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(delta.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(delta.cache_write_tokens);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(delta.reasoning_tokens);
    }

    /// Converts this breakdown into a `TurnUsageReport` when non-zero.
    pub(super) fn into_report(self, model_id: Option<String>) -> Option<TurnUsageReport> {
        (!self.is_zero()).then_some(TurnUsageReport {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            reasoning_tokens: self.reasoning_tokens,
            model_id,
            provider_reported_cost_usd: None,
            duration_ms: None,
        })
    }
}

/// Parses a Codex token snapshot object into strictly non-overlapping 5-bucket counts.
/// Codex `inputTokens` includes `cachedInputTokens` and `outputTokens` includes `reasoningOutputTokens`.
fn parse_codex_breakdown_object(obj: &Value) -> Option<CodexTokenBreakdown> {
    if !obj.is_object() {
        return None;
    }
    let raw_input = obj
        .get("inputTokens")
        .or_else(|| obj.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = obj
        .get("cachedInputTokens")
        .or_else(|| obj.get("cached_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = obj
        .get("cacheWriteInputTokens")
        .or_else(|| obj.get("cache_write_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let raw_output = obj
        .get("outputTokens")
        .or_else(|| obj.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = obj
        .get("reasoningOutputTokens")
        .or_else(|| obj.get("reasoning_output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let breakdown = CodexTokenBreakdown {
        input_tokens: raw_input.saturating_sub(cache_read),
        output_tokens: raw_output.saturating_sub(reasoning),
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
    };
    (!breakdown.is_zero()).then_some(breakdown)
}

/// Extracts `(cumulative_total, last_delta)` non-overlapping token breakdowns from `thread/tokenUsage/updated`.
pub(super) fn parse_codex_usage_snapshots(
    params: &Value,
) -> (Option<CodexTokenBreakdown>, Option<CodexTokenBreakdown>) {
    let Some(token_usage) = params.get("tokenUsage") else {
        return (None, None);
    };
    let total = token_usage
        .get("total")
        .and_then(parse_codex_breakdown_object);
    let last = token_usage
        .get("last")
        .and_then(parse_codex_breakdown_object);
    (total, last)
}

/// Parses a Codex `thread/tokenUsage/updated` notification into `ContextUsage`, filtering 0-token noise.
pub(super) fn parse_codex_token_usage(params: &Value) -> Option<ContextUsage> {
    let token_usage = params.get("tokenUsage")?;
    let snapshot = token_usage
        .get("last")
        .filter(|value| value.is_object())
        .or_else(|| token_usage.get("total").filter(|value| value.is_object()))?;
    let used_tokens = extract_positive_u64(snapshot.get("totalTokens")).or_else(|| {
        let input = extract_positive_u64(snapshot.get("inputTokens")).unwrap_or(0);
        let cached = extract_positive_u64(snapshot.get("cachedInputTokens")).unwrap_or(0);
        let output = extract_positive_u64(snapshot.get("outputTokens")).unwrap_or(0);
        let sum = input.saturating_add(cached).saturating_add(output);
        (sum > 0).then_some(sum)
    })?;
    let max_tokens = extract_positive_u64(token_usage.get("modelContextWindow"));
    Some(ContextUsage {
        used_tokens,
        max_tokens,
    })
}

/// Extracts an optional trimmed compaction summary from a Codex `contextCompaction` item payload.
pub(super) fn extract_compaction_summary(item: &Value) -> Option<String> {
    item["summary"]
        .as_str()
        .or_else(|| item["text"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Returns a positive integer JSON counter, rejecting missing or zero values.
fn extract_positive_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64).filter(|&count| count > 0)
}

/// Translates a Codex `turn/plan/updated` notification payload into `ProviderEvent::PlanUpdated`.
pub(super) fn parse_plan_update(turn_id: Uuid, params: &Value) -> Option<ProviderEvent> {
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

/// Formats a Codex rate-limit duration in minutes into a concise window label (e.g. `5h`, `7d`).
fn format_codex_window_label(window_duration_mins: Option<u64>, fallback: &str) -> String {
    match window_duration_mins {
        Some(mins) if mins >= 1440 && mins % 1440 == 0 => format!("{}d", mins / 1440),
        Some(mins) if mins >= 60 && mins % 60 == 0 => format!("{}h", mins / 60),
        Some(mins) if mins > 0 => format!("{mins}m"),
        _ => fallback.to_string(),
    }
}

/// Normalizes an epoch timestamp (seconds or milliseconds) or RFC3339 string into epoch milliseconds.
fn normalize_quota_reset_ms(value: Option<&Value>) -> Option<i64> {
    let val = value?;
    if let Some(raw) = val.as_i64() {
        if raw <= 0 {
            return None;
        }
        return Some(if raw < 100_000_000_000 {
            raw * 1_000
        } else {
            raw
        });
    }
    if let Some(raw) = val.as_f64().filter(|v| v.is_finite() && *v > 0.0) {
        let int = raw.round() as i64;
        return Some(if int < 100_000_000_000 {
            int * 1_000
        } else {
            int
        });
    }
    val.as_str()
        .and_then(pamu_adapter_support::sessions::parse_iso8601_ms)
}

/// Extracts one `QuotaWindowSlot` from a Codex rate-limit window object (`primary`/`secondary`).
fn parse_codex_window_slot(
    id: &str,
    default_label: &str,
    entry: &Value,
) -> Option<pamu_provider_api::QuotaWindowSlot> {
    let obj = entry.as_object()?;
    let used_percent = obj
        .get("usedPercent")
        .or_else(|| obj.get("used_percent"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 100.0));
    let reset_at_ms = normalize_quota_reset_ms(
        obj.get("resetsAt")
            .or_else(|| obj.get("resets_at"))
            .or_else(|| obj.get("resetAt")),
    );
    if used_percent.is_none() && reset_at_ms.is_none() {
        return None;
    }
    let duration_mins = obj
        .get("windowDurationMins")
        .or_else(|| obj.get("window_duration_mins"))
        .and_then(Value::as_u64);
    let label = obj
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format_codex_window_label(duration_mins, default_label));
    Some(pamu_provider_api::QuotaWindowSlot {
        window_id: id.to_string(),
        label,
        used_percent,
        reset_at_ms,
    })
}

/// Parses a Codex `account/rateLimits/updated` notification into passive `QuotaWindowSlot` entries.
pub(crate) fn parse_codex_rate_limits(params: &Value) -> Vec<pamu_provider_api::QuotaWindowSlot> {
    let container = params
        .get("rateLimits")
        .or_else(|| params.get("rate_limits"))
        .unwrap_or(params);
    let mut windows = Vec::new();
    if let Some(primary) = container
        .get("primary")
        .and_then(|v| parse_codex_window_slot("primary", "5h", v))
    {
        windows.push(primary);
    }
    if let Some(secondary) = container
        .get("secondary")
        .and_then(|v| parse_codex_window_slot("secondary", "7d", v))
    {
        windows.push(secondary);
    }
    windows
}

/// Parses a Codex error object (`turn.error` or `error` notification) into a structured `ProviderFailure`.
pub(super) fn parse_codex_failure(error_value: &Value, fallback_summary: &str) -> ProviderFailure {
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
