//! Thread-facing worktree orchestration on `ManagedWorktreeService`: three-mode thread creation
//! (`workspace_root` / `new_worktree` / `existing_worktree`), explicit missing-worktree rebuild
//! from preserved local branch, exclusive-worktree thread deletion preview, and coupled deletion.

use std::{path::PathBuf, sync::Arc};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, WorktreeError},
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, map_git_command_error},
    model::{CreateThread, DeleteThreadResult, Thread, ThreadDeletePreview},
    runtime::ForkWorktreeDestination,
    session_ops::{ForkThreadRequest, ForkThreadResult, ForkThreadTarget},
    workspace::{
        VerifiedLinkedWorktree, extract_managed_worktree_parts, normalize_identity_key,
        verify_linked_git_worktree,
    },
};

use super::{
    creation::{allocate_bucket_dir, ensure_active_managed_root},
    git_ops::{
        list_merge_bases, list_porcelain_worktrees, local_branch_exists, probe_dirty_status,
        prune_worktrees, resolve_source_repo, verify_monorepo_subdir_in_commit,
    },
    removal::inspect_linked_worktree_for_removal,
    service::ManagedWorktreeService,
    types::{
        CreateManagedWorktreeRequest, DeleteThreadOptions, ExclusiveWorktreeDeletePreview,
        ManagedWorktreeHealth, ManagedWorktreeInfo, RebuildThreadWorktreeResult,
        RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus,
        ThreadWorktreeStrategy, WorktreeDirtySummary,
    },
};

/// Result of checking out a preserved local branch into a freshly allocated managed worktree bucket.
struct RebuiltWorktreeCheckout {
    bucket_dir: PathBuf,
    bucket: String,
    verified: VerifiedLinkedWorktree,
    head_oid: String,
    merge_base: Option<String>,
    dirty: WorktreeDirtySummary,
}

impl ManagedWorktreeService {
    /// Creates a thread supporting all three ADR 0011 worktree strategies (`workspace_root`,
    /// `new_worktree`, and `existing_worktree`), rolling back freshly created worktrees if
    /// thread persistence fails.
    pub async fn create_thread(&self, mut input: CreateThread) -> Result<Thread, RuntimeError> {
        let strategy = input.worktree_strategy.take();
        match strategy {
            None | Some(ThreadWorktreeStrategy::WorkspaceRoot) => {
                self.inner.runtime.create_thread(input).await
            }
            Some(ThreadWorktreeStrategy::ExistingWorktree { worktree_path }) => {
                input.worktree_path = Some(PathBuf::from(worktree_path));
                input.worktree_branch = None;
                self.inner.runtime.create_thread(input).await
            }
            Some(ThreadWorktreeStrategy::NewWorktree {
                operation_id,
                start_ref,
                branch_name,
            }) => {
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
                    Ok(thread) => Ok(thread),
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
                let (workspace_id, workspace_path) = match plan.source_thread.workspace_id {
                    Some(id) => (id, self.inner.runtime.workspace_path(id).await?),
                    None => {
                        let registered = self
                            .inner
                            .runtime
                            .register_workspace(plan.source_thread.workspace.clone())
                            .await?;
                        (registered.id, registered.path)
                    }
                };
                let start_ref = request.worktree_start_head.as_ref().and_then(|head| {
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
                        branch_name: request.worktree_branch_name.clone(),
                    })
                    .await?;
                let destination = ForkWorktreeDestination {
                    worktree_toplevel: PathBuf::from(&created.worktree.path),
                    execution_path: PathBuf::from(&created.worktree.execution_path),
                    branch: created.worktree.branch.clone(),
                };
                match self
                    .inner
                    .runtime
                    .execute_prepared_fork(plan, Some(destination))
                    .await
                {
                    Ok(result) => Ok(result),
                    Err(err) => {
                        self.rollback_new_worktree(
                            &workspace_path,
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

    /// Atomically rolls back a freshly created managed worktree, its bucket directory, and its new branch.
    async fn rollback_new_worktree(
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
                let _guard = self.lock_common_dir(&source.git_common_dir_key).await;
                self.rollback_creation_blocking(&source, bucket_dir, &wt_path, branch)
                    .await;
            }
        }
    }

    /// Explicitly rebuilds a missing managed worktree for `thread_id` by checking out its preserved
    /// local branch into a fresh managed `<8-hex>/<repoName>` bucket and rebinding the thread.
    pub async fn rebuild_thread_worktree(
        &self,
        thread_id: Uuid,
    ) -> Result<RebuildThreadWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let thread = self.inner.runtime.thread_record(thread_id).await?;
        let workspace_id = thread
            .workspace_id
            .ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))?;
        let old_worktree_path = thread
            .worktree_path
            .clone()
            .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
        let branch = thread
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .ok_or(RuntimeError::Worktree(WorktreeError::BranchNotFound))?;

        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_root = self
            .inner
            .runtime
            .active_worktree_root()
            .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))?;
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let _admission = self.inner.admission_lock.lock().await;
        let _common_guard = self.lock_common_dir(&source.git_common_dir_key).await;
        self.prune_common_dir_blocking(&source.git_common_dir)
            .await?;
        self.ensure_rebuild_capacity(&source.git_common_dir_key, workspace_id, &managed_roots)
            .await?;

