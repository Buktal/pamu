//! Runtime Tauri IPC command handlers for thread CRUD, search, archive/delete workflows,
//! execution settings, and native file export.

use pamu_agent_runtime::{
    RuntimeError, ThreadSearchQuery, ThreadSearchResponse,
    diagnostics::stage,
    export::{ThreadExportFormat, ThreadExportResult},
    model::{
        ArchivedThreadsPage, ArchivedThreadsQuery, BatchArchiveThreadsResult,
        BatchDeleteThreadsResult, BatchThreadDeletePreview, BatchUpdateThreadTagsResult,
        CreateThread, DeleteThreadResult, Thread, ThreadDeletePreview, ThreadDraftRecord,
        UpsertThreadDraftInput,
    },
    worktrees::{CreateThreadResult, DeleteThreadOptions},
};
use tauri::State;
use uuid::Uuid;

pub use pamu_agent_runtime::model::ThreadExecutionSettingsPatch;

use crate::{
    commands::{HostCommandError, HostResult, MainWindow, dialogs::pick_save_file_path},
    host::DesktopHost,
};

/// Lists all active primary threads persisted in the local runtime store.
#[tauri::command]
pub async fn agent_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
) -> HostResult<Vec<Thread>> {
    host.require_services()?
        .runtime
        .threads()
        .await
        .map_err(HostCommandError::from)
}

