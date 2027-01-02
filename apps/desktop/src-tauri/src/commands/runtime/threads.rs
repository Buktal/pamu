//! Runtime Tauri IPC command handlers for thread CRUD, search, archive/delete workflows,
//! execution settings, and native file export.

use std::{fs, io, path::Path};

use pamu_agent_runtime::{
    CommandFailureCode, RuntimeError, ThreadSearchQuery, ThreadSearchResponse,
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
use pamu_platform::{
    fs_atomic::write_bytes_atomic,
    paths::{canonicalize_future_path, is_symlink_or_name_surrogate, is_within_canonical_root},
};
use tauri::{Manager, State};
use uuid::Uuid;

pub use pamu_agent_runtime::model::ThreadExecutionSettingsPatch;

use crate::{
    commands::{
        HostCommandError, HostResult, MainWindow, dialogs::pick_save_file_path,
        entry::run_blocking_command,
    },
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

/// Validates that a thread export target path lies outside Pamu's canonical `<data_dir>` and is
/// not an existing symlink, NTFS name-surrogate reparse point, or directory.
pub(crate) fn validate_thread_export_target(target_path: &Path, data_dir: &Path) -> HostResult<()> {
    match fs::symlink_metadata(target_path) {
        Ok(meta) => {
            if meta.is_dir() || is_symlink_or_name_surrogate(target_path, &meta).unwrap_or(true) {
                return Err(HostCommandError::host(
                    CommandFailureCode::InvalidPath,
                    stage::HOST,
                    "导出目标不能是目录或符号链接，请选择普通文件路径",
                ));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(HostCommandError::host(
                CommandFailureCode::InvalidPath,
                stage::HOST,
                "无法校验导出目标路径状态",
            ));
        }
    }
    let canonical_data_dir = canonicalize_future_path(data_dir).map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::InvalidPath,
            stage::HOST,
            "无法校验 Pamu 数据目录边界",
        )
    })?;
    let canonical_target = canonicalize_future_path(target_path).map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::InvalidPath,
            stage::HOST,
            "导出目标路径无效，请重新选择保存位置",
        )
    })?;
    if is_within_canonical_root(&canonical_data_dir, &canonical_target) {
        return Err(HostCommandError::host(
            CommandFailureCode::InvalidPath,
            stage::HOST,
            "不允许将对话导出文件保存到 Pamu 内部数据目录中",
        ));
    }
    Ok(())
}

/// Validates `target_path` outside `data_dir` and atomically writes `bytes` via `write_bytes_atomic`.
pub(crate) fn write_validated_thread_export(
    target_path: &Path,
    data_dir: &Path,
    bytes: &[u8],
) -> HostResult<()> {
    validate_thread_export_target(target_path, data_dir)?;
    write_bytes_atomic(target_path, bytes)
        .map_err(|error| HostCommandError::from(RuntimeError::from(error)))
}

/// Exports one thread's complete history to Markdown or JSON at a user-selected native Save path.
/// Opens the OS save dialog before loading full thread turns, rejects targets inside `<data_dir>`
/// or symlink targets, and writes atomically off the async worker thread.
#[tauri::command]
pub async fn agent_export_thread(
    main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
    format: ThreadExportFormat,
) -> HostResult<ThreadExportResult> {
    let runtime = host.require_services()?.runtime.clone();
    let suggested_file_name = runtime
        .suggested_thread_export_file_name(thread_id, format)
        .await
        .map_err(HostCommandError::from)?;

    let (filter_label, extension) = match format {
        ThreadExportFormat::Markdown => ("Markdown", "md"),
        ThreadExportFormat::Json => ("JSON", "json"),
    };
    let target_path = pick_save_file_path(
        &main,
        &suggested_file_name,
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
            turn_count: 0,
            bytes_written: 0,
        });
    };

    let data_dir = main.app_handle().path().app_data_dir().map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::IoError,
            stage::STORAGE,
            "无法确定 Pamu 用户数据目录",
        )
    })?;
    let precheck_target = target_path.clone();
    let precheck_data_dir = data_dir.clone();
    run_blocking_command(
        CommandFailureCode::InvalidPath,
        stage::HOST,
        "校验导出目标路径失败",
        move || validate_thread_export_target(&precheck_target, &precheck_data_dir),
    )
    .await?;

    let exported = runtime
        .export_thread_content(thread_id, format)
        .await
        .map_err(HostCommandError::from)?;

    let bytes = exported.content.into_bytes();
    let bytes_len = bytes.len() as u64;
    let write_target = target_path.clone();
    run_blocking_command(
        CommandFailureCode::IoError,
        stage::HOST,
        "写入对话导出文件失败",
        move || write_validated_thread_export(&write_target, &data_dir, &bytes),
    )
    .await?;

    Ok(ThreadExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        format,
        turn_count: exported.turn_count,
        bytes_written: bytes_len,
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
