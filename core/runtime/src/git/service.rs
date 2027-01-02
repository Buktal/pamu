//! Host-independent sibling `GitService` owning local `git` CLI execution, cached repository
//! resolution, per-repository local CLI write serialization, status/diff/commit/branch/push
//! commands, and debounced `.git` watching.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, RwLock as StdRwLock},
};

use tokio::sync::{OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{
    GitError, RuntimeError,
    git_delivery::{
        ActiveGitDeliveryRegistry, GitPushBounds, GitPushBranchRequest, GitPushPreview,
        GitPushPreviewRequest, GitRemoteFetchRequest, GitRemotePullRequest, GitRemoteSyncResult,
        LocalPrGitContext, PushInvalidationTargets,
    },
    workspace::{ExecutionRoot, ResolvedExecutionRoot, WorkspaceRoots, normalize_identity_key},
    worktrees::WorktreeRemovalGate,
};

use super::{
    branch,
    cli::{GitBinaryPolicy, GitCli, run_git_blocking},
    commit, diff,
    locks::GitLockCoordinator,
    remote, remote_delivery, status,
    types::{
        GitBranchListResult, GitChangedEvent, GitCommitRequest, GitCommitResult, GitDiffResult,
        GitDiffScope, GitPushBranchResult, GitStatusSnapshot, GitStatusSummary,
        GitUnavailableReason,
    },
    watcher::GitMetadataWatcher,
};

/// Broadcast channel capacity for debounced `GitChangedEvent` notifications.
const GIT_EVENT_CAPACITY: usize = 64;

/// Async callback notified whenever a watched or mutated Git worktree changes its branch orientation.
pub(crate) type WorktreeBranchSyncHook =
    Arc<dyn Fn(PathBuf, Option<String>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Sync callback notified with remote URLs and branches after a controlled push succeeds.
pub(crate) type PushSucceededHook = Arc<dyn Fn(&PushInvalidationTargets) + Send + Sync>;

/// Shared interior state backing cloned `GitService` sibling handles.
pub(crate) struct GitServiceInner {
    pub(crate) cli: Arc<GitCli>,
    pub(super) workspace_roots: WorkspaceRoots,
    removal_gate: Arc<WorktreeRemovalGate>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    push_bounds: StdRwLock<GitPushBounds>,
    pub(crate) locks: Arc<GitLockCoordinator>,
    events_tx: broadcast::Sender<GitChangedEvent>,
    branch_sync_hook: Arc<StdRwLock<Option<WorktreeBranchSyncHook>>>,
    push_succeeded_hook: StdRwLock<Option<PushSucceededHook>>,
    watcher: GitMetadataWatcher,
}

/// Host-independent sibling service coordinating local `git` CLI operations, per-repo CLI write
/// serialization, and debounced `.git` metadata watching.
#[derive(Clone)]
pub struct GitService {
    pub(crate) inner: Arc<GitServiceInner>,
}

impl GitService {
    /// Creates a standalone `GitService` using `policy` and `workspace_roots`.
    pub fn new(policy: GitBinaryPolicy, workspace_roots: WorkspaceRoots) -> Self {
        Self::with_shared_dependencies(
            Arc::new(GitCli::new(policy)),
            workspace_roots,
            Arc::new(WorktreeRemovalGate::default()),
            Arc::new(ActiveGitDeliveryRegistry::default()),
            GitPushBounds::default(),
            Arc::new(GitLockCoordinator::default()),
        )
    }

    /// Creates a `GitService` coordinated with a shared `Arc<GitCli>`, `WorktreeRemovalGate`,
    /// `ActiveGitDeliveryRegistry`, explicit push bounds, and `GitLockCoordinator`.
    pub(crate) fn with_shared_dependencies(
        cli: Arc<GitCli>,
        workspace_roots: WorkspaceRoots,
        removal_gate: Arc<WorktreeRemovalGate>,
        delivery_registry: Arc<ActiveGitDeliveryRegistry>,
        push_bounds: GitPushBounds,
        locks: Arc<GitLockCoordinator>,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(GIT_EVENT_CAPACITY);
        let branch_sync_hook = Arc::new(StdRwLock::new(None));
        let watcher = GitMetadataWatcher::new(events_tx.clone(), Arc::clone(&branch_sync_hook));
        Self {
            inner: Arc::new(GitServiceInner {
                cli,
                workspace_roots,
                removal_gate,
                delivery_registry,
                push_bounds: StdRwLock::new(push_bounds),
                locks,
                events_tx,
                branch_sync_hook,
                push_succeeded_hook: StdRwLock::new(None),
                watcher,
            }),
        }
    }

    /// Overrides timeout and per-stream output bounds used by `push_git_branch`.
    pub fn set_push_bounds(&self, bounds: GitPushBounds) {
        *self.inner.push_bounds.write().expect("lock poisoned") = bounds;
    }

    /// Registers a callback invoked after a controlled push succeeds so PR caches can invalidate.
    pub(crate) fn set_push_succeeded_hook(&self, hook: PushSucceededHook) {
        *self
            .inner
            .push_succeeded_hook
            .write()
            .expect("lock poisoned") = Some(hook);
    }

    /// Registers an async callback synchronizing thread `worktree_branch` records when a worktree changes branches.
    pub(crate) fn set_worktree_branch_sync_hook(&self, hook: WorktreeBranchSyncHook) {
        *self.inner.branch_sync_hook.write().expect("lock poisoned") = Some(hook);
    }

    /// Returns the shared active remote delivery registry coordinating push/PR exit barriers.
    pub(crate) fn delivery_registry(&self) -> Arc<ActiveGitDeliveryRegistry> {
        Arc::clone(&self.inner.delivery_registry)
    }

    /// Returns a weak async shutdown callback stopping any active metadata watcher without retaining a reference cycle.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade().map(|inner| GitService { inner });
            Box::pin(async move {
                if let Some(service) = upgraded {
                    service.stop_watcher().await;
                }
            })
        }
    }

    /// Returns a weak async workspace-removal callback stopping the watcher if it observes the removed workspace.
    pub(crate) fn weak_workspace_removed_callback(
        &self,
    ) -> impl Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move |workspace_id| {
            let upgraded = weak.upgrade().map(|inner| GitService { inner });
            Box::pin(async move {
                if let Some(service) = upgraded {
                    service.stop_watcher_if_watching(workspace_id).await;
                }
            })
        }
    }

    /// Subscribes to debounced `GitChangedEvent` notifications emitted by the active metadata watcher.
    pub fn subscribe_changed(&self) -> broadcast::Receiver<GitChangedEvent> {
        self.inner.events_tx.subscribe()
    }

    /// Switches the active Git metadata watcher to a validated `ExecutionRoot`, tearing down any prior watcher.
    pub async fn watch_execution_root(
        &self,
        target: Option<ExecutionRoot>,
    ) -> Result<(), RuntimeError> {
        let resolved = match target {
            Some(root) => Some(
                self.inner
                    .workspace_roots
                    .resolve_execution_root(root)
                    .await?,
            ),
            None => None,
        };
        self.inner
            .watcher
            .watch(resolved, self.inner.cli.clone())
            .await
    }

    /// Stops any active Git metadata watcher cleanly.
    pub async fn stop_watcher(&self) {
        self.inner.watcher.stop().await;
    }

    /// Stops the active watcher only if it currently observes `workspace_id`.
    pub async fn stop_watcher_if_watching(&self, workspace_id: Uuid) {
        self.inner.watcher.stop_if_watching(workspace_id).await;
    }

    /// Stops the active watcher if it currently observes `execution_root_key`.
    pub(crate) async fn stop_watcher_for_execution_root(&self, execution_root_key: &str) {
        self.inner
            .watcher
            .stop_if_watching_execution_root(execution_root_key)
            .await;
    }

    /// Reads an aggregated Git status snapshot for `target`.
    pub async fn status(&self, target: ExecutionRoot) -> Result<GitStatusSnapshot, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let workspace_id = root.workspace_id;
        let execution_path = root.execution_path.clone();
        let resolved = self
            .run_blocking("git resolve task failed", {
                let ws = execution_path.clone();
                move |cli| Ok(cli.resolve_repository(&ws))
            })
            .await?;

        let repo = match resolved {
            Ok(repo) => repo,
            Err(reason) => {
                return Ok(GitStatusSnapshot {
                    workspace_id,
                    worktree_path: root.worktree_path,
                    execution_root_key: root.execution_root_key,
                    summary: GitStatusSummary::unavailable(reason),
                    unstaged: Vec::new(),
                    staged: Vec::new(),
                });
            }
        };

        let worktree_path = root.worktree_path;
        let execution_root_key = root.execution_root_key;
        let mut snapshot = self
            .run_blocking("git status task failed", move |cli| {
                status::collect_status_for_resolved(&cli, workspace_id, &repo)
            })
            .await?;
        snapshot.worktree_path = worktree_path;
        snapshot.execution_root_key = execution_root_key;
        Ok(snapshot)
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path`.
    pub async fn diff(
        &self,
        target: ExecutionRoot,
        path: String,
        scope: GitDiffScope,
    ) -> Result<GitDiffResult, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path;
        self.run_blocking("git diff task failed", move |cli| {
            diff::collect_file_diff(&cli, &execution_path, &path, scope)
        })
        .await
    }

    /// Lists local Git branches for `target`.
    pub async fn list_branches(
        &self,
        target: ExecutionRoot,
    ) -> Result<GitBranchListResult, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let workspace_id = root.workspace_id;
        let execution_path = root.execution_path;
        self.run_blocking("git list branches task failed", move |cli| {
            branch::list_workspace_branches(&cli, workspace_id, &execution_path)
        })
        .await
    }

    /// Executes a status-returning local Git mutation under the short per-repo CLI write mutex and attaches execution-root metadata.
    async fn run_status_write<F>(
        &self,
        target: ExecutionRoot,
        task_label: &'static str,
        operation: F,
    ) -> Result<GitStatusSnapshot, RuntimeError>
    where
        F: FnOnce(&GitCli, Uuid, &Path) -> Result<GitStatusSnapshot, RuntimeError> + Send + 'static,
    {
        self.run_write(target, task_label, move |cli, root| {
            let mut snapshot = operation(&cli, root.workspace_id, &root.execution_path)?;
            snapshot.worktree_path = root.worktree_path;
            snapshot.execution_root_key = root.execution_root_key;
            Ok(snapshot)
        })
        .await
    }

    /// Stages files in `target`, serialized per physical repository.
    pub async fn stage_files(
        &self,
        target: ExecutionRoot,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, "git stage task failed", move |cli, id, root| {
            commit::stage_workspace_files(cli, id, root, &paths)
        })
        .await
    }

    /// Unstages files in `target`, serialized per physical repository.
    pub async fn unstage_files(
        &self,
        target: ExecutionRoot,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, "git unstage task failed", move |cli, id, root| {
            commit::unstage_workspace_files(cli, id, root, &paths)
        })
        .await
    }

    /// Discards working-tree edits or removes untracked files for validated `paths` in `target`.
    pub async fn discard_files(
        &self,
        target: ExecutionRoot,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, "git discard task failed", move |cli, id, root| {
            commit::discard_workspace_files(cli, id, root, &paths)
        })
        .await
    }

    /// Saves working-tree changes onto the Git stash stack in `target`.
    pub async fn stash_push(
        &self,
        target: ExecutionRoot,
        message: Option<String>,
        include_untracked: bool,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(
            target,
            "git stash push task failed",
            move |cli, id, root| {
                commit::stash_push_workspace_changes(
                    cli,
                    id,
                    root,
                    message.as_deref(),
                    include_untracked,
                )
            },
        )
        .await
    }

    /// Pops the latest Git stash entry onto `target`.
    pub async fn stash_pop(
        &self,
        target: ExecutionRoot,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(
            target,
            "git stash pop task failed",
            commit::stash_pop_workspace_changes,
        )
        .await
    }

    /// Fetches remote refs with `--prune` lock-free under the active delivery cancellation barrier.
    pub async fn fetch_remote(
        &self,
        request: GitRemoteFetchRequest,
    ) -> Result<GitRemoteSyncResult, RuntimeError> {
        let operation_id = resolve_operation_id(request.operation_id.as_deref());
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path);
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let removal_guard = self
            .inner
            .removal_gate
            .enter_operation(&resolved_root.execution_path)?;

        let report = remote_delivery::run_fetch_for_resolved_root(
            Arc::clone(&self.inner.cli),
            Arc::clone(&self.inner.delivery_registry),
            &resolved_root,
            operation_id,
        )
        .await;
        drop(removal_guard);
        let report = report?;

        if report.should_notify_changed {
            self.emit_git_changed(&resolved_root, report.repo_root_str, &report.result.summary);
        }
        Ok(report.result)
    }

    /// Runs a two-phase cancellable `git pull` (lock-free fetch, short `git_dir`-locked integration).
    pub async fn pull_remote(
        &self,
        request: GitRemotePullRequest,
    ) -> Result<GitRemoteSyncResult, RuntimeError> {
        let operation_id = resolve_operation_id(request.operation_id.as_deref());
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path);
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let removal_guard = self
            .inner
            .removal_gate
            .enter_operation(&resolved_root.execution_path)?;

        let report = remote_delivery::run_pull_for_resolved_root(
            Arc::clone(&self.inner.cli),
            Arc::clone(&self.inner.locks),
            Arc::clone(&self.inner.delivery_registry),
            &resolved_root,
            operation_id,
            request.strategy,
        )
        .await;
        drop(removal_guard);
        let report = report?;

        if report.should_notify_changed {
            self.emit_git_changed(&resolved_root, report.repo_root_str, &report.result.summary);
        }
        Ok(report.result)
    }

    /// Commits changes in `request`'s execution root, serialized per physical repository.
    pub async fn commit(&self, request: GitCommitRequest) -> Result<GitCommitResult, RuntimeError> {
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (result, resolved_root) = self
            .run_write(target, "git commit task failed", move |cli, root| {
                let result = commit::commit_workspace_changes(
                    &cli,
                    root.workspace_id,
                    &root.execution_path,
                    &request.message,
                    request.include_unstaged,
                    request.paths.as_deref(),
                    request.amend,
                )?;
                Ok((result, root))
            })
            .await?;
        let repo_root = result.summary.repo_root.clone().unwrap_or_default();
        self.emit_git_changed(&resolved_root, repo_root, &result.summary);
        Ok(result)
    }

    /// Previews target remote, branch mapping, default-branch warning, redacted remote URL,
    /// and up to 50 pending commits before pushing.
    pub async fn preview_git_push(
        &self,
        request: GitPushPreviewRequest,
    ) -> Result<GitPushPreview, RuntimeError> {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(ExecutionRoot::new(
                request.workspace_id,
                request.worktree_path,
            ))
            .await?;
        let execution_path = root.execution_path;
        let remote_override = request.remote_override;
        self.run_blocking("git preview push task failed", move |cli| {
            let repo = cli
                .resolve_repository(&execution_path)
                .map_err(diff::unavailable_reason_to_error)?;
            remote::preview_workspace_push(&cli, &repo.repo_root, remote_override.as_deref())
        })
        .await
    }

    /// Executes a controlled non-force Git branch push under an active-delivery exit barrier,
    /// decoupled from local CLI write serialization and Agent turns, reusing user-native Git/SSH credentials.
    pub async fn push_git_branch(
        &self,
        request: GitPushBranchRequest,
    ) -> Result<GitPushBranchResult, RuntimeError> {
        let expected_branch = request.expected_branch.trim().to_string();
        if expected_branch.is_empty()
            || expected_branch.starts_with('-')
            || expected_branch.chars().any(char::is_control)
        {
            return Err(RuntimeError::Git(GitError::PushFailed(
                "Invalid expected branch name for Git push".into(),
            )));
        }

        let operation_id = resolve_operation_id(request.operation_id.as_deref());
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let removal_guard = self
            .inner
            .removal_gate
            .enter_operation(&resolved_root.execution_path)?;
        let bounds = *self.inner.push_bounds.read().expect("lock poisoned");

        let report = remote_delivery::run_push_for_resolved_root(
            Arc::clone(&self.inner.cli),
            Arc::clone(&self.inner.delivery_registry),
            bounds,
            &resolved_root,
            &request,
            operation_id,
            &expected_branch,
        )
        .await;
        drop(removal_guard);
        let report = report?;

        if let Some(invalidation) = report.invalidation.as_ref() {
            self.notify_push_succeeded(invalidation);
        }
        if report.result.ok {
            self.emit_git_changed(&resolved_root, report.repo_root_str, &report.result.summary);
        }
        Ok(report.result)
    }

    /// Signals cancellation for an in-flight controlled `git push`, reclaiming its process tree.
    pub fn cancel_git_push(&self, operation_id: &str) -> bool {
        self.inner.delivery_registry.cancel(operation_id)
    }

    /// Signals cancellation for an in-flight controlled `git fetch` or `git pull`, reclaiming its process tree.
    pub fn cancel_git_remote_sync(&self, operation_id: &str) -> bool {
        self.inner.delivery_registry.cancel(operation_id)
    }

    /// Collects pure-local Git metadata needed by `PullRequestService` without network I/O.
    pub(crate) async fn collect_pr_git_context(
        &self,
        target: ExecutionRoot,
        target_remote_override: Option<String>,
    ) -> Result<
        (
            ResolvedExecutionRoot,
            Result<LocalPrGitContext, GitUnavailableReason>,
        ),
        RuntimeError,
    > {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let execution_path = root.execution_path.clone();
        let context = self
            .run_blocking("git pr context task failed", move |cli| {
                let repo = match cli.resolve_repository(&execution_path) {
                    Ok(repo) => repo,
                    Err(reason) => return Ok(Err(reason)),
                };
                Ok(Ok(remote::collect_local_pr_git_context(
                    &cli,
                    &repo.repo_root,
                    target_remote_override.as_deref(),
                )?))
            })
            .await?;
        Ok((root, context))
    }

    /// Invokes the optional post-push cache invalidation hook without holding any lock.
    fn notify_push_succeeded(&self, targets: &PushInvalidationTargets) {
        let hook = self
            .inner
            .push_succeeded_hook
            .read()
            .expect("lock poisoned")
            .clone();
        if let Some(hook) = hook {
            hook(targets);
        }
    }

    /// Invokes the optional worktree branch sync hook without holding any lock across `.await`.
    pub(super) async fn notify_worktree_branch_sync(
        &self,
        worktree_path: PathBuf,
        branch: Option<String>,
    ) {
        let hook = self
            .inner
            .branch_sync_hook
            .read()
            .expect("lock poisoned")
            .clone();
        if let Some(hook) = hook {
            hook(worktree_path, branch).await;
        }
    }

    /// Broadcasts a `GitChangedEvent` after a successful mutating Git operation.
    pub(super) fn emit_git_changed(
        &self,
        resolved_root: &ResolvedExecutionRoot,
        repo_root: String,
        summary: &GitStatusSummary,
    ) {
        let revision = self.inner.watcher.next_revision();
        let _ = self.inner.events_tx.send(GitChangedEvent {
            workspace_id: resolved_root.workspace_id,
            worktree_path: resolved_root.worktree_path.clone(),
            execution_root_key: resolved_root.execution_root_key.clone(),
            repo_root,
            current_branch: summary.current_branch.clone(),
            detached_head: summary.detached_head,
            revision,
        });
    }

    /// Invalidates cached repository geometries and broadcasts `GitChangedEvent` after a sibling
    /// service (such as managed worktree merge-back) mutates a workspace's main checkout.
    pub(crate) fn notify_main_checkout_changed(
        &self,
        workspace_id: Uuid,
        workspace_path: &Path,
        repo_root: &Path,
        current_branch: Option<String>,
        detached_head: bool,
    ) {
        self.inner.cli.invalidate_repo_cache(repo_root);
        self.inner.cli.invalidate_repo_cache(workspace_path);
        let canonical_main =
            dunce::canonicalize(workspace_path).unwrap_or_else(|_| workspace_path.to_path_buf());
        let execution_root_key = normalize_identity_key(&canonical_main.to_string_lossy());
        let revision = self.inner.watcher.next_revision();
        let _ = self.inner.events_tx.send(GitChangedEvent {
            workspace_id,
            worktree_path: None,
            execution_root_key,
            repo_root: repo_root.to_string_lossy().into_owned(),
            current_branch,
            detached_head,
            revision,
        });
    }

    /// Acquires the short per-worktree `git_dir` mutex preventing concurrent local `git` CLI writes
    /// from racing on `index.lock`, guarded against concurrent worktree removal. (Checkpoints use a
    /// separate `checkpoint_capture_locks` tier.)
    pub(crate) async fn acquire_repo_write_lock(
        &self,
        target: ExecutionRoot,
    ) -> Result<
        (
            ResolvedExecutionRoot,
            crate::worktrees::RemovalOperationGuard,
            OwnedMutexGuard<()>,
        ),
        RuntimeError,
    > {
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let removal_guard = self
            .inner
            .removal_gate
            .enter_operation(&resolved_root.execution_path)?;
        let (_common_dir_key, git_dir_key) = self
            .resolve_git_lock_keys(&resolved_root.execution_path)
            .await;
        let dir_guard = self.inner.locks.lock_git_dir(&git_dir_key).await;
        Ok((resolved_root, removal_guard, dir_guard))
    }

    /// Runs a blocking Git command on Tokio's blocking pool with unified join-error mapping.
    pub(super) async fn run_blocking<T, F>(
        &self,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>) -> Result<T, RuntimeError> + Send + 'static,
    {
        let cli = self.inner.cli.clone();
        run_git_blocking(task_label, move || operation(cli)).await
    }

    /// Executes a mutating local Git subprocess under the per-worktree `git_dir` lock and
    /// `WorktreeRemovalGate`.
    pub(super) async fn run_write<T, F>(
        &self,
        target: ExecutionRoot,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>, ResolvedExecutionRoot) -> Result<T, RuntimeError> + Send + 'static,
    {
        let (resolved_root, _removal_guard, _dir_guard) =
            self.acquire_repo_write_lock(target).await?;
        self.run_blocking(task_label, move |cli| operation(cli, resolved_root))
            .await
    }

    /// Executes a local branch mutation (`switch_branch`, `create_branch`, `delete_branch`) under
    /// strict `read_common_dir -> branch -> git_dir` lock ordering and `WorktreeRemovalGate`.
    pub(super) async fn run_branch_scoped_dir_write<T, F>(
        &self,
        target: ExecutionRoot,
        branch_name: &str,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>, ResolvedExecutionRoot) -> Result<T, RuntimeError> + Send + 'static,
    {
        let root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let _removal_guard = self
            .inner
            .removal_gate
            .enter_operation(&root.execution_path)?;
        let (common_key, git_dir_key) = self.resolve_git_lock_keys(&root.execution_path).await;
        let _common_read = self.inner.locks.read_common_dir(&common_key).await;
        let trimmed = branch_name.trim();
        let _branch_guard = if trimmed.is_empty() {
            None
        } else {
            Some(self.inner.locks.lock_branch(&common_key, trimmed).await)
        };
        let _dir_guard = self.inner.locks.lock_git_dir(&git_dir_key).await;
        self.run_blocking(task_label, move |cli| operation(cli, root))
            .await
    }

    /// Resolves `(common_dir_key, git_dir_key)` for `workspace_path`, falling back to workspace identity outside Git repos.
    pub(super) async fn resolve_git_lock_keys(&self, workspace_path: &Path) -> (String, String) {
        self.inner
            .cli
            .resolve_repository_async(workspace_path)
            .await
            .map(|repo| {
                (
                    normalize_identity_key(&repo.git_common_dir.to_string_lossy()),
                    normalize_identity_key(&repo.git_dir.to_string_lossy()),
                )
            })
            .unwrap_or_else(|_| {
                let fallback = fallback_workspace_scope_key(workspace_path);
                (fallback.clone(), fallback)
            })
    }
}

/// Returns the caller-supplied `operation_id` when non-blank, otherwise mints a fresh UUID v4.
fn resolve_operation_id(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}

/// Computes the normalized workspace identity key used when a directory is not inside a Git repository.
fn fallback_workspace_scope_key(workspace_path: &Path) -> String {
    let (_, key, _) =
        crate::workspace::identity_key_for_stored_path(&workspace_path.to_string_lossy());
    key
}
