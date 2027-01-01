//! Turn input dispatch, model switching, prompt payload construction, and SSE event handlers
//! for an active OpenCode 2.x session.

use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments_async, policy::PermissionDecision, turn::NativeOutcome,
};
use pamu_provider_api::{CompactionTrigger, ContextUsage, ProviderEvent, TurnInput};

use super::state::Session;
use crate::{
    OPENCODE_MAX_INLINE_IMAGE_BYTES, OPENCODE_MAX_INLINE_TOTAL_BYTES, catalog, events,
    http::{self, Endpoint},
    interaction,
};

impl Session {
    /// Injects mid-turn guidance via OpenCode 2.x `POST /api/session/{id}/prompt` with `delivery: "steer"`.
    pub(super) async fn steer(
        &mut self,
        turn_id: Uuid,
        steer_id: Uuid,
        input: TurnInput,
    ) -> Result<(), String> {
        let can_steer = self.turn.as_ref().is_some_and(|turn| {
            turn.driver.id() == turn_id
                && !turn.driver.is_stopping()
                && !turn.driver.is_manual_compaction()
        });
        if !can_steer {
            self.emit(ProviderEvent::SteerRejected {
                turn_id,
                steer_id,
                reason: "Active OpenCode turn is not steerable".into(),
            })
            .await?;
            return Ok(());
        }
        let inbox_id = steer_id.to_string();
        let mut payload = build_prompt_payload(&input).await;
        payload["id"] = Value::String(inbox_id.clone());
        payload["delivery"] = Value::String("steer".into());
        match self
            .api
            .call_raw(
                Method::POST,
                &["api", "session", &self.id, "prompt"],
                &[],
                Some(payload),
                Duration::from_secs(15),
            )
            .await
        {
            Ok(_) => {
                if let Some(turn) = self.turn.as_mut().filter(|t| t.driver.id() == turn_id) {
                    turn.pending_steers.insert(inbox_id, steer_id);
                }
                self.emit(ProviderEvent::SteerAccepted { turn_id, steer_id })
                    .await?;
            }
            Err(err) => {
                self.emit(ProviderEvent::SteerRejected {
                    turn_id,
                    steer_id,
                    reason: err.into_message(),
                })
                .await?;
            }
        }
        Ok(())
    }

