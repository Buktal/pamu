//! Live Pi RPC session runner: turn/compact dispatch, streaming event routing, compaction
//! lifecycle projection, and interactive extension UI request forwarding.

use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

use pamu_adapter_support::{
    session::NdjsonChannel,
    stdio::JsonProcess,
    turn::{NativeOutcome, TurnDriver, build_compaction_rejection_events},
};
use pamu_provider_api::{
    CompactionTrigger, InteractionReply, InteractionRequest, ProviderCommand, ProviderEvent,
    ProviderFailure, ProviderNotice, SessionContext, TurnInput,
};

use crate::{
    catalog::parse_compact_command,
    events::{build_pi_failure, build_prompt_payload, parse_pi_context_usage},
    interaction,
    turn::Turn,
};

use super::{init::initialize_session, state::Session};

/// Opens a live Pi session, runs its event loop until shutdown or EOF, and emits `Disconnected`.
pub(crate) async fn run(
    process: JsonProcess,
    context: SessionContext,
    mcp_config_guard: Option<crate::mcp_config::PiMcpConfigGuard>,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut channel = NdjsonChannel::new(process);
    let init = initialize_session(&mut channel, &context).await;
    let reason = match init {
        Ok(init_state) => {
            if let Some(ref guard) = mcp_config_guard {
                let mut secrets = context.launch.runtime.secret_values.clone();
                for server in &context.workspace_trust.external_mcp_servers {
                    secrets.extend(server.secret_values.iter().cloned());
                }
                let failures = guard.read_registration_failures(&secrets);
                for (server_name, detail) in failures {
                    if events
                        .send(ProviderEvent::Notice {
                            turn_id: None,
                            notice: ProviderNotice::ExternalMcpRegistrationFailed {
                                server_name,
                                detail,
                            },
                        })
                        .await
                        .is_err()
                    {
                        channel.close().await;
                        return;
                    }
                }
            }
            let mut session = Session {
                channel,
                native_session_id: init_state.native_session_id,
                custom_models: init_state.custom_models,
                reported_models: Vec::new(),
                baseline_model: init_state.baseline_model,
                baseline_thinking: init_state.baseline_thinking,
                applied_model: None,
                applied_thinking: init_state.baseline_thinking_applied,
                events: events.clone(),
                turn: None,
            };
            let result = session.run(input).await;
            session.channel.close().await;
            result.err().unwrap_or_else(|| "Pi session closed".into())
        }
        Err(reason) => {
            channel.close().await;
            reason
        }
    };
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

/// Active Pi RPC session loop implementation.
impl Session {
    /// Runs the bidirectional command and RPC event loop until `Shutdown` or EOF.
    async fn run(&mut self, mut input: mpsc::Receiver<ProviderCommand>) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Steer { turn_id, steer_id, input }) => {
                        self.steer(turn_id, steer_id, input).await?;
                    }
                    Some(ProviderCommand::Compact {
                        turn_id,
                        custom_instructions,
                    }) => self.compact(turn_id, custom_instructions).await?,
                    Some(ProviderCommand::CancelSubagent { .. }) => {}
                    Some(ProviderCommand::Shutdown) | None => {
                        self.interrupt_on_shutdown().await;
                        return Ok(());
                    }
                },
                event = self.channel.next_frame() => match event {
                    Ok(Some(event)) => self.receive(event).await?,
                    Ok(None) => return Err(self.channel.format_error("Pi process exited").await),
                    Err(error) => return Err(self.channel.format_error(&error).await),
                },
            }
        }
    }

    /// Applies hot model/thinking switches and dispatches a `prompt` or `compact` RPC turn.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("Pi already has an active turn".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.native_session_id.clone(),
        })
        .await?;

        if let Err(error) = self
            .apply_model_and_thinking(
                turn_id,
                input.model_id.as_deref(),
                input.reasoning_effort.as_deref(),
            )
            .await
        {
            let failure = build_pi_failure(None, error.clone(), None);
            let driver = TurnDriver::<Value>::new(turn_id);
            for event in driver.finish_events(NativeOutcome::Failed(error), Some(failure), None) {
                self.emit(event).await?;
            }
            return Ok(());
        }

        let prompt_id = Uuid::new_v4().to_string();
        let has_handoff = input
            .handoff_context
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        if input.attachments.is_empty()
            && input.skills.is_empty()
            && !has_handoff
            && let Some(custom_instructions) = parse_compact_command(&input.prompt)
        {
            let mut payload = json!({ "type": "compact", "id": prompt_id });
            if let Some(instructions) = custom_instructions {
                payload["customInstructions"] = Value::String(instructions);
            }
            self.channel.send(&payload).await?;
            self.turn = Some(Turn::new(turn_id, prompt_id, true));
            return Ok(());
        }

        let payload = build_prompt_payload(&prompt_id, &input).await;
        self.channel.send(&payload).await?;
        self.turn = Some(Turn::new(turn_id, prompt_id, false));
        Ok(())
    }

    /// Dispatches Pi's native `compact` RPC command with optional `customInstructions`.
    async fn compact(
        &mut self,
        turn_id: Uuid,
        custom_instructions: Option<String>,
    ) -> Result<(), String> {
        if self.turn.is_some() {
            for event in build_compaction_rejection_events(
                turn_id,
                "Pi already has an active turn; cannot compact context concurrently",
            ) {
                let _ = self.emit(event).await;
            }
            return Ok(());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.native_session_id.clone(),
        })
        .await?;
        let prompt_id = Uuid::new_v4().to_string();
        let mut payload = json!({ "type": "compact", "id": prompt_id });
        if let Some(instructions) = custom_instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            payload["customInstructions"] = Value::String(instructions.to_string());
        }
        self.channel.send(&payload).await?;
        self.turn = Some(Turn::new(turn_id, prompt_id, true));
        Ok(())
    }

    /// Sends a best-effort `abort` RPC if a turn is active so the Pi subprocess exits promptly on shutdown.
    async fn interrupt_on_shutdown(&mut self) {
        if let Some(turn) = self.turn.as_mut()
            && !turn.driver.is_stopping()
        {
            turn.driver.mark_stopping();
            let _ = self
                .channel
                .send(&json!({ "type": "abort", "id": Uuid::new_v4() }))
                .await;
        }
    }

    /// Sends an RPC `abort` command for the currently active turn.
    async fn interrupt(&mut self, id: Uuid) -> Result<(), String> {
        if let Some(turn) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == id && !turn.driver.is_stopping())
        {
            turn.driver.mark_stopping();
            self.channel
                .send(&json!({ "type": "abort", "id": Uuid::new_v4() }))
                .await?;
        }
        Ok(())
    }

    /// Sends a mid-turn `prompt` RPC with `streamingBehavior: "steer"` without interrupting the turn.
    async fn steer(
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
                reason: "Active Pi turn is not steerable".into(),
            })
            .await?;
            return Ok(());
        }
        let rpc_id = Uuid::new_v4().to_string();
        let mut payload = build_prompt_payload(&rpc_id, &input).await;
        payload["streamingBehavior"] = Value::String("steer".into());
        self.channel.send(&payload).await?;
        if let Some(turn) = self.turn.as_mut().filter(|t| t.driver.id() == turn_id) {
            turn.pending_steers.insert(rpc_id, steer_id);
        }
        Ok(())
    }

    /// Forwards the user's reply to a pending extension UI interaction request.
    async fn respond(&mut self, request_id: Uuid, reply: InteractionReply) -> Result<(), String> {
        let Some(id) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.take_request(request_id))
        else {
            return Ok(());
        };
        self.channel.send(&interaction::response(&id, reply)).await
    }

    /// Routes one incoming Pi RPC event line onto `ProviderEvent`s.
    async fn receive(&mut self, event: Value) -> Result<(), String> {
        let kind = event["type"].as_str().unwrap_or_default();
        if kind == "extension_ui_request" {
            return self.request(event).await;
        }
        if self.turn.is_none() {
            return Ok(());
        }
        match kind {
            "response" => self.handle_response(&event).await?,
            "compaction_start" => self.handle_compaction_start(false).await?,
            "auto_compaction_start" => self.handle_compaction_start(true).await?,
            "compaction_end" | "auto_compaction_end" => self.handle_compaction_end(&event).await?,
            "agent_start" => {
                if let Some(ev) = self.turn.as_mut().and_then(|t| t.driver.mark_started()) {
                    self.emit(ev).await?;
                }
            }
            "message_start" if event["message"]["role"] == "assistant" => {
                if let Some(turn) = self.turn.as_mut() {
                    turn.on_assistant_message_start();
                }
            }
            "message_update" => {
                self.emit_turn_events(|t| t.handle_message_update(&event))
                    .await?;
            }
            "message_end" if event["message"]["role"] == "assistant" => {
                self.emit_turn_events(|t| t.handle_message_end(&event["message"]))
                    .await?;
            }
            "tool_execution_start" => {
                self.emit_turn_events(|t| t.handle_tool_start(&event))
                    .await?;
            }
            "tool_execution_update" => {
                self.emit_turn_events(|t| t.handle_tool_update(&event))
                    .await?;
            }
            "tool_execution_end" => {
                self.emit_turn_events(|t| t.handle_tool_end(&event)).await?;
            }
            "auto_retry_end" if event["success"] != true => {
                let message = event["finalError"]
                    .as_str()
                    .unwrap_or("Pi auto-retry failed")
                    .to_string();
                if let Some(turn) = self.turn.as_mut() {
                    turn.record_failure(message);
                }
            }
            "agent_settled" => {
                let (outcome, failure) = self
                    .turn
                    .as_mut()
                    .map(Turn::take_outcome)
                    .unwrap_or((NativeOutcome::Completed, None));
                self.finish(outcome, failure).await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Handles RPC responses matching the active turn's `prompt`, `compact`, or mid-turn `steer`.
    async fn handle_response(&mut self, event: &Value) -> Result<(), String> {
        if let Some(id) = event["id"].as_str()
            && let Some((turn_id, steer_id)) = self
                .turn
                .as_mut()
                .and_then(|t| t.pending_steers.remove(id).map(|sid| (t.driver.id(), sid)))
        {
            let steer_event = if event["success"] == true {
                ProviderEvent::SteerAccepted { turn_id, steer_id }
            } else {
                ProviderEvent::SteerRejected {
                    turn_id,
                    steer_id,
                    reason: error_text(event),
                }
            };
            self.emit(steer_event).await?;
            return Ok(());
        }
        let matches_prompt = self
            .turn
            .as_ref()
            .is_some_and(|turn| event["id"].as_str() == Some(&turn.prompt_id));
        if matches_prompt && event["success"] != true {
            let error = error_text(event);
            let failure = build_pi_failure(None, error.clone(), None);
            self.finish(NativeOutcome::Failed(error), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Emits `TurnStarted` (if needed) and structured `CompactionStarted` when Pi begins compaction.
    async fn handle_compaction_start(&mut self, force_auto: bool) -> Result<(), String> {
        let Some((started, compaction_ev)) = self.turn.as_mut().map(|turn| {
            let trigger = if turn.driver.is_manual_compaction() && !force_auto {
                CompactionTrigger::Manual
            } else {
                CompactionTrigger::Auto
            };
            (
                turn.driver.mark_started(),
                turn.driver.begin_compaction_with_trigger(trigger),
            )
        }) else {
            return Ok(());
        };
        if let Some(started) = started {
            self.emit(started).await?;
        }
        if let Some(ev) = compaction_ev {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Emits structured `CompactionCompleted` / `CompactionFailed` on `compaction_end` / `auto_compaction_end`.
    async fn handle_compaction_end(&mut self, event: &Value) -> Result<(), String> {
        let Some((is_compact, started)) = self.turn.as_mut().map(|turn| {
            (
                turn.driver.is_manual_compaction(),
                turn.driver.mark_started(),
            )
        }) else {
            return Ok(());
        };
        if let Some(started) = started {
            self.emit(started).await?;
        }
        if event["aborted"] == true {
            if is_compact {
                self.finish(NativeOutcome::Interrupted, None).await?;
            } else if let Some(ev) = self
                .turn
                .as_mut()
                .and_then(|turn| turn.driver.fail_compaction("Pi auto-compaction cancelled"))
            {
                self.emit(ev).await?;
            }
            return Ok(());
        }
        if let Some(result) = event.get("result").filter(|v| !v.is_null()) {
            let summary = result
                .get("summary")
                .and_then(Value::as_str)
                .map(str::to_string);
            let usage = parse_pi_context_usage(result);
            let events = self
                .turn
                .as_mut()
                .map(|turn| turn.driver.complete_compaction(summary, usage))
                .unwrap_or_default();
            for ev in events {
                self.emit(ev).await?;
            }
            if let Some(usage) = usage
                && let Some(ev) = self
                    .turn
                    .as_mut()
                    .and_then(|turn| turn.driver.record_context_usage(usage))
            {
                self.emit(ev).await?;
            }
            if is_compact {
                self.finish(NativeOutcome::Completed, None).await?;
            }
        } else {
            let msg = event["errorMessage"]
                .as_str()
                .unwrap_or("Pi context compaction failed")
                .to_string();
            if is_compact {
                let failure = build_pi_failure(None, msg.clone(), None);
                self.finish(NativeOutcome::Failed(msg), Some(failure))
                    .await?;
            } else if let Some(ev) = self
                .turn
                .as_mut()
                .and_then(|turn| turn.driver.fail_compaction(msg))
            {
                self.emit(ev).await?;
            }
        }
        Ok(())
    }

    /// Emits all `ProviderEvent`s produced by a per-turn state transition handler.
    async fn emit_turn_events(
        &mut self,
        produce: impl FnOnce(&mut Turn) -> Vec<ProviderEvent>,
    ) -> Result<(), String> {
        let events = self.turn.as_mut().map(produce).unwrap_or_default();
        for ev in events {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Translates an interactive `extension_ui_request` into `InteractionOpened` or cancels it when idle.
    async fn request(&mut self, event: Value) -> Result<(), String> {
        if !interaction::is_interactive(&event) {
            return Ok(());
        }
        let id = &event["id"];
        let Some(turn) = self.turn.as_mut().filter(|turn| !turn.driver.is_stopping()) else {
            return self.channel.send(&interaction::cancel(id)).await;
        };
        let request = InteractionRequest {
            id: Uuid::new_v4(),
            turn_id: turn.driver.id(),
            interaction: interaction::decode(&event),
            subagent_origin: None,
            generation_id: None,
            action_id: None,
        };
        turn.driver.open_request(request.id, id.clone());
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Finishes the current turn according to the shared terminal-state rule, emitting accumulated
    /// per-turn usage before `TurnFinished` when observed.
    async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            for event in turn.finish_events(outcome, failure, self.applied_model.as_deref()) {
                self.emit(event).await?;
            }
        }
        Ok(())
    }
}

/// Extracts a human-readable error message from a failed Pi RPC response frame.
fn error_text(event: &Value) -> String {
    event["error"]
        .as_str()
        .unwrap_or("Pi RPC request failed")
        .into()
}
