//! Tauri IPC command handlers for pull-request status inspection, creation pre-flight checks,
//! duplicate-safe PR creation, per-thread PR links, and reverse PR-to-linked-thread lookup.

use pamu_agent_runtime::pull_requests::{
    BranchPullRequestStatus, BranchPullRequestStatusRequest, CreatePullRequestRequest,
    CreatePullRequestResult, PreparePullRequestRequest, PreparePullRequestResult,
    PullRequestLinkedThread, PullRequestLinkedThreadsRequest, PullRequestService,
    ThreadPullRequestLink,
};
use tauri::State;
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};

/// Returns the current branch's pull-request status, review decision, and deduplicated CI checks.
#[tauri::command]
pub async fn pr_get_branch_status(
    _main: MainWindow,
    pull_requests: State<'_, PullRequestService>,
    request: BranchPullRequestStatusRequest,
) -> HostResult<BranchPullRequestStatus> {
    pull_requests
        .get_branch_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Runs pre-flight readiness checks and resolves default base branch and title suggestions for PR creation.
#[tauri::command]
pub async fn pr_prepare_create(
    _main: MainWindow,
    pull_requests: State<'_, PullRequestService>,
    request: PreparePullRequestRequest,
) -> HostResult<PreparePullRequestResult> {
    pull_requests
        .prepare_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a pull request (or returns `opened_existing` if an open PR already exists for the branch).
#[tauri::command]
pub async fn pr_create(
    _main: MainWindow,
    pull_requests: State<'_, PullRequestService>,
    request: CreatePullRequestRequest,
) -> HostResult<CreatePullRequestResult> {
    pull_requests
        .create_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all persisted pull-request links associated with a local thread.
#[tauri::command]
pub async fn pr_list_thread_links(
    _main: MainWindow,
    pull_requests: State<'_, PullRequestService>,
    thread_id: Uuid,
) -> HostResult<Vec<ThreadPullRequestLink>> {
    pull_requests
        .list_thread_pull_requests(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all non-deleted local threads linked to the specified pull request for one-click navigation.
#[tauri::command]
pub async fn pr_list_linked_threads(
    _main: MainWindow,
    pull_requests: State<'_, PullRequestService>,
    request: PullRequestLinkedThreadsRequest,
) -> HostResult<Vec<PullRequestLinkedThread>> {
    pull_requests
        .list_pull_request_linked_threads(request)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        pr_get_branch_status,
        pr_prepare_create,
        pr_create,
        pr_list_thread_links,
        pr_list_linked_threads,
    ]
);
