//! Wire contracts for Google Antigravity in-app OAuth login initiation and streamed lifecycle events.
//! Exported into `@pamu/contracts` (`packages/contracts/host.ts` and `provider.ts`) as the single source of truth.

pub use pamu_provider_api::AntigravityAuthEvent as AntigravityAuthEventPayload;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::HOST_CONTRACTS_FILE;

/// Immediate response returned when an in-app Antigravity login flow is accepted and spawned.
/// Signals which provider instance started authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = HOST_CONTRACTS_FILE)]
pub struct AntigravityLoginStartResult {
    pub instance_id: String,
    pub started: bool,
}
