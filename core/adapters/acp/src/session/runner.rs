//! Active ACP v1 connection runner: `initialize` handshake, live command/update select loop,
//! dynamic capability refinement, and session notification decoding.

use std::sync::{Arc, atomic::AtomicBool};

use agent_client_protocol::v1::{
    self,
    schema::{
        AgentCapabilities, CreateElicitationRequest, CreateElicitationResponse,
        RequestPermissionRequest, RequestPermissionResponse, SessionConfigId, SessionNotification,
        SessionUpdate,
    },
};
use tokio::{sync::mpsc, time::timeout};

use pamu_adapter_support::session;
use pamu_provider_api::{
    PermissionMode, ProviderCapabilities, ProviderCatalog, ProviderCommand, ProviderEvent,
    SessionContext,
};

use crate::{
    HANDSHAKE,
    catalog::{
        authenticate_if_configured, extract_catalog_from_config_options, extract_slash_commands,
    },
    events::{self, Turn},
    flavor::{
        AcpFlavor, build_initialize_request, negotiate_initialize_capabilities,
        refine_capabilities_with_slash_commands,
    },
};

use super::interactions::{PendingInteraction, PendingInteractionMap};

pub(crate) type Peer = agent_client_protocol::Agent;
pub(crate) type Active = v1::ActiveSession<'static, Peer>;

/// Live state for one ACP connection driving sequential turns and permission/elicitation responders.
pub(crate) struct AcpConversation {
    pub(crate) cx: v1::ConnectionTo<Peer>,
    pub(crate) flavor: Arc<dyn AcpFlavor>,
    pub(crate) context: SessionContext,
    pub(crate) events: mpsc::Sender<ProviderEvent>,
    pub(super) dead: Arc<AtomicBool>,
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
    pub(super) turn: Option<Turn>,
    pub(super) pending: PendingInteractionMap<PendingInteraction>,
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
        pending: PendingInteractionMap::new(),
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
}
