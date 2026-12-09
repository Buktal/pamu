//! Runtime-side adapters implementing shared sibling seams (`WorkspaceRootResolver`,
//! `GitWriteLeaseGate`, `AttachmentWriteGate`) and coordinated lifecycle hooks (`shutdown`,
//! `workspace_removed`) without coupling `AgentRuntime` to concrete sibling subsystem types.

use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{AttachmentGateFuture, AttachmentManager, AttachmentWriteGate},
    checkpoints::{
        ActiveCheckpointRestoreSummary, CheckpointRestoreTxStatus, CheckpointStatus,
        InterruptedCheckpointRestore, TurnCheckpointSummary,
    },
    git::{
        ExternalLeaseReleaser, ExternalWriteLeaseGuard, GitWriteLeaseGate, LeaseAcquireFuture,
        LeaseBoolFuture, LeaseCheckFuture, LeaseReleaseFuture,
    },
    model::{ThreadChange, TurnStatus},
    pull_requests::{
        GitDeliveryExitSummaryProvider, PullRequestLinkedThread, ThreadPullRequestLink,
    },
    storage::{StoredCheckpointRef, StoredCheckpointRestoreTx, StoredTurnCheckpoint},
    support::now_epoch_millis,
    workspace::{
        ExecutionRoot, ExecutionRootFuture, WorkspaceRootFuture, WorkspaceRootResolver,
        WorkspaceRoots, resolve_validated_execution_root,
    },
};

use super::{AgentRuntime, state::RuntimeInner, write_lease::lease_key_for_thread};

/// Boxed async shutdown hook registered by a sibling service.
pub(super) type ShutdownHook =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Boxed async workspace-removal hook registered by a sibling service.
pub(super) type WorkspaceRemovedHook =
    Arc<dyn Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Registry of weak sibling callbacks invoked by `AgentRuntime` during shutdown and workspace removal.
/// Populated strictly once at composition time in `RuntimeServices::open_with_options_and_resolver`
/// (bounded to the fixed sibling set: currently 3 shutdown hooks and 1 workspace-removed hook).
#[derive(Default)]
pub(super) struct LifecycleHooks {
    shutdown: Vec<ShutdownHook>,
    workspace_removed: Vec<WorkspaceRemovedHook>,
}

impl LifecycleHooks {
    /// Registers an async callback executed before `AgentRuntime::shutdown` drains active turns.
    pub(super) fn push_shutdown(&mut self, hook: ShutdownHook) {
        self.shutdown.push(hook);
    }

    /// Registers an async callback executed after `AgentRuntime::remove_workspace` deletes a workspace.
    pub(super) fn push_workspace_removed(&mut self, hook: WorkspaceRemovedHook) {
        self.workspace_removed.push(hook);
    }

    /// Clones all registered shutdown hooks for lock-free execution.
    pub(super) fn snapshot_shutdown(&self) -> Vec<ShutdownHook> {
        self.shutdown.clone()
    }

    /// Clones all registered workspace-removed hooks for lock-free execution.
    pub(super) fn snapshot_workspace_removed(&self) -> Vec<WorkspaceRemovedHook> {
        self.workspace_removed.clone()
    }
}

/// `WorkspaceRootResolver` backed by `AgentRuntime`'s SQLite store and shutdown flag.
pub(super) struct RuntimeWorkspaceRoots {
    inner: Arc<RuntimeInner>,
}

impl RuntimeWorkspaceRoots {
    /// Wraps `inner` as a registered workspace root resolver.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl WorkspaceRootResolver for RuntimeWorkspaceRoots {
    /// Resolves a registered local workspace path for read operations.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let state = inner.state.lock().await;
            Ok(state.store.workspace(workspace_id)?.path)
        })
    }

    /// Resolves a registered local workspace path while rejecting mutations once shutdown starts.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            Ok(state.store.workspace(workspace_id)?.path)
        })
    }

    /// Validates and resolves `(workspace_id, worktree_path?)` for read operations.
    fn resolve_execution_root(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { resolve_runtime_execution_root(&inner, target, false).await })
    }

    /// Validates and resolves `(workspace_id, worktree_path?)` for writes, rejecting during shutdown.
    fn resolve_execution_root_for_write(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { resolve_runtime_execution_root(&inner, target, true).await })
    }
}

