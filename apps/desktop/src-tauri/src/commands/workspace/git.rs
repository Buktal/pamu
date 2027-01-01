//! Tauri IPC command handlers for local Git repository status, 8 MiB single-file diff,
//! file-level staging/unstaging, local commits, branch operations, and metadata watching.

use tauri::{State, ipc::Channel};
use uuid::Uuid;

use pamu_agent_runtime::{
    ExecutionRoot,
    git::{
        GitBranchListResult, GitBranchMutationResult, GitCloneProgressEvent,
        GitCloneRepositoryRequest, GitCloneRepositoryResult, GitCommitDiffResult,
        GitCommitFilesResult, GitCommitRequest, GitCommitResult, GitDiffResult, GitDiffScope,
        GitLogPage, GitRemoteFetchRequest, GitRemotePullRequest, GitRemoteSyncResult,
        GitStatusSnapshot,
    },
    pull_requests::{
        GitPushBranchRequest, GitPushBranchResult, GitPushPreview, GitPushPreviewRequest,
    },
};

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Returns an aggregated local Git status snapshot (summary, unstaged, staged) for `(workspace_id, worktree_path?)`.
#[tauri::command]
pub async fn agent_git_status(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .status(ExecutionRoot::new(workspace_id, worktree_path))
        .await
        .map_err(HostCommandError::from)
}

/// Returns a bounded 8 MiB single-file unified diff for `path` in `scope`.
#[tauri::command]
pub async fn agent_git_diff(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    path: String,
    scope: GitDiffScope,
    worktree_path: Option<String>,
) -> HostResult<GitDiffResult> {
    host.require_services()?
        .git
        .diff(ExecutionRoot::new(workspace_id, worktree_path), path, scope)
        .await
        .map_err(HostCommandError::from)
}

/// Stages one or more validated paths and returns the refreshed Git status snapshot.
#[tauri::command]
pub async fn agent_git_stage_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    paths: Vec<String>,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .stage_files(ExecutionRoot::new(workspace_id, worktree_path), paths)
        .await
        .map_err(HostCommandError::from)
}

/// Unstages one or more validated paths (supporting unborn repos) and returns refreshed status.
#[tauri::command]
pub async fn agent_git_unstage_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    paths: Vec<String>,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .unstage_files(ExecutionRoot::new(workspace_id, worktree_path), paths)
        .await
        .map_err(HostCommandError::from)
}

/// Discards working-tree edits or removes untracked files for validated paths and returns refreshed status.
#[tauri::command]
pub async fn agent_git_discard_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    paths: Vec<String>,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .discard_files(ExecutionRoot::new(workspace_id, worktree_path), paths)
        .await
        .map_err(HostCommandError::from)
}

