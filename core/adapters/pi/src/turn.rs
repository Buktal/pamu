//! Per-turn Pi streaming state: delegates text, bounded reasoning, and tool lifecycle
//! deduplication to `TurnDriver`, while retaining Pi's `truncation.totalBytes` sliding-window
//! output offset tracker and deferred `agent_settled` failure capture.

use std::collections::HashMap;

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::turn::{NativeOutcome, ToolCallStart, TurnDriver};
use pamu_provider_api::{
    ProviderEvent, ProviderFailure, SubagentStatus, ToolCallStatus, ToolKind, TurnUsageReport,
};

use crate::events::{
    build_pi_failure, extract_content_text, extract_incremental_output, parse_completed_tool,
    parse_pi_subagent_lifecycle, parse_started_tool,
};

/// Stateful tracker for one active Pi prompt or `/compact` turn.
pub(crate) struct Turn {
    pub driver: TurnDriver<Value>,
    pub prompt_id: String,
    pub is_compact: bool,
    pub message_ordinal: u64,
    tool_output_bytes: HashMap<String, usize>,
    usage_accum: TurnUsageReport,
    error: Option<String>,
    failure: Option<ProviderFailure>,
}

impl Turn {
    /// Initializes clean per-turn streaming and tool deduplication state.
    pub(crate) fn new(turn_id: Uuid, prompt_id: String, is_compact: bool) -> Self {
        Self {
            driver: TurnDriver::new(turn_id),
            prompt_id,
            is_compact,
            message_ordinal: 0,
            tool_output_bytes: HashMap::new(),
            usage_accum: TurnUsageReport::default(),
            error: None,
            failure: None,
        }
    }

    /// Accumulates one `message_end` usage breakdown onto this turn's totals.
    pub(crate) fn add_usage(&mut self, msg_usage: TurnUsageReport) {
        self.usage_accum.input_tokens = self
            .usage_accum
            .input_tokens
            .saturating_add(msg_usage.input_tokens);
        self.usage_accum.output_tokens = self
            .usage_accum
            .output_tokens
            .saturating_add(msg_usage.output_tokens);
        self.usage_accum.cache_read_tokens = self
            .usage_accum
            .cache_read_tokens
            .saturating_add(msg_usage.cache_read_tokens);
        self.usage_accum.cache_write_tokens = self
            .usage_accum
            .cache_write_tokens
            .saturating_add(msg_usage.cache_write_tokens);
        self.usage_accum.reasoning_tokens = self
            .usage_accum
            .reasoning_tokens
            .saturating_add(msg_usage.reasoning_tokens);
        if let Some(model) = msg_usage.model_id {
            self.usage_accum.model_id = Some(model);
        }
        if let Some(cost) = msg_usage.provider_reported_cost_usd {
            let prev = self.usage_accum.provider_reported_cost_usd.unwrap_or(0.0);
            self.usage_accum.provider_reported_cost_usd = Some(prev + cost);
        }
    }

    /// Consumes accumulated usage if non-empty, falling back to `fallback_model` when unset.
    pub(crate) fn take_usage_report(
        &mut self,
        fallback_model: Option<&str>,
    ) -> Option<TurnUsageReport> {
        let mut report = std::mem::take(&mut self.usage_accum);
        if report.model_id.is_none() {
            report.model_id = fallback_model.map(str::to_string);
        }
        (!report.is_empty()).then_some(report)
    }

    /// Formats a stable reasoning item key scoped to the current assistant message and content index.
    pub(crate) fn reasoning_key(&self, content_index: u64) -> String {
        format!("m{}:c{content_index}", self.message_ordinal)
    }

    /// Resets per-message text accumulation and advances the message ordinal for reasoning keys.
    pub(crate) fn on_assistant_message_start(&mut self) {
        self.driver.clear_text();
        self.message_ordinal += 1;
    }

    /// Records a classified turn-level failure retained until `agent_settled`.
    pub(crate) fn record_failure(&mut self, summary: String) {
        self.failure = Some(build_pi_failure(None, summary.clone(), None));
        self.error = Some(summary);
    }