/// Resolves `(workspace_id, worktree_path?)` against SQLite workspace/thread ownership and managed roots
/// without holding the runtime mutex across filesystem syscalls.
async fn resolve_runtime_execution_root(
    inner: &Arc<RuntimeInner>,
    target: ExecutionRoot,
    for_write: bool,
) -> Result<crate::workspace::ResolvedExecutionRoot, RuntimeError> {
    let (workspace_main_path, is_known_thread_worktree) = {
        let state = inner.state.lock().await;
        if for_write {
            state.ensure_not_shutting_down()?;
        }
        let main_path = state.store.workspace(target.workspace_id)?.path;
        let is_known = match target.worktree_path.as_deref() {
            Some(wt) if !wt.trim().is_empty() => state
                .store
                .has_thread_for_workspace_worktree(target.workspace_id, std::path::Path::new(wt))?,
            _ => false,
        };
        (main_path, is_known)
    };
    let managed_roots = inner
        .worktree_roots_provider
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .managed_worktree_roots();
    tokio::task::spawn_blocking(move || {
        resolve_validated_execution_root(
            target.workspace_id,
            workspace_main_path,
            target.worktree_path.as_deref(),
            &managed_roots,
            is_known_thread_worktree,
        )
    })
    .await
    .map_err(|_| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            "execution root resolution task failed",
        )))
    })?
}

/// `GitWriteLeaseGate` and `ExternalLeaseReleaser` backed by `AgentRuntime`'s `WriteLeaseRegistry`.
pub(super) struct RuntimeGitWriteLeaseGate {
    inner: Arc<RuntimeInner>,
}

impl RuntimeGitWriteLeaseGate {
    /// Wraps `inner` as a coordinated Git write-lease gate.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl ExternalLeaseReleaser for RuntimeGitWriteLeaseGate {
    /// Deterministically releases a transient Git write lease and promotes queued Agent turns.
    fn release_async(&self, lease_id: Uuid) -> LeaseReleaseFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.release_external_write_lease_and_promote(lease_id);
        })
    }

    /// Best-effort synchronous or background release when a guard drops without `.release().await`.
    fn release_on_drop(&self, lease_id: Uuid) {
        if let Ok(mut state) = self.inner.state.try_lock() {
            state.release_external_write_lease_and_promote(lease_id);
            return;
        }
        let inner = Arc::clone(&self.inner);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut state = inner.state.lock().await;
                state.release_external_write_lease_and_promote(lease_id);
            });
        } else {
            // Dropped on a non-Tokio thread while contended: block synchronously so the lease can never leak.
            inner
                .state
                .blocking_lock()
                .release_external_write_lease_and_promote(lease_id);
        }
    }
}

impl GitWriteLeaseGate for RuntimeGitWriteLeaseGate {
    /// Returns whether any overlapping Agent write turn currently holds a lease on `scope_key`.
    fn is_repo_busy(&self, scope_key: &str) -> LeaseBoolFuture<'_> {
        let inner = Arc::clone(&self.inner);
        let key = scope_key.to_string();
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.write_leases.has_overlapping_agent_holder(&key)
        })
    }

    /// Verifies the runtime is not shutting down and no overlapping Agent write turn holds `scope_key`.
    fn ensure_repo_idle(&self, scope_key: &str) -> LeaseCheckFuture<'_> {
        let inner = Arc::clone(&self.inner);
        let key = scope_key.to_string();
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if state.write_leases.has_overlapping_agent_holder(&key) {
                return Err(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy));
            }
            Ok(())
        })
    }

    /// Acquires a transient external write lease on `scope_key` and wraps it in an RAII guard.
    fn try_acquire(&self, scope_key: String) -> LeaseAcquireFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            let lease_id = state
                .write_leases
                .try_acquire_external_lease(scope_key)
                .ok_or(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy))?;
            drop(state);
            let releaser: Arc<dyn ExternalLeaseReleaser> =
                Arc::new(RuntimeGitWriteLeaseGate::new(inner));
            Ok(ExternalWriteLeaseGuard::new(releaser, lease_id))
        })
    }
}

