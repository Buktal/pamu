//! Translates raw NDJSON wire events emitted by `packages/claude-bridge/` into canonical
//! `ProviderEvent`s, performing all tool classification, title/command extraction, command
//! exit-code inspection, and structured failure mapping in Rust via single-source crates.

use std::num::NonZeroUsize;

use lru::LruCache;
use pamu_adapter_support::{
    failure::build_provider_failure_with_hint,
    tools::{compact_title, extract_command_from_input, extract_tool_title, format_json_payload},
    turn::MAX_TRACKED_TOOL_CALLS,
};
use pamu_provider_api::{
    ProviderEvent, SubagentItemDelta, SubagentItemKind, ToolCallStatus, ToolKind, TurnStatus,
    classify_tool_kind,
};
use serde::Deserialize;
use serde_json::{Map, Value};
use uuid::Uuid;

/// Per-call metadata tracked during one active Claude turn for deduplicated update emission.
struct TrackedBridgeTool {
    tool_name: String,
    kind: ToolKind,
    title: String,
    command: Option<String>,
    input: Option<String>,
}

/// Stateful per-session translator converting raw Claude bridge NDJSON frames into `ProviderEvent`s
/// with bounded LRU tool metadata tracking (`MAX_TRACKED_TOOL_CALLS`) and immediate removal on completion.
pub(crate) struct BridgeEventTranslator {
    tools: LruCache<String, TrackedBridgeTool>,
}

impl Default for BridgeEventTranslator {
    /// Creates an empty translator bounded at `MAX_TRACKED_TOOL_CALLS`.
    fn default() -> Self {
        Self {
            tools: LruCache::new(
                NonZeroUsize::new(MAX_TRACKED_TOOL_CALLS).expect("non-zero tool cap"),
            ),
        }
    }
}

/// Wire payload emitted by the bridge for `toolCallStarted`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawToolCallStarted {
    turn_id: Uuid,
    call_id: String,
    raw_tool_name: String,
    raw_input: Option<Value>,
}

/// Wire payload emitted by the bridge for `toolCallUpdated`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawToolCallUpdated {
    turn_id: Uuid,
    call_id: String,
    raw_tool_name: Option<String>,
    raw_input: Option<Value>,
    title: Option<String>,
    status: Option<ToolCallStatus>,
}

/// Wire payload emitted by the bridge for `toolCallCompleted`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawToolCallCompleted {
    turn_id: Uuid,
    call_id: String,
    raw_tool_name: String,
    is_error: bool,
    result_text: String,
    tool_use_result: Option<Value>,
}

/// Wire payload emitted by the bridge for `subagentItemDelta`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSubagentItemDeltaEvent {
    turn_id: Uuid,
    delta: RawSubagentItemDelta,
}

/// Nested delta payload inside [`RawSubagentItemDeltaEvent`].
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSubagentItemDelta {
    native_subagent_id: String,
    item_id: String,
    kind: SubagentItemKind,
    title: Option<String>,
    raw_tool_name: Option<String>,
    raw_input: Option<Value>,
    status: Option<ToolCallStatus>,
    text_delta: Option<String>,
    input_preview: Option<String>,
    output_delta: Option<String>,
    error: Option<String>,
    completed: bool,
}

/// Wire payload emitted by the bridge for `turnFinished`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTurnFinished {
    turn_id: Uuid,
    status: TurnStatus,
    error: Option<String>,
    raw_error_code: Option<String>,
    raw_error_message: Option<String>,
    raw_error_detail: Option<String>,
    reset_at_ms: Option<i64>,
    retry_after_ms: Option<u64>,
}

/// Parsed command execution summary derived from Claude's `tool_result` + `tool_use_result`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CommandInspection {
    pub(crate) output: Option<String>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) interrupted: bool,
}