    /// Consumes the recorded error and structured failure for terminal turn settlement.
    pub(crate) fn take_outcome(&mut self) -> (NativeOutcome, Option<ProviderFailure>) {
        let outcome = self
            .error
            .take()
            .map(NativeOutcome::Failed)
            .unwrap_or(NativeOutcome::Completed);
        (outcome, self.failure.take())
    }

    /// Appends or reconciles reasoning text for an item without duplicating deltas on `message_end`.
    pub(crate) fn push_reasoning(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
    ) -> Option<ProviderEvent> {
        self.driver.push_reasoning(key, text, delta)
    }

    /// Produces `ReasoningCompleted` once for a reasoning block that emitted content.
    pub(crate) fn complete_reasoning(&mut self, key: &str) -> Option<ProviderEvent> {
        self.driver.complete_reasoning(key)
    }

    /// Registers a started tool call once per ID and returns `ToolCallStarted` on first sight.
    pub(crate) fn start_tool(&mut self, started: ToolCallStart) -> Option<ProviderEvent> {
        self.driver.start_tool(started)
    }

    /// Processes `tool_execution_start`, emitting `ToolCallStarted` and optional lightweight `SubagentLifecycle`.
    pub(crate) fn handle_tool_start(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let mut out = Vec::with_capacity(2);
        if let Some(started) = parse_started_tool(event)
            && let Some(ev) = self.start_tool(started)
        {
            out.push(ev);
        }
        if let Some(ev) = parse_pi_subagent_lifecycle(
            self.driver.id(),
            event,
            SubagentStatus::Running,
            None,
            None,
        ) {
            out.push(ev);
        }
        out
    }

    /// Processes `tool_execution_update`, returning optional synthesized start, incremental output, and subagent step.
    pub(crate) fn handle_tool_update(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let Some(started) = parse_started_tool(event) else {
            return Vec::new();
        };
        let call_id = started.call_id.clone();
        let mut out = Vec::with_capacity(3);
        if let Some(ev) = self.start_tool(started) {
            out.push(ev);
        }
        let prev = self.tool_output_bytes.entry(call_id.clone()).or_insert(0);
        let chunk = extract_incremental_output(&event["partialResult"], prev);
        if let Some(ref chunk) = chunk
            && let Some(ev) = self.driver.push_tool_output_delta(&call_id, chunk)
        {
            out.push(ev);
        }
        let step_preview = chunk.or_else(|| {
            let full = extract_content_text(&event["partialResult"]["content"]);
            (!full.trim().is_empty()).then_some(full)
        });
        if let Some(ev) = parse_pi_subagent_lifecycle(
            self.driver.id(),
            event,
            SubagentStatus::Running,
            step_preview,
            None,
        ) {
            out.push(ev);
        }
        out
    }

    /// Processes `tool_execution_end`, returning optional synthesized start, `ToolCallCompleted`, and settled subagent status.
    pub(crate) fn handle_tool_end(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let mut out = Vec::with_capacity(3);
        if let Some(started) = parse_started_tool(event)
            && let Some(ev) = self.start_tool(started)
        {
            out.push(ev);
        }
        let Some(call_id) = event["toolCallId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return out;
        };
        let kind = self
            .driver
            .tracked_tool(call_id)
            .map(|tracked| tracked.kind)
            .unwrap_or(ToolKind::Other);
        let Some(completed) = parse_completed_tool(event, kind, self.driver.is_stopping()) else {
            return out;
        };
        let sub_status = match completed.status {
            ToolCallStatus::Completed => SubagentStatus::Completed,
            ToolCallStatus::Interrupted => SubagentStatus::Interrupted,
            _ => SubagentStatus::Failed,
        };
        let sub_summary = completed
            .result
            .clone()
            .or_else(|| completed.output.clone());
        let sub_error = completed.error.clone();
        if let Some(ev) = self.driver.complete_tool(completed) {
            out.push(ev);
        }
        if let Some(ev) =
            parse_pi_subagent_lifecycle(self.driver.id(), event, sub_status, sub_summary, sub_error)
        {
            out.push(ev);
        }
        out
    }

    /// Finishes this turn according to the shared terminal-state rule with optional failure metadata.
    pub(crate) fn finish(
        self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> ProviderEvent {
        self.driver.finish_with_failure(outcome, failure)
    }
}
