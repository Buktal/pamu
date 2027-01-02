//! Three-mode thread creation (`workspace_root` / `new_worktree` / `existing_worktree`),
//! worktree fork allocation, rollback, exclusive-worktree deletion preview, and coupled deletion.

use std::{path::PathBuf, sync::Arc};

use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{CreateThread, DeleteThreadResult, Thread, ThreadDeletePreview},
    runtime::ForkWorktreeDestination,
    session_ops::{ForkThreadRequest, ForkThreadResult, ForkThreadTarget},
    workspace::{extract_managed_worktree_parts, normalize_identity_key},
    worktrees::{
        git_ops::resolve_source_repo,
        removal::inspect_linked_worktree_for_removal,
        service::ManagedWorktreeService,
        types::{
            CreateManagedWorktreeRequest, CreateThreadResult, DeleteThreadOptions,
            ExclusiveWorktreeDeletePreview, RemoveManagedWorktreeRequest,
            RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus, ThreadWorktreeStrategy,
            WorktreeBootstrapSummary, WorktreeStartHead,
        },
    },
};

/// Allocated managed worktree destination plus rollback and bootstrap metadata.
pub(crate) struct AllocatedWorktree {
    pub(crate) workspace_path: PathBuf,
    pub(crate) destination: ForkWorktreeDestination,
    pub(crate) bootstrap: WorktreeBootstrapSummary,
}

