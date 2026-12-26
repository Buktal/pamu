//! Shared Pi RPC session state struct decoupling `init` and `runner` into an acyclic module graph.

use tokio::sync::mpsc;

use pamu_adapter_support::session::{self, NdjsonChannel};
use pamu_provider_api::ProviderEvent;

use crate::{catalog::ReportedModel, turn::Turn};

/// Active Pi RPC session multiplexing runtime commands against Pi stdout events.
pub(super) struct Session {
    pub(super) channel: NdjsonChannel,
    pub(super) native_session_id: String,
    pub(super) custom_models: Vec<pamu_provider_api::CustomModelConfig>,
    pub(super) reported_models: Vec<ReportedModel>,
    pub(super) baseline_model: Option<(String, String)>,
    pub(super) baseline_thinking: Option<String>,
    pub(super) applied_model: Option<String>,
    pub(super) applied_thinking: Option<String>,
    pub(super) events: mpsc::Sender<ProviderEvent>,
    pub(super) turn: Option<Turn>,
}

impl Session {
    /// Forwards one `ProviderEvent` to the runtime channel.
    pub(super) async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Pi", event).await
    }
}