    /// Dispatches a turn either as a native OpenCode 2.x slash command (`/compact` or `/cmd`) or as a prompt.
    pub(super) async fn dispatch_turn_input(
        &mut self,
        input: &TurnInput,
    ) -> Result<(), http::HttpError> {
        let trimmed = input.prompt.trim();
        let has_handoff = input
            .handoff_context
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        if input.attachments.is_empty()
            && input.skills.is_empty()
            && !has_handoff
            && let Some((name, rest)) = parse_slash_command(trimmed)
        {
            if name == "compact" {
                if let Some(turn) = self.turn.as_mut() {
                    turn.driver.set_manual_compaction(true);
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
                            turn.driver.set_manual_compaction(false);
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

        let payload = build_prompt_payload(input).await;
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
            return self.receive_child_session_event(kind, data).await;
        }
        if self.turn.is_none() {
            return Ok(());
        }

        if self.receive_session_lifecycle_event(kind, data).await? {
            return Ok(());
        }
        match kind {
            "session.text.started" | "session.reasoning.started" => self.started().await?,
            "session.text.delta" | "session.text.ended" => {
                let key = block_key(data);
                let is_delta = kind == "session.text.delta";
                let field = if is_delta { "delta" } else { "text" };
                if let Some(text) = data[field].as_str() {
                    self.push_text(&key, text, is_delta).await?;
                }
            }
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
            "session.inbox.delivered" => {
                if let Some(inbox_id) = data["inboxID"].as_str()
                    && let Some(turn) = self.turn.as_mut()
                {
                    turn.pending_steers.remove(inbox_id);
                }
            }
            "session.inbox.cancelled" => {
                if let Some(inbox_id) = data["inboxID"].as_str()
                    && let Some((turn_id, steer_id)) = self.turn.as_mut().and_then(|t| {
                        t.pending_steers
                            .remove(inbox_id)
                            .map(|sid| (t.driver.id(), sid))
                    })
                {
                    self.emit(ProviderEvent::SteerRejected {
                        turn_id,
                        steer_id,
                        reason: "OpenCode cancelled queued steer before delivery".into(),
                    })
                    .await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Routes SSE events targeting a delegated child OpenCode session onto the active turn.
    async fn receive_child_session_event(
        &mut self,
        kind: &str,
        data: &Value,
    ) -> Result<(), String> {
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
        Ok(())
    }

    /// Handles execution, step, retry, compaction, and token usage events; returns true if matched.
    async fn receive_session_lifecycle_event(
        &mut self,
        kind: &str,
        data: &Value,
    ) -> Result<bool, String> {
        match kind {
            "session.execution.started" => self.started().await?,
            "session.execution.succeeded" => {
                self.maybe_emit_context_usage(data, false).await?;
                if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.driver.is_manual_compaction())
                {
                    self.settle_compaction_completed(data).await?;
                }
                self.finish(NativeOutcome::Completed, None).await?;
            }
            "session.execution.interrupted" => {
                self.finish(NativeOutcome::Interrupted, None).await?;
            }
            "session.execution.failed" => {
                let (summary, mut failure) = events::parse_execution_failure(data);
                if let Some(turn) = self.turn.as_ref() {
                    failure.reset_at_ms = failure.reset_at_ms.or(turn.last_retry_reset_at_ms);
                    failure.retry_after_ms = failure.retry_after_ms.or(turn.last_retry_after_ms);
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
                self.maybe_emit_context_usage(data, false).await?;
            }
            "session.retry.scheduled" => {
                let (reset_at_ms, retry_after_ms) = events::parse_retry_scheduled_timing(data);
                if let Some(turn) = self.turn.as_mut() {
                    turn.last_retry_reset_at_ms = reset_at_ms.or(turn.last_retry_reset_at_ms);
                    turn.last_retry_after_ms = retry_after_ms.or(turn.last_retry_after_ms);
                }
            }
            "session.compaction.started" | "session.compacting" => {
                self.started().await?;
                let trigger = if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.driver.is_manual_compaction())
                {
                    CompactionTrigger::Manual
                } else {
                    CompactionTrigger::Auto
                };
                self.mark_compaction_started(trigger).await?;
            }
            "session.compaction.completed" | "session.compacted" => {
                self.started().await?;
                self.settle_compaction_completed(data).await?;
            }
            "session.compaction.failed" => {
                self.started().await?;
                let (summary, _) = events::parse_execution_failure(data);
                self.settle_compaction_failed(summary).await?;
            }
            "session.message.usage" => {
                self.maybe_emit_context_usage(data, false).await?;
            }
            "session.usage" | "session.tokens.updated" => {
                self.maybe_emit_context_usage(data, true).await?;
            }
            _ => return Ok(false),
        }
        Ok(true)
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
                let kind = self
                    .turn
                    .as_ref()
                    .and_then(|t| data["id"].as_str().and_then(|id| t.driver.tracked_tool(id)))
                    .map(|t| t.kind)
                    .unwrap_or(pamu_provider_api::ToolKind::Other);
                if let Some(done) = events::parse_tool_success(data, kind) {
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

        match interaction::evaluate_permission_asked(
            self.active_permission_mode,
            &self.workspace,
            self.api.is_external,
            action,
            &resources,
        ) {
            PermissionDecision::AutoAllow => interaction::reply_permission(
                &self.api,
                target_session_id,
                request_id,
                "once",
                None,
            )
            .await
            .map_err(|err| {
                log::warn!(
                    "Failed to deliver OpenCode auto-allow permission reply ({request_id}): {err}"
                );
                format!("Failed to auto-allow OpenCode permission request: {err}")
            }),
            PermissionDecision::HardReject(reason) => interaction::reply_permission(
                &self.api,
                target_session_id,
                request_id,
                "reject",
                Some(reason),
            )
            .await
            .map_err(|err| {
                log::warn!(
                    "Failed to deliver OpenCode hard-reject permission reply ({request_id}): {err}"
                );
                format!("Failed to auto-reject OpenCode permission request: {err}")
            }),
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
pub(crate) async fn build_prompt_payload(input: &TurnInput) -> Value {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        true,
        OPENCODE_MAX_INLINE_IMAGE_BYTES,
        OPENCODE_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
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

    let text = match input
        .handoff_context
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(ctx) if prepared.prompt_text.is_empty() => ctx.to_string(),
        Some(ctx) => format!("{ctx}\n\n{}", prepared.prompt_text),
        None => prepared.prompt_text,
    };
    let mut payload = json!({ "text": text });
    if !files.is_empty() {
        payload["files"] = Value::Array(files);
    }
    let runnable_skills: Vec<Value> = input
        .skills
        .iter()
        .filter(|skill| skill.path.is_none() || skill.resolved_path.is_some())
        .map(|skill| json!({ "id": skill.name }))
        .collect();
    if !runnable_skills.is_empty() {
        payload["skills"] = Value::Array(runnable_skills);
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
