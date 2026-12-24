//! ACP per-turn state tracking, top-level `SessionUpdate` dispatch, token-usage accumulation,
//! plan translation, `_meta.subagent` extension projection, and JSON-RPC error classification.

use agent_client_protocol::v1::schema::{ContentBlock, Plan, PlanEntryStatus, SessionUpdate};
use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure_with_hint,
    tools::{compact_title, format_json_payload},
    turn::{MAX_COMPACTION_SUMMARY_BYTES, TurnDriver, append_bounded_utf8},
};
use pamu_provider_api::{
    ContextUsage, PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure,
    SubagentLifecycleUpdate, SubagentStatus, ToolCallStatus, TurnUsageReport,
};

use super::tools::{handle_tool_call, handle_tool_call_update};

/// Accumulated non-overlapping token counts observed across `SessionUpdate::TokenUsage` events in one turn.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct AccumulatedTokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
    pub model_id: Option<String>,
}

impl AccumulatedTokenUsage {
    /// Accumulates one ACP `TokenUsage` update into this turn's non-overlapping token totals.
    pub(crate) fn record(&mut self, update: &agent_client_protocol::v1::schema::TokenUsage) {
        let (input, output, cache_read, cache_write, reasoning) =
            split_non_overlapping_usage(&update.usage);
        self.input_tokens = self.input_tokens.saturating_add(input);
        self.output_tokens = self.output_tokens.saturating_add(output);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(cache_read);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(cache_write);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(reasoning);
        if let Some(model) = update
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            self.model_id = Some(model.to_string());
        }
    }

    /// Converts accumulated token counts and optional cost delta into a `TurnUsageReport`.
    pub(crate) fn into_report(
        self,
        fallback_model_id: Option<String>,
        turn_cost_delta_usd: Option<f64>,
    ) -> Option<TurnUsageReport> {
        let clean_cost = turn_cost_delta_usd.filter(|c| c.is_finite() && *c > 0.0);
        let report = TurnUsageReport {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            reasoning_tokens: self.reasoning_tokens,
            model_id: self.model_id.or(fallback_model_id),
            provider_reported_cost_usd: clean_cost,
            duration_ms: None,
        };
        (!report.is_empty()).then_some(report)
    }
}

/// Active turn state carried by the ACP session loop for structured event ordering,
/// combining `TurnDriver` lifecycle/tool tracking with ACP's unkeyed sequential thought blocks.
pub(crate) struct Turn {
    pub driver: TurnDriver<()>,
    pub active_reasoning_id: Option<String>,
    pub reasoning_seq: usize,
    pub is_compaction: bool,
    pub compaction_summary: String,
    pub observed_cumulative_cost_usd: Option<f64>,
    pub observed_token_usage: AccumulatedTokenUsage,
}

impl Turn {
    /// Creates fresh per-turn tracking state for a newly submitted prompt.
    pub(crate) fn new(id: Uuid) -> Self {
        Self {
            driver: TurnDriver::new(id),
            active_reasoning_id: None,
            reasoning_seq: 0,
            is_compaction: false,
            compaction_summary: String::new(),
            observed_cumulative_cost_usd: None,
            observed_token_usage: AccumulatedTokenUsage::default(),
        }
    }

    /// Creates fresh per-turn tracking state for a native `/compact` compaction turn.
    pub(crate) fn new_compaction(id: Uuid) -> Self {
        Self {
            driver: TurnDriver::new(id),
            active_reasoning_id: None,
            reasoning_seq: 0,
            is_compaction: true,
            compaction_summary: String::new(),
            observed_cumulative_cost_usd: None,
            observed_token_usage: AccumulatedTokenUsage::default(),
        }
    }

    /// Emits `TurnStarted` once on the first meaningful event from the agent.
    pub(crate) fn ensure_started(&mut self, out: &mut Vec<ProviderEvent>) {
        if let Some(event) = self.driver.mark_started() {
            out.push(event);
        }
    }

    /// Closes any currently open reasoning block when transitioning to another event type or turn end.
    pub(crate) fn close_active_reasoning(&mut self, out: &mut Vec<ProviderEvent>) {
        if let Some(item_id) = self.active_reasoning_id.take() {
            out.push(ProviderEvent::ReasoningCompleted {
                turn_id: self.driver.id(),
                item_id,
            });
        }
    }
}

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

/// Splits an ACP `Usage` payload into non-overlapping `(input, output, cache_read, cache_write, reasoning)`.
/// Per the ACP schema contract, `cachedReadTokens` and `cachedWriteTokens` are subsets of `inputTokens`,
/// and `thoughtTokens` is a subset of `outputTokens`.
fn split_non_overlapping_usage(
    u: &agent_client_protocol::v1::schema::Usage,
) -> (u64, u64, u64, u64, u64) {
    let cache_read = u.cached_read_tokens.unwrap_or(0);
    let cache_write = u.cached_write_tokens.unwrap_or(0);
    let thought = u.thought_tokens.unwrap_or(0);
    let raw_input = u.input_tokens.unwrap_or(0);
    let raw_output = u.output_tokens.unwrap_or(0);
    let input = raw_input
        .saturating_sub(cache_read)
        .saturating_sub(cache_write);
    let output = raw_output.saturating_sub(thought);
    (input, output, cache_read, cache_write, thought)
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

/// Projects standard ACP `_meta.subagent` extension payloads onto `ProviderEvent::SubagentLifecycle`.
pub(super) fn emit_acp_subagent_extension_update(
    turn_id: Uuid,
    call_id: &str,
    meta: Option<&serde_json::Map<String, Value>>,
    fallback_title: Option<&str>,
    terminal_status: Option<ToolCallStatus>,
    out: &mut Vec<ProviderEvent>,
) {
    let Some(sub) = meta
        .and_then(|map| map.get("subagent"))
        .and_then(Value::as_object)
    else {
        return;
    };
    let native_subagent_id = sub
        .get("id")
        .or_else(|| sub.get("nativeSubagentId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(call_id)
        .to_string();
    let status = sub
        .get("status")
        .and_then(Value::as_str)
        .and_then(SubagentStatus::parse)
        .unwrap_or(match terminal_status {
            Some(ToolCallStatus::Completed) => SubagentStatus::Completed,
            Some(ToolCallStatus::Failed) => SubagentStatus::Failed,
            _ => SubagentStatus::Running,
        });
    let name = sub
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Subagent")
        .to_string();
    let read_opt = |key: &str| {
        sub.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    out.push(ProviderEvent::SubagentLifecycle {
        turn_id,
        update: SubagentLifecycleUpdate {
            native_subagent_id,
            parent_tool_call_id: Some(call_id.to_string()),
            name,
            role: read_opt("role"),
            task_title: read_opt("taskTitle")
                .or_else(|| read_opt("title"))
                .or_else(|| fallback_title.map(compact_title).filter(|t| !t.is_empty())),
            prompt_preview: read_opt("promptPreview").or_else(|| read_opt("prompt")),
            status,
            can_cancel: false,
            has_detailed_stream: false,
            current_step_summary: read_opt("currentStepSummary").or_else(|| read_opt("summary")),
            error: read_opt("error"),
        },
    });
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
