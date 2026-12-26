//! Pi RPC event translation and prompt payload helpers: maps `tool_execution_*` events,
//! cumulative tool output deltas, reasoning text extraction, inline image attachments, and
//! structured `ProviderFailure` classification onto Pamu contracts.

use serde_json::{Value, json};

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments_async,
    failure::build_provider_failure,
    skills::format_invoked_skill_pointers,
    tools::{compact_title, extract_command_from_input, extract_tool_title, format_json_payload},
    turn::{ToolCallCompletion, ToolCallStart},
};
use pamu_provider_api::{
    ContextUsage, ProviderEvent, ProviderFailure, SubagentLifecycleUpdate, SubagentStatus,
    ToolCallStatus, ToolKind, TurnInput, classify_tool_kind,
};

use crate::{PI_MAX_INLINE_IMAGE_BYTES, PI_MAX_INLINE_TOTAL_BYTES};

/// Builds a Pi `prompt` RPC frame with optional handoff context, native skill invocation, and images.
pub(crate) async fn build_prompt_payload(prompt_id: &str, input: &TurnInput) -> Value {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        true,
        PI_MAX_INLINE_IMAGE_BYTES,
        PI_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
    let message = format_pi_prompt_text(
        input.handoff_context.as_deref(),
        &prepared.prompt_text,
        &input.skills,
    );
    let images: Vec<Value> = prepared
        .inline_images
        .into_iter()
        .map(|image| {
            json!({
                "type": "image",
                "data": image.base64,
                "mimeType": image.mime_type,
            })
        })
        .collect();

    if images.is_empty() {
        json!({
            "type": "prompt",
            "id": prompt_id,
            "message": message,
        })
    } else {
        json!({
            "type": "prompt",
            "id": prompt_id,
            "message": message,
            "images": images,
        })
    }
}

/// Formats Pi prompt text using `/skill:<name>` for a standalone leading skill turn without
/// handoff context, or appending verified `SKILL.md` pointers otherwise.
fn format_pi_prompt_text(
    handoff_context: Option<&str>,
    prompt_text: &str,
    skills: &[pamu_provider_api::SkillReference],
) -> String {
    let handoff = handoff_context
        .map(str::trim)
        .filter(|text| !text.is_empty());
    if handoff.is_none()
        && skills.len() == 1
        && let Some(skill) = skills.first()
    {
        let leading_trimmed = prompt_text.trim_start();
        let needle = format!("${}", skill.name);
        if let Some(after) = leading_trimmed.strip_prefix(&needle)
            && (after.is_empty() || after.starts_with(char::is_whitespace))
        {
            return format!("/skill:{}{after}", skill.name);
        }
    }

    let mut sections = Vec::with_capacity(2 + skills.len());
    if let Some(ctx) = handoff {
        sections.push(ctx.to_string());
    }
    if !prompt_text.is_empty() {
        sections.push(prompt_text.to_string());
    }
    let skill_notes = format_invoked_skill_pointers(skills);
    if !skill_notes.is_empty() {
        sections.push(skill_notes.join("\n"));
    }
    sections.join("\n\n")
}

