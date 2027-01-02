//! Tauri IPC command handlers for local workspace file search, `@` reference validation,
//! single-level lazy directory listing, 8 MiB read-only file preview, and expanded-directory watching.

use tauri::State;
use uuid::Uuid;

use pamu_agent_runtime::{
    ExecutionRoot,
    workspace_files::{
        WorkspaceDirectoryListing, WorkspaceEntryMutationResult, WorkspaceFilePreview,
        WorkspaceFileSearchResponse, WorkspaceFileWriteRequest, WorkspaceGrepRequest,
        WorkspaceGrepResponse, WorkspaceReferenceValidation,
    },
};
use pamu_provider_api::WorkspaceReference;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Searches files and directories inside a validated execution root for `@` completion.
#[tauri::command]
pub async fn agent_search_workspace_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    query: String,
    force_rescan: Option<bool>,
    limit: Option<usize>,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceFileSearchResponse> {
    host.require_services()?
        .workspace_files
        .search_files_in_root(
            ExecutionRoot::new(workspace_id, worktree_path),
            query,
            force_rescan.unwrap_or(false),
            limit,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Runs a bounded ripgrep cross-file full-text search inside a validated execution root.
#[tauri::command]
pub async fn agent_grep_workspace_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    request: WorkspaceGrepRequest,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceGrepResponse> {
    host.require_services()?
        .workspace_files
        .grep_files_in_root(ExecutionRoot::new(workspace_id, worktree_path), request)
        .await
        .map_err(HostCommandError::from)
}

/// Batch-validates structured workspace references inside a validated execution root before turn submission.
#[tauri::command]
pub async fn agent_validate_workspace_references(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    references: Vec<WorkspaceReference>,
    worktree_path: Option<String>,
) -> HostResult<Vec<WorkspaceReferenceValidation>> {
    host.require_services()?
        .workspace_files
        .validate_references_in_root(ExecutionRoot::new(workspace_id, worktree_path), references)
        .await
        .map_err(HostCommandError::from)
}

/// Lists direct children of one directory inside a validated execution root under the unified path boundary.
#[tauri::command]
pub async fn agent_list_workspace_directory(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_dir: Option<String>,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceDirectoryListing> {
    host.require_services()?
        .workspace_files
        .list_directory(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_dir,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Reads an 8 MiB hard-bounded read-only file preview inside a validated execution root.
#[tauri::command]
pub async fn agent_read_workspace_file_preview(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceFilePreview> {
    host.require_services()?
        .workspace_files
        .read_file_preview(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Atomically writes updated UTF-8 content to a contained workspace file with optimistic concurrency.
#[tauri::command]
pub async fn agent_write_workspace_file(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    request: WorkspaceFileWriteRequest,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceFilePreview> {
    host.require_services()?
        .workspace_files
        .write_file(ExecutionRoot::new(workspace_id, worktree_path), request)
        .await
        .map_err(HostCommandError::from)
}

/// Synchronizes on-demand non-recursive directory watches for the currently expanded folders of an execution root.
#[tauri::command]
pub async fn agent_watch_workspace_directories(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
    relative_dirs: Vec<String>,
    worktree_path: Option<String>,
) -> HostResult<()> {
    host.require_services()?
        .workspace_files
        .watch_execution_root_directories(
            workspace_id.map(|id| ExecutionRoot::new(id, worktree_path)),
            relative_dirs,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new empty file (creating intermediate parents if needed) inside a validated execution root.
#[tauri::command]
pub async fn agent_create_workspace_file(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceEntryMutationResult> {
    host.require_services()?
        .workspace_files
        .create_file(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new directory (creating intermediate parents if needed) inside a validated execution root.
#[tauri::command]
pub async fn agent_create_workspace_directory(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceEntryMutationResult> {
    host.require_services()?
        .workspace_files
        .create_directory(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Renames a contained file or directory inside a validated execution root without overwriting existing entries.
#[tauri::command]
pub async fn agent_rename_workspace_entry(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    from_relative_path: String,
    to_relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceEntryMutationResult> {
    host.require_services()?
        .workspace_files
        .rename_entry(
            ExecutionRoot::new(workspace_id, worktree_path),
            from_relative_path,
            to_relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Moves a contained file or directory inside a validated execution root to the OS trash.
#[tauri::command]
pub async fn agent_trash_workspace_entry(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceEntryMutationResult> {
    host.require_services()?
        .workspace_files
        .trash_entry(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Permanently deletes a contained file, symlink/junction, or directory inside a validated
/// execution root after explicit user confirmation when OS trash is unavailable.
#[tauri::command]
pub async fn agent_delete_workspace_entry_permanently(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceEntryMutationResult> {
    host.require_services()?
        .workspace_files
        .delete_entry_permanently(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}
