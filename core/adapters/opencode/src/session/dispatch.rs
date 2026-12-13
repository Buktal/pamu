//! Turn input dispatch, model switching, prompt payload construction, and SSE event handlers
//! for an active OpenCode 2.x session.

use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments,
    turn::{NativeOutcome, ToolCallCompletion, ToolCallStart},
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, InteractionRequest, ProviderEvent, TurnInput,
};

use super::Session;
use crate::{
    OPENCODE_MAX_INLINE_IMAGE_BYTES, OPENCODE_MAX_INLINE_TOTAL_BYTES, catalog, events,
    http::{self, Endpoint},
    interaction::{self, PendingRequest},
    policy::{self, PermissionDecision},
};

impl Session {
    /// Dispatches a turn either as a native OpenCode 2.x slash command (`/compact` or `/cmd`) or as a prompt.
    pub(super) async fn dispatch_turn_input(
        &mut self,
        input: &TurnInput,
    ) -> Result<(), http::HttpError> {
        let trimmed = input.prompt.trim();
        if input.attachments.is_empty()
            && let Some((name, rest)) = parse_slash_command(trimmed)
        {
            if name == "compact" {
                if let Some(turn) = self.turn.as_mut() {
                    turn.is_compaction = true;
                }
                match self
                    .api
                    .call_raw(
                        Method::POST,
                        &["api", "session", &self.id, "compact"],
                        &[],
                        Some(json!({})),
                        Duration::from_secs(15),
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = self
                            .mark_compaction_started(CompactionTrigger::Manual)
                            .await;
                        return Ok(());
                    }
                    Err(err) if err.status == Some(404) => {
                        if let Some(turn) = self.turn.as_mut() {
                            turn.is_compaction = false;
                        }
                    }
                    Err(err) => return Err(err),
                }
            } else if self.is_known_command(name).await {
                self.api
                    .call_raw(
                        Method::POST,
                        &["api", "session", &self.id, "command"],
                        &[],
                        Some(json!({ "name": name, "text": rest })),
                        Duration::from_secs(15),
                    )
                    .await?;
                return Ok(());
            }
        }

