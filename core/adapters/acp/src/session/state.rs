//! Shared ACP conversation state decoupling `interactions`, `prompt`, and `runner` into an acyclic graph.

use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
};

use agent_client_protocol::v1::{
    self,
    schema::{AgentCapabilities, SessionConfigId},
};
use tokio::sync::mpsc;

use pamu_provider_api::{PermissionMode, ProviderCapabilities, ProviderEvent, SessionContext};

use crate::{events::Turn, flavor::AcpFlavor};

use super::responder::{PendingInteraction, PendingInteractionMap};

pub(crate) type Peer = agent_client_protocol::Agent;
pub(crate) type Active = v1::ActiveSession<'static, Peer>;

/// Live state for one ACP connection driving sequential turns and permission/elicitation responders.
pub(crate) struct AcpConversation {
    pub(crate) cx: v1::ConnectionTo<Peer>,
    pub(crate) flavor: Arc<dyn AcpFlavor>,
    pub(crate) mcp_stdio_bridge: Option<PathBuf>,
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
    pub(crate) available_thought_levels: Vec<String>,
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
