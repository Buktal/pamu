//! Tauri IPC command handlers for local workspace file search, `@` reference validation,
//! single-level lazy directory listing, 8 MiB read-only file preview, and expanded-directory watching.

use tauri::State;
use uuid::Uuid;

use pamu_agent_runtime::{
    ExecutionRoot,
    model::WorkspaceReference,
    workspace_files::{
        WorkspaceDirectoryListing, WorkspaceFilePreview, WorkspaceFileSearchResponse,
        WorkspaceFileWriteResult, WorkspaceFilesService, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
};

use super::{HostCommandError, HostResult, MainWindow};

/// Searches files and directories inside a validated execution root for `@` completion.
#[tauri::command]
pub async fn agent_search_workspace_files(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    query: String,
    force_rescan: Option<bool>,
    limit: Option<usize>,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceFileSearchResponse> {
    workspace_files
        .search_files_in_root(
            ExecutionRoot::new(workspace_id, worktree_path),
            query,
            force_rescan.unwrap_or(false),
            limit,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Batch-validates structured workspace references inside a validated execution root before turn submission.
#[tauri::command]
pub async fn agent_validate_workspace_references(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    references: Vec<WorkspaceReference>,
    worktree_path: Option<String>,
) -> HostResult<Vec<WorkspaceReferenceValidation>> {
    workspace_files
        .validate_references_in_root(ExecutionRoot::new(workspace_id, worktree_path), references)
        .await
        .map_err(HostCommandError::from)
}

/// Lists direct children of one directory inside a validated execution root under the unified path boundary.
#[tauri::command]
pub async fn agent_list_workspace_directory(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_dir: Option<String>,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceDirectoryListing> {
    workspace_files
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
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_path: String,
    worktree_path: Option<String>,
) -> HostResult<WorkspaceFilePreview> {
    workspace_files
        .read_file_preview(
            ExecutionRoot::new(workspace_id, worktree_path),
            relative_path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Atomically writes one UTF-8 text file (<= 2 MiB) inside a validated execution root with CAS revision checks.
#[tauri::command]
pub async fn agent_write_workspace_file(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    request: WriteWorkspaceFileRequest,
) -> HostResult<WorkspaceFileWriteResult> {
    workspace_files
        .write_file(request)
        .await
        .map_err(HostCommandError::from)
}

/// Synchronizes on-demand non-recursive directory watches for the currently expanded folders of an execution root.
#[tauri::command]
pub async fn agent_watch_workspace_directories(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Option<Uuid>,
    relative_dirs: Vec<String>,
    worktree_path: Option<String>,
) -> HostResult<()> {
    workspace_files
        .watch_execution_root_directories(
            workspace_id.map(|id| ExecutionRoot::new(id, worktree_path)),
            relative_dirs,
        )
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_search_workspace_files,
        agent_validate_workspace_references,
        agent_list_workspace_directory,
        agent_read_workspace_file_preview,
        agent_write_workspace_file,
        agent_watch_workspace_directories,
    ]
);
