//! Wire contracts for Google Antigravity in-app OAuth login initiation and streamed lifecycle events.
//! Exported into `@pamu/contracts` (`packages/contracts/bindings.ts`) as the single source of truth.

pub use pamu_provider_api::AntigravityAuthEvent as AntigravityAuthEventPayload;
use serde::{Deserialize, Serialize};

/// Immediate response returned when an in-app Antigravity login flow is accepted and spawned.
/// Signals which provider instance started authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityLoginStartResult {
    pub instance_id: String,
    pub started: bool,
}
