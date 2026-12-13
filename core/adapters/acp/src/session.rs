//! Active ACP v1 session loop, prompt block construction, turn dispatch, inbound update
//! handling, and client-side permission forwarding. Session bootstrap and dynamic config/mode
//! synchronization live in `session_config.rs`.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use agent_client_protocol::{
    schema::ProtocolVersion,
    v1::{
        self,
        schema::{
            AgentCapabilities, CancelNotification, ContentBlock, ImageContent, InitializeRequest,
            RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
            SelectedPermissionOutcome, SessionConfigId, SessionNotification, SessionUpdate,
            StopReason,
        },
    },
};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use pamu_adapter_support::{attachments::prepare_prompt_attachments, session, turn::NativeOutcome};
use pamu_provider_api::{
    CompactionTrigger, Interaction, InteractionOption, InteractionReply, InteractionRequest,
    PermissionMode, ProviderCapabilities, ProviderCommand, ProviderEvent, Question, QuestionAnswer,
    SessionContext, TurnInput, TurnStatus,
};

use crate::{
    HANDSHAKE,
    catalog::{
        authenticate_if_configured, extract_catalog_from_config_options, extract_slash_commands,
    },
    events::{self, Turn},
    flavor::{
        ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor,
        negotiate_initialize_capabilities, refine_capabilities_with_slash_commands,
    },
    policy::{GateDecision, evaluate_permission_request, is_user_choice_prompt},
};

pub(crate) type Peer = agent_client_protocol::Agent;
pub(crate) type Active = v1::ActiveSession<'static, Peer>;

/// Live state for one ACP connection driving sequential turns and permission responders.
pub(crate) struct AcpConversation {
    pub(crate) cx: v1::ConnectionTo<Peer>,
    pub(crate) flavor: Arc<dyn AcpFlavor>,
    pub(crate) context: SessionContext,
    pub(crate) events: mpsc::Sender<ProviderEvent>,
    dead: Arc<AtomicBool>,
    pub(crate) capabilities: AgentCapabilities,
    pub(crate) negotiated: ProviderCapabilities,
    pub(crate) supports_vision: bool,
    pub(crate) session: Option<Active>,
    pub(crate) default_acp_mode: Option<String>,
    pub(crate) read_only_acp_mode: Option<String>,
    pub(crate) applied_acp_mode: Option<String>,
    pub(crate) model_config_id: Option<SessionConfigId>,
    pub(crate) thought_config_id: Option<SessionConfigId>,
    pub(crate) default_model_id: Option<String>,
    pub(crate) default_effort: Option<String>,
    pub(crate) applied_model_id: Option<String>,
    pub(crate) applied_effort: Option<String>,
    pub(crate) model_overridden: bool,
    pub(crate) effort_overridden: bool,
    pub(crate) active_permission_mode: PermissionMode,
    pub(crate) last_cumulative_cost_usd: f64,
    turn: Option<Turn>,
    pending: HashMap<Uuid, agent_client_protocol::Responder<RequestPermissionResponse>>,
}