/// `AttachmentWriteGate` enforcing `AgentRuntime`'s shutdown and storage quota read-only barriers.
pub(super) struct RuntimeAttachmentWriteGate {
    inner: Arc<RuntimeInner>,
}

impl RuntimeAttachmentWriteGate {
    /// Wraps `inner` as an attachment staging admission gate.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl AttachmentWriteGate for RuntimeAttachmentWriteGate {
    /// Verifies the runtime is not shutting down and storage usage is within writable quota.
    fn check_writable(&self) -> AttachmentGateFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state.ensure_writable_quota()?;
            Ok(())
        })
    }
}

impl AgentRuntime {
    /// Returns a `WorkspaceRoots` handle resolving registered workspaces from this runtime's store.
    pub fn workspace_roots(&self) -> WorkspaceRoots {
        WorkspaceRoots::new(Arc::new(RuntimeWorkspaceRoots::new(Arc::clone(
            &self.inner,
        ))))
    }

    /// Returns a `GitWriteLeaseGate` coordinating local Git mutations with this runtime's write leases.
    pub(super) fn git_write_lease_gate(&self) -> Arc<dyn GitWriteLeaseGate> {
        Arc::new(RuntimeGitWriteLeaseGate::new(Arc::clone(&self.inner)))
    }

    /// Returns an `AttachmentWriteGate` enforcing this runtime's shutdown and storage quota gates.
    pub(super) fn attachment_write_gate(&self) -> Arc<dyn AttachmentWriteGate> {
        Arc::new(RuntimeAttachmentWriteGate::new(Arc::clone(&self.inner)))
    }

    /// Clones the shared `AttachmentManager` handle for sibling `AttachmentService` composition.
    pub(super) fn attachment_manager(&self) -> AttachmentManager {
        self.inner.attachments.clone()
    }

    /// Registers a weak async shutdown hook invoked after `shutting_down` is armed in `AgentRuntime::shutdown`.
    pub(super) fn register_shutdown_hook(&self, hook: ShutdownHook) {
        self.inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_shutdown(hook);
    }

    /// Registers a weak async hook invoked after `AgentRuntime::remove_workspace` deletes a workspace.
    pub(super) fn register_workspace_removed_hook(&self, hook: WorkspaceRemovedHook) {
        self.inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_workspace_removed(hook);
    }

    /// Invokes every registered sibling shutdown hook without holding `lifecycle_hooks` across `.await`.
    pub(super) async fn run_shutdown_hooks(&self) {
        let hooks = self
            .inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot_shutdown();
        for hook in hooks {
            hook().await;
        }
    }

    /// Invokes every registered sibling workspace-removed hook without holding `lifecycle_hooks` across `.await`.
    pub(super) async fn run_workspace_removed_hooks(&self, workspace_id: Uuid) {
        let hooks = self
            .inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot_workspace_removed();
        for hook in hooks {
            hook(workspace_id).await;
        }
    }

