//! Composition root initializing `AgentRuntime` alongside its sibling deep-module services
//! (`TerminalManager`, `GitService`, `PullRequestService`, `WorkspaceFilesService`,
//! `AttachmentService`, `ManagedWorktreeService`, `CheckpointService`) from one open.

use std::{path::Path, sync::Arc};

use pamu_provider_api::{ProviderAdapter, ProviderInstanceResolver};

use crate::{
    RuntimeError,
    attachments::AttachmentService,
    checkpoints::{CheckpointPolicy, CheckpointService},
    git::{GitBinaryPolicy, GitPushBounds, GitService},
    pull_requests::{
        ActiveGitDeliveryRegistry, GitHubCliProvider, PullRequestProvider, PullRequestService,
    },
    terminal::{TerminalManager, TerminalPolicy},
    workspace_files::WorkspaceFilesService,
    worktrees::{ManagedWorktreeService, WorktreePolicy, WorktreeRemovalGate},
};

use super::{AgentRuntime, RuntimeOptions, StorageQuotaConfig};

/// Configurable policies injected when opening the full `RuntimeServices` sibling bundle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuntimeServicesOptions {
    pub runtime: RuntimeOptions,
    pub git_binary: GitBinaryPolicy,
    pub terminal: TerminalPolicy,
    pub worktree: WorktreePolicy,
    pub checkpoint: CheckpointPolicy,
}

/// Sibling handles opened together from a single SQLite store.
/// `AgentRuntime` owns conversation core while terminal, Git, pull requests, workspace files,
/// attachment staging, managed worktrees, and workspace checkpoints operate as independent sibling
/// modules sharing registered workspace roots and coordinated lifecycle hooks.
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
}

impl RuntimeServices {
    /// Opens the session store and wires all sibling services using default production policies.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, RuntimeServicesOptions::default())
    }

    /// Opens the sibling bundle with an explicit storage quota configuration.
    pub fn open_with_quota(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            RuntimeServicesOptions {
                runtime: RuntimeOptions {
                    quota,
                    ..RuntimeOptions::default()
                },
                ..RuntimeServicesOptions::default()
            },
        )
    }

    /// Opens the sibling bundle with an explicit host `ProviderInstanceResolver` and default policies.
    pub fn open_with_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options_and_resolver(
            database_path,
            providers,
            RuntimeServicesOptions::default(),
            instance_resolver,
        )
    }

    /// Opens the sibling bundle with explicit runtime, Git, and terminal policies using the built-in default resolver.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeServicesOptions,
    ) -> Result<Self, RuntimeError> {
        let runtime = AgentRuntime::open_with_options(database_path, providers, options.runtime)?;
        Ok(Self::from_runtime(
            runtime,
            options,
            Arc::new(GitHubCliProvider::default()),
        ))
    }

    /// Opens the sibling bundle with explicit policies and an injected `PullRequestProvider`.
    pub fn open_with_pull_request_provider(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeServicesOptions,
        pull_request_provider: Arc<dyn PullRequestProvider>,
    ) -> Result<Self, RuntimeError> {
        let runtime = AgentRuntime::open_with_options(database_path, providers, options.runtime)?;
        Ok(Self::from_runtime(runtime, options, pull_request_provider))
    }

    /// Opens the sibling bundle with explicit policies and a host `ProviderInstanceResolver`.
    pub fn open_with_options_and_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeServicesOptions,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let runtime = AgentRuntime::open_with_options_and_resolver(
            database_path,
            providers,
            options.runtime,
            instance_resolver,
        )?;
        Ok(Self::from_runtime(
            runtime,
            options,
            Arc::new(GitHubCliProvider::default()),
        ))
    }

    /// Wires all sibling services and lifecycle hooks onto an already-opened `AgentRuntime`.
    fn from_runtime(
        runtime: AgentRuntime,
        options: RuntimeServicesOptions,
        pull_request_provider: Arc<dyn PullRequestProvider>,
    ) -> Self {
        let workspace_roots = runtime.workspace_roots();
        let removal_gate = Arc::new(WorktreeRemovalGate::default());
        runtime.set_worktree_removal_gate(Arc::clone(&removal_gate));

        let delivery_registry = Arc::new(ActiveGitDeliveryRegistry::default());
        let terminals = TerminalManager::with_removal_gate(
            options.terminal,
            workspace_roots.clone(),
            Arc::clone(&removal_gate),
        );
        let git = GitService::with_delivery_registry(
            options.git_binary,
            workspace_roots.clone(),
            runtime.git_write_lease_gate(),
            Arc::clone(&delivery_registry),
            GitPushBounds::default(),
        );
        let pull_requests =
            PullRequestService::new(runtime.clone(), git.clone(), pull_request_provider);
        let workspace_files = WorkspaceFilesService::new(workspace_roots);
        let attachments = AttachmentService::from_manager(
            runtime.attachment_manager(),
            runtime.attachment_write_gate(),
        );
        let worktrees = ManagedWorktreeService::new(
            options.worktree,
            options.git_binary,
            runtime.clone(),
            terminals.clone(),
            Arc::clone(&removal_gate),
        );
        let checkpoints = CheckpointService::new(
            options.checkpoint,
            options.git_binary,
            runtime.clone(),
            runtime.git_write_lease_gate(),
            removal_gate,
        );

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

        runtime.set_worktree_exit_provider(worktrees.weak_exit_summary_provider());
        runtime.set_checkpoint_exit_provider(checkpoints.weak_exit_summary_provider());
        runtime.set_git_delivery_exit_provider(pull_requests.weak_exit_summary_provider());
        runtime.set_local_git_write_exit_provider(git.weak_exit_summary_provider());
        runtime.set_terminal_exit_provider(terminals.weak_exit_summary_provider());
        runtime.set_checkpoint_lifecycle_hook(checkpoints.weak_lifecycle_hook());

        let clear_watches = workspace_files.weak_shutdown_callback();
        runtime.register_shutdown_hook(Arc::new(move || {
            clear_watches();
            Box::pin(async {})
        }));
        runtime.register_shutdown_hook(Arc::new(checkpoints.weak_shutdown_callback()));
        runtime.register_shutdown_hook(Arc::new(worktrees.weak_shutdown_callback()));
        runtime.register_shutdown_hook(Arc::new(delivery_registry.weak_shutdown_callback()));
        runtime.register_shutdown_hook(Arc::new(git.weak_shutdown_callback()));
        runtime.register_shutdown_hook(Arc::new(terminals.weak_shutdown_callback()));
        runtime.register_workspace_removed_hook(Arc::new(git.weak_workspace_removed_callback()));

        Self {
            runtime,
            terminals,
            git,
            pull_requests,
            workspace_files,
            attachments,
            worktrees,
            checkpoints,
        }
    }
}
