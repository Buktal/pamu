//! ACP per-turn state tracking, top-level `SessionUpdate` dispatch, token-usage accumulation,
//! plan translation, `_meta.subagent` extension projection, and JSON-RPC error classification.

use agent_client_protocol::v1::schema::{ContentBlock, Plan, PlanEntryStatus, SessionUpdate};
use serde_json::Value;

use pamu_adapter_support::{
    failure::build_provider_failure_with_hint,
    tools::format_json_payload,
    turn::{MAX_COMPACTION_SUMMARY_BYTES, append_bounded_utf8},
};
use pamu_provider_api::{ContextUsage, PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure};

use super::{
    state::Turn,
    tools::{handle_tool_call, handle_tool_call_update},
};

/// Translates one ACP `SessionUpdate` into zero or more ordered Pamu `ProviderEvent`s.
pub(crate) fn translate_update(turn: &mut Turn, update: SessionUpdate) -> Vec<ProviderEvent> {
    let mut out = Vec::new();
    match update {
        SessionUpdate::AgentThoughtChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content
                && !text.text.is_empty()
            {
                turn.ensure_started(&mut out);
                let item_id = match &turn.active_reasoning_id {
                    Some(existing) => existing.clone(),
                    None => {
                        let id = format!("thought-{}", turn.reasoning_seq);
                        turn.reasoning_seq += 1;
                        turn.active_reasoning_id = Some(id.clone());
                        id
                    }
                };
                out.push(ProviderEvent::ReasoningDelta {
                    turn_id: turn.driver.id(),
                    item_id,
                    text: text.text,
                });
            }
        }
        SessionUpdate::AgentMessageChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content
                && !text.text.is_empty()
            {
                turn.close_active_reasoning(&mut out);
                turn.ensure_started(&mut out);
                if turn.is_compaction {
                    append_bounded_utf8(
                        &mut turn.compaction_summary,
                        &text.text,
                        MAX_COMPACTION_SUMMARY_BYTES,
                    );
                } else {
                    out.push(ProviderEvent::TextDelta {
                        turn_id: turn.driver.id(),
                        text: text.text,
                    });
                }
            }
        }
        SessionUpdate::ToolCall(tc) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_tool_call(turn, tc, &mut out);
        }
        SessionUpdate::ToolCallUpdate(upd) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_tool_call_update(turn, upd, &mut out);
        }
        SessionUpdate::Plan(plan) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_plan(turn, plan, &mut out);
        }
        SessionUpdate::UsageUpdate(usage_update) => {
            if usage_update.used > 0 {
                out.push(ProviderEvent::ContextUsageUpdated {
                    turn_id: Some(turn.driver.id()),
                    usage: ContextUsage {
                        used_tokens: usage_update.used,
                        max_tokens: (usage_update.size > 0).then_some(usage_update.size),
                    },
                });
            }
            if let Some(cost) = usage_update.cost
                && cost.currency.eq_ignore_ascii_case("USD")
                && cost.amount.is_finite()
                && cost.amount > 0.0
            {
                turn.observed_cumulative_cost_usd = Some(cost.amount);
            }
        }
        SessionUpdate::TokenUsage(token_usage) => {
            turn.observed_token_usage.record(&token_usage);
        }
        _ => {}
    }
    out
}

/// Converts an ACP JSON-RPC error into a structured `ProviderFailure`.
pub(crate) fn classify_acp_provider_failure(
    error: &agent_client_protocol::Error,
) -> ProviderFailure {
    let numeric_code = i32::from(error.code);
    let mut code = Some(numeric_code.to_string());
    let mut http_status: Option<u16> = None;
    let mut detail: Option<String> = None;

    if let Some(data) = &error.data {
        if let Some(status) = data
            .get("httpStatusCode")
            .or_else(|| data.get("http_status_code"))
            .or_else(|| data.get("status"))
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
        {
            http_status = Some(status);
        }
        if let Some(inner_code) = data
            .get("code")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            code = Some(inner_code.to_string());
        }
        detail = format_json_payload(data);
    }

    let summary = if error.message.trim().is_empty() {
        error.to_string()
    } else {
        error.message.clone()
    };
    build_provider_failure_with_hint(code, http_status, summary, detail, error.data.as_ref())
}

/// Translates an ACP `plan` update into `ProviderEvent::PlanUpdated`.
fn handle_plan(turn: &Turn, plan: Plan, out: &mut Vec<ProviderEvent>) {
    let steps = plan
        .entries
        .into_iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            let content = entry.content.trim().to_string();
            if content.is_empty() {
                return None;
            }
            let status = match entry.status {
                PlanEntryStatus::Completed => PlanStepStatus::Completed,
                PlanEntryStatus::InProgress => PlanStepStatus::InProgress,
                _ => PlanStepStatus::Pending,
            };
            Some(PlanStep {
                id: (idx + 1).to_string(),
                content,
                status,
            })
        })
        .collect();
    out.push(ProviderEvent::PlanUpdated {
        turn_id: turn.driver.id(),
        explanation: None,
        steps,
    });
}
