//! Host-independent sibling `GitService` owning local `git` CLI execution, cached repository
//! resolution, per-repository write serialization, transient `WriteLeaseRegistry` mutual exclusion
//! across shared `repo_root` paths, status/diff/commit/branch/push commands, and debounced `.git` watching.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock, Weak},
};

use tokio::sync::{Mutex, OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{
    GitError, RuntimeError,
    model::{ActiveLocalGitWriteSummary, LocalGitWriteKind},
    pull_requests::{
        ActiveGitDeliveryRegistry, GitPushBranchRequest, GitPushBranchResult, GitPushPreview,
        GitPushPreviewRequest,
    },
    workspace::{ExecutionRoot, ResolvedExecutionRoot, WorkspaceRoots},
};

use super::{
    branch,
    cli::{GitBinaryPolicy, GitCli},
    commit, diff,
    lease::{
        ActiveLocalGitWriteGuard, ExternalWriteLeaseGuard, GitWriteLeaseGate,
        LocalGitWriteExitSummaryProvider, NoopWriteLeaseGate,
    },
    remote,
    remote_push::{self, GitPushBounds, PushInvalidationTargets},
    status,
    types::{
        GitBranchListResult, GitBranchMutationResult, GitChangedEvent, GitCommitRequest,
        GitCommitResult, GitDiffResult, GitDiffScope, GitStatusSnapshot, GitStatusSummary,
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

/// Builds the runtime error reported when a blocking Git task panics or is cancelled before completing.
fn task_failed(task: &'static str) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(task)))
}

/// Weak adapter bridging `GitService` into `AgentRuntime` without forming an ownership cycle.
struct WeakLocalGitWriteExitProvider(Weak<GitServiceInner>);

impl LocalGitWriteExitSummaryProvider for WeakLocalGitWriteExitProvider {
    /// Returns a deterministically sorted snapshot of in-flight local Git writes.
    fn active_local_git_writes(&self) -> Vec<ActiveLocalGitWriteSummary> {
        let Some(inner) = self.0.upgrade() else {
            return Vec::new();
        };
        let mut items: Vec<_> = inner
            .active_writes
            .lock()
            .expect("lock poisoned")
            .values()
            .cloned()
            .collect();
        items.sort_by(|a, b| a.operation_id.cmp(&b.operation_id));
        items
    }
}

/// Shared interior state backing cloned `GitService` sibling handles.
pub(super) struct GitServiceInner {
    cli: Arc<GitCli>,
    workspace_roots: WorkspaceRoots,
    write_lease_gate: Arc<dyn GitWriteLeaseGate>,
    delivery_registry: Arc<ActiveGitDeliveryRegistry>,
    active_writes: Arc<StdMutex<HashMap<String, ActiveLocalGitWriteSummary>>>,
    push_bounds: StdRwLock<GitPushBounds>,
    pub(super) repo_write_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    events_tx: broadcast::Sender<GitChangedEvent>,
    branch_sync_hook: Arc<StdRwLock<Option<WorktreeBranchSyncHook>>>,
    push_succeeded_hook: StdRwLock<Option<PushSucceededHook>>,
    watcher: GitMetadataWatcher,
}

/// Host-independent sibling service coordinating local `git` CLI operations, per-repo write
/// serialization, Agent write-lease mutual exclusion, and debounced `.git` metadata watching.
#[derive(Clone)]
pub struct GitService {
    pub(super) inner: Arc<GitServiceInner>,
}

impl GitService {
    /// Creates a standalone `GitService` using `policy` and `workspace_roots` with no Agent write-lease gate.
    pub fn new(policy: GitBinaryPolicy, workspace_roots: WorkspaceRoots) -> Self {
        Self::with_write_lease_gate(policy, workspace_roots, Arc::new(NoopWriteLeaseGate))
    }

    /// Creates a `GitService` coordinated with an external `GitWriteLeaseGate`.
    pub fn with_write_lease_gate(
        policy: GitBinaryPolicy,
        workspace_roots: WorkspaceRoots,
        write_lease_gate: Arc<dyn GitWriteLeaseGate>,
    ) -> Self {
        Self::with_delivery_registry(
            policy,
            workspace_roots,
            write_lease_gate,
            Arc::new(ActiveGitDeliveryRegistry::default()),
            GitPushBounds::default(),
        )
    }

    /// Creates a `GitService` coordinated with a shared `ActiveGitDeliveryRegistry` and explicit push bounds.
    pub(crate) fn with_delivery_registry(
        policy: GitBinaryPolicy,
        workspace_roots: WorkspaceRoots,
        write_lease_gate: Arc<dyn GitWriteLeaseGate>,
        delivery_registry: Arc<ActiveGitDeliveryRegistry>,
        push_bounds: GitPushBounds,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(GIT_EVENT_CAPACITY);
        let branch_sync_hook = Arc::new(StdRwLock::new(None));
        let watcher = GitMetadataWatcher::new(events_tx.clone(), Arc::clone(&branch_sync_hook));
        Self {
            inner: Arc::new(GitServiceInner {
                cli: Arc::new(GitCli::new(policy)),
                workspace_roots,
                write_lease_gate,
                delivery_registry,
                active_writes: Arc::new(StdMutex::new(HashMap::new())),
                push_bounds: StdRwLock::new(push_bounds),
                repo_write_locks: Mutex::new(HashMap::new()),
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

    /// Returns whether an active Agent write turn holds a lease on `target` or any overlapping `repo_root`.
    pub async fn is_write_lease_busy(&self, target: ExecutionRoot) -> Result<bool, RuntimeError> {
        let resolved = self
            .inner
            .workspace_roots
            .resolve_execution_root(target)
            .await?;
        let scope_key = self.resolve_repo_scope_key(&resolved.execution_path).await;
        Ok(self.inner.write_lease_gate.is_repo_busy(&scope_key).await)
    }

    /// Reads an aggregated Git status snapshot for `target` (always permitted during active write leases).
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

        let scope_key = match &resolved {
            Ok(repo) => repo.repo_lock_key.clone(),
            Err(_) => fallback_workspace_scope_key(&execution_path),
        };
        let write_lease_busy = self.inner.write_lease_gate.is_repo_busy(&scope_key).await;

        let repo = match resolved {
            Ok(repo) => repo,
            Err(reason) => {
                return Ok(GitStatusSnapshot {
                    workspace_id,
                    worktree_path: root.worktree_path,
                    execution_root_key: root.execution_root_key,
                    summary: GitStatusSummary::unavailable(reason, write_lease_busy),
                    unstaged: Vec::new(),
                    staged: Vec::new(),
                });
            }
        };

        let worktree_path = root.worktree_path;
        let execution_root_key = root.execution_root_key;
        let mut snapshot = self
            .run_blocking("git status task failed", move |cli| {
                status::collect_status_for_resolved(&cli, workspace_id, &repo, write_lease_busy)
            })
            .await?;
        snapshot.worktree_path = worktree_path;
        snapshot.execution_root_key = execution_root_key;
        Ok(snapshot)
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` (always permitted during active write leases).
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

    /// Lists local Git branches for `target` (always permitted during active write leases).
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

    /// Returns a weak exit summary provider exposing in-flight local Git writes without retaining a cycle.
    pub(crate) fn weak_exit_summary_provider(&self) -> Arc<dyn LocalGitWriteExitSummaryProvider> {
        Arc::new(WeakLocalGitWriteExitProvider(Arc::downgrade(&self.inner)))
    }

    /// Executes a status-returning local Git mutation under write-lease protection and attaches execution-root metadata.
    async fn run_status_write<F>(
        &self,
        target: ExecutionRoot,
        kind: LocalGitWriteKind,
        task_label: &'static str,
        operation: F,
    ) -> Result<GitStatusSnapshot, RuntimeError>
    where
        F: FnOnce(&GitCli, Uuid, &Path) -> Result<GitStatusSnapshot, RuntimeError> + Send + 'static,
    {
        self.run_write(target, kind, None, task_label, move |cli, root| {
            let mut snapshot = operation(&cli, root.workspace_id, &root.execution_path)?;
            snapshot.worktree_path = root.worktree_path;
            snapshot.execution_root_key = root.execution_root_key;
            Ok(snapshot)
        })
        .await
    }

    /// Stages files in `target`, serialized per physical repository and guarded by a transient write lease.
    pub async fn stage_files(
        &self,
        target: ExecutionRoot,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, LocalGitWriteKind::Stage, "git stage task failed", move |cli, id, root| {
            commit::stage_workspace_files(cli, id, root, &paths)
        })
        .await
    }

    /// Unstages files in `target`, serialized per physical repository and guarded by a transient write lease.
    pub async fn unstage_files(
        &self,
        target: ExecutionRoot,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, LocalGitWriteKind::Unstage, "git unstage task failed", move |cli, id, root| {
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
        self.run_status_write(target, LocalGitWriteKind::Discard, "git discard task failed", move |cli, id, root| {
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
        self.run_status_write(target, LocalGitWriteKind::Stash, "git stash push task failed", move |cli, id, root| {
            commit::stash_push_workspace_changes(cli, id, root, message.as_deref(), include_untracked)
        })
        .await
    }

    /// Pops the latest Git stash entry onto `target`.
    pub async fn stash_pop(&self, target: ExecutionRoot) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, LocalGitWriteKind::Stash, "git stash pop task failed", |cli, id, root| {
            commit::stash_pop_workspace_changes(cli, id, root)
        })
        .await
    }

    /// Fetches remote refs with `--prune` for `target`.
    pub async fn fetch_remote(
        &self,
        target: ExecutionRoot,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, LocalGitWriteKind::Fetch, "git fetch task failed", |cli, id, root| {
            commit::fetch_workspace_remote(cli, id, root)
        })
        .await
    }

    /// Fast-forward pulls the current branch (`git pull --ff-only`) for `target`.
    pub async fn pull_remote(
        &self,
        target: ExecutionRoot,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_status_write(target, LocalGitWriteKind::Pull, "git pull task failed", |cli, id, root| {
            commit::pull_workspace_remote(cli, id, root)
        })
        .await
    }

    /// Commits changes in `request`'s execution root, serialized per physical repo and guarded by a transient write lease.
    pub async fn commit(&self, request: GitCommitRequest) -> Result<GitCommitResult, RuntimeError> {
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        self.run_write(
            target,
            LocalGitWriteKind::Commit,
            None,
            "git commit task failed",
            move |cli, root| {
                commit::commit_workspace_changes(
                    &cli,
                    root.workspace_id,
                    &root.execution_path,
                    &request.message,
                    request.include_unstaged,
                    request.paths.as_deref(),
                )
            },
        )
        .await
    }

    /// Switches branches in `target`, serialized per physical repository and guarded by a transient write lease.
    pub async fn switch_branch(
        &self,
        target: ExecutionRoot,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let wt_path = target.worktree_path.clone();
        let detail = Some(branch_name.clone());
        let result = self
            .run_write(
                target,
                LocalGitWriteKind::SwitchBranch,
                detail,
                "git switch branch task failed",
                move |cli, root| {
                    branch::switch_workspace_branch(
                        &cli,
                        root.workspace_id,
                        &root.execution_path,
                        &branch_name,
                    )
                },
            )
            .await?;
        if result.ok
            && result.did_change
            && let Some(wt) = wt_path
            && result.branch_name.is_some()
        {
            self.notify_worktree_branch_sync(PathBuf::from(wt), result.branch_name.clone())
                .await;
        }
        Ok(result)
    }

    /// Creates and switches to a local branch in `target`, serialized per repo and guarded by a transient write lease.
    pub async fn create_branch(
        &self,
        target: ExecutionRoot,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let wt_path = target.worktree_path.clone();
        let detail = Some(branch_name.clone());
        let result = self
            .run_write(
                target,
                LocalGitWriteKind::CreateBranch,
                detail,
                "git create branch task failed",
                move |cli, root| {
                    branch::create_workspace_branch(
                        &cli,
                        root.workspace_id,
                        &root.execution_path,
                        &branch_name,
                        start_point.as_deref(),
                    )
                },
            )
            .await?;
        if result.ok
            && result.did_change
            && let Some(wt) = wt_path
            && result.branch_name.is_some()
        {
            self.notify_worktree_branch_sync(PathBuf::from(wt), result.branch_name.clone())
                .await;
        }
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

    /// Executes a controlled non-force Git branch push under an execution-root write lease and
    /// active-delivery exit barrier, reusing user-native Git/SSH credentials.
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

        let operation_id = request
            .operation_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let target = ExecutionRoot::new(request.workspace_id, request.worktree_path.clone());
        let (resolved_root, _repo_guard, lease_guard) = self.acquire_write_lease(target).await?;
        let bounds = *self.inner.push_bounds.read().expect("lock poisoned");

        let report = remote_push::run_push_for_resolved_root(
            Arc::clone(&self.inner.cli),
            Arc::clone(&self.inner.delivery_registry),
            bounds,
            &resolved_root,
            &request,
            operation_id,
            &expected_branch,
        )
        .await;
        lease_guard.release().await;
        let report = report?;

        if let Some(invalidation) = report.invalidation.as_ref() {
            self.notify_push_succeeded(invalidation);
        }
        if report.result.ok {
            let _ = self.inner.events_tx.send(GitChangedEvent {
                workspace_id: resolved_root.workspace_id,
                worktree_path: resolved_root.worktree_path,
                execution_root_key: resolved_root.execution_root_key,
                repo_root: report.repo_root_str,
                current_branch: report.result.summary.current_branch.clone(),
                detached_head: report.result.summary.detached_head,
                revision: 0,
            });
        }
        Ok(report.result)
    }

    /// Signals cancellation for an in-flight controlled `git push`, reclaiming its process tree.
    pub fn cancel_git_push(&self, operation_id: &str) -> bool {
        self.inner.delivery_registry.cancel(operation_id)
    }

    /// Collects pure-local Git metadata needed by `PullRequestService` without network I/O.
    pub(crate) async fn collect_pr_git_context(
        &self,
        target: ExecutionRoot,
    ) -> Result<
        (
            ResolvedExecutionRoot,
            Result<remote::LocalPrGitContext, GitUnavailableReason>,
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
    async fn notify_worktree_branch_sync(&self, worktree_path: PathBuf, branch: Option<String>) {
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

    /// Acquires the per-repository write lock and a transient `WriteLeaseRegistry` lease scoped to canonical `repo_root`.
    pub(crate) async fn acquire_write_lease(
        &self,
        target: ExecutionRoot,
    ) -> Result<
        (
            ResolvedExecutionRoot,
            OwnedMutexGuard<()>,
            ExternalWriteLeaseGuard,
        ),
        RuntimeError,
    > {
        let resolved_root = self
            .inner
            .workspace_roots
            .resolve_execution_root_for_write(target)
            .await?;
        let (scope_key, repo_lock) = self.resolve_repo_lock(&resolved_root.execution_path).await;
        self.inner
            .write_lease_gate
            .ensure_repo_idle(&scope_key)
            .await?;
        let repo_guard = repo_lock.lock_owned().await;
        let lease_guard = self.inner.write_lease_gate.try_acquire(scope_key).await?;
        Ok((resolved_root, repo_guard, lease_guard))
    }

    /// Runs a blocking Git command on Tokio's blocking pool with unified join-error mapping.
    async fn run_blocking<T, F>(
        &self,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>) -> Result<T, RuntimeError> + Send + 'static,
    {
        let cli = self.inner.cli.clone();
        tokio::task::spawn_blocking(move || operation(cli))
            .await
            .map_err(|_| task_failed(task_label))?
    }

    /// Executes a mutating Git operation under both the per-repo write mutex and a transient external write lease,
    /// registering an auto-cleaning exit-barrier blocker for the full duration of the write.
    async fn run_write<T, F>(
        &self,
        target: ExecutionRoot,
        kind: LocalGitWriteKind,
        detail: Option<String>,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>, ResolvedExecutionRoot) -> Result<T, RuntimeError> + Send + 'static,
    {
        let workspace_id = target.workspace_id;
        let _active_guard = ActiveLocalGitWriteGuard::enter(
            Arc::clone(&self.inner.active_writes),
            workspace_id,
            kind,
            detail,
        );
        let (resolved_root, _repo_guard, lease_guard) = self.acquire_write_lease(target).await?;
        let result = self
            .run_blocking(task_label, move |cli| operation(cli, resolved_root))
            .await;
        lease_guard.release().await;
        result
    }

    /// Resolves the canonical repository scope key and weak-referenced per-repository async write mutex
    /// preventing `index.lock` races, pruning dead entries once no write operation holds them.
    pub(super) async fn resolve_repo_lock(
        &self,
        workspace_path: &Path,
    ) -> (String, Arc<Mutex<()>>) {
        let scope_key = self.resolve_repo_scope_key(workspace_path).await;
        let mut map = self.inner.repo_write_locks.lock().await;
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(&scope_key).and_then(Weak::upgrade) {
            return (scope_key, existing);
        }
        let created = Arc::new(Mutex::new(()));
        map.insert(scope_key.clone(), Arc::downgrade(&created));
        (scope_key, created)
    }

    /// Resolves the canonical `repo_root` identity key for `workspace_path`, falling back to workspace identity outside Git repos.
    async fn resolve_repo_scope_key(&self, workspace_path: &Path) -> String {
        let cli = self.inner.cli.clone();
        let ws = workspace_path.to_path_buf();
        tokio::task::spawn_blocking(move || {
            cli.resolve_repository(&ws)
                .map(|repo| repo.repo_lock_key)
                .unwrap_or_else(|_| fallback_workspace_scope_key(&ws))
        })
        .await
        .unwrap_or_else(|_| fallback_workspace_scope_key(workspace_path))
    }
}

/// Computes the normalized workspace identity key used when a directory is not inside a Git repository.
fn fallback_workspace_scope_key(workspace_path: &Path) -> String {
    let (_, key, _) =
        crate::workspace::identity_key_for_stored_path(&workspace_path.to_string_lossy());
    key
}
