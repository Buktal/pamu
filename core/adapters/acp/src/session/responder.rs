//! Bounded responder map for unresolved ACP permission and elicitation requests.

use std::collections::HashMap;

use agent_client_protocol::v1::schema::CreateElicitationResponse;
use agent_client_protocol::v1::schema::RequestPermissionResponse;
use uuid::Uuid;

use pamu_adapter_support::turn::MAX_PENDING_INTERACTION_REQUESTS;

use crate::{
    elicitation::{ElicitationFormSpec, cancelled_elicitation_response},
    policy::cancelled_permission_response,
};

/// Maximum concurrent unresolved ACP permission/elicitation responders retained per turn.
pub(crate) const MAX_PENDING_ACP_INTERACTIONS: usize = MAX_PENDING_INTERACTION_REQUESTS;

/// Open interactive responder awaiting user approval, single-select choice, or structured form input.
pub(super) enum PendingInteraction {
    Permission(agent_client_protocol::Responder<RequestPermissionResponse>),
    Elicitation {
        spec: ElicitationFormSpec,
        responder: agent_client_protocol::Responder<CreateElicitationResponse>,
    },
}

impl PendingInteraction {
    /// Delivers a cancellation response matching the underlying ACP request channel.
    pub(super) fn cancel(self) -> Result<(), agent_client_protocol::Error> {
        match self {
            Self::Permission(responder) => responder.respond(cancelled_permission_response()),
            Self::Elicitation { responder, .. } => {
                responder.respond(cancelled_elicitation_response())
            }
        }
    }
}

/// Bounded map of pending ACP interaction responders rejecting overflow beyond `MAX_PENDING_ACP_INTERACTIONS`.
pub(crate) struct PendingInteractionMap<T> {
    entries: HashMap<Uuid, T>,
}

impl<T> PendingInteractionMap<T> {
    /// Creates an empty bounded interaction responder map.
    pub(crate) fn new() -> Self {
        Self {
            entries: HashMap::new(),
        }
    }

    /// Inserts a pending interaction responder if below capacity, returning `Err(value)` on overflow.
    pub(crate) fn try_insert(&mut self, id: Uuid, value: T) -> Result<(), T> {
        if !self.entries.contains_key(&id) && self.entries.len() >= MAX_PENDING_ACP_INTERACTIONS {
            return Err(value);
        }
        self.entries.insert(id, value);
        Ok(())
    }

    /// Removes and returns the pending responder for `id` when present.
    pub(crate) fn remove(&mut self, id: &Uuid) -> Option<T> {
        self.entries.remove(id)
    }

    /// Drains all pending responders for turn settlement or interrupt cancellation.
    pub(crate) fn drain(&mut self) -> std::collections::hash_map::Drain<'_, Uuid, T> {
        self.entries.drain()
    }
}
