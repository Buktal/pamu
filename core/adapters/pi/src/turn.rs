//! Per-turn Pi streaming state: delegates text, bounded reasoning, and tool lifecycle
//! deduplication to `TurnDriver`, while retaining Pi's `truncation.totalBytes` sliding-window
//! output offset tracker and deferred `agent_settled` failure capture.

use std::{collections::HashMap, num::NonZeroUsize};

use lru::LruCache;
use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::turn::{MAX_TRACKED_TOOL_CALLS, NativeOutcome, TurnDriver};
use pamu_provider_api::{
    ProviderEvent, ProviderFailure, SubagentStatus, ToolCallStatus, ToolKind, TurnUsageReport,
};

use crate::events::{
    build_pi_failure, extract_content_text, extract_incremental_output, parse_completed_tool,
    parse_pi_context_usage, parse_pi_message_usage, parse_pi_subagent_lifecycle,
    parse_started_tool,
};

/// Stateful tracker for one active Pi prompt or `/compact` turn.
pub(crate) struct Turn {
    pub driver: TurnDriver<Value>,
    pub prompt_id: String,
    pub pending_steers: HashMap<String, Uuid>,
    pub message_ordinal: u64,
    pub(crate) tool_output_bytes: LruCache<String, usize>,
    usage_accum: TurnUsageReport,
    error: Option<String>,
    failure: Option<ProviderFailure>,
}

impl Turn {
    /// Initializes clean per-turn streaming and tool deduplication state.
    pub(crate) fn new(turn_id: Uuid, prompt_id: String, is_compact: bool) -> Self {
        let driver = if is_compact {
            TurnDriver::new_compaction(turn_id)
        } else {
            TurnDriver::new(turn_id)
        };
        Self {
            driver,
            prompt_id,
            pending_steers: HashMap::new(),
            message_ordinal: 0,
            tool_output_bytes: LruCache::new(
                NonZeroUsize::new(MAX_TRACKED_TOOL_CALLS)
                    .expect("MAX_TRACKED_TOOL_CALLS must be non-zero"),
            ),
            usage_accum: TurnUsageReport::default(),
            error: None,
            failure: None,
        }
    }

    /// Accumulates one `message_end` usage breakdown onto this turn's totals.
    pub(crate) fn add_usage(&mut self, msg_usage: TurnUsageReport) {
        self.usage_accum.accumulate(msg_usage);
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

    /// Processes `tool_execution_start`, emitting `ToolCallStarted` and optional lightweight `SubagentLifecycle`.
    pub(crate) fn handle_tool_start(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let mut out = Vec::with_capacity(2);
        if let Some(started) = parse_started_tool(event)
            && let Some(ev) = self.driver.start_tool(started)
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
        if let Some(ev) = self.driver.start_tool(started) {
            out.push(ev);
        }
        let prev = self
            .tool_output_bytes
            .get_or_insert_mut(call_id.clone(), || 0);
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
            && let Some(ev) = self.driver.start_tool(started)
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
        self.tool_output_bytes.pop(call_id);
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

    /// Translates `message_update` streaming text and thinking deltas/completions into events.
    pub(crate) fn handle_message_update(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let delta = &event["assistantMessageEvent"];
        let delta_type = delta["type"].as_str().unwrap_or_default();
        let content_index = delta["contentIndex"].as_u64().unwrap_or(0);
        let mut out = Vec::with_capacity(2);
        match delta_type {
            "text_delta" => {
                if let Some(text) = delta["delta"].as_str()
                    && let Some(ev) = self
                        .driver
                        .push_text(&content_index.to_string(), text, true)
                {
                    out.push(ev);
                }
            }
            "thinking_delta" => {
                if let Some(text) = delta["delta"].as_str() {
                    let key = self.reasoning_key(content_index);
                    if let Some(ev) = self.driver.push_reasoning(&key, text, true) {
                        out.push(ev);
                    }
                }
            }
            "thinking_end" => {
                let key = self.reasoning_key(content_index);
                if let Some(full) = delta["thinking"]
                    .as_str()
                    .or_else(|| delta["content"].as_str())
                    .filter(|s| !s.is_empty())
                    && let Some(ev) = self.driver.push_reasoning(&key, full, false)
                {
                    out.push(ev);
                }
                if let Some(ev) = self.driver.complete_reasoning(&key) {
                    out.push(ev);
                }
            }
            _ => {}
        }
        out
    }

    /// Reconciles assistant text, reasoning blocks, usage, and `stopReason == "error"` on `message_end`.
    pub(crate) fn handle_message_end(&mut self, message: &Value) -> Vec<ProviderEvent> {
        if message["stopReason"] == "error" {
            let summary = message["errorMessage"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Pi model request failed")
                .to_string();
            self.record_failure(summary);
        }
        let Some(blocks) = message["content"].as_array() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (index, block) in blocks.iter().enumerate() {
            match block["type"].as_str() {
                Some("thinking") => {
                    let key = self.reasoning_key(index as u64);
                    let text = block["thinking"]
                        .as_str()
                        .or_else(|| block["text"].as_str())
                        .unwrap_or("");
                    if !text.is_empty()
                        && let Some(ev) = self.driver.push_reasoning(&key, text, false)
                    {
                        out.push(ev);
                    }
                    if let Some(ev) = self.driver.complete_reasoning(&key) {
                        out.push(ev);
                    }
                }
                Some("text") => {
                    let text = block["text"].as_str().unwrap_or("");
                    if let Some(ev) = self.driver.push_text(&index.to_string(), text, false) {
                        out.push(ev);
                    }
                }
                _ => {}
            }
        }
        if let Some(usage_report) = parse_pi_message_usage(message) {
            self.add_usage(usage_report);
        }
        if let Some(usage) = parse_pi_context_usage(&message["usage"])
            && let Some(ev) = self.driver.record_context_usage(usage)
        {
            out.push(ev);
        }
        out
    }

    /// Finishes this turn with ordered compaction settlement, usage report, and `TurnFinished`.
    pub(crate) fn finish_events(
        mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
        fallback_model: Option<&str>,
    ) -> Vec<ProviderEvent> {
        let usage = self.take_usage_report(fallback_model);
        self.driver.finish_events(outcome, failure, usage)
    }
}