/// Pushes current working-tree modifications onto the Git stash stack and returns refreshed status.
#[tauri::command]
pub async fn agent_git_stash_push(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    message: Option<String>,
    include_untracked: bool,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .stash_push(
            ExecutionRoot::new(workspace_id, worktree_path),
            message,
            include_untracked,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Pops the latest Git stash entry onto the working tree and returns refreshed status.
#[tauri::command]
pub async fn agent_git_stash_pop(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    worktree_path: Option<String>,
) -> HostResult<GitStatusSnapshot> {
    host.require_services()?
        .git
        .stash_pop(ExecutionRoot::new(workspace_id, worktree_path))
        .await
        .map_err(HostCommandError::from)
}

/// Fetches remote refs with `--prune` lock-free and returns refreshed full status.
#[tauri::command]
pub async fn agent_git_fetch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitRemoteFetchRequest,
) -> HostResult<GitRemoteSyncResult> {
    host.require_services()?
        .git
        .fetch_remote(request)
        .await
        .map_err(HostCommandError::from)
}

/// Runs a two-phase cancellable `git pull` and returns structured outcome and refreshed status.
#[tauri::command]
pub async fn agent_git_pull(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitRemotePullRequest,
) -> HostResult<GitRemoteSyncResult> {
    host.require_services()?
        .git
        .pull_remote(request)
        .await
        .map_err(HostCommandError::from)
}

/// Commits local repository changes honoring `includeUnstaged` vs `stagedOnly` subset isolation.
#[tauri::command]
pub async fn agent_git_commit(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitCommitRequest,
) -> HostResult<GitCommitResult> {
    host.require_services()?
        .git
        .commit(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all local Git branches sorted current-first then by committer timestamp.
#[tauri::command]
pub async fn agent_git_list_branches(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    worktree_path: Option<String>,
) -> HostResult<GitBranchListResult> {
    host.require_services()?
        .git
        .list_branches(ExecutionRoot::new(workspace_id, worktree_path))
        .await
        .map_err(HostCommandError::from)
}

/// Switches HEAD to an existing local branch and returns structured conflict diagnostics on failure.
#[tauri::command]
pub async fn agent_git_switch_branch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    branch_name: String,
    worktree_path: Option<String>,
) -> HostResult<GitBranchMutationResult> {
    host.require_services()?
        .git
        .switch_branch(ExecutionRoot::new(workspace_id, worktree_path), branch_name)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new local branch (optionally from `start_point`) and switches HEAD to it.
#[tauri::command]
pub async fn agent_git_create_branch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    branch_name: String,
    start_point: Option<String>,
    worktree_path: Option<String>,
) -> HostResult<GitBranchMutationResult> {
    host.require_services()?
        .git
        .create_branch(
            ExecutionRoot::new(workspace_id, worktree_path),
            branch_name,
            start_point,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Switches the active `.git` metadata watcher to `(workspace_id, worktree_path?)`, or stops when `None`.
#[tauri::command]
pub async fn agent_git_watch_workspace(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Option<Uuid>,
    worktree_path: Option<String>,
) -> HostResult<()> {
    host.require_services()?
        .git
        .watch_execution_root(workspace_id.map(|id| ExecutionRoot::new(id, worktree_path)))
        .await
        .map_err(HostCommandError::from)
}

/// Previews target remote, branch mapping, default-branch warning, and pending commits before pushing.
#[tauri::command]
pub async fn agent_git_preview_push(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitPushPreviewRequest,
) -> HostResult<GitPushPreview> {
    host.require_services()?
        .git
        .preview_git_push(request)
        .await
        .map_err(HostCommandError::from)
}

/// Executes a controlled non-force Git branch push reusing user-native Git/SSH credentials.
#[tauri::command]
pub async fn agent_git_push_branch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitPushBranchRequest,
) -> HostResult<GitPushBranchResult> {
    host.require_services()?
        .git
        .push_git_branch(request)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an in-flight controlled Git branch push and reclaims its subprocess tree.
#[tauri::command]
pub async fn agent_git_cancel_push(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    operation_id: String,
) -> HostResult<bool> {
    Ok(host.require_services()?.git.cancel_git_push(&operation_id))
}

/// Cancels an in-flight controlled Git fetch or pull and reclaims its subprocess tree.
#[tauri::command]
pub async fn agent_git_cancel_remote_sync(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    operation_id: String,
) -> HostResult<bool> {
    Ok(host
        .require_services()?
        .git
        .cancel_git_remote_sync(&operation_id))
}

/// Returns a cursor-paginated page of linear commit history for `(workspace_id, worktree_path?)`.
#[tauri::command]
pub async fn agent_git_log(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    cursor: Option<String>,
    limit: Option<u32>,
    worktree_path: Option<String>,
) -> HostResult<GitLogPage> {
    host.require_services()?
        .git
        .log(
            ExecutionRoot::new(workspace_id, worktree_path),
            cursor,
            limit,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Returns the list of changed files for a historical commit `commit_oid`.
#[tauri::command]
pub async fn agent_git_commit_files(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    commit_oid: String,
    worktree_path: Option<String>,
) -> HostResult<GitCommitFilesResult> {
    host.require_services()?
        .git
        .commit_files(ExecutionRoot::new(workspace_id, worktree_path), commit_oid)
        .await
        .map_err(HostCommandError::from)
}

/// Returns a bounded 8 MiB read-only diff for `path` in historical commit `commit_oid`.
#[tauri::command]
pub async fn agent_git_commit_diff(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    commit_oid: String,
    path: String,
    worktree_path: Option<String>,
) -> HostResult<GitCommitDiffResult> {
    host.require_services()?
        .git
        .commit_diff(
            ExecutionRoot::new(workspace_id, worktree_path),
            commit_oid,
            path,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Deletes a local Git branch (`git branch -d`, or `-D` when `force` is true) and returns structured diagnostics.
#[tauri::command]
pub async fn agent_git_delete_branch(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    workspace_id: Uuid,
    branch_name: String,
    force: bool,
    worktree_path: Option<String>,
) -> HostResult<GitBranchMutationResult> {
    host.require_services()?
        .git
        .delete_branch(
            ExecutionRoot::new(workspace_id, worktree_path),
            branch_name,
            force,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Clones a remote Git repository into a local target folder, streaming credential-redacted progress lines.
#[tauri::command]
pub async fn agent_git_clone_repository(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: GitCloneRepositoryRequest,
    on_progress: Channel<GitCloneProgressEvent>,
) -> HostResult<GitCloneRepositoryResult> {
    host.require_services()?
        .git
        .clone_repository(request, move |event| {
            let _ = on_progress.send(event);
        })
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an active Git repository clone operation by `operation_id`, returning whether an active clone was signalled.
#[tauri::command]
pub async fn agent_git_cancel_clone(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    operation_id: String,
) -> HostResult<bool> {
    Ok(host.require_services()?.git.cancel_git_clone(&operation_id))
}

/// Generates a Git commit message using stateless read-only AI text generation.
#[tauri::command]
pub async fn agent_git_generate_commit_message(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: pamu_agent_runtime::GenerateCommitMessageRequest,
) -> HostResult<pamu_agent_runtime::GeneratedCommitMessage> {
    host.require_services()?
        .text_generation
        .generate_commit_message(request)
        .await
        .map_err(HostCommandError::from)
}

/// Generates a pull request title and Markdown body using stateless read-only AI text generation.
#[tauri::command]
pub async fn agent_pr_generate_draft(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: pamu_agent_runtime::GeneratePullRequestDraftRequest,
) -> HostResult<pamu_agent_runtime::GeneratedPullRequestDraft> {
    host.require_services()?
        .text_generation
        .generate_pull_request_draft(request)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an active stateless AI text generation request by `request_id`.
#[tauri::command]
pub async fn agent_cancel_text_generation(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request_id: Uuid,
) -> HostResult<()> {
    host.require_services()?.text_generation.cancel(request_id);
    Ok(())
}
