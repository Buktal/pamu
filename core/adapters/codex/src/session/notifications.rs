//! Codex app-server notification routing: turn lifecycle settlement, streaming text/reasoning/tool
//! deltas, subagent collab item forwarding, and external server-request resolution.

use serde_json::Value;

use pamu_adapter_support::{
    failure::build_provider_failure,
    turn::{NativeOutcome, ToolCallStart},
};
use pamu_provider_api::{ProviderEvent, ToolKind};

use crate::{events, subagents};

use super::runner::{ReasoningChannel, Session};

impl Session {
    /// Handles Codex thread notifications (turn lifecycle, streaming text/reasoning, tools, plans, errors).
    pub(super) async fn notification(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<(), String> {
        match method {
            "turn/started" => self.started(&params["turn"]).await,
            "turn/completed" if self.matches_turn(params["turn"]["id"].as_str()) => {
                self.handle_turn_completed(&params["turn"]).await
            }
            "thread/tokenUsage/updated" => self.handle_token_usage_updated(params).await,
            "account/rateLimits/updated" => {
                let windows = events::parse_codex_rate_limits(params);
                if !windows.is_empty() {
                    self.emit(ProviderEvent::QuotaWindowsUpdated { windows })
                        .await?;
                }
                Ok(())
            }
            "thread/compacted" => self.complete_compaction_item(params).await,
            "turn/plan/updated" if self.matches_turn(params["turnId"].as_str()) => {
                if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id())
                    && let Some(event) = events::parse_plan_update(turn_id, params)
                {
                    self.emit(event).await?;
                }
                Ok(())
            }
            "item/started" if self.matches_turn(params["turnId"].as_str()) => {
                self.start_item(&params["item"]).await
            }
            "item/reasoning/summaryTextDelta"
            | "item/reasoning/textDelta"
            | "item/commandExecution/outputDelta"
            | "item/fileChange/outputDelta"
            | "item/agentMessage/delta"
                if self.matches_turn(params["turnId"].as_str()) =>
            {
                if let (Some(item), Some(text)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.handle_item_delta(method, item, text).await?;
                }
                Ok(())
            }
            "item/completed" if self.matches_turn(params["turnId"].as_str()) => {
                self.complete_item(&params["item"]).await
            }
            "error" => {
                // Retain the latest structured turn error so `turn/completed` inherits code/HTTP info.
                let matches = params["turnId"]
                    .as_str()
                    .is_none_or(|id| self.matches_turn(Some(id)));
                if matches && let Some(turn) = self.turn.as_mut() {
                    turn.last_failure = Some(events::parse_codex_failure(
                        &params["error"],
                        "Codex execution failed",
                    ));
                }
                Ok(())
            }
            "serverRequest/resolved" => self.handle_server_request_resolved(params).await,
            _ => Ok(()),
        }
    }

    /// Routes a streaming Codex item delta notification to reasoning, tool output, or message sinks.
    async fn handle_item_delta(
        &mut self,
        method: &str,
        item: &str,
        text: &str,
    ) -> Result<(), String> {
        match method {
            "item/reasoning/summaryTextDelta" => {
                self.push_reasoning(item, text, true, Some(ReasoningChannel::Summary))
                    .await
            }
            "item/reasoning/textDelta" => {
                self.push_reasoning(item, text, true, Some(ReasoningChannel::Content))
                    .await
            }
            "item/commandExecution/outputDelta" => {
                self.push_tool_output(item, text, ToolKind::Command, "commandExecution")
                    .await
            }
            "item/fileChange/outputDelta" => {
                self.push_tool_output(item, text, ToolKind::FileChange, "fileChange")
                    .await
            }
            _ => self.push(item, text, true).await,
        }
    }

    /// Closes an active host interaction when Codex resolves a server request externally.
    async fn handle_server_request_resolved(&mut self, params: &Value) -> Result<(), String> {
        let resolved = self.turn.as_mut().and_then(|turn| {
            let id = turn
                .driver
                .find_request_where(|request| request.native_id == params["requestId"])?;
            turn.driver.take_request(id).map(|_| (turn.driver.id(), id))
        });
        if let Some((turn_id, request_id)) = resolved {
            if let Some(ev) = self.subagents.end_child_interaction(turn_id, request_id) {
                self.emit(ev).await?;
            }
            self.emit(ProviderEvent::InteractionClosed { request_id })
                .await?;
        }
        Ok(())
    }