        let rebuilt = self
            .checkout_rebuilt_branch_blocking(&source, &workspace_path, &active_root, &branch)
            .await?;

        let updated_thread = match self
            .inner
            .runtime
            .update_thread_worktree_after_rebuild(
                thread_id,
                workspace_id,
                &old_worktree_path,
                &rebuilt.verified.execution_path,
                &rebuilt.verified.worktree_toplevel,
                &branch,
            )
            .await
        {
            Ok(updated) => updated,
            Err(error) => {
                self.rollback_creation_blocking(
                    &source,
                    &rebuilt.bucket_dir,
                    &rebuilt.verified.worktree_toplevel,
                    None,
                )
                .await;
                return Err(error);
            }
        };

        let thread_refs = self
            .associated_thread_refs(workspace_id, &rebuilt.verified.worktree_toplevel)
            .await?;
        let path_str = rebuilt
            .verified
            .worktree_toplevel
            .to_string_lossy()
            .into_owned();
        let exec_str = rebuilt
            .verified
            .execution_path
            .to_string_lossy()
            .into_owned();
        let worktree = ManagedWorktreeInfo {
            workspace_id,
            path: path_str,
            execution_root_key: normalize_identity_key(&exec_str),
            execution_path: exec_str,
            bucket: rebuilt.bucket,
            repo_name: source.repo_name,
            branch: Some(branch),
            head_oid: Some(rebuilt.head_oid),
            merge_base: rebuilt.merge_base,
            health: ManagedWorktreeHealth::Ready,
            locked: false,
            lock_reason: None,
            prunable: false,
            prunable_reason: None,
            has_submodules: false,
            dirty: Some(rebuilt.dirty),
            threads: thread_refs,
            active_operation_id: None,
        };

