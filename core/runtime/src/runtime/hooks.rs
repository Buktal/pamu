//! Runtime-side adapters implementing shared sibling seams (`WorkspaceRootResolver`,
//! `GitWriteLeaseGate`, `AttachmentWriteGate`) and coordinated lifecycle hooks (`shutdown`,
//! `workspace_removed`) without coupling `AgentRuntime` to concrete sibling subsystem types.

use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

use pamu_provider_api::TurnStatus;
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{AttachmentGateFuture, AttachmentManager, AttachmentWriteGate},
    checkpoints::{CheckpointStatus, TurnCheckpointSummary},
    git::{
        ExternalLeaseReleaser, ExternalWriteLeaseGuard, GitWriteLeaseGate, LeaseAcquireFuture,
        LeaseBoolFuture, LeaseCheckFuture, LeaseReleaseFuture,
    },
    model::{ExitBlockerSource, ThreadChange},
    pull_requests::{PullRequestLinkedThread, ThreadPullRequestLink},
    storage::{StoredCheckpointRef, StoredTurnCheckpoint},
    support::now_epoch_millis,
    workspace::{
        ExecutionRoot, ExecutionRootFuture, WorkspaceRootFuture, WorkspaceRootResolver,
        WorkspaceRoots, resolve_validated_execution_root,
    },
};

use super::{
    AgentRuntime,
    state::{RuntimeInner, State},
    write_lease::lease_key_for_thread,
};

/// Immutable sibling bindings sealed once during `RuntimeBuilder::build` or `build_services`.
pub(super) struct SiblingBindings {
    pub exit_blocker_sources: Vec<Arc<dyn ExitBlockerSource>>,
    pub checkpoint_hook: Option<Arc<dyn CheckpointLifecycleHook>>,
    pub lifecycle_hooks: LifecycleHooks,
}

/// Boxed async shutdown hook registered by a sibling service.
pub(super) type ShutdownHook =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Boxed async workspace-removal hook registered by a sibling service.
pub(super) type WorkspaceRemovedHook =
    Arc<dyn Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Registry of weak sibling callbacks invoked by `AgentRuntime` during shutdown and workspace removal.
/// Populated strictly once at composition time inside `RuntimeBuilder::build_services`.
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
            inner
                .store
                .read(move |store| Ok(store.workspace(workspace_id)?.path))
                .await
        })
    }

    /// Resolves a registered local workspace path while rejecting mutations once shutdown starts.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            {
                let state = inner.state.lock().await;
                state.ensure_not_shutting_down()?;
            }
            inner
                .store
                .read(move |store| Ok(store.workspace(workspace_id)?.path))
                .await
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
    if for_write {
        let state = inner.state.lock().await;
        state.ensure_not_shutting_down()?;
    }
    let workspace_id = target.workspace_id;
    let worktree_probe = target.worktree_path.clone();
    let (workspace_main_path, is_known_thread_worktree) = inner
        .store
        .read(move |store| {
            let main_path = store.workspace(workspace_id)?.path;
            let is_known = match worktree_probe.as_deref() {
                Some(wt) if !wt.trim().is_empty() => store
                    .has_thread_for_workspace_worktree(workspace_id, std::path::Path::new(wt))?,
                _ => false,
            };
            Ok((main_path, is_known))
        })
        .await?;
    let managed_roots = inner.worktree_roots_provider.managed_worktree_roots();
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
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let _ = inner.tokio_handle.set(handle);
            }
            let persist = {
                let mut state = inner.state.lock().await;
                state.release_external_write_lease_and_promote(lease_id);
                state.take_persist_batch()
            };
            let _ = persist.finish(&inner).await;
        })
    }

    /// Best-effort synchronous or background release when a guard drops without `.release().await`.
    fn release_on_drop(&self, lease_id: Uuid) {
        if let Ok(mut state) = self.inner.state.try_lock() {
            state.release_external_write_lease_and_promote(lease_id);
            return;
        }
        let inner = Arc::clone(&self.inner);
        if let Some(handle) = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| self.inner.tokio_handle.get().cloned())
        {
            handle.spawn(async move {
                let mut state = inner.state.lock().await;
                state.release_external_write_lease_and_promote(lease_id);
            });
        } else {
            // Dropped on a non-Tokio thread while contended with no cached runtime: block synchronously so the lease can never leak.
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
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let _ = inner.tokio_handle.set(handle);
            }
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