impl ManagedWorktreeService {
    /// Creates a thread supporting all three ADR 0011 worktree strategies (`workspace_root`,
    /// `new_worktree`, and `existing_worktree`), returning any `WorktreeBootstrapSummary` directly
    /// and rolling back freshly created worktrees if thread persistence fails.
    pub async fn create_thread(
        &self,
        mut input: CreateThread,
    ) -> Result<CreateThreadResult, RuntimeError> {
        let strategy = input.worktree_strategy.take();
        match strategy {
            None | Some(ThreadWorktreeStrategy::WorkspaceRoot) => {
                let thread = self.inner.runtime.create_thread(input).await?;
                Ok(CreateThreadResult {
                    thread,
                    worktree_bootstrap: None,
                })
            }
            Some(ThreadWorktreeStrategy::ExistingWorktree { worktree_path }) => {
                input.worktree_path = Some(PathBuf::from(worktree_path));
                input.worktree_branch = None;
                let thread = self.inner.runtime.create_thread(input).await?;
                Ok(CreateThreadResult {
                    thread,
                    worktree_bootstrap: None,
                })
            }
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id,
                start_ref,
                branch_name,
            }) => {
                if input.side_chat_parent_thread_id.is_some() {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::CommandConflict,
                    ));
                }
                self.inner.runtime.ensure_not_shutting_down().await?;
                let workspace = self
                    .inner
                    .runtime
                    .register_workspace(input.workspace.clone())
                    .await?;
                let created = self
                    .create(CreateManagedWorktreeRequest {
                        workspace_id: workspace.id,
                        operation_id,
                        start_ref,
                        branch_name,
                    })
                    .await?;

                let mut thread_input = input;
                thread_input.worktree_path = Some(PathBuf::from(&created.worktree.path));
                thread_input.worktree_branch = created.worktree.branch.clone();

                match self.inner.runtime.create_thread(thread_input).await {
                    Ok(thread) => Ok(CreateThreadResult {
                        thread,
                        worktree_bootstrap: Some(created.bootstrap),
                    }),
                    Err(err) => {
                        self.rollback_new_worktree(
                            &workspace.path,
                            &created.worktree.path,
                            created.worktree.branch.as_deref(),
                        )
                        .await;
                        Err(err)
                    }
                }
            }
        }
    }

    /// Resolves/registers the source workspace, trims `worktree_start_head`, and creates a managed
    /// Git worktree returning its destination, workspace root, and bootstrap summary.
    pub(crate) async fn allocate_new_worktree(
        &self,
        source_workspace_id: Option<Uuid>,
        source_workspace_path: PathBuf,
        worktree_start_head: Option<&WorktreeStartHead>,
        worktree_branch_name: Option<String>,
    ) -> Result<AllocatedWorktree, RuntimeError> {
        let (workspace_id, workspace_path) = match source_workspace_id {
            Some(id) => (id, self.inner.runtime.workspace_path(id).await?),
            None => {
                let registered = self
                    .inner
                    .runtime
                    .register_workspace(source_workspace_path)
                    .await?;
                (registered.id, registered.path)
            }
        };
        let start_ref = worktree_start_head.and_then(|head| {
            head.branch
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    let oid = head.oid.trim();
                    (!oid.is_empty()).then_some(oid)
                })
                .map(str::to_string)
        });
        let created = self
            .create(CreateManagedWorktreeRequest {
                workspace_id,
                operation_id: None,
                start_ref,
                branch_name: worktree_branch_name,
            })
            .await?;
        Ok(AllocatedWorktree {
            workspace_path,
            destination: ForkWorktreeDestination {
                worktree_toplevel: PathBuf::from(&created.worktree.path),
                execution_path: PathBuf::from(&created.worktree.execution_path),
                branch: created.worktree.branch,
            },
            bootstrap: created.bootstrap,
        })
    }

    /// Forks an existing thread either on its current execution root (`CurrentRoot`) or inside a
    /// freshly created managed Git worktree (`NewWorktree`). Pre-flight validates the fork plan
    /// before allocating any worktree, and atomically destroys the new worktree and branch if
    /// native session forking times out or fails so zero residue remains on disk or in SQLite.
    pub async fn fork_thread(
        &self,
        request: ForkThreadRequest,
    ) -> Result<ForkThreadResult, RuntimeError> {
        let plan = self.inner.runtime.prepare_fork_plan(&request).await?;
        match request.target {
            ForkThreadTarget::CurrentRoot => {
                self.inner.runtime.execute_prepared_fork(plan, None).await
            }
            ForkThreadTarget::NewWorktree => {
                let allocated = self
                    .allocate_new_worktree(
                        plan.source_thread.workspace_id,
                        plan.source_thread.workspace.clone(),
                        request.worktree_start_head.as_ref(),
                        request.worktree_branch_name.clone(),
                    )
                    .await?;
                let wt_path = allocated
                    .destination
                    .worktree_toplevel
                    .to_string_lossy()
                    .into_owned();
                let branch = allocated.destination.branch.clone();
                match self
                    .inner
                    .runtime
                    .execute_prepared_fork(plan, Some(allocated.destination))
                    .await
                {
                    Ok(mut result) => {
                        result.worktree_bootstrap = Some(allocated.bootstrap);
                        Ok(result)
                    }
                    Err(err) => {
                        self.rollback_new_worktree(
                            &allocated.workspace_path,
                            &wt_path,
                            branch.as_deref(),
                        )
                        .await;
                        Err(err)
                    }
                }
            }
        }
    }

    /// Atomically rolls back a freshly created managed worktree, its bucket directory, and its new branch.
    pub(crate) async fn rollback_new_worktree(
        &self,
        workspace_path: &std::path::Path,
        worktree_path: &str,
        branch: Option<&str>,
    ) {
        if let Ok(source) = self
            .run_blocking("worktree rollback resolve repo failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.to_path_buf();
                move || resolve_source_repo(&cli, &ws_path)
            })
            .await
        {
            let wt_path = PathBuf::from(worktree_path);
            if let Some(bucket_dir) = wt_path.parent() {
                self.rollback_creation_cleanly(&source, bucket_dir, &wt_path, branch)
                    .await;
            }
        }
    }

    /// Computes `ThreadDeletePreview` enriched with `exclusive_worktree` when `thread_id` is the
    /// sole remaining thread (active or archived) bound to a Pamu-managed worktree.
    pub async fn preview_thread_delete(
        &self,
        thread_id: Uuid,
    ) -> Result<ThreadDeletePreview, RuntimeError> {
        let mut preview = self.inner.runtime.preview_thread_delete(thread_id).await?;
        let thread = self.inner.runtime.thread_record(thread_id).await?;
        let (Some(workspace_id), Some(wt_path)) =
            (thread.workspace_id, thread.worktree_path.as_ref())
        else {
            return Ok(preview);
        };

        let associated = self
            .inner
            .runtime
            .find_threads_by_worktree_path(wt_path)
            .await?;
        let workspace_associated: Vec<Thread> = associated
            .into_iter()
            .filter(|candidate| {
                candidate.workspace_id == Some(workspace_id)
                    && candidate.side_chat_parent_thread_id != Some(thread_id)
            })
            .collect();
        if workspace_associated.len() != 1 || workspace_associated[0].id != thread_id {
            return Ok(preview);
        }

        preview.exclusive_worktree = self
            .inspect_exclusive_worktree_delete_preview(
                workspace_id,
                thread_id,
                wt_path,
                thread.worktree_branch,
            )
            .await?;
        Ok(preview)
    }

    /// Inspects live disk, blocker, dirty, lock, and submodule metadata for a thread's exclusive worktree.
    async fn inspect_exclusive_worktree_delete_preview(
        &self,
        workspace_id: Uuid,
        thread_id: Uuid,
        wt_path: &std::path::Path,
        fallback_branch: Option<String>,
    ) -> Result<Option<ExclusiveWorktreeDeletePreview>, RuntimeError> {
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let canonical_wt = pamu_platform::paths::canonicalize_normalized(wt_path)
            .unwrap_or_else(|_| wt_path.to_path_buf());
        if extract_managed_worktree_parts(&canonical_wt, &managed_roots).is_none() {
            return Ok(None);
        }
        let Ok(workspace_path) = self.inner.runtime.workspace_path(workspace_id).await else {
            return Ok(None);
        };
        let Ok(source) = self.resolve_source_repo_blocking(&workspace_path).await else {
            return Ok(None);
        };
        let Some(porcelain) = self
            .find_registered_porcelain(&source.checkout_root, &canonical_wt)
            .await?
        else {
            return Ok(None);
        };

        let exists_on_disk = !porcelain.prunable && canonical_wt.is_dir();
        let execution_path = match source.relative_subdir.as_deref() {
            Some(subdir) => canonical_wt.join(subdir),
            None => canonical_wt.clone(),
        };
        let execution_root_key = normalize_identity_key(&execution_path.to_string_lossy());
        let terminal_count = self
            .inner
            .terminals
            .count_for_execution_root(workspace_id, &execution_root_key);
        // Exclude `thread_id` itself because deleting the thread stops its own turn/interaction first.
        let blockers = self
            .collect_blockers(&canonical_wt, &execution_root_key, Some(thread_id))
            .await;

        let (dirty, locked, lock_reason, has_submodules) = if exists_on_disk {
            let cli = Arc::clone(&self.inner.cli);
            let ws_path = workspace_path.clone();
            let wt_clone = canonical_wt.clone();
            match self
                .run_blocking("worktree preview safety inspect failed", move || {
                    inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
                })
                .await
            {
                Ok(check) => (
                    Some(check.dirty),
                    check.locked,
                    check.lock_reason,
                    check.has_submodules,
                ),
                Err(_) => (None, porcelain.locked, porcelain.lock_reason, false),
            }
        } else {
            (None, porcelain.locked, porcelain.lock_reason, false)
        };

        let default_remove_checked = exists_on_disk
            && blockers.is_empty()
            && !locked
            && !has_submodules
            && dirty.as_ref().is_some_and(|summary| !summary.is_dirty);

        Ok(Some(ExclusiveWorktreeDeletePreview {
            workspace_id,
            worktree_path: canonical_wt.to_string_lossy().into_owned(),
            branch: porcelain.branch.or(fallback_branch),
            exists_on_disk,
            dirty,
            locked,
            lock_reason,
            has_submodules,
            blockers,
            default_remove_checked,
            terminal_count,
        }))
    }

    /// Permanently deletes `thread_id` and, when `options.remove_worktree` is enabled and no other
    /// thread remains bound to its managed worktree, invokes `ManagedWorktreeService::remove`.
    pub async fn delete_thread(
        &self,
        thread_id: Uuid,
        options: DeleteThreadOptions,
    ) -> Result<DeleteThreadResult, RuntimeError> {
        let bound_target = if options.remove_worktree {
            self.inner
                .runtime
                .thread_record(thread_id)
                .await
                .ok()
                .and_then(|thread| {
                    let workspace_id = thread.workspace_id?;
                    let worktree_path = thread.worktree_path?;
                    Some((workspace_id, worktree_path))
                })
        } else {
            None
        };

        let mut result = self.inner.runtime.delete_thread(thread_id).await?;

        if let Some((workspace_id, wt_path)) = bound_target {
            result.worktree_removal = self
                .remove_exclusive_worktree_after_delete(thread_id, workspace_id, &wt_path, options)
                .await;
        }

        Ok(result)
    }

    /// Attempts coupled worktree removal once a thread is deleted, converting errors into a `Failed` outcome.
    async fn remove_exclusive_worktree_after_delete(
        &self,
        thread_id: Uuid,
        workspace_id: Uuid,
        wt_path: &std::path::Path,
        options: DeleteThreadOptions,
    ) -> Option<RemoveManagedWorktreeResult> {
        let wt_str = wt_path.to_string_lossy().into_owned();
        let remaining = match self
            .inner
            .runtime
            .find_threads_by_worktree_path(wt_path)
            .await
        {
            Ok(threads) => threads,
            Err(err) => {
                return Some(failed_worktree_removal_after_delete(
                    thread_id, wt_str, &err,
                ));
            }
        };
        let still_referenced = remaining
            .into_iter()
            .any(|thread| thread.workspace_id == Some(workspace_id));
        if still_referenced {
            return None;
        }
        match self
            .remove(RemoveManagedWorktreeRequest {
                workspace_id,
                worktree_path: wt_str.clone(),
                force: options.force_remove_worktree,
                delete_merged_branch: false,
            })
            .await
        {
            Ok(removal_result) => Some(removal_result),
            Err(err) => Some(failed_worktree_removal_after_delete(
                thread_id, wt_str, &err,
            )),
        }
    }
}

/// Logs a warning and builds a controlled `Failed` outcome when post-delete worktree cleanup fails.
fn failed_worktree_removal_after_delete(
    thread_id: Uuid,
    worktree_path: String,
    err: &RuntimeError,
) -> RemoveManagedWorktreeResult {
    log::warn!(
        target: "pamu::worktrees",
        "managed worktree removal failed after thread deletion (thread_id={}, code={}): {}",
        thread_id,
        err.code().as_str(),
        err.summary()
    );
    RemoveManagedWorktreeResult {
        status: RemoveManagedWorktreeStatus::Failed,
        worktree_path,
        branch_preserved: None,
        deleted_branch: None,
        branch_retention_reason: None,
        failure_code: Some(err.code()),
        error_message: Some(err.summary().to_string()),
        blockers: Vec::new(),
        dirty: None,
        locked: false,
        lock_reason: None,
        has_submodules: false,
    }
}
