//! Composition root initializing `AgentRuntime` alongside its sibling deep-module services
//! (`TerminalManager`, `GitService`, `PullRequestService`, `WorkspaceFilesService`,
//! `AttachmentService`, `ManagedWorktreeService`, `CheckpointService`, `ScheduledTaskService`,
//! and `TextGenerationService`) from one immutable build.

use std::{future::Future, pin::Pin, sync::Arc};

use crate::{
    attachments::AttachmentService,
    checkpoints::{CheckpointPolicy, CheckpointService},
    git::{GitBinaryPolicy, GitService, cli::GitCli, locks::GitLockCoordinator},
    git_delivery::{ActiveGitDeliveryRegistry, GitPushBounds},
    model::ExitBlockerSource,
    pull_requests::{PullRequestProviderRegistry, PullRequestService},
    scheduled_tasks::{ScheduledTaskPolicy, ScheduledTaskService},
    terminal::{TerminalManager, TerminalPolicy},
    text_generation::TextGenerationService,
    workspace_files::WorkspaceFilesService,
    worktrees::{ExecutionRootWatcherControl, ManagedWorktreeService, WorktreePolicy},
};

use super::{
    AgentRuntime, RuntimeOptions,
    hooks::{CheckpointLifecycleHook, LifecycleHooks, SiblingBindings},
};

/// Coordinates stopping Git/workspace-file watchers and clearing checkpoint backoff state
/// for an execution root prior to managed worktree removal.
struct CompositeExecutionRootWatcherControl {
    git: GitService,
    workspace_files: WorkspaceFilesService,
    checkpoints: CheckpointService,
}

impl ExecutionRootWatcherControl for CompositeExecutionRootWatcherControl {
    /// Stops active watchers and removes checkpoint timeout backoff entries for `execution_root_key`.
    fn stop_watchers_for_execution_root<'a>(
        &'a self,
        execution_root_key: &'a str,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            self.git
                .stop_watcher_for_execution_root(execution_root_key)
                .await;
            self.workspace_files
                .stop_watcher_for_execution_root(execution_root_key);
            self.checkpoints
                .clear_timeout_backoff_for_root_key(execution_root_key);
        })
    }

    /// Invalidates `GitCli` repo cache and broadcasts `GitChangedEvent` for the main checkout.
    fn notify_main_checkout_git_changed(
        &self,
        workspace_id: uuid::Uuid,
        workspace_path: &std::path::Path,
        repo_root: &std::path::Path,
        current_branch: Option<String>,
        detached_head: bool,
    ) {
        self.git.notify_main_checkout_changed(
            workspace_id,
            workspace_path,
            repo_root,
            current_branch,
            detached_head,
        );
    }
}

/// Configurable policies injected when opening the full `RuntimeServices` sibling bundle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuntimeServicesOptions {
    pub runtime: RuntimeOptions,
    pub git_binary: GitBinaryPolicy,
    pub terminal: TerminalPolicy,
    pub worktree: WorktreePolicy,
    pub checkpoint: CheckpointPolicy,
    pub scheduled_task: ScheduledTaskPolicy,
}

/// Sibling handles opened together from a single SQLite store.
/// `AgentRuntime` owns conversation core while terminal, Git, pull requests, workspace files,
/// attachment staging, managed worktrees, workspace checkpoints, scheduled tasks, and stateless
/// text generation operate as independent sibling modules sharing registered workspace roots and
/// coordinated lifecycle hooks.
#[derive(Clone)]
pub struct RuntimeServices {
    pub runtime: AgentRuntime,
    pub terminals: TerminalManager,
    pub git: GitService,
    pub pull_requests: PullRequestService,
    pub workspace_files: WorkspaceFilesService,
    pub attachments: AttachmentService,
    pub worktrees: ManagedWorktreeService,
    pub checkpoints: CheckpointService,
    pub scheduled_tasks: ScheduledTaskService,
    pub text_generation: TextGenerationService,
}

/// Borrowed sibling service handles needed to construct runtime lifecycle hooks.
struct RuntimeLifecycleHookRefs<'a> {
    workspace_files: &'a WorkspaceFilesService,
    scheduled_tasks: &'a ScheduledTaskService,
    checkpoints: &'a CheckpointService,
    worktrees: &'a ManagedWorktreeService,
    delivery_registry: &'a Arc<ActiveGitDeliveryRegistry>,
    git: &'a GitService,
    terminals: &'a TerminalManager,
    text_generation: &'a TextGenerationService,
}

/// Builds shutdown and workspace-removed lifecycle hooks across all sibling services.
fn build_runtime_lifecycle_hooks(refs: RuntimeLifecycleHookRefs<'_>) -> LifecycleHooks {
    let clear_watches = refs.workspace_files.weak_shutdown_callback();
    let cancel_text_gen = refs.text_generation.weak_shutdown_callback();
    let mut lifecycle_hooks = LifecycleHooks::default();
    lifecycle_hooks.push_shutdown(Arc::new(move || {
        clear_watches();
        cancel_text_gen();
        Box::pin(async {})
    }));
    lifecycle_hooks.push_shutdown(Arc::new(refs.scheduled_tasks.weak_shutdown_callback()));
    lifecycle_hooks.push_shutdown(Arc::new(refs.checkpoints.weak_shutdown_callback()));
    lifecycle_hooks.push_shutdown(Arc::new(refs.worktrees.weak_shutdown_callback()));
    lifecycle_hooks.push_shutdown(Arc::new(refs.delivery_registry.weak_shutdown_callback()));
    lifecycle_hooks.push_shutdown(Arc::new(refs.git.weak_shutdown_callback()));
    lifecycle_hooks.push_shutdown(Arc::new(refs.terminals.weak_shutdown_callback()));
    lifecycle_hooks.push_workspace_removing(Arc::new(
        refs.scheduled_tasks.weak_workspace_removing_callback(),
    ));
    lifecycle_hooks
        .push_workspace_removing(Arc::new(refs.terminals.weak_workspace_removing_callback()));
    lifecycle_hooks.push_workspace_removed(Arc::new(refs.git.weak_workspace_removed_callback()));
    lifecycle_hooks.push_workspace_removed(Arc::new(
        refs.workspace_files.weak_workspace_removed_callback(),
    ));
    lifecycle_hooks
        .push_threads_inactivated(refs.scheduled_tasks.weak_threads_inactivated_callback());
    lifecycle_hooks
}

