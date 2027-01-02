//! Mid-turn steering and turn-regeneration domain DTOs, status enum, and per-turn steer bound.

use pamu_provider_api::{PermissionMode, TurnAttachmentMeta, WorkspaceReference};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Turn;

/// Maximum number of mid-turn user steer injections permitted during one active turn.
pub const MAX_STEERS_PER_TURN: usize = 16;

/// Lifecycle state of one mid-turn user guidance injection recorded inside `TurnItem::UserSteer`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum SteerStatus {
    Pending,
    Accepted,
    Rejected,
}

impl SteerStatus {
    /// Returns the persisted lowercase identifier matching serde serialization.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
        }
    }
}

/// Payload submitted to inject mid-turn user guidance into a running turn without interrupting it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SteerTurnInput {
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
}

/// Acknowledgement returned once a mid-turn steer item is recorded and dispatched to the provider.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SteerTurnResult {
    pub steer_id: Uuid,
    pub turn_id: Uuid,
}

/// Request to regenerate or retry the latest settled standard turn in a thread using current execution settings.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RegenerateTurnInput {
    pub source_turn_id: Uuid,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Outcome returned after replaying or regenerating a settled standard turn, including how many
/// original claimed attachments could not be cloned from disk.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RegenerateTurnResult {
    pub turn: Turn,
    pub skipped_attachment_count: u32,
}
