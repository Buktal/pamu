//! Runtime Tauri IPC command handlers for native session operations: context compaction,
//! thread fork, native session discovery/import, read-only native subagent inspection/cancellation,
//! multi-binding session inspection, and cross-provider context handoff/switch.

use pamu_agent_runtime::{
    AgentRuntime, ManagedWorktreeService,
    session_ops::{
        CancelSubagentRequest, CommitProviderSwitchRequest, CommitProviderSwitchResult,
        CompactThreadRequest, CompactThreadResult, ForkThreadRequest, ForkThreadResult,
        ImportNativeSessionsRequest, ImportNativeSessionsResult, ListNativeSessionsRequest,
        ListNativeSessionsResult, ListThreadSubagentsResult, ProviderSwitchPreview,
        ProviderSwitchPreviewRequest, ThreadContextHandoffRecord, ThreadSessionBinding,
        ThreadSubagentDetail,
    },
};
use tauri::State;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};

/// Triggers manual or queued context compaction on `request.thread_id`.
#[tauri::command]
pub async fn agent_compact_thread(
    main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: CompactThreadRequest,
) -> HostResult<CompactThreadResult> {
    runtime
        .compact_thread(request)
        .await
        .map_err(|err| HostCommandError::from_runtime_app(main.app_handle(), err))
}

/// Cancels an active or queued context compaction on `thread_id`.
#[tauri::command]
pub async fn agent_cancel_thread_compaction(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<()> {
    runtime
        .cancel_thread_compaction(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Forks a thread at its latest state or a specific historical turn, optionally inside a new managed worktree.
#[tauri::command]
pub async fn agent_fork_thread(
    main: MainWindow,
    worktrees: State<'_, ManagedWorktreeService>,
    request: ForkThreadRequest,
) -> HostResult<ForkThreadResult> {
    worktrees
        .fork_thread(request)
        .await
        .map_err(|err| HostCommandError::from_runtime_app(main.app_handle(), err))
}

/// Lists external native sessions discoverable for a configured provider instance.
#[tauri::command]
pub async fn agent_list_native_sessions(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: ListNativeSessionsRequest,
) -> HostResult<ListNativeSessionsResult> {
    runtime
        .list_native_sessions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Batch-imports selected external native sessions into Pamu threads.
#[tauri::command]
pub async fn agent_import_native_sessions(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: ImportNativeSessionsRequest,
) -> HostResult<ImportNativeSessionsResult> {
    runtime
        .import_native_sessions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all native subagent summaries for `thread_id` alongside its exact total count.
#[tauri::command]
pub async fn agent_list_thread_subagents(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<ListThreadSubagentsResult> {
    runtime
        .list_thread_subagents(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Loads one native subagent summary plus its retained read-only detail trace items.
#[tauri::command]
pub async fn agent_get_thread_subagent_detail(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    subagent_id: Uuid,
) -> HostResult<ThreadSubagentDetail> {
    runtime
        .get_thread_subagent_detail(thread_id, subagent_id)
        .await
        .map_err(HostCommandError::from)
}

/// Requests cancellation of one active native subagent when supported by the provider.
#[tauri::command]
pub async fn agent_cancel_thread_subagent(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: CancelSubagentRequest,
) -> HostResult<()> {
    runtime
        .cancel_thread_subagent(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all active and historical native session bindings for `thread_id`.
#[tauri::command]
pub async fn agent_list_thread_session_bindings(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<Vec<ThreadSessionBinding>> {
    runtime
        .list_thread_session_bindings(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all persisted cross-provider context handoff audit records for `thread_id`.
#[tauri::command]
pub async fn agent_list_thread_context_handoffs(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<Vec<ThreadContextHandoffRecord>> {
    runtime
        .list_thread_context_handoffs(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Loads one persisted cross-provider context handoff record including its verbatim carried text.
#[tauri::command]
pub async fn agent_get_thread_context_handoff(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    handoff_id: Uuid,
) -> HostResult<ThreadContextHandoffRecord> {
    runtime
        .get_thread_context_handoff(thread_id, handoff_id)
        .await
        .map_err(HostCommandError::from)
}

/// Previews routing and context handoff impact before switching a thread's provider instance.
#[tauri::command]
pub async fn agent_preview_provider_switch(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: ProviderSwitchPreviewRequest,
) -> HostResult<ProviderSwitchPreview> {
    runtime
        .preview_provider_switch(request)
        .await
        .map_err(HostCommandError::from)
}

/// Atomically commits a pending provider instance switch on `request.thread_id`.
#[tauri::command]
pub async fn agent_commit_provider_switch(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: CommitProviderSwitchRequest,
) -> HostResult<CommitProviderSwitchResult> {
    runtime
        .commit_provider_switch(request)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_compact_thread,
        agent_cancel_thread_compaction,
        agent_fork_thread,
        agent_list_native_sessions,
        agent_import_native_sessions,
        agent_list_thread_subagents,
        agent_get_thread_subagent_detail,
        agent_cancel_thread_subagent,
        agent_list_thread_session_bindings,
        agent_list_thread_context_handoffs,
        agent_get_thread_context_handoff,
        agent_preview_provider_switch,
        agent_commit_provider_switch,
    ]
);
