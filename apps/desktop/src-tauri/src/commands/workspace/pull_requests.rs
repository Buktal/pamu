//! Tauri IPC command handlers for pull-request status inspection, creation pre-flight checks,
//! duplicate-safe PR creation, per-thread PR links, and reverse PR-to-linked-thread lookup.

use pamu_agent_runtime::pull_requests::{
    BranchPullRequestStatus, BranchPullRequestStatusRequest, CheckoutPullRequestWorktreeRequest,
    CheckoutPullRequestWorktreeResult, CreatePullRequestRequest, CreatePullRequestResult,
    PreparePullRequestRequest, PreparePullRequestResult, PullRequestCheckLogRequest,
    PullRequestCheckLogResult, PullRequestLinkedThread, PullRequestLinkedThreadsRequest,
    PullRequestReviewThreadsRequest, PullRequestReviewThreadsResult, ThreadPullRequestLink,
};
use tauri::State;
use uuid::Uuid;

use crate::commands::{HostCommandError, HostResult, MainWindow};
use crate::host::DesktopHost;

/// Returns the current branch's pull-request status, review decision, and deduplicated CI checks.
#[tauri::command]
pub async fn agent_pr_get_branch_status(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: BranchPullRequestStatusRequest,
) -> HostResult<BranchPullRequestStatus> {
    host.require_services()?
        .pull_requests
        .get_branch_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Runs pre-flight readiness checks and resolves default base branch and title suggestions for PR creation.
#[tauri::command]
pub async fn agent_pr_prepare_create(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: PreparePullRequestRequest,
) -> HostResult<PreparePullRequestResult> {
    host.require_services()?
        .pull_requests
        .prepare_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a pull request (or returns `opened_existing` if an open PR already exists for the branch).
#[tauri::command]
pub async fn agent_pr_create(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: CreatePullRequestRequest,
) -> HostResult<CreatePullRequestResult> {
    host.require_services()?
        .pull_requests
        .create_pull_request(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all persisted pull-request links associated with a local thread.
#[tauri::command]
pub async fn agent_pr_list_thread_links(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    thread_id: Uuid,
) -> HostResult<Vec<ThreadPullRequestLink>> {
    host.require_services()?
        .pull_requests
        .list_thread_pull_requests(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all non-deleted local threads linked to the specified pull request for one-click navigation.
#[tauri::command]
pub async fn agent_pr_list_linked_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: PullRequestLinkedThreadsRequest,
) -> HostResult<Vec<PullRequestLinkedThread>> {
    host.require_services()?
        .pull_requests
        .list_pull_request_linked_threads(request)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches unresolved inline review comment threads for a pull request on demand.
#[tauri::command]
pub async fn agent_pr_list_review_threads(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: PullRequestReviewThreadsRequest,
) -> HostResult<PullRequestReviewThreadsResult> {
    host.require_services()?
        .pull_requests
        .list_pull_request_review_threads(request)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches a bounded tail log excerpt for a failing CI check on demand.
#[tauri::command]
pub async fn agent_pr_get_check_log(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: PullRequestCheckLogRequest,
) -> HostResult<PullRequestCheckLogResult> {
    host.require_services()?
        .pull_requests
        .get_pull_request_check_log(request)
        .await
        .map_err(HostCommandError::from)
}

/// Resolves a GitHub PR or GitLab MR by shorthand or URL, fetches its commit via controlled
/// cancellable `git fetch`, checks out into a fresh managed worktree, and optionally creates
/// and immediately links a local thread.
#[tauri::command]
pub async fn agent_pr_checkout_worktree(
    _main: MainWindow,
    host: State<'_, DesktopHost>,
    request: CheckoutPullRequestWorktreeRequest,
) -> HostResult<CheckoutPullRequestWorktreeResult> {
    let services = host.require_services()?;
    services
        .pull_requests
        .checkout_pull_request_worktree(&services.worktrees, request)
        .await
        .map_err(HostCommandError::from)
}