/// Parses a Pi `tool_execution_start` (or fallback `update`/`end`) event into a `ToolCallStart`.
pub(crate) fn parse_started_tool(event: &Value) -> Option<ToolCallStart> {
    let call_id = event["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let tool_name = event["toolName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tool")
        .to_string();
    let kind = classify_tool_kind(&tool_name);
    let args = &event["args"];
    let command = if kind == ToolKind::Command {
        extract_command_from_input(args)
    } else {
        None
    };
    let title = extract_tool_title(&tool_name, kind, Some(args));
    let input = format_json_payload(args);
    Some(ToolCallStart {
        call_id,
        kind,
        tool_name,
        title,
        command,
        input,
    })
}

/// Extracts only the newly appended UTF-8 suffix from Pi's cumulative `partialResult` payload.
pub(crate) fn extract_incremental_output(
    partial_result: &Value,
    previous_bytes: &mut usize,
) -> Option<String> {
    let text = extract_content_text(&partial_result["content"]);
    if text.is_empty() {
        return None;
    }
    let tail = text.as_bytes();
    let total_bytes = partial_result["details"]["truncation"]["totalBytes"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(tail.len());
    let prev = *previous_bytes;
    *previous_bytes = total_bytes;
    if total_bytes <= prev {
        return None;
    }
    let delta_bytes = total_bytes - prev;
    let start = text.ceil_char_boundary(tail.len().saturating_sub(delta_bytes));
    let chunk = &text[start..];
    (!chunk.is_empty()).then(|| chunk.to_string())
}

/// Parses a Pi `tool_execution_end` event into a Pamu `ToolCallCompletion` payload.
pub(crate) fn parse_completed_tool(
    event: &Value,
    kind: ToolKind,
    stopping: bool,
) -> Option<ToolCallCompletion> {
    let call_id = event["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let is_error = event["isError"].as_bool() == Some(true);
    let result_value = &event["result"];
    let exit_code = extract_exit_code(result_value);
    let text = extract_content_text(&result_value["content"]);
    let structured_text = if text.is_empty() {
        format_json_payload(&result_value["structuredContent"])
            .or_else(|| format_json_payload(result_value))
    } else {
        Some(text.clone())
    };

    let status = if is_error {
        if stopping {
            ToolCallStatus::Interrupted
        } else {
            ToolCallStatus::Failed
        }
    } else if kind == ToolKind::Command && exit_code.is_some_and(|code| code != 0) {
        ToolCallStatus::Failed
    } else {
        ToolCallStatus::Completed
    };

    let (output, result) = if kind == ToolKind::Command {
        ((!text.is_empty()).then_some(text.clone()), None)
    } else if status == ToolCallStatus::Failed {
        (None, None)
    } else {
        (None, structured_text.clone())
    };

    let error = if status == ToolCallStatus::Failed {
        if !text.trim().is_empty() {
            Some(text.trim().to_string())
        } else if let Some(code) = exit_code {
            Some(format!("Command exited with code {code}"))
        } else {
            Some("Tool execution failed".into())
        }
    } else {
        None
    };

    Some(ToolCallCompletion {
        call_id,
        status,
        output,
        result,
        exit_code,
        error,
    })
}

/// Extracts normalized per-message token usage, model ID, and optional positive USD cost from Pi `message_end`.
/// Pi's `input`, `output`, `cacheRead`, `cacheWrite`, and `reasoning` fields are disjoint.
pub(crate) fn parse_pi_message_usage(
    message: &Value,
) -> Option<pamu_provider_api::TurnUsageReport> {
    let usage = message.get("usage").filter(|v| v.is_object())?;
    let input_tokens = usage["input"]
        .as_u64()
        .or_else(|| usage["inputTokens"].as_u64())
        .unwrap_or(0);
    let output_tokens = usage["output"]
        .as_u64()
        .or_else(|| usage["outputTokens"].as_u64())
        .unwrap_or(0);
    let cache_read_tokens = usage["cacheRead"]
        .as_u64()
        .or_else(|| usage["cacheReadTokens"].as_u64())
        .unwrap_or(0);
    let cache_write_tokens = usage["cacheWrite"]
        .as_u64()
        .or_else(|| usage["cacheWriteTokens"].as_u64())
        .unwrap_or(0);
    let reasoning_tokens = usage["reasoning"]
        .as_u64()
        .or_else(|| usage["thinking"].as_u64())
        .or_else(|| usage["reasoningTokens"].as_u64())
        .unwrap_or(0);
    let provider_reported_cost_usd = usage["cost"]["total"]
        .as_f64()
        .or_else(|| usage["cost"].as_f64())
        .filter(|cost| cost.is_finite() && *cost > 0.0);
    let model_id = message["model"]
        .as_str()
        .or_else(|| message["model"]["id"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let report = pamu_provider_api::TurnUsageReport {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        model_id,
        provider_reported_cost_usd,
        duration_ms: None,
    };
    (!report.is_empty()).then_some(report)
}

/// Builds a classified `ProviderFailure` from Pi RPC or assistant error text.
pub(crate) fn build_pi_failure(
    code: Option<String>,
    summary: impl Into<String>,
    detail: Option<String>,
) -> ProviderFailure {
    build_provider_failure(code, None, summary, detail)
}

/// Extracts concatenated plain text from a Pi `content` block array or string.
pub(crate) fn extract_content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(blocks) = content.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for block in blocks {
        if block["type"].as_str() == Some("text")
            && let Some(text) = block["text"].as_str()
        {
            out.push_str(text);
        }
    }
    out
}

/// Returns whether a Pi tool invocation represents a lightweight native `subagent` card.
pub(crate) fn is_pi_subagent_tool(tool_name: &str) -> bool {
    matches!(
        tool_name.trim().to_ascii_lowercase().as_str(),
        "subagent" | "agent" | "delegate"
    )
}

/// Builds a lightweight read-only `SubagentLifecycle` event (`has_detailed_stream = false`,
/// `can_cancel = false`) for Pi's `subagent` tool start, progress update, or completion.
pub(crate) fn parse_pi_subagent_lifecycle(
    turn_id: uuid::Uuid,
    event: &Value,
    status: SubagentStatus,
    current_step_override: Option<String>,
    error: Option<String>,
) -> Option<ProviderEvent> {
    let call_id = event["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let tool_name = event["toolName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default();
    if !is_pi_subagent_tool(tool_name) {
        return None;
    }
    let args = &event["args"];
    let role = args["agent"]
        .as_str()
        .or_else(|| args["role"].as_str())
        .or_else(|| args["subagent_type"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let name = args["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| role.clone())
        .unwrap_or_else(|| "Subagent".into());
    let prompt_preview = args["task"]
        .as_str()
        .or_else(|| args["prompt"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(512).collect::<String>());
    let task_title = args["title"]
        .as_str()
        .or_else(|| args["description"].as_str())
        .or(prompt_preview.as_deref())
        .map(compact_title)
        .filter(|s| !s.is_empty());
    let current_step_summary = current_step_override
        .map(|s| compact_title(&s))
        .filter(|s| !s.is_empty());

    Some(ProviderEvent::SubagentLifecycle {
        turn_id,
        update: SubagentLifecycleUpdate {
            native_subagent_id: call_id.to_string(),
            parent_tool_call_id: Some(call_id.to_string()),
            name,
            role,
            task_title,
            prompt_preview,
            status,
            can_cancel: false,
            has_detailed_stream: false,
            current_step_summary,
            error,
        },
    })
}

/// Extracts an optional process exit code from Pi's tool result `details` or `structuredContent`.
fn extract_exit_code(result: &Value) -> Option<i32> {
    result["structuredContent"]["exit_code"]
        .as_i64()
        .or_else(|| result["details"]["exitCode"].as_i64())
        .or_else(|| result["details"]["exit_code"].as_i64())
        .and_then(|v| i32::try_from(v).ok())
}

/// Extracts positive context window token usage from Pi `compaction_end.result` or `message_end.usage`.
pub(crate) fn parse_pi_context_usage(value: &Value) -> Option<ContextUsage> {
    if !value.is_object() {
        return None;
    }
    let pos = |key: &str| value.get(key).and_then(Value::as_u64).filter(|&n| n > 0);
    let used_tokens = pos("tokensAfter")
        .or_else(|| pos("postTokens"))
        .or_else(|| pos("usedTokens"))
        .or_else(|| pos("totalTokens"))
        .or_else(|| {
            let input = pos("input").or_else(|| pos("inputTokens")).unwrap_or(0);
            let cache_read = pos("cacheRead").unwrap_or(0);
            let cache_write = pos("cacheWrite").unwrap_or(0);
            let output = pos("output").or_else(|| pos("outputTokens")).unwrap_or(0);
            let sum = input
                .saturating_add(cache_read)
                .saturating_add(cache_write)
                .saturating_add(output);
            (sum > 0).then_some(sum)
        })?;
    let max_tokens = pos("contextWindow").or_else(|| pos("maxTokens"));
    Some(ContextUsage {
        used_tokens,
        max_tokens,
    })
}