impl BridgeEventTranslator {
    /// Translates one JSON wire frame from the Claude bridge into an optional `ProviderEvent`.
    pub(crate) fn translate(&mut self, frame: Value) -> Result<Option<ProviderEvent>, String> {
        let kind = frame
            .get("type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Claude bridge event is missing type field".to_string())?;
        match kind.as_str() {
            "toolCallStarted" => self.translate_tool_started(frame).map(Some),
            "toolCallUpdated" => self.translate_tool_updated(frame),
            "toolCallCompleted" => self.translate_tool_completed(frame).map(Some),
            "subagentItemDelta" => self.translate_subagent_delta(frame).map(Some),
            "turnFinished" => self.translate_turn_finished(frame).map(Some),
            _ => serde_json::from_value::<ProviderEvent>(frame)
                .map(Some)
                .map_err(|err| format!("Failed to parse Claude bridge event ({kind}): {err}")),
        }
    }

    /// Classifies `rawToolName`, extracts title/command/input, and emits `ToolCallStarted`.
    fn translate_tool_started(&mut self, frame: Value) -> Result<ProviderEvent, String> {
        let raw: RawToolCallStarted = serde_json::from_value(frame)
            .map_err(|err| format!("Invalid toolCallStarted: {err}"))?;
        let kind = classify_tool_kind(&raw.raw_tool_name);
        let title = extract_tool_title(&raw.raw_tool_name, kind, raw.raw_input.as_ref());
        let command = (kind == ToolKind::Command)
            .then(|| raw.raw_input.as_ref().and_then(extract_command_from_input))
            .flatten();
        let input = raw.raw_input.as_ref().and_then(format_json_payload);

        self.tools.put(
            raw.call_id.clone(),
            TrackedBridgeTool {
                tool_name: raw.raw_tool_name.clone(),
                kind,
                title: title.clone(),
                command: command.clone(),
                input: input.clone(),
            },
        );
        Ok(ProviderEvent::ToolCallStarted {
            turn_id: raw.turn_id,
            call_id: raw.call_id,
            kind,
            tool_name: raw.raw_tool_name,
            title,
            command,
            input,
        })
    }

    /// Recomputes changed tool metadata or summary titles and emits `ToolCallUpdated` when non-empty.
    fn translate_tool_updated(&mut self, frame: Value) -> Result<Option<ProviderEvent>, String> {
        let raw: RawToolCallUpdated = serde_json::from_value(frame)
            .map_err(|err| format!("Invalid toolCallUpdated: {err}"))?;
        let mut title_out: Option<String> = None;
        let mut command_out: Option<String> = None;
        let mut input_out: Option<String> = None;

        if let Some(tracked) = self.tools.get_mut(&raw.call_id) {
            if let Some(ref raw_input) = raw.raw_input {
                let next_title =
                    extract_tool_title(&tracked.tool_name, tracked.kind, Some(raw_input));
                let next_command = (tracked.kind == ToolKind::Command)
                    .then(|| extract_command_from_input(raw_input))
                    .flatten();
                let next_input = format_json_payload(raw_input);
                if next_title != tracked.title {
                    tracked.title = next_title.clone();
                    title_out = Some(next_title);
                }
                if next_command != tracked.command {
                    tracked.command = next_command.clone();
                    command_out = next_command;
                }
                if next_input != tracked.input {
                    tracked.input = next_input.clone();
                    input_out = next_input;
                }
            } else if let Some(summary_title) = raw.title {
                let refined = compact_title(&summary_title);
                if tracked.title == tracked.tool_name
                    && !refined.is_empty()
                    && refined != tracked.title
                {
                    tracked.title = refined.clone();
                    title_out = Some(refined);
                }
            }
        } else if let Some(raw_tool_name) = raw.raw_tool_name {
            let kind = classify_tool_kind(&raw_tool_name);
            title_out = raw
                .raw_input
                .as_ref()
                .map(|input| extract_tool_title(&raw_tool_name, kind, Some(input)))
                .or(raw.title.map(|t| compact_title(&t)));
            command_out = (kind == ToolKind::Command)
                .then(|| raw.raw_input.as_ref().and_then(extract_command_from_input))
                .flatten();
            input_out = raw.raw_input.as_ref().and_then(format_json_payload);
        } else if let Some(summary_title) = raw.title {
            let refined = compact_title(&summary_title);
            if !refined.is_empty() {
                title_out = Some(refined);
            }
        }

        if title_out.is_none()
            && command_out.is_none()
            && input_out.is_none()
            && raw.status.is_none()
        {
            return Ok(None);
        }

        Ok(Some(ProviderEvent::ToolCallUpdated {
            turn_id: raw.turn_id,
            call_id: raw.call_id,
            kind: None,
            title: title_out,
            command: command_out,
            input: input_out,
            status: raw.status,
        }))
    }

