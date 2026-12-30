//! Runtime Tauri IPC command handlers for native session operations: context compaction,
//! thread fork, native session discovery/import, and cross-provider context handoff/switch.

use pamu_agent_runtime::session_ops::{
    CommitProviderSwitchRequest, CommitProviderSwitchResult, CompactThreadRequest,
    CompactThreadResult, ForkThreadRequest, ForkThreadResult, ImportNativeSessionsRequest,
    ImportNativeSessionsResult, ListNativeSessionsRequest, ListNativeSessionsResult,
    ProviderSwitchPreview, ProviderSwitchPreviewRequest, RewindThreadRequest, RewindThreadResult,
    ThreadContextHandoffRecord,
};
use tauri::State;
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow},
    host::DesktopHost,
};

/// Triggers manual or queued context compaction on `request.thread_id`.
#[tauri::command]
pub async fn agent_compact_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: CompactThreadRequest,
) -> HostResult<CompactThreadResult> {
    host.require_services()?
        .runtime
        .compact_thread(request)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an active or queued context compaction on `thread_id`.
#[tauri::command]
pub async fn agent_cancel_thread_compaction(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<()> {
    host.require_services()?
        .runtime
        .cancel_thread_compaction(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Forks a thread at its latest state or a specific historical turn, optionally inside a new managed worktree.
#[tauri::command]
pub async fn agent_fork_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ForkThreadRequest,
) -> HostResult<ForkThreadResult> {
    host.require_services()?
        .worktrees
        .fork_thread(request)
        .await
        .map_err(HostCommandError::from)
}

/// Non-destructively rewinds conversation history (and optionally workspace files) into a new child thread.
#[tauri::command]
pub async fn agent_rewind_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: RewindThreadRequest,
) -> HostResult<RewindThreadResult> {
    let services = host.require_services()?;
    pamu_agent_runtime::rewind_thread_with_services(
        &services.runtime,
        &services.worktrees,
        &services.checkpoints,
        request,
    )
    .await
    .map_err(HostCommandError::from)
}

/// Lists external native sessions discoverable for a configured provider instance.
#[tauri::command]
pub async fn agent_list_native_sessions(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ListNativeSessionsRequest,
) -> HostResult<ListNativeSessionsResult> {
    host.require_services()?
        .runtime
        .list_native_sessions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Batch-imports selected external native sessions into Pamu threads.
#[tauri::command]
pub async fn agent_import_native_sessions(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ImportNativeSessionsRequest,
) -> HostResult<ImportNativeSessionsResult> {
    host.require_services()?
        .runtime
        .import_native_sessions(request)
        .await
        .map_err(HostCommandError::from)
}

/// Loads one persisted cross-provider context handoff record including its verbatim carried text.
#[tauri::command]
pub async fn agent_get_thread_context_handoff(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    handoff_id: Uuid,
) -> HostResult<ThreadContextHandoffRecord> {
    host.require_services()?
        .runtime
        .get_thread_context_handoff(thread_id, handoff_id)
        .await
        .map_err(HostCommandError::from)
}

/// Previews routing and context handoff impact before switching a thread's provider instance.
#[tauri::command]
pub async fn agent_preview_provider_switch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: ProviderSwitchPreviewRequest,
) -> HostResult<ProviderSwitchPreview> {
    host.require_services()?
        .runtime
        .preview_provider_switch(request)
        .await
        .map_err(HostCommandError::from)
}

/// Atomically commits a pending provider instance switch on `request.thread_id`.
#[tauri::command]
pub async fn agent_commit_provider_switch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: CommitProviderSwitchRequest,
) -> HostResult<CommitProviderSwitchResult> {
    host.require_services()?
        .runtime
        .commit_provider_switch(request)
        .await
        .map_err(HostCommandError::from)
}
