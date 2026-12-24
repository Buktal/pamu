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

use agent_client_protocol::v1::{
    self,
    schema::{
        AgentCapabilities, CancelNotification, ContentBlock, CreateElicitationRequest,
        CreateElicitationResponse, ElicitationAction, ImageContent, RequestPermissionRequest,
        RequestPermissionResponse, SessionConfigId, SessionNotification, SessionUpdate, StopReason,
    },
};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments_async, session, turn::NativeOutcome,
};
use pamu_provider_api::{
    CompactionTrigger, InteractionReply, InteractionRequest, PermissionMode, ProviderCapabilities,
    ProviderCatalog, ProviderCommand, ProviderEvent, SessionContext, TurnInput, TurnStatus,
};

use crate::{
    HANDSHAKE,
    catalog::{
        authenticate_if_configured, extract_catalog_from_config_options, extract_slash_commands,
    },
    elicitation::{
        ElicitationFormSpec, build_elicitation_response, cancelled_elicitation_response,
        parse_elicitation_form,
    },
    events::{self, Turn},
    flavor::{
        ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor,
        build_initialize_request, negotiate_initialize_capabilities,
        refine_capabilities_with_slash_commands,
    },
    policy::{
        GateDecision, build_acp_interaction, build_permission_response,
        cancelled_permission_response, evaluate_permission_request,
    },
    session_config::reject_compact_turn,
};

pub(crate) type Peer = agent_client_protocol::Agent;
pub(crate) type Active = v1::ActiveSession<'static, Peer>;

/// Open interactive responder awaiting user approval, single-select choice, or structured form input.
enum PendingInteraction {
    Permission(agent_client_protocol::Responder<RequestPermissionResponse>),
    Elicitation {
        spec: ElicitationFormSpec,
        responder: agent_client_protocol::Responder<CreateElicitationResponse>,
    },
}

impl PendingInteraction {
    /// Delivers a cancellation response matching the underlying ACP request channel.
    fn cancel(self) -> Result<(), agent_client_protocol::Error> {
        match self {
            Self::Permission(responder) => responder.respond(cancelled_permission_response()),
            Self::Elicitation { responder, .. } => {
                responder.respond(cancelled_elicitation_response())
            }
        }
    }
}

/// Live state for one ACP connection driving sequential turns and permission/elicitation responders.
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
    pub(crate) desired_model_id: Option<String>,
    pub(crate) desired_effort: Option<String>,
    pub(crate) model_overridden: bool,
    pub(crate) effort_overridden: bool,
    pub(crate) active_permission_mode: PermissionMode,
    pub(crate) saw_available_commands: bool,
    pub(crate) last_cumulative_cost_usd: f64,
    turn: Option<Turn>,
    pending: HashMap<Uuid, PendingInteraction>,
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
    let mut state = initialize_conversation(cx, flavor, context, events, dead).await?;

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