    /// Installs the weak provider supplying active checkpoint restore summaries to `exit_summary()`.
    pub(crate) fn set_checkpoint_exit_provider(
        &self,
        provider: Arc<dyn CheckpointExitSummaryProvider>,
    ) {
        *self
            .inner
            .checkpoint_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Installs the weak provider supplying active remote Git delivery summaries to `exit_summary()`.
    pub(crate) fn set_git_delivery_exit_provider(
        &self,
        provider: Arc<dyn GitDeliveryExitSummaryProvider>,
    ) {
        *self
            .inner
            .git_delivery_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Installs the weak provider supplying in-flight local Git write summaries to `exit_summary()`.
    pub(crate) fn set_local_git_write_exit_provider(
        &self,
        provider: Arc<dyn crate::git::LocalGitWriteExitSummaryProvider>,
    ) {
        *self
            .inner
            .local_git_write_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Installs the weak provider supplying running terminal session summaries to `exit_summary()`.
    pub(crate) fn set_terminal_exit_provider(
        &self,
        provider: Arc<dyn crate::terminal::TerminalExitSummaryProvider>,
    ) {
        *self
            .inner
            .terminal_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Upserts one persisted thread-to-pull-request link for a visible local thread.
    pub(crate) async fn upsert_thread_pull_request(
        &self,
        record: &ThreadPullRequestLink,
    ) -> Result<ThreadPullRequestLink, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(record.thread_id)?;
        let _ = state.store.thread(record.thread_id)?;
        state.store.upsert_thread_pull_request(record)
    }

    /// Lists all persisted pull requests associated with a visible local thread.
    pub(crate) async fn list_thread_pull_requests(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadPullRequestLink>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let _ = state.store.thread(thread_id)?;
        state.store.list_thread_pull_requests(thread_id)
    }

    /// Reverse-looks up all visible non-deleted local threads linked to `(host, repository_key, pr_number)`.
    pub(crate) async fn list_pull_request_linked_threads(
        &self,
        workspace_id: Option<Uuid>,
        host: &str,
        repository_key: &str,
        pr_number: u64,
    ) -> Result<Vec<PullRequestLinkedThread>, RuntimeError> {
        let state = self.inner.state.lock().await;
        let mut linked = state.store.list_pull_request_linked_threads(
            workspace_id,
            host,
            repository_key,
            pr_number,
        )?;
        linked.retain(|entry| !state.deleting_threads.contains(&entry.thread_id));
        Ok(linked)
    }

    /// Installs the weak checkpoint lifecycle hook invoked at turn boundaries and thread/workspace deletions.
    pub(crate) fn set_checkpoint_lifecycle_hook(&self, hook: Arc<dyn CheckpointLifecycleHook>) {
        *self
            .inner
            .checkpoint_hook
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(hook);
    }

    /// Clones the currently installed checkpoint lifecycle hook, if any.
    pub(in crate::runtime) fn checkpoint_lifecycle_hook(
        &self,
    ) -> Option<Arc<dyn CheckpointLifecycleHook>> {
        self.inner
            .checkpoint_hook
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Persists one `turn_checkpoints` record and broadcasts `ThreadChange::TurnCheckpointUpdated`.
    pub(crate) async fn upsert_turn_checkpoint_and_broadcast(
        &self,
        record: &StoredTurnCheckpoint,
        broadcast: bool,
    ) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&record.thread_id) {
            return Ok(());
        }
        state.store.upsert_turn_checkpoint(record)?;
        if broadcast {
            let summary = record.to_summary();
            let seq = state.broadcast_change(
                record.thread_id,
                ThreadChange::TurnCheckpointUpdated {
                    turn_id: record.turn_id,
                    checkpoint: Some(Box::new(summary)),
                },
            )?;
            let _ = state
                .store
                .persist_seq_only(record.thread_id, seq, now_epoch_millis());
        }
        Ok(())
    }

    /// Updates one turn checkpoint's status and broadcasts `ThreadChange::TurnCheckpointUpdated`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn update_turn_checkpoint_status_and_broadcast(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: CheckpointStatus,
        restored_at: Option<i64>,
        error_code: Option<&str>,
        error_message: Option<&str>,
        updated_at: i64,
    ) -> Result<Option<TurnCheckpointSummary>, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Ok(None);
        }
        let changed = state.store.update_turn_checkpoint_status(
            thread_id,
            turn_id,
            status,
            restored_at,
            error_code,
            error_message,
            updated_at,
        )?;
        if !changed {
            return Ok(None);
        }
        let summary = state
            .store
            .turn_checkpoint(thread_id, turn_id)?
            .map(|row| row.to_summary());
        if let Some(ref cp) = summary {
            let seq = state.broadcast_change(
                thread_id,
                ThreadChange::TurnCheckpointUpdated {
                    turn_id,
                    checkpoint: Some(Box::new(cp.clone())),
                },
            )?;
            let _ = state
                .store
                .persist_seq_only(thread_id, seq, now_epoch_millis());
        }
        Ok(summary)
    }

    /// Loads one persisted turn checkpoint record by `(thread_id, turn_id)`.
    pub(crate) async fn turn_checkpoint(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<Option<StoredTurnCheckpoint>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.turn_checkpoint(thread_id, turn_id)
    }

    /// Lists all persisted checkpoints for `thread_id`, ordered newest-first.
    pub(crate) async fn list_thread_checkpoints(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredTurnCheckpoint>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.list_thread_checkpoints(thread_id)
    }

    /// Marks pruned checkpoints as `pruned` in SQLite and returns updated summaries for deferred broadcast.
    pub(crate) async fn mark_turn_checkpoints_pruned(
        &self,
        thread_id: Uuid,
        turn_ids: &[Uuid],
        updated_at: i64,
    ) -> Result<Vec<(Uuid, TurnCheckpointSummary)>, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) || turn_ids.is_empty() {
            return Ok(Vec::new());
        }
        let _ = state
            .store
            .mark_turn_checkpoints_pruned(turn_ids, updated_at)?;
        let mut summaries = Vec::with_capacity(turn_ids.len());
        for &turn_id in turn_ids {
            if let Ok(Some(row)) = state.store.turn_checkpoint(thread_id, turn_id) {
                summaries.push((turn_id, row.to_summary()));
            }
        }
        Ok(summaries)
    }

    /// Inserts one newly started checkpoint restore transaction row (`applying`).
    pub(crate) async fn insert_checkpoint_restore_tx(
        &self,
        record: &StoredCheckpointRestoreTx,
    ) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_mutable(record.thread_id)?;
        state.store.insert_checkpoint_restore_tx(record)
    }

    /// Loads one persisted checkpoint restore transaction by its UUID.
    pub(crate) async fn checkpoint_restore_tx(
        &self,
        tx_id: Uuid,
    ) -> Result<Option<StoredCheckpointRestoreTx>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.store.checkpoint_restore_tx(tx_id)
    }

    /// Loads the latest `interrupted` restore transaction for `thread_id`, if any.
    pub(crate) async fn latest_interrupted_restore_for_thread(
        &self,
        thread_id: Uuid,
    ) -> Result<Option<StoredCheckpointRestoreTx>, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.store.latest_interrupted_restore_for_thread(thread_id)
    }

    /// Updates one restore transaction's status and optionally broadcasts `ThreadChange::InterruptedRestoreUpdated`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn update_checkpoint_restore_tx_status(
        &self,
        thread_id: Uuid,
        tx_id: Uuid,
        status: CheckpointRestoreTxStatus,
        error_code: Option<&str>,
        error_message: Option<&str>,
        finished_at: Option<i64>,
        broadcast_interrupted: Option<Option<InterruptedCheckpointRestore>>,
    ) -> Result<bool, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        let changed = state.store.update_checkpoint_restore_tx_status(
            tx_id,
            status,
            error_code,
            error_message,
            finished_at,
        )?;
        if let Some(restore) = broadcast_interrupted
            && !state.deleting_threads.contains(&thread_id)
        {
            let seq = state.broadcast_change(
                thread_id,
                ThreadChange::InterruptedRestoreUpdated { restore },
            )?;
            let _ = state
                .store
                .persist_seq_only(thread_id, seq, now_epoch_millis());
        }
        Ok(changed)
    }

    /// Inspects live thread and write-lease concurrency guards governing whether checkpoint restore can apply.
    pub(crate) async fn inspect_thread_checkpoint_guards(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadCheckpointGuards, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let thread = state.store.thread(thread_id)?;
        let lease_key = lease_key_for_thread(&thread);
        let has_pending_interaction = state
            .connections
            .get(&thread_id)
            .is_some_and(|conn| !conn.requests.is_empty());
        let has_active_turn = state
            .connections
            .get(&thread_id)
            .is_some_and(|conn| conn.turn.is_some())
            || state.live_turns.contains_key(&thread_id);
        let has_queued_turn = state.write_leases.has_queued_turn(thread_id);
        let write_lease_busy = state.write_leases.has_overlapping_agent_holder(&lease_key)
            || state
                .write_leases
                .has_overlapping_external_lease(&lease_key);
        let has_interrupted_restore = state
            .store
            .latest_interrupted_restore_for_thread(thread_id)?
            .is_some();
        Ok(ThreadCheckpointGuards {
            has_pending_interaction,
            has_active_turn,
            has_queued_turn,
            write_lease_busy,
            has_interrupted_restore,
        })
    }
}

