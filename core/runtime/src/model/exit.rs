//! Desktop exit-barrier summaries and startup turn reconciliation DTOs exported to `@pamu/contracts`.

use pamu_provider_api::TurnStatus;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use super::CONTRACTS_FILE;
use crate::checkpoints::ActiveCheckpointRestoreSummary;
use crate::host_contracts::{InstallAction, InstallStage};
use crate::pull_requests::ActiveGitDeliverySummary;
use crate::session_ops::ActiveCompactionSummary;
use crate::worktrees::ActiveWorktreeCreationSummary;

/// Summary of one in-flight turn reported before confirming desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveTurnSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub turn_id: Uuid,
    pub status: TurnStatus,
    pub pending_requests: usize,
}

/// Discriminates pending user interaction categories reported before desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PendingInteractionKind {
    Approval,
    Question,
}

/// Summary of one pending user approval or question request blocking clean exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PendingInteractionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub turn_id: Uuid,
    pub request_id: Uuid,
    pub kind: PendingInteractionKind,
    pub summary: String,
}

/// Upper bound on unsaved file buffer summaries retained simultaneously by the host exit/update barrier.
pub const MAX_UNSAVED_EXIT_BUFFERS: usize = 128;

/// Summary of one unsaved in-memory file buffer registered by the renderer with the host exit and update barriers.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UnsavedFileBufferSummary {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub execution_root_key: Option<String>,
    pub workspace_name: Option<String>,
    pub relative_path: String,
    #[serde(default)]
    pub has_conflict: bool,
    #[serde(default)]
    pub missing_on_disk: bool,
}

/// Summary of one active interactive terminal session blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveTerminalSummary {
    pub terminal_id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub title: String,
    pub shell: String,
}

/// Discriminates local mutating Git operations reported before confirming desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum LocalGitWriteKind {
    Stage,
    Unstage,
    Commit,
    SwitchBranch,
    CreateBranch,
}

/// Summary of one in-flight local Git write operation blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveLocalGitWriteSummary {
    pub operation_id: String,
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub kind: LocalGitWriteKind,
    pub detail: Option<String>,
}

/// Summary of one in-flight external MCP tool invocation blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveMcpToolCallSummary {
    pub call_id: String,
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
}

/// Summary of one active or queued CLI install/upgrade/uninstall task blocking silent desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveInstallerTaskSummary {
    pub task_id: String,
    pub target_id: String,
    pub display_name: String,
    pub action: InstallAction,
    pub stage: InstallStage,
}

/// Snapshot of active turns, pending interactions, unsaved editor buffers, active terminal
/// sessions, in-flight worktree creations, checkpoint restores, local Git writes, remote Git
/// deliveries, context compactions, in-flight MCP tool calls, and installer tasks queried by
/// the desktop exit and update barriers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RuntimeExitSummary {
    pub shutting_down: bool,
    pub active_turns: Vec<ActiveTurnSummary>,
    pub pending_interactions: Vec<PendingInteractionSummary>,
    #[serde(default)]
    pub unsaved_files: Vec<UnsavedFileBufferSummary>,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveWorktreeCreationSummary>>", optional)]
    pub active_worktree_creations: Vec<ActiveWorktreeCreationSummary>,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveCheckpointRestoreSummary>>", optional)]
    pub active_checkpoint_restores: Vec<ActiveCheckpointRestoreSummary>,
    pub active_git_deliveries: Vec<ActiveGitDeliverySummary>,
    #[serde(default)]
    pub active_compactions: Vec<ActiveCompactionSummary>,
    #[serde(default)]
    #[ts(as = "Option<usize>", optional)]
    pub active_mcp_servers: usize,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveTerminalSummary>>", optional)]
    pub active_terminals: Vec<ActiveTerminalSummary>,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveLocalGitWriteSummary>>", optional)]
    pub active_local_git_writes: Vec<ActiveLocalGitWriteSummary>,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveMcpToolCallSummary>>", optional)]
    pub active_mcp_tool_calls: Vec<ActiveMcpToolCallSummary>,
    #[serde(default)]
    #[ts(as = "Option<Vec<ActiveInstallerTaskSummary>>", optional)]
    pub active_installer_tasks: Vec<ActiveInstallerTaskSummary>,
}

impl RuntimeExitSummary {
    /// Returns whether any active turn, pending interaction, unsaved file buffer, active terminal,
    /// in-flight worktree creation, checkpoint restore, local Git write, remote Git delivery,
    /// context compaction, in-flight MCP tool call, or installer task requires exit confirmation.
    /// Idle connected external MCP servers do not trigger confirmation on their own.
    pub fn has_pending_work(&self) -> bool {
        !self.active_turns.is_empty()
            || !self.pending_interactions.is_empty()
            || !self.unsaved_files.is_empty()
            || !self.active_worktree_creations.is_empty()
            || !self.active_checkpoint_restores.is_empty()
            || !self.active_git_deliveries.is_empty()
            || !self.active_compactions.is_empty()
            || !self.active_terminals.is_empty()
            || !self.active_local_git_writes.is_empty()
            || !self.active_mcp_tool_calls.is_empty()
            || !self.active_installer_tasks.is_empty()
    }
}

/// Describes one unfinished turn reconciled to `interrupted` when reopening the database.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ReconciledTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub previous_status: TurnStatus,
    pub has_native_session: bool,
}
