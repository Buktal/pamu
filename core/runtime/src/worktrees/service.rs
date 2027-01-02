//! Core `ManagedWorktreeService` implementation coordinating timeout-bounded creation with
//! `git_common_dir` locking, synchronous removal gating, pruning, and shared synchronization helpers.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Weak},
};

use tokio::sync::{OwnedMutexGuard, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, broadcast};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError, TerminalManager,
    error::WorktreeError,
    git::{
        GitBinaryPolicy,
        cli::{GitCli, run_git_blocking},
        locks::GitLockCoordinator,
    },
    model::{ExitBlockerSource, RuntimeExitSummary},
    workspace::{normalize_identity_key, verify_linked_git_worktree},
};

use super::{
    WorktreePolicy,
    bootstrap::{RawWorktreeBootstrap, collect_raw_worktree_bootstrap},
    creation::{
        ActiveCreationRegistry, WorktreeAddMode, WorktreeAddSpec, allocate_bucket_dir,
        ensure_active_managed_root, rollback_failed_creation, run_cancellable_worktree_add,
    },
    fork_carry::{CarriedWorktreeTrees, apply_carried_trees_to_worktree},
    git_ops::{
        SourceRepo, choose_worktree_branch_name, probe_dirty_status, resolve_source_repo,
        resolve_start_commit_and_merge_base, set_merge_base_config, unlock_worktree_best_effort,
    },
    removal_gate::WorktreeRemovalGate,
    types::{
        CreateManagedWorktreeRequest, CreateManagedWorktreeResult, ManagedWorktreeHealth,
        ManagedWorktreeInfo, WorktreeBootstrapSummary, WorktreeCreationPhase,
        WorktreeCreationProgressEvent, WorktreeCreationRecord, WorktreeSetupHookInfo,
    },
};

/// Broadcast channel capacity for live worktree creation progress events.
const WORKTREE_PROGRESS_EVENT_CAPACITY: usize = 64;

/// Port trait decoupling `ManagedWorktreeService` from sibling filesystem/Git watchers so
/// active directory handles on an execution root are released prior to worktree removal and
/// main-checkout Git mutations propagate `GitChangedEvent` notifications.
pub(crate) trait ExecutionRootWatcherControl: Send + Sync {
    /// Stops any watcher currently observing `execution_root_key` so directory removal succeeds cleanly.
    fn stop_watchers_for_execution_root<'a>(
        &'a self,
        execution_root_key: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

    /// Invalidates cached repo geometry and emits `GitChangedEvent` after main-checkout mutation.
    fn notify_main_checkout_git_changed(
        &self,
        _workspace_id: Uuid,
        _workspace_path: &Path,
        _repo_root: &Path,
        _current_branch: Option<String>,
        _detached_head: bool,
    ) {
    }
}

/// Default no-op watcher control used when `ManagedWorktreeService` is constructed standalone.
struct NoopExecutionRootWatcherControl;

impl ExecutionRootWatcherControl for NoopExecutionRootWatcherControl {
    /// Performs no watcher teardown when no sibling watchers are wired.
    fn stop_watchers_for_execution_root<'a>(
        &'a self,
        _execution_root_key: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async {})
    }
}

/// Shared interior state backing cloned `ManagedWorktreeService` handles.
pub(crate) struct ManagedWorktreeInner {
    pub(super) policy: WorktreePolicy,
    pub(crate) cli: Arc<GitCli>,
    pub(super) runtime: AgentRuntime,
    pub(super) terminals: TerminalManager,
    pub(super) removal_gate: Arc<WorktreeRemovalGate>,
    pub(super) watcher_control: Arc<dyn ExecutionRootWatcherControl>,
    pub(super) creations: Arc<ActiveCreationRegistry>,
    pub(super) progress_tx: broadcast::Sender<WorktreeCreationProgressEvent>,
    pub(crate) git_locks: Arc<GitLockCoordinator>,
    pub(super) probe_semaphore: Arc<tokio::sync::Semaphore>,
}