/// `AttachmentWriteGate` enforcing `AgentRuntime`'s shutdown barrier.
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
    /// Verifies the runtime is not shutting down before staging new attachments.
    fn check_writable(&self) -> AttachmentGateFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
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

    /// Returns an `AttachmentWriteGate` enforcing this runtime's shutdown barrier.
    pub(super) fn attachment_write_gate(&self) -> Arc<dyn AttachmentWriteGate> {
        Arc::new(RuntimeAttachmentWriteGate::new(Arc::clone(&self.inner)))
    }

    /// Clones the shared `AttachmentManager` handle for sibling `AttachmentService` composition.
    pub(super) fn attachment_manager(&self) -> AttachmentManager {
        self.inner.attachments.clone()
    }

    /// Invokes every registered sibling shutdown hook without holding locks across `.await`.
    pub(super) async fn run_shutdown_hooks(&self) {
        let hooks = self
            .inner
            .sibling_bindings
            .get()
            .map(|bindings| bindings.lifecycle_hooks.snapshot_shutdown())
            .unwrap_or_default();
        for hook in hooks {
            hook().await;
        }
    }

    /// Invokes every registered sibling workspace-removed hook without holding locks across `.await`.
    pub(super) async fn run_workspace_removed_hooks(&self, workspace_id: Uuid) {
        let hooks = self
            .inner
            .sibling_bindings
            .get()
            .map(|bindings| bindings.lifecycle_hooks.snapshot_workspace_removed())
            .unwrap_or_default();
        for hook in hooks {
            hook(workspace_id).await;
        }
    }

    /// Upserts one persisted thread-to-pull-request link for a visible local thread.
    pub(crate) async fn upsert_thread_pull_request(
        &self,
        record: &ThreadPullRequestLink,
    ) -> Result<ThreadPullRequestLink, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(record.thread_id)?;
        }
        let record = record.clone();
        self.inner
            .store
            .write(move |store| {
                let _ = store.thread(record.thread_id)?;
                store.upsert_thread_pull_request(&record)
            })
            .await
    }

    /// Lists all persisted pull requests associated with a visible local thread.
    pub(crate) async fn list_thread_pull_requests(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<ThreadPullRequestLink>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| {
                let _ = store.thread(thread_id)?;
                store.list_thread_pull_requests(thread_id)
            })
            .await
    }

    /// Reverse-looks up all visible non-deleted local threads linked to `(host, repository_key, pr_number)`.
    pub(crate) async fn list_pull_request_linked_threads(
        &self,
        workspace_id: Option<Uuid>,
        host: &str,
        repository_key: &str,
        pr_number: u64,
    ) -> Result<Vec<PullRequestLinkedThread>, RuntimeError> {
        let host = host.to_string();
        let repository_key = repository_key.to_string();
        let mut linked = self
            .inner
            .store
            .read(move |store| {
                store.list_pull_request_linked_threads(
                    workspace_id,
                    &host,
                    &repository_key,
                    pr_number,
                )
            })
            .await?;
        let state = self.inner.state.lock().await;
        linked.retain(|entry| !state.deleting_threads.contains(&entry.thread_id));
        Ok(linked)
    }

    /// Clones the sealed checkpoint lifecycle hook, if registered during runtime assembly.
    pub(in crate::runtime) fn checkpoint_lifecycle_hook(
        &self,
    ) -> Option<Arc<dyn CheckpointLifecycleHook>> {
        self.inner.checkpoint_hook()
    }

    /// Persists one `turn_checkpoints` record off-lock and broadcasts `ThreadChange::TurnCheckpointUpdated`.
    pub(crate) async fn upsert_turn_checkpoint_and_broadcast(
        &self,
        record: &StoredTurnCheckpoint,
        broadcast: bool,
    ) -> Result<(), RuntimeError> {
        let thread_id = record.thread_id;
        {
            let state = self.inner.state.lock().await;
            if state.deleting_threads.contains(&thread_id) {
                return Ok(());
            }
        }
        if broadcast {
            let _ = self.inner.ensure_thread_seq(thread_id).await;
        }
        let owned = record.clone();
        self.inner
            .store
            .write(move |store| store.upsert_turn_checkpoint(&owned))
            .await?;
        if broadcast {
            let summary = record.to_summary();
            let turn_id = record.turn_id;
            let now_ms = now_epoch_millis();
            let persist = {
                let mut state = self.inner.state.lock().await;
                if state.deleting_threads.contains(&thread_id) {
                    return Ok(());
                }
                let seq = state.broadcast_change(
                    thread_id,
                    ThreadChange::TurnCheckpointUpdated {
                        turn_id,
                        checkpoint: Some(Box::new(summary)),
                    },
                );
                state.enqueue_store_write(move |store| {
                    store.persist_seq_only(thread_id, seq, now_ms)
                });
                state.take_persist_batch()
            };
            let _ = persist.finish(&self.inner).await;
        }
        Ok(())
    }

    /// Atomically updates multiple turn checkpoint statuses off-lock and broadcasts `ThreadChange::TurnCheckpointUpdated`.
    pub(crate) async fn update_turn_checkpoints_status_and_broadcast(
        &self,
        thread_id: Uuid,
        updates: &[(Uuid, CheckpointStatus)],
        restored_at: Option<i64>,
        updated_at: i64,
    ) -> Result<Vec<TurnCheckpointSummary>, RuntimeError> {
        if updates.is_empty() {
            return Ok(Vec::new());
        }
        {
            let state = self.inner.state.lock().await;
            if state.deleting_threads.contains(&thread_id) {
                return Ok(Vec::new());
            }
        }
        let _ = self.inner.ensure_thread_seq(thread_id).await;
        let owned_updates = updates.to_vec();
        let rows: Vec<(Uuid, TurnCheckpointSummary)> = self
            .inner
            .store
            .write(move |store| {
                let updated_turn_ids = store.update_turn_checkpoints_status(
                    thread_id,
                    &owned_updates,
                    restored_at,
                    updated_at,
                )?;
                let mut results = Vec::with_capacity(updated_turn_ids.len());
                for turn_id in updated_turn_ids {
                    if let Some(row) = store.turn_checkpoint(thread_id, turn_id)? {
                        results.push((turn_id, row.to_summary()));
                    }
                }
                Ok(results)
            })
            .await?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let summaries: Vec<TurnCheckpointSummary> = rows.iter().map(|(_, s)| s.clone()).collect();
        let now_ms = now_epoch_millis();
        let persist = {
            let mut state = self.inner.state.lock().await;
            if state.deleting_threads.contains(&thread_id) {
                return Ok(Vec::new());
            }
            let mut last_seq = None;
            for (turn_id, summary) in rows {
                last_seq = Some(state.broadcast_change(
                    thread_id,
                    ThreadChange::TurnCheckpointUpdated {
                        turn_id,
                        checkpoint: Some(Box::new(summary)),
                    },
                ));
            }
            if let Some(seq) = last_seq {
                state.enqueue_store_write(move |store| {
                    store.persist_seq_only(thread_id, seq, now_ms)
                });
            }
            state.take_persist_batch()
        };
        let _ = persist.finish(&self.inner).await;
        Ok(summaries)
    }

    /// Loads one persisted turn checkpoint record by `(thread_id, turn_id)`.
    pub(crate) async fn turn_checkpoint(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<Option<StoredTurnCheckpoint>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.turn_checkpoint(thread_id, turn_id))
            .await
    }

    /// Lists all persisted checkpoints for `thread_id`, ordered newest-first.
    pub(crate) async fn list_thread_checkpoints(
        &self,
        thread_id: Uuid,
    ) -> Result<Vec<StoredTurnCheckpoint>, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        self.inner
            .store
            .read(move |store| store.list_thread_checkpoints(thread_id))
            .await
    }

    /// Marks pruned checkpoints as `pruned` in SQLite off-lock and returns updated summaries for deferred broadcast.
    pub(crate) async fn mark_turn_checkpoints_pruned(
        &self,
        thread_id: Uuid,
        turn_ids: &[Uuid],
        updated_at: i64,
    ) -> Result<Vec<(Uuid, TurnCheckpointSummary)>, RuntimeError> {
        if turn_ids.is_empty() {
            return Ok(Vec::new());
        }
        {
            let state = self.inner.state.lock().await;
            if state.deleting_threads.contains(&thread_id) {
                return Ok(Vec::new());
            }
        }
        let owned_ids = turn_ids.to_vec();
        self.inner
            .store
            .write(move |store| {
                let _ = store.mark_turn_checkpoints_pruned(&owned_ids, updated_at)?;
                let mut summaries = Vec::with_capacity(owned_ids.len());
                for &turn_id in &owned_ids {
                    if let Ok(Some(row)) = store.turn_checkpoint(thread_id, turn_id) {
                        summaries.push((turn_id, row.to_summary()));
                    }
                }
                Ok(summaries)
            })
            .await
    }

    /// Inspects live thread and write-lease concurrency guards governing whether checkpoint restore can apply.
    pub(crate) async fn inspect_thread_checkpoint_guards(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadCheckpointGuards, RuntimeError> {
        {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
        }
        let thread = self
            .inner
            .store
            .read(move |store| store.thread(thread_id))
            .await?;
        let lease_key = lease_key_for_thread(&thread);
        let state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let has_pending_interaction = state
            .connections
            .get(&thread_id)
            .is_some_and(|conn| !conn.requests.is_empty());
        let has_active_turn = state.has_active_or_queued_turn(thread_id)
            || state.compactions.is_any_active(thread_id);
        let has_queued_turn = state.write_leases.has_queued_turn(thread_id)
            || state.compactions.queued.contains_key(&thread_id)
            || state
                .compactions
                .post_compaction_turns
                .get(&thread_id)
                .is_some_and(|queue| !queue.is_empty());
        let write_lease_busy = state.write_leases.has_overlapping_agent_holder(&lease_key)
            || state
                .write_leases
                .has_overlapping_external_lease(&lease_key);
        Ok(ThreadCheckpointGuards {
            has_pending_interaction,
            has_active_turn,
            has_queued_turn,
            write_lease_busy,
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
        cancel: tokio_util::sync::CancellationToken,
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

    /// Returns whether the execution root is currently in consecutive-timeout backoff mode.
    fn is_execution_root_in_timeout_backoff(&self, execution_root: &str) -> bool;

    /// Returns whether any checkpoint restore or rollback currently targets `execution_root_key`.
    fn has_active_restore_for_execution_root(&self, execution_root_key: &str) -> bool;
}

impl State {
    /// Schedules off-lock cleanup of any orphaned `capturing` baseline checkpoint left behind when
    /// a turn settles before `capture_after` could run (e.g. immediate dispatch failure or shutdown).
    pub(super) fn spawn_orphaned_before_checkpoint_cleanup(&self, thread_id: Uuid, turn_id: Uuid) {
        if self.deleting_threads.contains(&thread_id) {
            return;
        }
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let Some(hook) = inner.checkpoint_hook() else {
            return;
        };
        let handle = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| inner.tokio_handle.get().cloned());
        if let Some(handle) = handle {
            handle.spawn(async move {
                let is_capturing = inner
                    .store
                    .read(move |store| store.turn_checkpoint(thread_id, turn_id))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|record| record.status == CheckpointStatus::Capturing);
                if is_capturing {
                    hook.abort_before(thread_id, turn_id).await;
                }
            });
        }
    }

    /// Broadcasts deferred post-turn `TurnCheckpointUpdated` summaries right after terminal `TurnState`
    /// and write-lease release so subscribers never see a checkpoint before the turn settles.
    pub(super) fn broadcast_turn_checkpoints(
        &mut self,
        thread_id: Uuid,
        updates: Vec<(Uuid, TurnCheckpointSummary)>,
    ) {
        if updates.is_empty() || self.deleting_threads.contains(&thread_id) {
            return;
        }
        let now_ms = now_epoch_millis();
        for (turn_id, summary) in updates {
            let seq = self.broadcast_change(
                thread_id,
                ThreadChange::TurnCheckpointUpdated {
                    turn_id,
                    checkpoint: Some(Box::new(summary)),
                },
            );
            self.enqueue_store_write(move |store| store.persist_seq_only(thread_id, seq, now_ms));
        }
    }
}