/// Connects cross-service git branch-sync and push-succeeded callbacks.
fn wire_git_runtime_hooks(
    runtime: &AgentRuntime,
    git: &GitService,
    pull_requests: &PullRequestService,
) {
    let runtime_for_branch_sync = runtime.clone();
    git.set_worktree_branch_sync_hook(Arc::new(move |worktree_path, branch| {
        let runtime = runtime_for_branch_sync.clone();
        Box::pin(async move {
            let _ = runtime
                .sync_worktree_branch_for_path(&worktree_path, branch.as_deref())
                .await;
        })
    }));
    git.set_push_succeeded_hook(pull_requests.weak_push_succeeded_hook());
}

/// Wires all 9 sibling services onto an unsealed `AgentRuntime` and seals its `SiblingBindings` once.
pub(super) fn assemble_runtime_services(
    runtime: AgentRuntime,
    options: RuntimeServicesOptions,
    pull_request_registry: PullRequestProviderRegistry,
    mut extra_exit_blockers: Vec<Arc<dyn ExitBlockerSource>>,
    override_checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
) -> RuntimeServices {
    let workspace_roots = runtime.workspace_roots();
    let removal_gate = runtime.worktree_removal_gate();
    let shared_git_cli = Arc::new(GitCli::new(options.git_binary));
    let shared_git_locks = Arc::new(GitLockCoordinator::default());

    let delivery_registry = Arc::new(ActiveGitDeliveryRegistry::default());
    let terminals = TerminalManager::with_removal_gate(
        options.terminal,
        workspace_roots.clone(),
        Arc::clone(&removal_gate),
    );
    let git = GitService::with_shared_dependencies(
        Arc::clone(&shared_git_cli),
        workspace_roots.clone(),
        Arc::clone(&removal_gate),
        Arc::clone(&delivery_registry),
        GitPushBounds::default(),
        Arc::clone(&shared_git_locks),
    );
    let pull_requests =
        PullRequestService::with_registry(runtime.clone(), git.clone(), pull_request_registry);
    let text_generation = TextGenerationService::new(
        runtime.clone(),
        workspace_roots.clone(),
        Arc::clone(&shared_git_cli),
    );
    let workspace_files = WorkspaceFilesService::new(workspace_roots);
    let attachments = AttachmentService::from_manager(
        runtime.attachment_manager(),
        runtime.attachment_write_gate(),
    );
    let checkpoints = CheckpointService::new(
        options.checkpoint,
        Arc::clone(&shared_git_cli),
        Arc::clone(&shared_git_locks),
        runtime.clone(),
        Arc::clone(&removal_gate),
    );
    let watcher_control: Arc<dyn ExecutionRootWatcherControl> =
        Arc::new(CompositeExecutionRootWatcherControl {
            git: git.clone(),
            workspace_files: workspace_files.clone(),
            checkpoints: checkpoints.clone(),
        });
    let worktrees = ManagedWorktreeService::with_shared_dependencies(
        options.worktree,
        Arc::clone(&shared_git_cli),
        Arc::clone(&shared_git_locks),
        runtime.clone(),
        terminals.clone(),
        removal_gate,
        watcher_control,
    );
    let scheduled_tasks = ScheduledTaskService::new(
        options.scheduled_task,
        runtime.inner.store.clone(),
        runtime.clone(),
        worktrees.clone(),
        workspace_files.clone(),
    );

    wire_git_runtime_hooks(&runtime, &git, &pull_requests);

    let mut exit_blocker_sources: Vec<Arc<dyn ExitBlockerSource>> = vec![
        worktrees.weak_exit_blocker_source(),
        checkpoints.weak_exit_blocker_source(),
        pull_requests.weak_exit_blocker_source(),
    ];
    exit_blocker_sources.append(&mut extra_exit_blockers);

    let lifecycle_hooks = build_runtime_lifecycle_hooks(RuntimeLifecycleHookRefs {
        workspace_files: &workspace_files,
        scheduled_tasks: &scheduled_tasks,
        checkpoints: &checkpoints,
        worktrees: &worktrees,
        delivery_registry: &delivery_registry,
        git: &git,
        terminals: &terminals,
        text_generation: &text_generation,
    });

    let _ = runtime.inner.sibling_bindings.set(SiblingBindings {
        exit_blocker_sources,
        checkpoint_hook: override_checkpoint_hook
            .or_else(|| Some(checkpoints.weak_lifecycle_hook())),
        lifecycle_hooks,
    });

    RuntimeServices {
        runtime,
        terminals,
        git,
        pull_requests,
        workspace_files,
        attachments,
        worktrees,
        checkpoints,
        scheduled_tasks,
        text_generation,
    }
}