        let payload = build_prompt_payload(input);
        self.api
            .call_raw(
                Method::POST,
                &["api", "session", &self.id, "prompt"],
                &[],
                Some(payload),
                Duration::from_secs(15),
            )
            .await?;
        Ok(())
    }

    /// Handles one OpenCode 2.x SSE event envelope belonging to this session.
    pub(super) async fn receive(&mut self, event: Value) -> Result<(), String> {
        let event = event.get("payload").unwrap_or(&event);
        let kind = event["type"].as_str().unwrap_or_default();
        let data = &event["data"];
        let session = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str());
        if session != Some(self.id.as_str()) {
            let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) else {
                return Ok(());
            };
            let Some(child_id) = self.subagents.resolve_child_session(&self.id, kind, data) else {
                return Ok(());
            };
            if kind == "permission.asked" {
                return self
                    .handle_permission_asked(&child_id, data, Some((turn_id, &child_id)))
                    .await;
            }
            if kind == "form.created" {
                if let Some((interaction, pending)) = interaction::decode_form(&child_id, data) {
                    self.open_interaction(interaction, pending, Some((turn_id, &child_id)))
                        .await?;
                }
                return Ok(());
            }
            if matches!(
                kind,
                "permission.replied" | "form.replied" | "form.cancelled"
            ) {
                return self.close_interaction_by_native_id(data).await;
            }
            let events = self
                .subagents
                .handle_child_event(turn_id, &child_id, kind, data);
            for ev in events {
                self.emit(ev).await?;
            }
            return Ok(());
        }
        if self.turn.is_none() {
            return Ok(());
        }

        match kind {
            "session.execution.started" => self.started().await?,
            "session.execution.succeeded" => {
                self.maybe_emit_context_usage(data).await?;
                if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.is_compaction && !t.compaction_settled)
                {
                    self.settle_compaction_completed(data).await?;
                }
                self.finish(NativeOutcome::Completed, None).await?;
            }
            "session.execution.interrupted" => {
                self.finish(NativeOutcome::Interrupted, None).await?
            }
            "session.execution.failed" => {
                let (summary, mut failure) = events::parse_execution_failure(data);
                if let Some(turn) = self.turn.as_ref() {
                    if failure.reset_at_ms.is_none() {
                        failure.reset_at_ms = turn.last_retry_reset_at_ms;
                    }
                    if failure.retry_after_ms.is_none() {
                        failure.retry_after_ms = turn.last_retry_after_ms;
                    }
                }
                if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.is_compaction && !t.compaction_settled)
                {
                    self.settle_compaction_failed(summary.clone()).await?;
                }
                self.finish(NativeOutcome::Failed(summary), Some(failure))
                    .await?;
            }
            "session.step.started" => {
                if let Some(model_id) = events::extract_step_model_id(data)
                    && let Some(turn) = self.turn.as_mut()
                {
                    turn.usage_accum.model_id = Some(model_id);
                }
            }
            "session.step.ended" => {
                if let Some(step_usage) = events::parse_step_usage(data)
                    && let Some(turn) = self.turn.as_mut()
                {
                    turn.add_step_usage(step_usage);
                }
                self.maybe_emit_context_usage(data).await?;
            }
            "session.retry.scheduled" => {
                let (reset_at_ms, retry_after_ms) = events::parse_retry_scheduled_timing(data);
                if let Some(turn) = self.turn.as_mut() {
                    if reset_at_ms.is_some() {
                        turn.last_retry_reset_at_ms = reset_at_ms;
                    }
                    if retry_after_ms.is_some() {
                        turn.last_retry_after_ms = retry_after_ms;
                    }
                }
            }
            "session.compaction.started" | "session.compacting" => {
                self.started().await?;
                let trigger = if self.turn.as_ref().is_some_and(|t| t.is_compaction) {
                    CompactionTrigger::Manual
                } else {
                    CompactionTrigger::Auto
                };
                self.mark_compaction_started(trigger).await?;
            }
            "session.compaction.completed" | "session.compacted" => {
                self.started().await?;
                self.maybe_emit_context_usage(data).await?;
                self.settle_compaction_completed(data).await?;
            }
            "session.compaction.failed" => {
                self.started().await?;
                let (summary, _) = events::parse_execution_failure(data);
                self.settle_compaction_failed(summary).await?;
            }
            "session.usage" | "session.tokens.updated" | "session.message.usage" => {
                self.maybe_emit_context_usage(data).await?;
            }
            "session.text.started" => self.started().await?,
            "session.text.delta" | "session.text.ended" => {
                let key = block_key(data);
                let is_delta = kind == "session.text.delta";
                let field = if is_delta { "delta" } else { "text" };
                if let Some(text) = data[field].as_str() {
                    self.push_text(&key, text, is_delta).await?;
                }
            }
            "session.reasoning.started" => self.started().await?,
            "session.reasoning.delta" => {
                let item_id = block_key(data);
                if let Some(delta) = data["delta"].as_str() {
                    self.push_reasoning(&item_id, delta, true).await?;
                }
            }
            "session.reasoning.ended" => {
                let item_id = block_key(data);
                if let Some(full) = data["text"].as_str() {
                    self.push_reasoning(&item_id, full, false).await?;
                }
                self.complete_reasoning(&item_id).await?;
            }
            "session.tool.input.started"
            | "session.tool.called"
            | "session.tool.progress"
            | "session.tool.success"
            | "session.tool.failed" => self.receive_tool_event(kind, data).await?,
            "permission.asked" => {
                let parent_id = self.id.clone();
                self.handle_permission_asked(&parent_id, data, None).await?;
            }
            "form.created" => {
                if let Some((interaction, pending)) = interaction::decode_form(&self.id, data) {
                    self.open_interaction(interaction, pending, None).await?;
                }
            }
            "permission.replied" | "form.replied" | "form.cancelled" => {
                self.close_interaction_by_native_id(data).await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Routes OpenCode 2.x tool lifecycle SSE events (`session.tool.*`) onto the active turn.
    async fn receive_tool_event(&mut self, kind: &str, data: &Value) -> Result<(), String> {
        match kind {
            "session.tool.input.started" => {
                if data["name"].as_str() == Some("question") {
                    return Ok(());
                }
                if let Some(desc) = events::parse_tool_descriptor(data, None) {
                    self.on_tool_started(desc).await?;
                }
            }
            "session.tool.called" => {
                let fallback_name = self
                    .turn
                    .as_ref()
                    .and_then(|t| data["id"].as_str().and_then(|id| t.driver.tracked_tool(id)))
                    .map(|t| t.tool_name.clone());
                if let Some(desc) = events::parse_tool_descriptor(data, fallback_name.as_deref()) {
                    if let Some(steps) = events::parse_todo_plan(
                        &desc.tool_name,
                        data.get("input").unwrap_or(&Value::Null),
                    ) {
                        self.started().await?;
                        if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                            self.emit(ProviderEvent::PlanUpdated {
                                turn_id,
                                explanation: None,
                                steps,
                            })
                            .await?;
                        }
                    }
                    if let Some(child_id) = data["metadata"]["sessionID"]
                        .as_str()
                        .or_else(|| data["metadata"]["childSessionID"].as_str())
                    {
                        self.subagents
                            .link_parent_tool_call(child_id, &desc.call_id);
                    }
                    self.on_tool_called(desc).await?;
                }
            }
            "session.tool.progress" => {
                if let (Some(call_id), Some(chunk)) = (
                    data["id"].as_str(),
                    events::extract_tool_progress_chunk(data),
                ) {
                    self.on_tool_progress(call_id, chunk).await?;
                }
            }
            "session.tool.success" => {
                let tracked = self
                    .turn
                    .as_ref()
                    .and_then(|t| data["id"].as_str().and_then(|id| t.driver.tracked_tool(id)))
                    .cloned();
                if let Some(done) = events::parse_tool_success(data, tracked.as_ref()) {
                    self.on_tool_completed(done).await?;
                }
            }
            "session.tool.failed" => {
                if let Some(done) = events::parse_tool_failed(data) {
                    self.on_tool_completed(done).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Evaluates client-side permission policy on parent or child `permission.asked` events
    /// before auto-replying or opening a user prompt targeting `target_session_id`.
    async fn handle_permission_asked(
        &mut self,
        target_session_id: &str,
        data: &Value,
        child_ctx: Option<(Uuid, &str)>,
    ) -> Result<(), String> {
        let Some(request_id) = data["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let action = data["action"].as_str().unwrap_or_default();
        let resources = interaction::extract_resources(data);

        match policy::evaluate_permission_asked(
            self.active_permission_mode,
            &self.workspace,
            self.api.is_external,
            action,
            &resources,
        ) {
            PermissionDecision::AutoAllow => {
                let _ = interaction::reply_permission(
                    &self.api,
                    target_session_id,
                    request_id,
                    "once",
                    None,
                )
                .await;
                Ok(())
            }
            PermissionDecision::HardReject(reason) => {
                let _ = interaction::reply_permission(
                    &self.api,
                    target_session_id,
                    request_id,
                    "reject",
                    Some(reason),
                )
                .await;
                Ok(())
            }
            PermissionDecision::PromptUser => {
                if let Some((interaction, pending)) =
                    interaction::decode_permission(target_session_id, data)
                {
                    self.open_interaction(interaction, pending, child_ctx)
                        .await?;
                }
                Ok(())
            }
        }
    }

    /// Closes a settled OpenCode permission/form request and resumes any waiting child subagent.
    async fn close_interaction_by_native_id(&mut self, data: &Value) -> Result<(), String> {
        let native_id = data["requestID"]
            .as_str()
            .or_else(|| data["formID"].as_str())
            .or_else(|| data["id"].as_str());
        let Some((turn_id, request_id)) = native_id.and_then(|native_id| {
            let turn = self.turn.as_mut()?;
            let request_id = turn.driver.find_request_where(|r| r.id == native_id)?;
            turn.driver.take_request(request_id)?;
            Some((turn.driver.id(), request_id))
        }) else {
            return Ok(());
        };
        if let Some(ev) = self.subagents.end_child_interaction(turn_id, request_id) {
            self.emit(ev).await?;
        }
        self.emit(ProviderEvent::InteractionClosed { request_id })
            .await
    }

    /// Registers a pending interaction on the active turn and emits `InteractionOpened` once per native ID.
    async fn open_interaction(
        &mut self,
        interaction: pamu_provider_api::Interaction,
        pending: PendingRequest,
        child_ctx: Option<(Uuid, &str)>,
    ) -> Result<(), String> {
        let Some(turn) = self.turn.as_ref() else {
            return Ok(());
        };
        if turn.driver.is_stopping()
            || turn
                .driver
                .find_request_where(|r| r.id == pending.id)
                .is_some()
        {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        let request_id = Uuid::new_v4();
        let (subagent_origin, waiting_event) = match child_ctx {
            Some((tid, child_id)) => match self
                .subagents
                .begin_child_interaction(tid, child_id, request_id)
            {
                Some((origin, ev)) => (Some(origin), Some(ev)),
                None => (None, None),
            },
            None => (None, None),
        };
        if let Some(ev) = waiting_event {
            self.emit(ev).await?;
        }
        let request = InteractionRequest {
            id: request_id,
            turn_id,
            interaction,
            subagent_origin,
        };
        if let Some(turn) = self.turn.as_mut() {
            turn.driver.open_request(request.id, pending);
        }
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Emits `ToolCallStarted` on first sighting of a tool call ID and tracks its classification.
    async fn on_tool_started(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallUpdated` with full input/title/command once arguments arrive (or starts if unseen).
    async fn on_tool_called(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_or_update_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallOutputDelta` for incremental tool progress output.
    async fn on_tool_progress(&mut self, call_id: &str, chunk: String) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_tool_output_delta(call_id, &chunk));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallCompleted` once per tool call ID.
    async fn on_tool_completed(&mut self, done: ToolCallCompletion) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_tool(done));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `CompactionStarted` once for the active turn's compaction cycle.
    pub(super) async fn mark_compaction_started(
        &mut self,
        trigger: CompactionTrigger,
    ) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        if turn.compaction_started && !turn.compaction_settled {
            return Ok(());
        }
        turn.compaction_started = true;
        turn.compaction_settled = false;
        let turn_id = turn.driver.id();
        self.emit(ProviderEvent::CompactionStarted { turn_id, trigger })
            .await
    }

    /// Emits `CompactionCompleted` once for the active compaction cycle, combining optional summary and usage.
    async fn settle_compaction_completed(&mut self, data: &Value) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        if turn.compaction_settled {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        let need_start = !turn.compaction_started;
        let trigger = if turn.is_compaction {
            CompactionTrigger::Manual
        } else {
            CompactionTrigger::Auto
        };
        turn.compaction_started = true;
        turn.compaction_settled = true;
        let explicit_summary = data["summary"]
            .as_str()
            .or_else(|| data["text"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let summary = explicit_summary.or_else(|| {
            let trimmed = turn.compaction_summary.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
        let usage = parse_opencode_context_usage(data).or(turn.last_context_usage);
        if need_start {
            self.emit(ProviderEvent::CompactionStarted { turn_id, trigger })
                .await?;
        }
        self.emit(ProviderEvent::CompactionCompleted {
            turn_id,
            summary,
            usage,
        })
        .await
    }

    /// Emits `CompactionFailed` once for the active compaction cycle.
    async fn settle_compaction_failed(&mut self, message: String) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        if turn.compaction_settled {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        turn.compaction_started = true;
        turn.compaction_settled = true;
        self.emit(ProviderEvent::CompactionFailed { turn_id, message })
            .await
    }

    /// Parses positive context usage from an OpenCode SSE data object and emits `ContextUsageUpdated`.
    async fn maybe_emit_context_usage(&mut self, data: &Value) -> Result<(), String> {
        let Some(usage) = parse_opencode_context_usage(data) else {
            return Ok(());
        };
        let turn_id = self.turn.as_mut().map(|t| {
            t.last_context_usage = Some(usage);
            t.driver.id()
        });
        self.emit(ProviderEvent::ContextUsageUpdated { turn_id, usage })
            .await
    }

    /// Appends or reconciles an assistant text block and forwards `TextDelta`, or captures summary during compaction.
    async fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        if let Some(turn) = self.turn.as_mut()
            && turn.is_compaction
        {
            if delta {
                turn.compaction_summary.push_str(text);
            } else if !text.trim().is_empty() {
                turn.compaction_summary = text.to_string();
            }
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

    /// Appends or reconciles a reasoning block with a 32 KiB dedup tracking bound and forwards `ReasoningDelta`.
    async fn push_reasoning(
        &mut self,
        item_id: &str,
        text: &str,
        delta: bool,
    ) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_reasoning(item_id, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a finished reasoning block.
    async fn complete_reasoning(&mut self, item_id: &str) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_reasoning(item_id));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Checks whether `name` is advertised by the server's `/api/command` catalog, caching per session.
    async fn is_known_command(&mut self, name: &str) -> bool {
        if self.known_commands.is_none() {
            let names = catalog::fetch_command_names(&self.api, &self.directory).await;
            self.known_commands = Some(names);
        }
        self.known_commands
            .as_ref()
            .is_some_and(|commands| commands.contains(name))
    }
}

/// Switches the active session model via `POST /api/session/{id}/model`, falling back to `PATCH /api/session/{id}`.
pub(super) async fn apply_session_model(
    api: &Endpoint,
    session_id: &str,
    model_ref: &Value,
) -> Result<(), String> {
    match api
        .call_raw(
            Method::POST,
            &["api", "session", session_id, "model"],
            &[],
            Some(json!({ "model": model_ref })),
            Duration::from_secs(10),
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(err) if matches!(err.status, Some(404 | 405)) => api
            .call(
                Method::PATCH,
                &["api", "session", session_id],
                Some(json!({ "model": model_ref })),
            )
            .await
            .map(|_| ()),
        Err(err) => Err(err.into_message()),
    }
}

/// Builds the OpenCode 2.x `POST /api/session/{id}/prompt` JSON body with inline data-URI images and path notes.
fn build_prompt_payload(input: &TurnInput) -> Value {
    let prepared = prepare_prompt_attachments(
        &input.prompt,
        &input.attachments,
        true,
        OPENCODE_MAX_INLINE_IMAGE_BYTES,
        OPENCODE_MAX_INLINE_TOTAL_BYTES,
    );
    let files: Vec<Value> = prepared
        .inline_images
        .into_iter()
        .map(|image| {
            json!({
                "uri": image.data_uri(),
                "name": image.file_name,
                "mime": image.mime_type,
            })
        })
        .collect();

    let mut payload = json!({ "text": prepared.prompt_text });
    if !files.is_empty() {
        payload["files"] = Value::Array(files);
    }
    payload
}

/// Extracts a stable block key (`{assistantMessageID}:{ordinal}`) for OpenCode 2.x text/reasoning streams.
fn block_key(data: &Value) -> String {
    let msg_id = data["assistantMessageID"].as_str().unwrap_or("assistant");
    let ordinal = data["ordinal"].as_u64().unwrap_or(0);
    format!("{msg_id}:{ordinal}")
}

/// Parses positive context window token usage from OpenCode 2.x SSE usage or compaction payloads.
pub(crate) fn parse_opencode_context_usage(data: &Value) -> Option<ContextUsage> {
    let usage = data
        .get("usage")
        .filter(|v| v.is_object())
        .or_else(|| data.get("tokens").filter(|v| v.is_object()))
        .unwrap_or(data);
    let used_tokens = positive_u64(usage.get("usedTokens"))
        .or_else(|| positive_u64(usage.get("totalTokens")))
        .or_else(|| positive_u64(usage.get("contextTokens")))
        .or_else(|| {
            let input = positive_u64(usage.get("inputTokens"))
                .or_else(|| positive_u64(usage.get("input")))
                .unwrap_or(0);
            let cache_obj = usage.get("cache").filter(|v| v.is_object());
            let cache_read = positive_u64(usage.get("cacheRead"))
                .or_else(|| positive_u64(usage.get("cacheReadInputTokens")))
                .or_else(|| cache_obj.and_then(|c| positive_u64(c.get("read"))))
                .unwrap_or(0);
            let cache_write = positive_u64(usage.get("cacheWrite"))
                .or_else(|| positive_u64(usage.get("cacheWriteInputTokens")))
                .or_else(|| cache_obj.and_then(|c| positive_u64(c.get("write"))))
                .unwrap_or(0);
            let output = positive_u64(usage.get("outputTokens"))
                .or_else(|| positive_u64(usage.get("output")))
                .unwrap_or(0);
            let reasoning = positive_u64(usage.get("reasoningTokens"))
                .or_else(|| positive_u64(usage.get("reasoning")))
                .unwrap_or(0);
            let sum = input
                .saturating_add(cache_read)
                .saturating_add(cache_write)
                .saturating_add(output)
                .saturating_add(reasoning);
            (sum > 0).then_some(sum)
        })?;
    let max_tokens = positive_u64(usage.get("maxTokens"))
        .or_else(|| positive_u64(usage.get("contextWindow")))
        .or_else(|| positive_u64(data.get("contextWindow")));
    Some(ContextUsage {
        used_tokens,
        max_tokens,
    })
}

/// Returns a positive integer JSON value, rejecting missing or zero values.
fn positive_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_u64).filter(|&count| count > 0)
}

/// Parses a leading `/command [args]` prompt into `(command_name, remaining_text)`.
fn parse_slash_command(trimmed: &str) -> Option<(&str, &str)> {
    let rest = trimmed.strip_prefix('/')?;
    if rest.is_empty() || rest.starts_with(char::is_whitespace) {
        return None;
    }
    match rest.find(char::is_whitespace) {
        Some(idx) => Some((&rest[..idx], rest[idx..].trim_start())),
        None => Some((rest, "")),
    }
}