/// Host-independent sibling service coordinating Pamu-managed Git worktrees.
#[derive(Clone)]
pub struct ManagedWorktreeService {
    pub(crate) inner: Arc<ManagedWorktreeInner>,
}

/// Validated parameters carried into an admitted managed worktree creation attempt.
struct AdmittedCreationContext<'a> {
    workspace_id: Uuid,
    workspace_path: &'a Path,
    active_root: &'a Path,
    source: &'a SourceRepo,
    operation_id: Uuid,
    start_commit: &'a str,
    merge_base: &'a str,
    branch_name: &'a str,
    carried_trees: Option<&'a CarriedWorktreeTrees>,
    cancel: &'a CancellationToken,
}

/// Weak `ExitBlockerSource` bridging `AgentRuntime::exit_summary` to `ManagedWorktreeService`
/// without creating a strong ownership cycle.
struct ServiceExitSummaryProvider {
    weak: Weak<ManagedWorktreeInner>,
}

impl ExitBlockerSource for ServiceExitSummaryProvider {
    /// Appends exit-barrier summaries for all currently active worktree creations.
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        let Some(inner) = self.weak.upgrade() else {
            return;
        };
        summary
            .active_worktree_creations
            .extend(inner.creations.active_exit_summaries(&|_| None));
    }
}

impl ManagedWorktreeService {
    /// Creates a `ManagedWorktreeService` sharing `removal_gate` with `runtime` and `terminals`.
    pub fn new(
        policy: WorktreePolicy,
        git_binary: GitBinaryPolicy,
        runtime: AgentRuntime,
        terminals: TerminalManager,
        removal_gate: Arc<WorktreeRemovalGate>,
    ) -> Self {
        Self::with_shared_dependencies(
            policy,
            Arc::new(GitCli::new(git_binary)),
            Arc::new(GitLockCoordinator::default()),
            runtime,
            terminals,
            removal_gate,
            Arc::new(NoopExecutionRootWatcherControl),
        )
    }

    /// Creates a `ManagedWorktreeService` wired with shared `GitCli`, `GitLockCoordinator`, and watcher control.
    pub(crate) fn with_shared_dependencies(
        policy: WorktreePolicy,
        cli: Arc<GitCli>,
        git_locks: Arc<GitLockCoordinator>,
        runtime: AgentRuntime,
        terminals: TerminalManager,
        removal_gate: Arc<WorktreeRemovalGate>,
        watcher_control: Arc<dyn ExecutionRootWatcherControl>,
    ) -> Self {
        let (progress_tx, _) = broadcast::channel(WORKTREE_PROGRESS_EVENT_CAPACITY);
        let creations = Arc::new(ActiveCreationRegistry::new(progress_tx.clone()));
        Self {
            inner: Arc::new(ManagedWorktreeInner {
                policy,
                cli,
                runtime,
                terminals,
                removal_gate,
                watcher_control,
                creations,
                progress_tx,
                git_locks,
                probe_semaphore: Arc::new(tokio::sync::Semaphore::new(
                    super::WORKTREE_PROBE_CONCURRENCY,
                )),
            }),
        }
    }