/// Runs the ACP v1 `initialize` handshake + optional `authenticate` and constructs `AcpConversation`.
async fn initialize_conversation(
    cx: v1::ConnectionTo<Peer>,
    flavor: Arc<dyn AcpFlavor>,
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    dead: Arc<AtomicBool>,
) -> Result<AcpConversation, agent_client_protocol::Error> {
    let initialize = timeout(HANDSHAKE, async {
        cx.send_request(build_initialize_request())
            .block_task()
            .await
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())??;
    let capabilities = initialize.agent_capabilities;
    authenticate_if_configured(&cx, &context.launch.spec).await?;
    let negotiated = flavor.refine_capabilities(
        negotiate_initialize_capabilities(flavor.baseline_capabilities(), &capabilities),
        &capabilities,
    );
    let supports_vision = negotiated.image_inline;
    let active_permission_mode = context.permission_mode;
    let desired_model_id = context.model_id.clone();
    let desired_effort = context.reasoning_effort.clone();

    session::emit(
        &events,
        "ACP",
        ProviderEvent::CapabilitiesUpdated {
            capabilities: negotiated,
        },
    )
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?;

    Ok(AcpConversation {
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
        desired_model_id,
        desired_effort,
        model_overridden: false,
        effort_overridden: false,
        active_permission_mode,
        saw_available_commands: false,
        last_cumulative_cost_usd: 0.0,
        turn: None,
        pending: HashMap::new(),
    })
}

/// Decodes a `session/update` notification, logging and skipping unknown or malformed
/// extension variants while returning non-update dispatches unchanged for request routing.
pub(crate) fn decode_session_notification(
    dispatch: v1::Dispatch,
) -> Result<Option<SessionUpdate>, Box<agent_client_protocol::Dispatch>> {
    match dispatch
        .into_raw()
        .into_notification::<SessionNotification>()
    {
        Ok(Ok(notification)) => Ok(Some(notification.update)),
        Ok(Err(other)) => Err(Box::new(other)),
        Err(error) => {
            log::debug!("ignoring unrecognized ACP session/update notification: {error}");
            Ok(None)
        }
    }
}

/// Decodes a `session/update` notification and silently ignores all non-update dispatches.
pub(crate) fn decode_session_update_only(dispatch: v1::Dispatch) -> Option<SessionUpdate> {
    match decode_session_notification(dispatch) {
        Ok(update) => update,
        Err(other) => {
            let _ = agent_client_protocol::util::MatchDispatch::new(*other).otherwise_ignore();
            None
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
        if let Err(error) = self.apply_turn_settings(&turn_input).await {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Failed,
                    error: Some(error),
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

        let blocks = build_acp_prompt_blocks(&turn_input, self.supports_vision).await;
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
        let was_open = self.session.is_some();
        self.ensure_session_open().await?;
        if !was_open
            && !self.negotiated.compact
            && !self.saw_available_commands
            && !self.settle_compact_capability_after_open().await?
        {
            return Ok(false);
        }
        if !self.negotiated.compact {
            return reject_compact_turn(
                &self.events,
                turn_id,
                "Current ACP agent does not advertise context compaction support".to_string(),
            )
            .await;
        }
        let desired_model = self.desired_model_id.clone();
        let desired_effort = self.desired_effort.clone();
        if let Err(error) = self
            .apply_session_settings(
                self.active_permission_mode,
                desired_model.as_deref(),
                desired_effort.as_deref(),
            )
            .await
        {
            return reject_compact_turn(&self.events, turn_id, error).await;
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
        match self.pending.remove(&request_id) {
            Some(PendingInteraction::Permission(responder)) => {
                responder.respond(build_permission_response(reply))?;
            }
            Some(PendingInteraction::Elicitation { spec, responder }) => {
                responder.respond(build_elicitation_response(&spec, reply))?;
            }
            None => {}
        }
        Ok(())
    }

    /// Cancels an active turn by emitting `session/cancel` and resolving all pending interactions.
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
            for (_, interaction) in self.pending.drain() {
                interaction.cancel()?;
            }
        }
        Ok(())
    }

    /// Processes one incoming ACP session message; returns `Ok(false)` to wind down on process death.
    pub(crate) async fn handle_session_message(
        &mut self,
        message: v1::SessionMessage,
    ) -> Result<bool, agent_client_protocol::Error> {
        match message {
            v1::SessionMessage::PromptResponse(result) => self.handle_prompt_response(result).await,
            v1::SessionMessage::Message(dispatch) => {
                let raw = match decode_session_notification(dispatch) {
                    Ok(Some(update)) => {
                        self.handle_session_update(update).await?;
                        return Ok(true);
                    }
                    Ok(None) => return Ok(true),
                    Err(other) => *other,
                };
                let mut perm_opt: Option<(
                    RequestPermissionRequest,
                    agent_client_protocol::Responder<RequestPermissionResponse>,
                )> = None;
                let mut elicit_opt: Option<(
                    CreateElicitationRequest,
                    agent_client_protocol::Responder<CreateElicitationResponse>,
                )> = None;
                agent_client_protocol::util::MatchDispatch::new(raw)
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
                    .if_request(
                        async |request: CreateElicitationRequest,
                               responder: agent_client_protocol::Responder<
                            CreateElicitationResponse,
                        >| {
                            elicit_opt = Some((request, responder));
                            Ok(())
                        },
                    )
                    .await
                    .otherwise_ignore()?;

                if let Some((request, responder)) = perm_opt {
                    self.handle_permission_request(request, responder).await?;
                }
                if let Some((request, responder)) = elicit_opt {
                    self.handle_elicitation_request(request, responder).await?;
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
        for (_, interaction) in self.pending.drain() {
            let _ = interaction.cancel();
        }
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

        let (outcome, failure) = match result {
            Ok(response) => {
                let outcome = match response.stop_reason {
                    StopReason::Cancelled => NativeOutcome::Interrupted,
                    _ => NativeOutcome::Completed,
                };
                (outcome, None)
            }
            Err(_) if self.dead.load(Ordering::Acquire) => {
                // In-flight request failure caused by process death: let Disconnected rule the turn failed.
                return Ok(false);
            }
            Err(error) => {
                let structured = events::classify_acp_provider_failure(&error);
                let summary = structured.summary.clone();
                (NativeOutcome::Failed(summary), Some(structured))
            }
        };
        if let Some(usage_report) = current
            .observed_token_usage
            .into_report(observed_model, cost_delta)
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
                    message: "Context compaction cancelled".into(),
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
                self.saw_available_commands = true;
                let commands = extract_slash_commands(&upd);
                let next_caps = refine_capabilities_with_slash_commands(self.negotiated, &commands);
                self.update_negotiated_capabilities(next_caps).await?;
                let emitted_commands = if commands.is_empty() {
                    commands
                } else {
                    self.flavor
                        .reconcile_observed_catalog(
                            &self.context.launch,
                            ProviderCatalog {
                                models: Vec::new(),
                                slash_commands: commands,
                            },
                            None,
                        )
                        .slash_commands
                };
                session::emit(
                    &self.events,
                    "ACP",
                    ProviderEvent::CatalogUpdated {
                        models: None,
                        slash_commands: Some(emitted_commands),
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
            responder.respond(cancelled_permission_response())?;
            return Ok(());
        };
        let turn_id = current.driver.id();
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
        self.open_pending_interaction(
            turn_id,
            build_acp_interaction(&request),
            PendingInteraction::Permission(responder),
        )
        .await
    }

    /// Handles an incoming standard ACP `elicitation/create` form request, declining unsupported modes/schemas.
    async fn handle_elicitation_request(
        &mut self,
        request: CreateElicitationRequest,
        responder: agent_client_protocol::Responder<CreateElicitationResponse>,
    ) -> Result<(), agent_client_protocol::Error> {
        let Some(current) = self.turn.as_mut().filter(|turn| !turn.driver.is_stopping()) else {
            responder.respond(cancelled_elicitation_response())?;
            return Ok(());
        };
        let turn_id = current.driver.id();
        let Some((interaction_payload, spec)) = parse_elicitation_form(&request) else {
            responder.respond(CreateElicitationResponse::new(ElicitationAction::Decline))?;
            return Ok(());
        };
        self.open_pending_interaction(
            turn_id,
            interaction_payload,
            PendingInteraction::Elicitation { spec, responder },
        )
        .await
    }

    /// Registers an interactive responder and emits `ProviderEvent::InteractionOpened`.
    async fn open_pending_interaction(
        &mut self,
        turn_id: Uuid,
        payload: pamu_provider_api::Interaction,
        pending: PendingInteraction,
    ) -> Result<(), agent_client_protocol::Error> {
        let interaction = InteractionRequest {
            id: Uuid::new_v4(),
            turn_id,
            interaction: payload,
            subagent_origin: None,
        };
        self.pending.insert(interaction.id, pending);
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
async fn build_acp_prompt_blocks(input: &TurnInput, supports_image: bool) -> Vec<ContentBlock> {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        supports_image,
        ACP_MAX_INLINE_IMAGE_BYTES,
        ACP_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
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
