//! Wire contracts for Google Antigravity in-app OAuth login initiation and streamed lifecycle events.
//! Exported into `@pamu/contracts` (`packages/contracts/host.ts`) as the single source of truth.

use pamu_provider_api::ProviderAuthStatus;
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

/// Tagged JSON event payload streamed over `pamu://antigravity-auth-event` to the desktop UI.
/// Exported to TypeScript as `AntigravityAuthEvent` to match existing renderer event consumers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(rename = "AntigravityAuthEvent", export_to = HOST_CONTRACTS_FILE)]
pub enum AntigravityAuthEventPayload {
    Started {
        instance_id: String,
    },
    AuthUrl {
        instance_id: String,
        url: String,
    },
    Hint {
        instance_id: String,
        code: String,
        message: String,
    },
    Completed {
        instance_id: String,
        auth: ProviderAuthStatus,
    },
    Cancelled {
        instance_id: String,
    },
    Failed {
        instance_id: String,
        reason: String,
    },
}
