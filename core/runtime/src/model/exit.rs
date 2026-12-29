//! Desktop exit-barrier summaries and startup turn reconciliation DTOs exported to `@pamu/contracts`.

use pamu_provider_api::TurnStatus;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::checkpoints::ActiveCheckpointRestoreSummary;
use crate::git_delivery::ActiveGitDeliverySummary;
use crate::session_ops::ActiveCompactionSummary;
use crate::worktrees::ActiveWorktreeCreationSummary;

/// Summary of one in-flight turn reported before confirming desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTurnSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    #[serde(default)]
    #[specta(optional)]
    pub workspace_id: Option<Uuid>,
    #[serde(default)]
    #[specta(optional)]
    pub side_chat_parent_thread_id: Option<Uuid>,
    pub turn_id: Uuid,
    pub status: TurnStatus,
    pub pending_requests: usize,
}

/// Discriminates pending user interaction categories reported before desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum PendingInteractionKind {
    Approval,
    Question,
}

/// Summary of one pending user approval or question request blocking clean exit.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PendingInteractionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub turn_id: Uuid,
    pub request_id: Uuid,
    pub kind: PendingInteractionKind,
    pub summary: String,
}

/// Unified trait implemented by sibling subsystems to report active work blocking clean desktop exit.
pub trait ExitBlockerSource: Send + Sync {
    /// Appends this subsystem's active exit blockers into `summary`.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary);
}

/// Snapshot of active turns, pending interactions, in-flight worktree creations, checkpoint
/// restores, remote Git deliveries, and context compactions queried by the desktop exit and
/// update barriers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeExitSummary {
    pub shutting_down: bool,
    pub active_turns: Vec<ActiveTurnSummary>,
    pub pending_interactions: Vec<PendingInteractionSummary>,
    pub active_worktree_creations: Vec<ActiveWorktreeCreationSummary>,
    pub active_checkpoint_restores: Vec<ActiveCheckpointRestoreSummary>,
    pub active_git_deliveries: Vec<ActiveGitDeliverySummary>,
    pub active_compactions: Vec<ActiveCompactionSummary>,
}

impl RuntimeExitSummary {
    /// Returns whether any active turn, pending interaction, in-flight worktree creation,
    /// checkpoint restore, remote Git delivery, or context compaction requires exit or update
    /// confirmation. Idle/running terminals, short-lived local Git writes, and scheduled-task
    /// pre-turn checks do not block silent exit.
    pub fn has_pending_work(&self) -> bool {
        !self.active_turns.is_empty()
            || !self.pending_interactions.is_empty()
            || !self.active_worktree_creations.is_empty()
            || !self.active_checkpoint_restores.is_empty()
            || !self.active_git_deliveries.is_empty()
            || !self.active_compactions.is_empty()
    }
}

/// Describes one unfinished turn reconciled to `interrupted` when reopening the database.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReconciledTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub previous_status: TurnStatus,
    pub has_native_session: bool,
}