        Ok(RebuildThreadWorktreeResult {
            thread: updated_thread,
            worktree,
        })
    }

    /// Prunes stale missing worktree entries before rebuild so Git releases branch checkout records.
    async fn prune_common_dir_blocking(
        &self,
        git_common_dir: &std::path::Path,
    ) -> Result<(), RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let common_dir = git_common_dir.to_path_buf();
        self.run_blocking("worktree rebuild pre-prune failed", move || {
            prune_worktrees(&cli, &common_dir)
        })
        .await
    }

    /// Enforces per-workspace and global managed worktree caps prior to rebuilding a removed worktree.
    async fn ensure_rebuild_capacity(
        &self,
        git_common_dir_key: &str,
        workspace_id: Uuid,
        managed_roots: &[PathBuf],
    ) -> Result<(), RuntimeError> {
        let (ws_count, global_count) = self
            .count_capacity_usage(git_common_dir_key, workspace_id, managed_roots)
            .await?;
        if ws_count >= self.inner.policy.max_per_workspace {
            return Err(RuntimeError::Worktree(WorktreeError::WorkspaceLimitReached));
        }
        if global_count >= self.inner.policy.max_global {
            return Err(RuntimeError::Worktree(WorktreeError::GlobalLimitReached));
        }
        Ok(())
    }

    /// Validates `branch`, checks it out into a fresh managed bucket on the blocking pool, and probes status.
    async fn checkout_rebuilt_branch_blocking(
        &self,
        source: &super::git_ops::SourceRepo,
        workspace_path: &std::path::Path,
        active_root: &std::path::Path,
        branch: &str,
    ) -> Result<RebuiltWorktreeCheckout, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        let ws_path = workspace_path.to_path_buf();
        let active_root = active_root.to_path_buf();
        let branch = branch.to_string();
        self.run_blocking("worktree rebuild checkout failed", move || {
            if !local_branch_exists(&cli, &source.git_common_dir, &branch)? {
                return Err(RuntimeError::Worktree(WorktreeError::BranchNotFound));
            }
            let entries = list_porcelain_worktrees(&cli, &source.source_root)?;
            if entries.iter().any(|entry| {
                !entry.bare
                    && !entry.prunable
                    && entry.path.is_dir()
                    && entry.branch.as_deref() == Some(branch.as_str())
            }) {
                return Err(RuntimeError::Worktree(WorktreeError::BranchInUse));
            }
            let head_ref = format!("refs/heads/{branch}^{{commit}}");
            let head_out = cli.run(
                &source.checkout_root,
                &["rev-parse", "--verify", "--quiet", &head_ref],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )?;
            let head_oid = head_out.stdout_lossy().trim().to_string();
            if !head_out.succeeded() || head_oid.is_empty() {
                return Err(RuntimeError::Worktree(WorktreeError::BranchNotFound));
            }
            if let Some(subdir) = source.relative_subdir.as_deref() {
                verify_monorepo_subdir_in_commit(&cli, &source.checkout_root, &head_oid, subdir)?;
            }

            let real_root = ensure_active_managed_root(&active_root)?;
            let (bucket_dir, bucket) = allocate_bucket_dir(&real_root)?;
            let wt_path = bucket_dir.join(&source.repo_name);
            let wt_str = wt_path.to_string_lossy().into_owned();
            let add_out = cli.run(
                &source.checkout_root,
                &["worktree", "add", "--", &wt_str, &branch],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )?;
            if !add_out.succeeded() {
                let _ = super::removal::remove_entry_no_follow(&bucket_dir);
                let _ = prune_worktrees(&cli, &source.git_common_dir);
                return Err(map_git_command_error("git worktree add", &add_out));
            }
            let verified = match verify_linked_git_worktree(&ws_path, &wt_path) {
                Some(verified) => verified,
                None => {
                    super::creation::rollback_failed_creation(
                        &cli,
                        &source,
                        &bucket_dir,
                        &wt_path,
                        None,
                    );
                    return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
                }
            };
            let dirty = match probe_dirty_status(&cli, &verified.worktree_toplevel) {
                Ok(dirty) => dirty,
                Err(error) => {
                    super::creation::rollback_failed_creation(
                        &cli,
                        &source,
                        &bucket_dir,
                        &verified.worktree_toplevel,
                        None,
                    );
                    return Err(error);
                }
            };
            let merge_base = list_merge_bases(&cli, &source.git_common_dir).remove(&branch);
            Ok(RebuiltWorktreeCheckout {
                bucket_dir,
                bucket,
                verified,
                head_oid,
                merge_base,
                dirty,
            })
        })
        .await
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
            .filter(|candidate| candidate.workspace_id == Some(workspace_id))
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
        let canonical_wt = dunce::canonicalize(wt_path).unwrap_or_else(|_| wt_path.to_path_buf());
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
            .find_registered_porcelain(&source.source_root, &canonical_wt)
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
        // Exclude `thread_id` itself because deleting the thread stops its own turn/interaction first.
        let blockers = self
            .collect_blockers(
                workspace_id,
                &canonical_wt,
                &execution_root_key,
                Some(thread_id),
            )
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
        failure_code: Some(err.code()),
        error_message: Some(err.summary().to_string()),
        blockers: Vec::new(),
        dirty: None,
        locked: false,
        lock_reason: None,
        has_submodules: false,
    }
}