    /// Returns a weak exit-blocker source reporting active creations to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_blocker_source(&self) -> Arc<dyn ExitBlockerSource> {
        Arc::new(ServiceExitSummaryProvider {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak async shutdown hook cancelling all active worktree creations during runtime shutdown.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(inner) = upgraded {
                    inner.creations.cancel_all();
                }
            })
        }
    }

    /// Subscribes to live `WorktreeCreationProgressEvent` frames emitted during worktree creation.
    pub fn subscribe_creation_progress(
        &self,
    ) -> broadcast::Receiver<WorktreeCreationProgressEvent> {
        self.inner.progress_tx.subscribe()
    }

    /// Returns active and recently settled in-memory worktree creation records (optionally filtered by workspace).
    pub fn list_creations(&self, workspace_id: Option<Uuid>) -> Vec<WorktreeCreationRecord> {
        self.inner.creations.list(workspace_id)
    }

    /// Requests cancellation of one active worktree creation operation, returning `true` if active.
    pub fn cancel_creation(&self, operation_id: Uuid) -> bool {
        self.inner.creations.cancel(operation_id)
    }

    /// Creates one new managed worktree for `request.workspace_id` enforcing ref-collision-safe
    /// branch naming, `pamu-merge-base`, `--lock` crash tagging, 120s timeout, cancellation,
    /// and full rollback on failure.
    pub async fn create(
        &self,
        request: CreateManagedWorktreeRequest,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        self.create_cancellable(request, None).await
    }

    /// Creates one managed worktree whose cancellation token inherits from `parent_cancel`,
    /// avoiding registration races between callers (such as scheduled runs) and teardown.
    pub(crate) async fn create_cancellable(
        &self,
        request: CreateManagedWorktreeRequest,
        parent_cancel: Option<&CancellationToken>,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        self.create_cancellable_internal(request, parent_cancel, None)
            .await
    }

    /// Creates one managed worktree and materializes pre-captured `(working_tree, staged_tree)`
    /// with repository hooks suppressed and atomic rollback on any failure.
    pub(crate) async fn create_with_carried_trees(
        &self,
        request: CreateManagedWorktreeRequest,
        carried_trees: CarriedWorktreeTrees,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        self.create_cancellable_internal(request, None, Some(carried_trees))
            .await
    }

    /// Shared creation driver supporting optional parent cancellation and two-tree carry materialization.
    async fn create_cancellable_internal(
        &self,
        request: CreateManagedWorktreeRequest,
        parent_cancel: Option<&CancellationToken>,
        carried_trees: Option<CarriedWorktreeTrees>,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let active_root = self
            .inner
            .runtime
            .active_worktree_root()
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::InvalidPath,
            ))?;
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;
        let (start_commit, merge_base, branch_name) = self
            .preflight_creation(&source, request.start_ref, request.branch_name)
            .await?;
        let operation_id = request.operation_id.unwrap_or_else(Uuid::new_v4);
        let cancel_handle = self.inner.creations.start_with_parent(
            operation_id,
            request.workspace_id,
            Some(merge_base.clone()),
            Some(branch_name.clone()),
            parent_cancel,
        );

        let ctx = AdmittedCreationContext {
            workspace_id: request.workspace_id,
            workspace_path: &workspace_path,
            active_root: &active_root,
            source: &source,
            operation_id,
            start_commit: &start_commit,
            merge_base: &merge_base,
            branch_name: &branch_name,
            carried_trees: carried_trees.as_ref(),
            cancel: &cancel_handle,
        };
        self.settle_creation_outcome(operation_id, self.execute_admitted_creation(ctx).await)
    }

    /// Resolves start commit, merge-base label, and collision-free branch name before starting creation.
    async fn preflight_creation(
        &self,
        source: &SourceRepo,
        start_ref: Option<String>,
        custom_branch: Option<String>,
    ) -> Result<(String, String, String), RuntimeError> {
        // Hold shared common-dir read lock so concurrent `git config` writes cannot replace
        // `.git/config` underneath read-only ref probing on Windows NTFS.
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        self.run_blocking("worktree preflight failed", move || {
            let (commit, base) =
                resolve_start_commit_and_merge_base(&cli, &source, start_ref.as_deref())?;
            let branch =
                choose_worktree_branch_name(&cli, &source.checkout_root, custom_branch.as_deref())?;
            Ok((commit, base, branch))
        })
        .await
    }

    /// Transitions the in-memory creation record into its terminal phase and wraps the service result.
    fn settle_creation_outcome(
        &self,
        operation_id: Uuid,
        outcome: Result<(ManagedWorktreeInfo, WorktreeBootstrapSummary), RuntimeError>,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        match outcome {
            Ok((worktree, bootstrap)) => {
                self.inner
                    .creations
                    .finish_completed(operation_id, bootstrap.clone());
                Ok(CreateManagedWorktreeResult {
                    operation_id,
                    worktree,
                    bootstrap,
                })
            }
            Err(err) => {
                let phase = if matches!(err, RuntimeError::Worktree(WorktreeError::CreateCancelled))
                {
                    WorktreeCreationPhase::Cancelled
                } else {
                    WorktreeCreationPhase::Failed
                };
                self.inner.creations.finish(
                    operation_id,
                    phase,
                    Some(err.code()),
                    Some(err.summary().to_string()),
                );
                Err(err)
            }
        }
    }

    /// Executes an admitted creation: allocates paths, runs `add` + config under shared read and
    /// branch locks, drops both locks, then runs `.worktreeinclude` copy and dirty probing.
    async fn execute_admitted_creation(
        &self,
        ctx: AdmittedCreationContext<'_>,
    ) -> Result<(ManagedWorktreeInfo, WorktreeBootstrapSummary), RuntimeError> {
        let (bucket_dir, bucket, worktree_path, execution_path) = self
            .allocate_creation_paths(ctx.active_root, ctx.source)
            .await?;
        self.inner.creations.set_allocated(
            ctx.operation_id,
            ctx.branch_name.to_string(),
            worktree_path.to_string_lossy().into_owned(),
            execution_path.to_string_lossy().into_owned(),
        );

        let verified = self
            .add_configure_and_verify_worktree(&ctx, &bucket_dir, &worktree_path)
            .await?;

        let (dirty, bootstrap) = match self
            .bootstrap_and_probe_worktree(ctx.workspace_id, ctx.source, &verified)
            .await
        {
            Ok(data) => data,
            Err(err) => {
                self.rollback_creation_cleanly(
                    ctx.source,
                    &bucket_dir,
                    &worktree_path,
                    Some(ctx.branch_name),
                )
                .await;
                return Err(err);
            }
        };

        let path_str = verified.worktree_toplevel.to_string_lossy().into_owned();
        let exec_str = verified.execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);

        Ok((
            ManagedWorktreeInfo {
                workspace_id: ctx.workspace_id,
                path: path_str,
                execution_path: exec_str,
                execution_root_key: exec_key,
                bucket,
                repo_name: ctx.source.repo_name.clone(),
                branch: Some(ctx.branch_name.to_string()),
                head_oid: Some(ctx.start_commit.to_string()),
                merge_base: Some(ctx.merge_base.to_string()),
                health: ManagedWorktreeHealth::Orphan,
                locked: false,
                lock_reason: None,
                prunable: false,
                prunable_reason: None,
                has_submodules: false,
                dirty: Some(dirty),
                merged_into_target: false,
                probe_pending: false,
                threads: Vec::new(),
                active_operation_id: None,
                terminal_count: 0,
            },
            bootstrap,
        ))
    }

    /// Runs branch precheck, `git worktree add`, and optional two-tree carry under strict
    /// `worktree_admin -> read_common_dir -> branch`, drops `branch` and `read_common_dir`,
    /// writes `pamu-merge-base` under a brief `write_common_dir`, then unlocks and verifies
    /// the linked worktree under `worktree_admin -> read_common_dir`.
    async fn add_configure_and_verify_worktree(
        &self,
        ctx: &AdmittedCreationContext<'_>,
        bucket_dir: &Path,
        worktree_path: &Path,
    ) -> Result<crate::workspace::VerifiedLinkedWorktree, RuntimeError> {
        let worktree_admin_guard = self
            .lock_worktree_admin(&ctx.source.git_common_dir_key)
            .await;

        let (stage_result, created_branch) = self
            .add_and_materialize_worktree_under_locks(ctx, worktree_path)
            .await;
        if let Err(err) = stage_result {
            drop(worktree_admin_guard);
            let rollback_branch = created_branch.then_some(ctx.branch_name);
            self.rollback_creation_cleanly(ctx.source, bucket_dir, worktree_path, rollback_branch)
                .await;
            return Err(err);
        }

        let verify_res = self
            .configure_merge_base_and_verify(ctx, worktree_path)
            .await;
        drop(worktree_admin_guard);

        match verify_res {
            Ok(verified) => Ok(verified),
            Err(err) => {
                self.rollback_creation_cleanly(
                    ctx.source,
                    bucket_dir,
                    worktree_path,
                    Some(ctx.branch_name),
                )
                .await;
                Err(err)
            }
        }
    }

    /// Performs branch collision precheck, `git worktree add`, and optional two-tree materialization
    /// under the caller's `worktree_admin` guard (`worktree_admin -> read_common_dir -> branch`),
    /// returning `(result, branch_may_exist)` for rollback safety.
    async fn add_and_materialize_worktree_under_locks(
        &self,
        ctx: &AdmittedCreationContext<'_>,
        worktree_path: &Path,
    ) -> (Result<(), RuntimeError>, bool) {
        let common_read = self.read_common_dir(&ctx.source.git_common_dir_key).await;
        let branch_guard = self
            .lock_branch(&ctx.source.git_common_dir_key, ctx.branch_name)
            .await;

        let cli_check = Arc::clone(&self.inner.cli);
        let common_dir_check = ctx.source.git_common_dir.clone();
        let branch_check = ctx.branch_name.to_string();
        match self
            .run_blocking("worktree branch precheck failed", move || {
                super::git_ops::local_branch_exists(&cli_check, &common_dir_check, &branch_check)
            })
            .await
        {
            Ok(true) => {
                return (
                    Err(RuntimeError::Worktree(WorktreeError::BranchAlreadyExists)),
                    false,
                );
            }
            Ok(false) => {}
            Err(err) => return (Err(err), false),
        }

        let empty_hooks_dir = if ctx.carried_trees.is_some() {
            match tempfile::Builder::new().prefix("pamu-no-hooks-").tempdir() {
                Ok(dir) => Some(dir),
                Err(err) => return (Err(RuntimeError::from(err)), false),
            }
        } else {
            None
        };

        let add_result = run_cancellable_worktree_add(WorktreeAddSpec {
            cli: &self.inner.cli,
            source: ctx.source,
            operation_id: ctx.operation_id,
            mode: WorktreeAddMode::CreateBranch {
                branch_name: ctx.branch_name,
                start_commit: ctx.start_commit,
                no_checkout: ctx.carried_trees.is_some(),
                hooks_dir: empty_hooks_dir.as_ref().map(tempfile::TempDir::path),
            },
            worktree_path,
            timeout: self.inner.policy.create_timeout,
            cancel: ctx.cancel,
            registry: &self.inner.creations,
        })
        .await;
        drop(branch_guard);

        let result = match (add_result, ctx.carried_trees, empty_hooks_dir.as_ref()) {
            (Ok(()), Some(trees), Some(hooks_dir)) => {
                let cli = Arc::clone(&self.inner.cli);
                let wt_buf = worktree_path.to_path_buf();
                let common_dir = ctx.source.git_common_dir.clone();
                let trees = trees.clone();
                let hooks_buf = hooks_dir.path().to_path_buf();
                self.run_blocking("worktree carry apply failed", move || {
                    apply_carried_trees_to_worktree(&cli, &wt_buf, &common_dir, &trees, &hooks_buf)
                })
                .await
            }
            (res, _, _) => res,
        };
        drop(common_read);
        (result, true)
    }

    /// Writes `pamu-merge-base` under an ultra-brief `write_common_dir`, then unlocks and verifies under `read_common_dir`.
    async fn configure_merge_base_and_verify(
        &self,
        ctx: &AdmittedCreationContext<'_>,
        worktree_path: &Path,
    ) -> Result<crate::workspace::VerifiedLinkedWorktree, RuntimeError> {
        {
            let _write_guard = self.write_common_dir(&ctx.source.git_common_dir_key).await;
            let cli = Arc::clone(&self.inner.cli);
            let common_dir = ctx.source.git_common_dir.clone();
            let branch = ctx.branch_name.to_string();
            let base = ctx.merge_base.to_string();
            self.run_blocking("worktree set merge base failed", move || {
                set_merge_base_config(&cli, &common_dir, &branch, &base)
            })
            .await?;
        }

        let _common_read = self.read_common_dir(&ctx.source.git_common_dir_key).await;
        self.unlock_and_verify_worktree(ctx, worktree_path).await
    }

    /// Reserves a fresh `<active_root>/<8-hex>/<repoName>` bucket directory and computes its execution path.
    pub(super) async fn allocate_creation_paths(
        &self,
        active_root: &Path,
        source: &SourceRepo,
    ) -> Result<(PathBuf, String, PathBuf, PathBuf), RuntimeError> {
        let active_root = active_root.to_path_buf();
        let repo_name = source.repo_name.clone();
        let relative_subdir = source.relative_subdir.clone();
        self.run_blocking("worktree allocate bucket failed", move || {
            let real_root = ensure_active_managed_root(&active_root)?;
            let (bucket_dir, bucket) = allocate_bucket_dir(&real_root)?;
            let wt_path = bucket_dir.join(&repo_name);
            let exec_path = match relative_subdir {
                Some(subdir) => wt_path.join(subdir),
                None => wt_path.clone(),
            };
            Ok((bucket_dir, bucket, wt_path, exec_path))
        })
        .await
    }

    /// Clears the creation crash-lock and verifies bidirectional linked-worktree ownership.
    async fn unlock_and_verify_worktree(
        &self,
        ctx: &AdmittedCreationContext<'_>,
        worktree_path: &Path,
    ) -> Result<crate::workspace::VerifiedLinkedWorktree, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let common_dir = ctx.source.git_common_dir.clone();
        let wt_path = worktree_path.to_path_buf();
        let ws_path = ctx.workspace_path.to_path_buf();
        self.run_blocking("worktree unlock and verify failed", move || {
            unlock_worktree_best_effort(&cli, &common_dir, &wt_path);
            verify_linked_git_worktree(&ws_path, &wt_path)
                .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))
        })
        .await
    }

    /// Runs `.worktreeinclude` copy and setup hook discovery lock-free, then probes dirty status
    /// under shared `read_common_dir` so concurrent `git config` writes cannot race on Windows NTFS.
    pub(super) async fn bootstrap_and_probe_worktree(
        &self,
        workspace_id: Uuid,
        source: &SourceRepo,
        verified: &crate::workspace::VerifiedLinkedWorktree,
    ) -> Result<(super::types::WorktreeDirtySummary, WorktreeBootstrapSummary), RuntimeError> {
        let source_root = source.checkout_root.clone();
        let wt_for_bootstrap = verified.worktree_toplevel.clone();
        let raw_bootstrap = self
            .run_blocking("worktree bootstrap failed", move || {
                Ok(collect_raw_worktree_bootstrap(
                    &source_root,
                    &wt_for_bootstrap,
                ))
            })
            .await?;

        let dirty = {
            let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
            let cli = Arc::clone(&self.inner.cli);
            let wt_for_dirty = verified.worktree_toplevel.clone();
            self.run_blocking("worktree dirty probe failed", move || {
                probe_dirty_status(&cli, &wt_for_dirty)
            })
            .await?
        };

        let bootstrap = self
            .finalize_bootstrap_summary(workspace_id, raw_bootstrap)
            .await;
        Ok((dirty, bootstrap))
    }

    /// Hydrates a `RawWorktreeBootstrap` with the workspace's `auto_run_worktree_setup` preference.
    pub(super) async fn finalize_bootstrap_summary(
        &self,
        workspace_id: Uuid,
        raw: RawWorktreeBootstrap,
    ) -> WorktreeBootstrapSummary {
        let setup_hook = match raw.setup_hook {
            Some(hook) => {
                let auto_run_enabled = self
                    .inner
                    .runtime
                    .workspace_auto_run_worktree_setup(workspace_id)
                    .await;
                Some(WorktreeSetupHookInfo {
                    command: hook.command,
                    auto_run_enabled,
                })
            }
            None => None,
        };
        WorktreeBootstrapSummary {
            copied_include_files: raw.include.copied_files,
            skipped_include_files_count: raw.include.skipped_count,
            truncated_by_file_limit: raw.include.truncated_by_file_limit,
            truncated_by_byte_limit: raw.include.truncated_by_byte_limit,
            setup_hook,
            setup_diagnostic: raw.setup_diagnostic,
        }
    }

    /// Resolves `SourceRepo` metadata for `workspace_path` on Tokio's blocking pool.
    pub(super) async fn resolve_source_repo_blocking(
        &self,
        workspace_path: &Path,
    ) -> Result<SourceRepo, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let ws_path = workspace_path.to_path_buf();
        self.run_blocking("worktree resolve repo failed", move || {
            resolve_source_repo(&cli, &ws_path)
        })
        .await
    }

    /// Removes a failed creation's bucket lock-free, then cleans up admin lock, worktree metadata,
    /// and any temporary branch under strict `worktree_admin -> read_common_dir -> branch` ordering.
    /// Callers MUST drop all `GitLockCoordinator` guards before invoking rollback.
    pub(super) async fn rollback_creation_cleanly(
        &self,
        source: &SourceRepo,
        bucket_dir: &Path,
        worktree_path: &Path,
        created_branch: Option<&str>,
    ) {
        let bucket_for_fs = bucket_dir.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = super::removal::remove_entry_no_follow(&bucket_for_fs);
        })
        .await;

        let _worktree_admin = self.lock_worktree_admin(&source.git_common_dir_key).await;
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let _branch_guard = match created_branch {
            Some(branch) => Some(self.lock_branch(&source.git_common_dir_key, branch).await),
            None => None,
        };
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        let wt = worktree_path.to_path_buf();
        let branch = created_branch.map(str::to_string);
        let _ = tokio::task::spawn_blocking(move || {
            rollback_failed_creation(&cli, &source, &wt, branch.as_deref());
        })
        .await;
    }

    /// Closes bound terminals, tears down idle provider connections, and stops file/Git watchers
    /// on `execution_root_key` so directory handles are released before worktree deletion.
    pub(super) async fn teardown_execution_root_handles(
        &self,
        workspace_id: Uuid,
        execution_root_key: &str,
    ) {
        self.inner
            .terminals
            .close_for_execution_root(workspace_id, execution_root_key)
            .await;
        self.inner
            .runtime
            .teardown_idle_connections_for_execution_root(execution_root_key)
            .await;
        self.inner
            .watcher_control
            .stop_watchers_for_execution_root(execution_root_key)
            .await;
    }

    /// Acquires the repository-level `worktree_admin` mutex (highest tier of global lock DAG).
    pub(super) async fn lock_worktree_admin(&self, key: &str) -> OwnedMutexGuard<()> {
        self.inner.git_locks.lock_worktree_admin(key).await
    }

    /// Acquires a shared read guard on `key` following `worktree_admin -> common_dir`.
    pub(super) async fn read_common_dir(&self, key: &str) -> OwnedRwLockReadGuard<()> {
        self.inner.git_locks.read_common_dir(key).await
    }

    /// Acquires an exclusive write guard on `key` strictly for brief `.git/config` writes.
    pub(super) async fn write_common_dir(&self, key: &str) -> OwnedRwLockWriteGuard<()> {
        self.inner.git_locks.write_common_dir(key).await
    }

    /// Acquires a branch-tier guard for `(key, branch)` following `common_dir -> branch`.
    pub(super) async fn lock_branch(&self, key: &str, branch: &str) -> OwnedMutexGuard<()> {
        self.inner.git_locks.lock_branch(key, branch).await
    }

    /// Runs a blocking Git/filesystem task on Tokio's blocking pool with unified error mapping.
    pub(super) async fn run_blocking<T, F>(
        &self,
        label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, RuntimeError> + Send + 'static,
    {
        run_git_blocking(label, operation).await
    }
}