/// Live concurrency guard snapshot evaluated for checkpoint restore preview and execution.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ThreadCheckpointGuards {
    pub has_pending_interaction: bool,
    pub has_active_turn: bool,
    pub has_queued_turn: bool,
    pub write_lease_busy: bool,
    pub has_interrupted_restore: bool,
}

/// Runtime-internal provider supplying active checkpoint restore summaries to `AgentRuntime::exit_summary`.
pub(crate) trait CheckpointExitSummaryProvider: Send + Sync {
    /// Returns summaries of all currently executing checkpoint restore or rollback operations.
    fn active_checkpoint_restores(&self) -> Vec<ActiveCheckpointRestoreSummary>;
}

/// Boxed `Send` future alias used by `CheckpointLifecycleHook` callbacks.
pub(crate) type CheckpointHookFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Weak runtime-internal seam wiring `AgentRuntime` turn boundaries and deletions into `CheckpointService`.
pub(crate) trait CheckpointLifecycleHook: Send + Sync {
    /// Captures the pre-turn `before` baseline snapshot within the configured 5-second budget.
    fn capture_before(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        workspace_id: Option<Uuid>,
        execution_root: PathBuf,
    ) -> CheckpointHookFuture<'_, ()>;

    /// Captures the post-turn `after` snapshot, persists attributed changes, enforces FIFO pruning,
    /// and returns `(turn_id, summary)` updates to broadcast synchronously right after terminal `TurnState`.
    fn capture_after(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        terminal_status: TurnStatus,
    ) -> CheckpointHookFuture<'_, Vec<(Uuid, TurnCheckpointSummary)>>;

