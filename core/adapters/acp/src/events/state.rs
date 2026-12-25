//! Shared ACP per-turn tracking state, token-usage accumulation, and `_meta.subagent` extension projection.

use agent_client_protocol::v1::schema;
use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::{tools::compact_title, turn::TurnDriver};
use pamu_provider_api::{
    ProviderEvent, SubagentLifecycleUpdate, SubagentStatus, ToolCallStatus, TurnUsageReport,
};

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
    pub(crate) fn record(&mut self, update: &schema::TokenUsage) {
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

/// Splits an ACP `Usage` payload into non-overlapping `(input, output, cache_read, cache_write, reasoning)`.
/// Per the ACP schema contract, `cachedReadTokens` and `cachedWriteTokens` are subsets of `inputTokens`,
/// and `thoughtTokens` is a subset of `outputTokens`.
fn split_non_overlapping_usage(u: &schema::Usage) -> (u64, u64, u64, u64, u64) {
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
