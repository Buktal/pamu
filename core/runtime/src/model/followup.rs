//! Shared DTOs and bounds for Runtime-owned persistent per-thread follow-up queues.

use pamu_provider_api::{SkillReference, TurnAttachmentMeta, WorkspaceReference};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Maximum number of queued follow-up messages retained per thread in SQLite.
pub const MAX_QUEUED_FOLLOWUPS_PER_THREAD: usize = 64;

/// Maximum number of threads concurrently holding an in-memory follow-up edit pause lock.
pub const MAX_EDITING_FOLLOWUP_THREADS: usize = 64;

/// Reason a thread's persistent follow-up queue is paused awaiting explicit user resumption.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum FollowupQueuePauseReason {
    Stopped,
    Failed,
    Restarted,
}

impl FollowupQueuePauseReason {
    /// Returns the canonical `snake_case` wire and SQLite representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Failed => "failed",
            Self::Restarted => "restarted",
        }
    }

    /// Parses a persisted SQLite pause reason token.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "stopped" => Some(Self::Stopped),
            "failed" => Some(Self::Failed),
            "restarted" => Some(Self::Restarted),
            _ => None,
        }
    }
}

/// Direction for reordering one persisted queued follow-up relative to its neighbor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum FollowupReorderDirection {
    Up,
    Down,
}

/// One persisted queued follow-up message owned by a thread in `thread_queued_followups`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct QueuedFollowupItem {
    pub id: Uuid,
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Full projected follow-up queue state returned by queue mutation IPC commands.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFollowupQueueState {
    #[serde(default)]
    pub seq: i64,
    #[serde(default)]
    pub items: Vec<QueuedFollowupItem>,
    #[serde(default)]
    pub pause_reason: Option<FollowupQueuePauseReason>,
    #[serde(default)]
    pub pending_immediate_item_id: Option<Uuid>,
}

/// Request payload appending a follow-up message to a thread's persistent queue.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueThreadFollowupInput {
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
    #[serde(default)]
    pub send_now: bool,
}

/// Request payload replacing the contents of an existing queued follow-up message.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateThreadFollowupInput {
    pub prompt: String,
    #[serde(default)]
    pub rich_prompt_json: Option<String>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub skills: Vec<SkillReference>,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
}