/// Lists all active read-only side-chat threads anchored to `parent_thread_id`.
#[tauri::command]
pub async fn agent_list_side_chats(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    parent_thread_id: Uuid,
) -> HostResult<Vec<Thread>> {
    host.require_services()?
        .runtime
        .list_side_chats(parent_thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Loads the persisted bounded thread draft for one thread, if present.
#[tauri::command]
pub async fn agent_get_thread_draft(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<Option<ThreadDraftRecord>> {
    host.require_services()?
        .runtime
        .get_thread_draft(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Upserts a bounded thread draft for one thread into SQLite (`thread_drafts`).
#[tauri::command]
pub async fn agent_upsert_thread_draft(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: UpsertThreadDraftInput,
) -> HostResult<ThreadDraftRecord> {
    host.require_services()?
        .runtime
        .upsert_thread_draft(input)
        .await
        .map_err(HostCommandError::from)
}

/// Deletes any persisted thread draft for one thread.
#[tauri::command]
pub async fn agent_delete_thread_draft(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<bool> {
    host.require_services()?
        .runtime
        .delete_thread_draft(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Searches active (non-archived) threads across titles, prompts, and assistant responses.
#[tauri::command]
pub async fn agent_search_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    query: ThreadSearchQuery,
) -> HostResult<ThreadSearchResponse> {
    host.require_services()?
        .runtime
        .search_threads(query)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new thread bound to a workspace (supporting main directory, new managed worktree,
/// and existing managed worktree strategies) and provider instance.
#[tauri::command]
pub async fn agent_create_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    input: CreateThread,
) -> HostResult<CreateThreadResult> {
    host.require_services()?
        .worktrees
        .create_thread(input)
        .await
        .map_err(HostCommandError::from)
}

/// Renames a thread with a validated manual title (<= 120 chars) and locks it against auto-overwrite.
#[tauri::command]
pub async fn agent_rename_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    title: String,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .rename_thread(thread_id, title)
        .await
        .map_err(HostCommandError::from)
}

/// Pins or unpins an active (non-archived) thread in its workspace list.
#[tauri::command]
pub async fn agent_set_thread_pinned(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    pinned: bool,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .set_thread_pinned(thread_id, pinned)
        .await
        .map_err(HostCommandError::from)
}

/// Replaces all custom tags on a thread after trimming, validating, and case-insensitive deduplication.
#[tauri::command]
pub async fn agent_set_thread_tags(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    tags: Vec<String>,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .set_thread_tags(thread_id, tags)
        .await
        .map_err(HostCommandError::from)
}

/// Applies additive and subtractive custom tag mutations across a batch of threads.
#[tauri::command]
pub async fn agent_batch_update_thread_tags(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_ids: Vec<Uuid>,
    add_tags: Vec<String>,
    remove_tags: Vec<String>,
) -> HostResult<BatchUpdateThreadTagsResult> {
    host.require_services()?
        .runtime
        .batch_update_thread_tags(thread_ids, add_tags, remove_tags)
        .await
        .map_err(HostCommandError::from)
}

/// Archives an idle thread, automatically unpinning it and tearing down any idle provider session.
#[tauri::command]
pub async fn agent_archive_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .archive_thread(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Archives a batch of idle threads, skipping running/blocking or missing threads.
#[tauri::command]
pub async fn agent_batch_archive_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchArchiveThreadsResult> {
    host.require_services()?
        .runtime
        .batch_archive_threads(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Restores an archived thread back to its workspace's active thread list.
#[tauri::command]
pub async fn agent_restore_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .restore_thread(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists a bounded page of archived threads filtered by optional workspace, keyword, and sort order.
#[tauri::command]
pub async fn agent_archived_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    query: Option<ArchivedThreadsQuery>,
) -> HostResult<ArchivedThreadsPage> {
    host.require_services()?
        .runtime
        .list_archived_threads(query.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Lists all archived thread IDs matching `query` for on-demand batch delete and group restore.
#[tauri::command]
pub async fn agent_archived_thread_ids(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    query: Option<ArchivedThreadsQuery>,
) -> HostResult<Vec<Uuid>> {
    host.require_services()?
        .runtime
        .list_archived_thread_ids(query.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Summarizes aggregated impact before permanently deleting a batch of threads.
#[tauri::command]
pub async fn agent_preview_batch_thread_delete(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchThreadDeletePreview> {
    host.require_services()?
        .runtime
        .preview_batch_thread_delete(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Permanently deletes a batch of archived threads and runs bounded incremental vacuum.
#[tauri::command]
pub async fn agent_delete_archived_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchDeleteThreadsResult> {
    host.require_services()?
        .runtime
        .delete_archived_threads(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Permanently deletes a batch of active or archived threads and runs bounded incremental vacuum.
#[tauri::command]
pub async fn agent_delete_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchDeleteThreadsResult> {
    host.require_services()?
        .runtime
        .delete_threads(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Returns local turn count, active execution state, native session binding, and optional
/// exclusive managed worktree metadata before thread deletion.
#[tauri::command]
pub async fn agent_preview_thread_delete(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<ThreadDeletePreview> {
    host.require_services()?
        .worktrees
        .preview_thread_delete(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Safely stops any active turn/pending interaction, hard-deletes local records, reclaims SQLite
/// pages, and optionally removes an exclusive managed worktree when requested in `options`.
#[tauri::command]
pub async fn agent_delete_thread(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    options: Option<DeleteThreadOptions>,
) -> HostResult<DeleteThreadResult> {
    host.require_services()?
        .worktrees
        .delete_thread(thread_id, options.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Exports one thread's complete history to Markdown or JSON at a user-selected native Save path.
/// The host owns the OS save dialog so the renderer can never supply arbitrary filesystem targets.
#[tauri::command]
pub async fn agent_export_thread(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    format: ThreadExportFormat,
) -> HostResult<ThreadExportResult> {
    let exported = host
        .require_services()?
        .runtime
        .export_thread_content(thread_id, format)
        .await
        .map_err(HostCommandError::from)?;

    let (filter_label, extension) = match format {
        ThreadExportFormat::Markdown => ("Markdown", "md"),
        ThreadExportFormat::Json => ("JSON", "json"),
    };
    let target_path = pick_save_file_path(
        &main,
        &exported.suggested_file_name,
        filter_label,
        &[extension],
        stage::HOST,
        "无法读取导出文件保存路径",
    )
    .await?;
    let Some(target_path) = target_path else {
        return Ok(ThreadExportResult {
            saved: false,
            file_path: None,
            format,
            turn_count: exported.turn_count,
            bytes_written: 0,
        });
    };

    let bytes = exported.content.as_bytes();
    tokio::fs::write(&target_path, bytes)
        .await
        .map_err(|error| HostCommandError::from(RuntimeError::from(error)))?;

    Ok(ThreadExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        format,
        turn_count: exported.turn_count,
        bytes_written: bytes.len() as u64,
    })
}

/// Updates a thread's persisted permission mode, model, and/or reasoning effort (`apply_on_next_turn`).
#[tauri::command]
pub async fn agent_set_thread_execution_settings(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    patch: ThreadExecutionSettingsPatch,
) -> HostResult<Thread> {
    host.require_services()?
        .runtime
        .set_thread_execution_settings(
            thread_id,
            patch.permission_mode,
            patch.model_id,
            patch.reasoning_effort,
        )
        .await
        .map_err(HostCommandError::from)
}