    /// Translates `toolCallCompleted` using Rust `classify_tool_kind` and `inspect_command_result`.
    fn translate_tool_completed(&mut self, frame: Value) -> Result<ProviderEvent, String> {
        let raw: RawToolCallCompleted = serde_json::from_value(frame)
            .map_err(|err| format!("Invalid toolCallCompleted: {err}"))?;
        let kind = self
            .tools
            .pop(&raw.call_id)
            .map(|tracked| tracked.kind)
            .unwrap_or_else(|| classify_tool_kind(&raw.raw_tool_name));

        let mut status = if raw.is_error {
            ToolCallStatus::Failed
        } else {
            ToolCallStatus::Completed
        };
        let mut output: Option<String> = None;
        let mut result: Option<String> = None;
        let mut exit_code: Option<i32> = None;
        let mut error: Option<String> = None;

        if kind == ToolKind::Command {
            let inspected = inspect_command_result(
                &raw.result_text,
                raw.tool_use_result.as_ref(),
                raw.is_error,
            );
            output = inspected.output;
            exit_code = inspected.exit_code;
            if inspected.interrupted {
                status = ToolCallStatus::Interrupted;
            } else if raw.is_error || exit_code.is_some_and(|code| code != 0) {
                status = ToolCallStatus::Failed;
                error = if raw.result_text.is_empty() {
                    Some(format!(
                        "Command exited with code {}",
                        exit_code.unwrap_or(1)
                    ))
                } else {
                    Some(raw.result_text)
                };
            }
        } else if raw.is_error {
            error = Some(if raw.result_text.is_empty() {
                "Tool call failed".into()
            } else {
                raw.result_text
            });
        } else {
            result = if raw.result_text.is_empty() {
                raw.tool_use_result.as_ref().and_then(format_json_payload)
            } else {
                Some(raw.result_text)
            };
        }

        Ok(ProviderEvent::ToolCallCompleted {
            turn_id: raw.turn_id,
            call_id: raw.call_id,
            status,
            output,
            result,
            exit_code,
            error,
        })
    }

    /// Translates `subagentItemDelta`, classifying any nested `rawToolName` via `classify_tool_kind`.
    fn translate_subagent_delta(&self, frame: Value) -> Result<ProviderEvent, String> {
        let raw: RawSubagentItemDeltaEvent = serde_json::from_value(frame)
            .map_err(|err| format!("Invalid subagentItemDelta: {err}"))?;
        let d = raw.delta;
        let tool_kind = d.raw_tool_name.as_deref().map(classify_tool_kind);
        let title = d.title.or_else(|| {
            let name = d.raw_tool_name.as_deref()?;
            let kind = tool_kind.unwrap_or(ToolKind::Other);
            Some(extract_tool_title(name, kind, d.raw_input.as_ref()))
        });
        let input_preview = d
            .input_preview
            .or_else(|| d.raw_input.as_ref().and_then(format_json_payload));
        Ok(ProviderEvent::SubagentItemDelta {
            turn_id: raw.turn_id,
            delta: SubagentItemDelta {
                native_subagent_id: d.native_subagent_id,
                item_id: d.item_id,
                kind: d.kind,
                title,
                tool_name: d.raw_tool_name,
                tool_kind,
                status: d.status,
                text_delta: d.text_delta,
                input_preview,
                output_delta: d.output_delta,
                error: d.error,
                completed: d.completed,
            },
        })
    }