    /// Cleans up an orphaned pre-turn baseline snapshot when a turn aborts before provider dispatch.
    fn abort_before(&self, thread_id: Uuid, turn_id: Uuid) -> CheckpointHookFuture<'_, ()>;

    /// Batch-deletes hidden Git refs and scratch capture indexes owned by deleted threads.
    fn cleanup_threads(
        &self,
        thread_ids: Vec<Uuid>,
        refs: Vec<StoredCheckpointRef>,
    ) -> CheckpointHookFuture<'_, ()>;

    /// Batch-deletes hidden Git refs and scratch capture indexes owned by a removed workspace.
    fn cleanup_workspace(
        &self,
        workspace_path: PathBuf,
        refs: Vec<StoredCheckpointRef>,
    ) -> CheckpointHookFuture<'_, ()>;

    /// Checks whether a persisted `interrupted` transaction's `pre_restore_ref` is still resolvable in Git.
    fn is_pre_restore_ref_available(
        &self,
        repo_root: PathBuf,
        ref_name: String,
    ) -> CheckpointHookFuture<'_, bool>;

    /// Returns whether the execution root is currently in consecutive-timeout backoff mode.
    fn is_execution_root_in_timeout_backoff(&self, execution_root: &str) -> bool;

    /// Returns whether any checkpoint restore or rollback currently targets `execution_root_key`.
    fn has_active_restore_for_execution_root(&self, execution_root_key: &str) -> bool;
}