/// Runs the single-connection ACP v1 conversation loop: opens or resumes on the first `Start`,
/// negotiates live capabilities after `initialize`, applies per-turn settings, and relays updates.
pub(crate) async fn conversation(
    cx: v1::ConnectionTo<Peer>,
    flavor: Arc<dyn AcpFlavor>,
    context: SessionContext,
    mut input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    dead: Arc<AtomicBool>,
) -> Result<(), agent_client_protocol::Error> {
    let initialize = timeout(HANDSHAKE, async {
        cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
            .block_task()
            .await
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())??;
    let capabilities = initialize.agent_capabilities;
    authenticate_if_configured(&cx, &context.settings).await?;
    let negotiated = flavor.refine_capabilities(
        negotiate_initialize_capabilities(flavor.baseline_capabilities(), &capabilities),
        &capabilities,
    );
    let supports_vision = negotiated.image_inline;
    let active_permission_mode = context.permission_mode;

    session::emit(
        &events,
        "ACP",
        ProviderEvent::CapabilitiesUpdated {
            capabilities: negotiated,
        },
    )
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?;

    let mut state = AcpConversation {
        cx,
        flavor,
        context,
        events,
        dead,
        capabilities,
        negotiated,
        supports_vision,
        session: None,
        default_acp_mode: None,
        read_only_acp_mode: None,
        applied_acp_mode: None,
        model_config_id: None,
        thought_config_id: None,
        default_model_id: None,
        default_effort: None,
        applied_model_id: None,
        applied_effort: None,
        model_overridden: false,
        effort_overridden: false,
        active_permission_mode,
        last_cumulative_cost_usd: 0.0,
        turn: None,
        pending: HashMap::new(),
    };

    loop {
        let next = async {
            match state.session.as_mut() {
                Some(active) => active.read_update().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            command = input.recv() => match command {
                Some(ProviderCommand::Start { turn_id, input: turn_input }) => {
                    if !state.handle_start(turn_id, turn_input).await? {
                        return Ok(());
                    }
                }
                Some(ProviderCommand::Respond { request_id, reply }) => {
                    state.handle_respond(request_id, reply)?;
                }
                Some(ProviderCommand::Interrupt { turn_id }) => {
                    state.handle_interrupt(turn_id)?;
                }
                Some(ProviderCommand::Compact {
                    turn_id,
                    custom_instructions,
                }) => {
                    if !state.handle_compact(turn_id, custom_instructions).await? {
                        return Ok(());
                    }
                }
                Some(ProviderCommand::CancelSubagent { .. }) => {}
                Some(ProviderCommand::Shutdown) | None => return Ok(()),
            },
            message = next => {
                if !state.handle_session_message(message?).await? {
                    return Ok(());
                }
            }
        }
    }
}

impl AcpConversation {
    /// Emits `ProviderEvent::CapabilitiesUpdated` whenever newly negotiated capabilities differ from `self.negotiated`.
    pub(crate) async fn update_negotiated_capabilities(
        &mut self,
        next: ProviderCapabilities,
    ) -> Result<(), agent_client_protocol::Error> {
        if next != self.negotiated {
            self.negotiated = next;
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CapabilitiesUpdated { capabilities: next },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        Ok(())
    }

    /// Handles `ProviderCommand::Start`; returns `Ok(false)` when the subprocess is already dead.
    async fn handle_start(
        &mut self,
        turn_id: Uuid,
        turn_input: TurnInput,
    ) -> Result<bool, agent_client_protocol::Error> {
        if self.turn.is_some() {
            return Err(agent_client_protocol::Error::internal_error());
        }
        if self.dead.load(Ordering::Acquire) {
            // Process already dead: send no more prompts to the stale session; disconnect settles the turn.
            return Ok(false);
        }
        self.ensure_session_open().await?;
        self.apply_turn_settings(&turn_input).await;

        let native_session = self
            .session
            .as_ref()
            .expect("session was just opened")
            .session_id()
            .to_string();
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;

        let blocks = build_acp_prompt_blocks(&turn_input, self.supports_vision);
        self.session
            .as_mut()
            .expect("session was just opened")
            .send_prompt_blocks(blocks)?;
        self.turn = Some(Turn::new(turn_id));
        Ok(true)
    }

    /// Handles `ProviderCommand::Compact`: honestly rejects when the ACP peer did not advertise
    /// `/compact`, or dispatches `/compact [instructions]` with structured compaction events.
    async fn handle_compact(
        &mut self,
        turn_id: Uuid,
        custom_instructions: Option<String>,
    ) -> Result<bool, agent_client_protocol::Error> {
        if self.turn.is_some() {
            return Err(agent_client_protocol::Error::internal_error());
        }
        if self.dead.load(Ordering::Acquire) {
            return Ok(false);
        }
        self.ensure_session_open().await?;
        if !self.negotiated.compact {
            let message = "当前 ACP Agent 未宣告支持上下文压缩".to_string();
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CompactionFailed {
                    turn_id,
                    message: message.clone(),
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Failed,
                    error: Some(message),
                    failure: None,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
            return Ok(true);
        }

        let native_session = self
            .session
            .as_ref()
            .expect("session was just opened")
            .session_id()
            .to_string();
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;

        let mut turn = Turn::new_compaction(turn_id);
        let mut startup_events = Vec::new();
        turn.ensure_started(&mut startup_events);
        startup_events.push(ProviderEvent::CompactionStarted {
            turn_id,
            trigger: CompactionTrigger::Manual,
        });
        for event in startup_events {
            session::emit(&self.events, "ACP", event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }

        let prompt = build_acp_compact_prompt(
            custom_instructions.as_deref(),
            self.negotiated.compact_custom_instructions,
        );
        self.session
            .as_mut()
            .expect("session was just opened")
            .send_prompt_blocks(vec![ContentBlock::from(prompt)])?;
        self.turn = Some(turn);
        Ok(true)
    }

    /// Delivers a user interaction reply (approval choice or form question answer) to a waiting ACP responder.
    fn handle_respond(
        &mut self,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), agent_client_protocol::Error> {
        if let Some(responder) = self.pending.remove(&request_id) {
            let outcome = match reply {
                InteractionReply::Choose { option_id } => {
                    RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id))
                }
                InteractionReply::Answer { answers } => answers
                    .into_values()
                    .find_map(|answer| match answer {
                        QuestionAnswer::Choices { option_ids } => option_ids.into_iter().next(),
                        QuestionAnswer::Text { .. } => None,
                    })
                    .map(|option_id| {
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                            option_id,
                        ))
                    })
                    .unwrap_or(RequestPermissionOutcome::Cancelled),
                InteractionReply::Dismiss => RequestPermissionOutcome::Cancelled,
            };
            responder.respond(RequestPermissionResponse::new(outcome))?;
        }
        Ok(())
    }

    /// Cancels an active turn by emitting `session/cancel` and resolving all pending permission prompts.
    fn handle_interrupt(&mut self, turn_id: Uuid) -> Result<(), agent_client_protocol::Error> {
        if let Some(active) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == turn_id && !turn.driver.is_stopping())
        {
            active.driver.mark_stopping();
            if let Some(open) = self.session.as_ref() {
                open.connection()
                    .send_notification(CancelNotification::new(open.session_id().clone()))?;
            }
            for (_, responder) in self.pending.drain() {
                responder.respond(cancelled_response())?;
            }
        }
        Ok(())
    }

    /// Processes one incoming ACP session message; returns `Ok(false)` to wind down on process death.
    async fn handle_session_message(
        &mut self,
        message: v1::SessionMessage,
    ) -> Result<bool, agent_client_protocol::Error> {
        match message {
            v1::SessionMessage::PromptResponse(result) => self.handle_prompt_response(result).await,
            v1::SessionMessage::Message(dispatch) => {
                let mut update_opt: Option<SessionUpdate> = None;
                let mut perm_opt: Option<(
                    RequestPermissionRequest,
                    agent_client_protocol::Responder<RequestPermissionResponse>,
                )> = None;
                agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                    .if_notification(async |notification: SessionNotification| {
                        update_opt = Some(notification.update);
                        Ok(())
                    })
                    .await
                    .if_request(
                        async |request: RequestPermissionRequest,
                               responder: agent_client_protocol::Responder<
                            RequestPermissionResponse,
                        >| {
                            perm_opt = Some((request, responder));
                            Ok(())
                        },
                    )
                    .await
                    .otherwise_ignore()?;

                if let Some(update) = update_opt {
                    self.handle_session_update(update).await?;
                }
                if let Some((request, responder)) = perm_opt {
                    self.handle_permission_request(request, responder).await?;
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }

    /// Settles the active turn when `session/prompt` completes, fails, or is cancelled.
    async fn handle_prompt_response(
        &mut self,
        result: Result<v1::schema::PromptResponse, agent_client_protocol::Error>,
    ) -> Result<bool, agent_client_protocol::Error> {
        let Some(mut current) = self.turn.take() else {
            return Ok(true);
        };
        let mut closing_events = Vec::new();
        current.close_active_reasoning(&mut closing_events);
        for closing_event in closing_events {
            session::emit(&self.events, "ACP", closing_event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        let turn_id = current.driver.id();
        let cost_delta = current.observed_cumulative_cost_usd.and_then(|cum| {
            let delta = (cum - self.last_cumulative_cost_usd).max(0.0);
            if cum > self.last_cumulative_cost_usd {
                self.last_cumulative_cost_usd = cum;
            }
            (delta > 0.0).then_some(delta)
        });
        let observed_model = self
            .applied_model_id
            .clone()
            .or_else(|| self.default_model_id.clone());

        let (outcome, failure, response_usage) = match result {
            Ok(response) => {
                let outcome = match response.stop_reason {
                    StopReason::Cancelled => NativeOutcome::Interrupted,
                    _ => NativeOutcome::Completed,
                };
                (outcome, None, response.usage)
            }
            Err(_) if self.dead.load(Ordering::Acquire) => {
                // In-flight request failure caused by process death: let Disconnected rule the turn failed.
                return Ok(false);
            }
            Err(error) => {
                let structured = events::classify_acp_error(&error);
                let summary = structured.summary.clone();
                (NativeOutcome::Failed(summary), Some(structured), None)
            }
        };
        if let Some(usage_report) =
            events::normalize_acp_prompt_usage(response_usage.as_ref(), observed_model, cost_delta)
        {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::TurnUsageRecorded {
                    turn_id,
                    usage: usage_report,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        if current.is_compaction {
            let turn_id = current.driver.id();
            let compaction_event = match &outcome {
                NativeOutcome::Completed => {
                    let trimmed = current.compaction_summary.trim();
                    let summary = (!trimmed.is_empty()).then(|| trimmed.to_string());
                    ProviderEvent::CompactionCompleted {
                        turn_id,
                        summary,
                        usage: None,
                    }
                }
                NativeOutcome::Interrupted => ProviderEvent::CompactionFailed {
                    turn_id,
                    message: "上下文压缩已取消".into(),
                },
                NativeOutcome::Failed(msg) => ProviderEvent::CompactionFailed {
                    turn_id,
                    message: msg.clone(),
                },
            };
            session::emit(&self.events, "ACP", compaction_event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        let finished = current.driver.finish_with_failure(outcome, failure);
        session::emit(&self.events, "ACP", finished)
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        Ok(true)
    }

    /// Translates an ACP `SessionUpdate` notification into catalog updates or structured turn events.
    async fn handle_session_update(
        &mut self,
        update: SessionUpdate,
    ) -> Result<(), agent_client_protocol::Error> {
        match update {
            SessionUpdate::AvailableCommandsUpdate(upd) => {
                let commands = extract_slash_commands(&upd);
                let next_caps = refine_capabilities_with_slash_commands(self.negotiated, &commands);
                self.update_negotiated_capabilities(next_caps).await?;
                session::emit(
                    &self.events,
                    "ACP",
                    ProviderEvent::CatalogUpdated {
                        models: None,
                        slash_commands: Some(commands),
                    },
                )
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
            }
            SessionUpdate::ConfigOptionUpdate(upd) => {
                let parsed = extract_catalog_from_config_options(
                    Some(&upd.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
            }
            other => {
                let observed_tool = matches!(
                    other,
                    SessionUpdate::ToolCall(_) | SessionUpdate::ToolCallUpdate(_)
                );
                let observed_usage =
                    matches!(&other, SessionUpdate::UsageUpdate(upd) if upd.used > 0);
                if (observed_tool && !self.negotiated.tool_progress)
                    || (observed_usage && !self.negotiated.context_usage)
                {
                    let mut next_caps = self.negotiated;
                    if observed_tool {
                        next_caps.tool_progress = true;
                    }
                    if observed_usage {
                        next_caps.context_usage = true;
                    }
                    self.update_negotiated_capabilities(next_caps).await?;
                }
                let Some(current) = self.turn.as_mut() else {
                    return Ok(());
                };
                for event in events::translate_update(current, other) {
                    session::emit(&self.events, "ACP", event)
                        .await
                        .map_err(|_| agent_client_protocol::Error::internal_error())?;
                }
            }
        }
        Ok(())
    }

    /// Evaluates an incoming ACP permission request against the client permission gate before prompting.
    async fn handle_permission_request(
        &mut self,
        request: RequestPermissionRequest,
        responder: agent_client_protocol::Responder<RequestPermissionResponse>,
    ) -> Result<(), agent_client_protocol::Error> {
        let Some(current) = self.turn.as_mut().filter(|turn| !turn.driver.is_stopping()) else {
            responder.respond(cancelled_response())?;
            return Ok(());
        };
        match evaluate_permission_request(
            self.active_permission_mode,
            &self.context.workspace,
            &request,
        ) {
            GateDecision::Respond(response) => {
                responder.respond(response)?;
                return Ok(());
            }
            GateDecision::PromptUser => {}
        }
        let interaction_payload = build_acp_interaction(&request);
        let interaction = InteractionRequest {
            id: Uuid::new_v4(),
            turn_id: current.driver.id(),
            interaction: interaction_payload,
            subagent_origin: None,
        };
        self.pending.insert(interaction.id, responder);
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::InteractionOpened {
                request: interaction,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())
    }
}

/// Converts an ACP `RequestPermissionRequest` into either a structured `Interaction::Question`
/// (for Antigravity / ACP user-choice forms) or a standard `Interaction::Approval`.
pub(crate) fn build_acp_interaction(request: &RequestPermissionRequest) -> Interaction {
    let fields = &request.tool_call.fields;
    let options: Vec<InteractionOption> = request
        .options
        .iter()
        .map(|option| InteractionOption {
            id: option.option_id.to_string(),
            label: option.name.clone(),
            description: None,
        })
        .collect();

    if !options.is_empty()
        && is_user_choice_prompt(fields.kind, &request.options, fields.raw_input.as_ref())
    {
        let prompt = extract_question_prompt(fields.raw_input.as_ref())
            .or_else(|| fields.title.clone())
            .or_else(|| fields.name.clone())
            .unwrap_or_else(|| "请选择".into());
        return Interaction::Question {
            questions: vec![Question {
                id: "choice".into(),
                prompt,
                options,
                multiple: false,
                allows_text: false,
                sensitive: false,
            }],
        };
    }

    let title = fields
        .title
        .clone()
        .or_else(|| fields.name.clone())
        .unwrap_or_else(|| "ACP 工具调用".into());
    let detail = fields
        .raw_input
        .as_ref()
        .map(|input| serde_json::to_string_pretty(input).unwrap_or_default())
        .unwrap_or_default();
    Interaction::Approval {
        title,
        detail,
        options,
    }
}

/// Extracts a human-readable question prompt from an ACP user-choice `raw_input` JSON payload.
fn extract_question_prompt(raw_input: Option<&serde_json::Value>) -> Option<String> {
    let value = raw_input?;
    if let Some(direct) = value["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(direct.to_string());
    }
    value["questions"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|item| {
            item["question"]
                .as_str()
                .or_else(|| item["prompt"].as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Formats the ACP `/compact` slash prompt, appending trimmed instructions only when advertised.
fn build_acp_compact_prompt(
    custom_instructions: Option<&str>,
    supports_custom_instructions: bool,
) -> String {
    if supports_custom_instructions
        && let Some(instructions) = custom_instructions
            .map(str::trim)
            .filter(|text| !text.is_empty())
    {
        return format!("/compact {instructions}");
    }
    "/compact".to_string()
}

/// Builds ACP prompt blocks: text with appended claimed paths plus `ContentBlock::Image` when negotiated.
fn build_acp_prompt_blocks(input: &TurnInput, supports_image: bool) -> Vec<ContentBlock> {
    let prepared = prepare_prompt_attachments(
        &input.prompt,
        &input.attachments,
        supports_image,
        ACP_MAX_INLINE_IMAGE_BYTES,
        ACP_MAX_INLINE_TOTAL_BYTES,
    );
    let mut blocks = Vec::with_capacity(1 + prepared.inline_images.len());
    blocks.push(ContentBlock::from(prepared.prompt_text));
    for image in prepared.inline_images {
        blocks.push(ContentBlock::Image(ImageContent::new(
            image.base64,
            image.mime_type,
        )));
    }
    blocks
}

/// Constructs a cancelled ACP permission response.
fn cancelled_response() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}
