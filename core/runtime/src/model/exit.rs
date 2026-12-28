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

/// Summary of one active interactive terminal session blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTerminalSummary {
    pub terminal_id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub title: String,
    pub shell: String,
}

/// Discriminates local mutating Git operations reported before confirming desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum LocalGitWriteKind {
    Stage,
    Unstage,
    Commit,
    SwitchBranch,
    CreateBranch,
    Discard,
    Stash,
    Fetch,
    Pull,
}

/// Summary of one in-flight local Git write operation blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveLocalGitWriteSummary {
    pub operation_id: String,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub kind: LocalGitWriteKind,
    pub detail: Option<String>,
}

/// Summary of one scheduled task executing pre-turn checks or worktree setup before turn start.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ActiveScheduledPreTurnSummary {
    pub run_id: Uuid,
    pub task_id: Uuid,
    pub task_title: String,
    pub workspace_id: Uuid,
}

/// Unified trait implemented by sibling subsystems to report active work blocking clean desktop exit.
pub trait ExitBlockerSource: Send + Sync {
    /// Appends this subsystem's active exit blockers into `summary`.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary);
}

/// Snapshot of active turns, pending interactions, active terminal
/// sessions, in-flight worktree creations, checkpoint restores, local Git writes, remote Git
/// deliveries, and context compactions queried by the desktop exit and update barriers.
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
    pub active_terminals: Vec<ActiveTerminalSummary>,
    pub active_local_git_writes: Vec<ActiveLocalGitWriteSummary>,
    #[serde(default)]
    #[specta(optional)]
    pub active_scheduled_pre_turns: Vec<ActiveScheduledPreTurnSummary>,
}

impl RuntimeExitSummary {
    /// Returns whether any active turn, pending interaction, active terminal,
    /// in-flight worktree creation, checkpoint restore, local Git write, remote Git delivery,
    /// context compaction, or scheduled-task pre-turn check requires exit confirmation.
    pub fn has_pending_work(&self) -> bool {
        !self.active_turns.is_empty()
            || !self.pending_interactions.is_empty()
            || !self.active_worktree_creations.is_empty()
            || !self.active_checkpoint_restores.is_empty()
            || !self.active_git_deliveries.is_empty()
            || !self.active_compactions.is_empty()
            || !self.active_terminals.is_empty()
            || !self.active_local_git_writes.is_empty()
            || !self.active_scheduled_pre_turns.is_empty()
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
