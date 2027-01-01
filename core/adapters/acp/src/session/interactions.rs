//! Interactive permission and elicitation responder handlers for active ACP turns.

use agent_client_protocol::v1::schema::{
    CancelNotification, CreateElicitationRequest, CreateElicitationResponse, ElicitationAction,
    RequestPermissionRequest, RequestPermissionResponse,
};
use uuid::Uuid;

use pamu_adapter_support::session;
use pamu_provider_api::{InteractionReply, InteractionRequest, ProviderEvent};

use crate::{
    elicitation::{build_elicitation_response, cancelled_elicitation_response, parse_elicitation},
    policy::{
        GateDecision, build_acp_interaction, build_permission_response,
        cancelled_permission_response, evaluate_permission_request,
    },
};

use super::responder::MAX_PENDING_ACP_INTERACTIONS;
use super::{responder::PendingInteraction, state::AcpConversation};

impl AcpConversation {
    /// Delivers a user interaction reply (approval choice or form question answer) to a waiting ACP responder.
    pub(super) fn handle_respond(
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
    pub(super) fn handle_interrupt(
        &mut self,
        turn_id: Uuid,
    ) -> Result<(), agent_client_protocol::Error> {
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

    /// Evaluates an incoming ACP permission request against the client permission gate before prompting.
    pub(super) async fn handle_permission_request(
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

    /// Handles an incoming standard ACP `elicitation/create` form or URL request, declining invalid payloads.
    pub(super) async fn handle_elicitation_request(
        &mut self,
        request: CreateElicitationRequest,
        responder: agent_client_protocol::Responder<CreateElicitationResponse>,
    ) -> Result<(), agent_client_protocol::Error> {
        let Some(current) = self.turn.as_mut().filter(|turn| !turn.driver.is_stopping()) else {
            responder.respond(cancelled_elicitation_response())?;
            return Ok(());
        };
        let turn_id = current.driver.id();
        let Some((interaction_payload, spec)) = parse_elicitation(&request) else {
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

    /// Registers an interactive responder under the bounded cap and emits `ProviderEvent::InteractionOpened`.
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
            generation_id: None,
            action_id: None,
        };
        if let Err(overflow) = self.pending.try_insert(interaction.id, pending) {
            log::warn!(
                "acp: pending interaction map hit cap ({MAX_PENDING_ACP_INTERACTIONS}); cancelling overflow request"
            );
            overflow.cancel()?;
            return Ok(());
        }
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