    /// Translates `turnFinished`, classifying raw failure fields via `pamu_adapter_support::failure`.
    fn translate_turn_finished(&mut self, frame: Value) -> Result<ProviderEvent, String> {
        let raw: RawTurnFinished =
            serde_json::from_value(frame).map_err(|err| format!("Invalid turnFinished: {err}"))?;
        self.tools.clear();
        let failure = if raw.status == TurnStatus::Failed {
            let summary = raw
                .raw_error_message
                .as_deref()
                .or(raw.error.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Claude could not complete this turn.");
            let mut hint = Map::new();
            if let Some(reset_at_ms) = raw.reset_at_ms {
                hint.insert("reset_at_ms".into(), Value::from(reset_at_ms));
            }
            if let Some(retry_after_ms) = raw.retry_after_ms {
                hint.insert("retryAfterMs".into(), Value::from(retry_after_ms));
            }
            let json_hint = (!hint.is_empty()).then_some(Value::Object(hint));
            Some(build_provider_failure_with_hint(
                raw.raw_error_code,
                None,
                summary,
                raw.raw_error_detail,
                json_hint.as_ref(),
            ))
        } else {
            None
        };
        Ok(ProviderEvent::TurnFinished {
            turn_id: raw.turn_id,
            status: raw.status,
            error: raw.error,
            failure,
        })
    }
}

/// Extracts exit code, interruption flag, and combined output from a Claude command tool result.
pub(crate) fn inspect_command_result(
    result_text: &str,
    tool_use_result: Option<&Value>,
    is_error: bool,
) -> CommandInspection {
    let record = tool_use_result.and_then(Value::as_object);
    let mut exit_code: Option<i32> = None;

    if let Some(map) = record {
        for key in ["exitCode", "exit_code", "returnCode", "return_code"] {
            if let Some(val) = map
                .get(key)
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
                && !(is_error && val == 0)
            {
                exit_code = Some(val);
                break;
            }
        }
    }
    if exit_code.is_none() && is_error {
        exit_code = parse_exit_code_from_error_text(result_text);
    }

    let interrupted = record
        .and_then(|map| map.get("interrupted"))
        .and_then(Value::as_bool)
        == Some(true);
    let mut output = result_text.to_string();
    if let Some(map) = record {
        let stdout = map.get("stdout").and_then(Value::as_str).unwrap_or("");
        let stderr = map.get("stderr").and_then(Value::as_str).unwrap_or("");
        if output.is_empty() {
            let parts: Vec<&str> = [stdout, stderr]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect();
            output = parts.join("\n");
        } else if !stderr.is_empty() && !output.contains(stderr) {
            output = format!("{output}\n{stderr}");
        }
    }
    if exit_code.is_none()
        && !is_error
        && !interrupted
        && record.is_some_and(|map| map.contains_key("stdout") || map.contains_key("stderr"))
    {
        exit_code = Some(0);
    }
    CommandInspection {
        output: (!output.is_empty()).then_some(output),
        exit_code,
        interrupted,
    }
}

/// Scans error text for an `exit code[: ]<integer>` marker when structured exit codes are absent.
fn parse_exit_code_from_error_text(text: &str) -> Option<i32> {
    let lower = text.to_ascii_lowercase();
    let needle = "exit code";
    let mut search_start = 0;
    while let Some(offset) = lower[search_start..].find(needle) {
        let pos = search_start + offset;
        let boundary_ok = pos == 0
            || !lower.as_bytes()[pos - 1].is_ascii_alphanumeric()
                && lower.as_bytes()[pos - 1] != b'_';
        if boundary_ok {
            let rest = &text[pos + needle.len()..];
            let trimmed = rest.trim_start_matches(|ch: char| ch == ':' || ch.is_ascii_whitespace());
            let digits_end = trimmed
                .char_indices()
                .take_while(|&(idx, ch)| (idx == 0 && ch == '-') || ch.is_ascii_digit())
                .map(|(idx, ch)| idx + ch.len_utf8())
                .last()
                .unwrap_or(0);
            if digits_end > 0
                && let Ok(code) = trimmed[..digits_end].parse::<i32>()
            {
                return Some(code);
            }
        }
        search_start = pos + needle.len();
    }
    None
}