    /// Reconciles final turn items and settles the active Codex turn on `turn/completed`.
    async fn handle_turn_completed(&mut self, turn: &Value) -> Result<(), String> {
        if let Some(items) = turn["items"].as_array() {
            for item in items {
                self.complete_item(item).await?;
            }
        }
        match turn["status"].as_str() {
            Some("completed") => {
                if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.is_compaction && !t.compaction_settled)
                {
                    self.complete_compaction_item(&Value::Null).await?;
                }
                self.finish(NativeOutcome::Completed, None).await
            }
            Some("interrupted") => self.finish(NativeOutcome::Interrupted, None).await,
            _ => {
                let fallback_failure = self.turn.as_mut().and_then(|t| t.last_failure.take());
                let failure = if !turn["error"].is_null() {
                    events::parse_codex_failure(
                        &turn["error"],
                        "Codex failed to complete this turn",
                    )
                } else if let Some(captured) = fallback_failure {
                    captured
                } else {
                    build_provider_failure(None, None, "Codex failed to complete this turn", None)
                };
                let summary = failure.summary.clone();
                if let Some((turn_id, should_fail)) = self
                    .turn
                    .as_mut()
                    .map(|t| (t.driver.id(), t.is_compaction && !t.compaction_settled))
                    && should_fail
                {
                    if let Some(active) = self.turn.as_mut() {
                        active.compaction_settled = true;
                    }
                    self.emit(ProviderEvent::CompactionFailed {
                        turn_id,
                        message: summary.clone(),
                    })
                    .await?;
                }
                self.finish(NativeOutcome::Failed(summary), Some(failure))
                    .await
            }
        }
    }

    /// Records the native turn identifier once Codex confirms turn start and forwards queued interrupts.
    pub(super) async fn started(&mut self, value: &Value) -> Result<(), String> {
        let Some(native) = value["id"].as_str() else {
            return Ok(());
        };
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.native.is_none()) else {
            return Ok(());
        };
        if Some(native) == self.last_native_turn.as_deref() {
            return Ok(());
        }
        turn.native = Some(native.into());
        let started = turn.driver.mark_started();
        let stopping = turn.driver.is_stopping();
        if let Some(started) = started {
            self.emit(started).await?;
        }
        if stopping {
            self.send_turn_interrupt().await?;
        }
        Ok(())
    }

    /// Returns whether `native` matches the currently active Codex turn ID.
    fn matches_turn(&self, native: Option<&str>) -> bool {
        native.is_some()
            && self
                .turn
                .as_ref()
                .is_some_and(|turn| turn.native.as_deref() == native)
    }

    /// Handles an `item/started` notification for compaction, reasoning, and tool items.
    async fn start_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "contextCompaction" {
            return self.start_compaction_item().await;
        }
        if subagents::is_collab_item_type(item_type) {
            if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                for ev in self
                    .subagents
                    .handle_parent_collab_item(turn_id, item, false)
                {
                    self.emit(ev).await?;
                }
            }
            return Ok(());
        }
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.peek(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
            }
            return Ok(());
        }
        if let Some(started) = events::parse_started_tool(item) {
            self.emit_tool_started(started).await?;
        }
        Ok(())
    }

    /// Reconciles compaction items, assistant text, reasoning blocks, and tool calls on `item/completed`.
    async fn complete_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "contextCompaction" {
            return self.complete_compaction_item(item).await;
        }
        if subagents::is_collab_item_type(item_type) {
            if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                for ev in self
                    .subagents
                    .handle_parent_collab_item(turn_id, item, true)
                {
                    self.emit(ev).await?;
                }
            }
            return Ok(());
        }
        if item_type == "agentMessage" {
            if self.turn.as_ref().is_some_and(|t| t.is_compaction) {
                return Ok(());
            }
            if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                self.push(id, text, false).await?;
            }
            return Ok(());
        }
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.peek(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
                self.complete_reasoning(id).await?;
            }
            return Ok(());
        }
        if events::is_tool_item_type(item_type) {
            if let Some(started) = events::parse_started_tool(item) {
                self.emit_tool_started(started).await?;
            }
            if let Some(completed) = events::parse_completed_tool(item) {
                let event = self
                    .turn
                    .as_mut()
                    .and_then(|turn| turn.driver.complete_tool(completed));
                if let Some(event) = event {
                    self.emit(event).await?;
                }
            }
        }
        Ok(())
    }

    /// Emits `ToolCallStarted` once per call ID so late or repeated items never duplicate rows.
    async fn emit_tool_started(&mut self, started: ToolCallStart) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_tool(started));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles reasoning text for an item, keeping summary/content streams separated.
    async fn push_reasoning(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
        channel: Option<ReasoningChannel>,
    ) -> Result<(), String> {
        let event = self.turn.as_mut().and_then(|turn| {
            if let Some(incoming) = channel
                && !turn.accept_reasoning_channel(key, incoming)
            {
                return None;
            }
            turn.driver.push_reasoning(key, text, delta)
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a reasoning item that received text and clears its channel entry.
    async fn complete_reasoning(&mut self, key: &str) -> Result<(), String> {
        let event = self.turn.as_mut().and_then(|turn| {
            turn.clear_reasoning_channel(key);
            turn.driver.complete_reasoning(key)
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Forwards a streaming tool output chunk, starting the tool call first if no `item/started` arrived.
    async fn push_tool_output(
        &mut self,
        call_id: &str,
        chunk: &str,
        fallback_kind: ToolKind,
        fallback_name: &str,
    ) -> Result<(), String> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.emit_tool_started(ToolCallStart {
            call_id: call_id.to_string(),
            kind: fallback_kind,
            tool_name: fallback_name.to_string(),
            title: fallback_name.to_string(),
            command: None,
            input: None,
        })
        .await?;
        if let Some(event) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_tool_output_delta(call_id, chunk))
        {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends to or reconciles an assistant text block, forwarding any resulting `TextDelta`.
    async fn push(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        if self.turn.as_ref().is_some_and(|t| t.is_compaction) {
            return Ok(());
        }
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }
}
