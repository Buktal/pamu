//! Missing managed worktree rebuild recovery on `ManagedWorktreeService`.
//! Checks out a thread's preserved local branch under strict `worktree_admin -> read_common_dir -> branch`
//! with `--lock --reason pamu-create-<id>`, `create_timeout`, cancellation/process-tree reclamation,
//! and clean rollback that always preserves the local branch.

use std::{path::PathBuf, sync::Arc};

use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{RuntimeCoreError, WorktreeError},
    git::cli::DEFAULT_GIT_METADATA_MAX_BYTES,
    workspace::{VerifiedLinkedWorktree, normalize_identity_key, verify_linked_git_worktree},
    worktrees::{
        creation::{
            WorktreeAddMode, WorktreeAddSpec, allocate_bucket_dir, ensure_active_managed_root,
            run_cancellable_worktree_add,
        },
        git_ops::{
            SourceRepo, list_merge_bases, list_porcelain_worktrees, local_branch_exists,
            prune_worktrees, unlock_worktree_best_effort, verify_monorepo_subdir_in_commit,
        },
        service::ManagedWorktreeService,
        types::{
            ManagedWorktreeHealth, ManagedWorktreeInfo, RebuildThreadWorktreeResult,
            WorktreeCreationPhase, WorktreeDirtySummary,
        },
    },
};

/// Prepared bucket allocation and validated commit OID ready for cancellable rebuild checkout.
struct PreparedRebuildCheckout {
    bucket_dir: PathBuf,
    bucket: String,
    worktree_path: PathBuf,
    execution_path: PathBuf,
    head_oid: String,
}

/// Result of checking out a preserved local branch into a freshly allocated managed worktree bucket.
struct RebuiltWorktreeCheckout {
    bucket: String,
    verified: VerifiedLinkedWorktree,
    head_oid: String,
    merge_base: Option<String>,
    dirty: WorktreeDirtySummary,
}

impl ManagedWorktreeService {
    /// Explicitly rebuilds a missing managed worktree for `thread_id` by checking out its preserved
    /// local branch into a fresh managed `<8-hex>/<repoName>` bucket under `lock_worktree_admin`,
    /// with `--lock`, timeout, and cancellation protection, then rebinds the thread.
    pub async fn rebuild_thread_worktree(
        &self,
        thread_id: Uuid,
    ) -> Result<RebuildThreadWorktreeResult, RuntimeError> {
        self.rebuild_thread_worktree_cancellable(thread_id, None)
            .await
    }

    /// Rebuilds a missing managed worktree for `thread_id` honoring an optional `parent_cancel` token.
    pub(crate) async fn rebuild_thread_worktree_cancellable(
        &self,
        thread_id: Uuid,
        parent_cancel: Option<&CancellationToken>,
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
        let active_root = self
            .inner
            .runtime
            .active_worktree_root()
            .ok_or(RuntimeError::Core(RuntimeCoreError::InvalidPath))?;
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let operation_id = Uuid::new_v4();
        let cancel = self.inner.creations.start_with_parent(
            operation_id,
            workspace_id,
            Some(branch.clone()),
            Some(branch.clone()),
            parent_cancel,
        );

        let outcome = self
            .execute_admitted_rebuild(
                thread_id,
                workspace_id,
                &old_worktree_path,
                &workspace_path,
                &active_root,
                &source,
                &branch,
                operation_id,
                &cancel,
            )
            .await;

        match outcome {
            Ok(result) => {
                self.inner
                    .creations
                    .finish_completed(operation_id, result.bootstrap.clone());
                Ok(result)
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

    /// Executes an admitted rebuild under strict `worktree_admin -> read_common_dir -> branch`,
    /// running `git worktree add --lock` with timeout/cancellation, unlocking, bootstrapping,
    /// and atomically rebinding the thread while preserving the local branch on any rollback.
    #[expect(
        clippy::too_many_arguments,
        reason = "coordinates validated thread, workspace, source repo, operation id, and cancel token"
    )]
    async fn execute_admitted_rebuild(
        &self,
        thread_id: Uuid,
        workspace_id: Uuid,
        old_worktree_path: &std::path::Path,
        workspace_path: &std::path::Path,
        active_root: &std::path::Path,
        source: &SourceRepo,
        branch: &str,
        operation_id: Uuid,
        cancel: &CancellationToken,
    ) -> Result<RebuildThreadWorktreeResult, RuntimeError> {
        let (bucket_dir, bucket, verified, head_oid, merge_base) = self
            .checkout_rebuilt_branch_locked(
                source,
                workspace_path,
                active_root,
                branch,
                operation_id,
                cancel,
            )
            .await?;

        let (dirty, bootstrap) = match self
            .bootstrap_and_probe_worktree(workspace_id, source, &verified)
            .await
        {
            Ok(data) => data,
            Err(err) => {
                self.rollback_creation_cleanly(
                    source,
                    &bucket_dir,
                    &verified.worktree_toplevel,
                    None,
                )
                .await;
                return Err(err);
            }
        };

        let updated_thread = match self
            .inner
            .runtime
            .update_thread_worktree_after_rebuild(
                thread_id,
                workspace_id,
                old_worktree_path,
                &verified.execution_path,
                &verified.worktree_toplevel,
                branch,
            )
            .await
        {
            Ok(updated) => updated,
            Err(error) => {
                self.rollback_creation_cleanly(
                    source,
                    &bucket_dir,
                    &verified.worktree_toplevel,
                    None,
                )
                .await;
                return Err(error);
            }
        };

        let rebuilt = RebuiltWorktreeCheckout {
            bucket,
            verified,
            head_oid,
            merge_base,
            dirty,
        };
        let worktree = self
            .build_rebuilt_worktree_info(
                workspace_id,
                source.repo_name.clone(),
                branch.to_string(),
                rebuilt,
            )
            .await?;

        Ok(RebuildThreadWorktreeResult {
            thread: updated_thread,
            worktree,
            bootstrap,
        })
    }

    /// Runs pre-prune, branch validation, cancellable `git worktree add --lock`, unlock, and
    /// ownership verification under strict `worktree_admin -> read_common_dir -> branch`.
    async fn checkout_rebuilt_branch_locked(
        &self,
        source: &SourceRepo,
        workspace_path: &std::path::Path,
        active_root: &std::path::Path,
        branch: &str,
        operation_id: Uuid,
        cancel: &CancellationToken,
    ) -> Result<
        (
            PathBuf,
            String,
            VerifiedLinkedWorktree,
            String,
            Option<String>,
        ),
        RuntimeError,
    > {
        let worktree_admin_guard = self.lock_worktree_admin(&source.git_common_dir_key).await;
        let common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let branch_guard = self.lock_branch(&source.git_common_dir_key, branch).await;

        let prepared = match self
            .prepare_rebuild_checkout_blocking(source, active_root, branch)
            .await
        {
            Ok(prepared) => prepared,
            Err(err) => {
                drop(branch_guard);
                drop(common_read);
                drop(worktree_admin_guard);
                return Err(err);
            }
        };
        self.inner.creations.set_allocated(
            operation_id,
            branch.to_string(),
            prepared.worktree_path.to_string_lossy().into_owned(),
            prepared.execution_path.to_string_lossy().into_owned(),
        );

        let add_res = run_cancellable_worktree_add(WorktreeAddSpec {
            cli: &self.inner.cli,
            source,
            operation_id,
            mode: WorktreeAddMode::CheckoutExistingBranch {
                branch_name: branch,
            },
            worktree_path: &prepared.worktree_path,
            timeout: self.inner.policy.create_timeout,
            cancel,
            registry: &self.inner.creations,
        })
        .await;
        if let Err(err) = add_res {
            drop(branch_guard);
            drop(common_read);
            drop(worktree_admin_guard);
            self.rollback_creation_cleanly(
                source,
                &prepared.bucket_dir,
                &prepared.worktree_path,
                None,
            )
            .await;
            return Err(err);
        }

        let cli_verify = Arc::clone(&self.inner.cli);
        let common_dir = source.git_common_dir.clone();
        let ws_path = workspace_path.to_path_buf();
        let wt_path = prepared.worktree_path.clone();
        let branch_owned = branch.to_string();
        let verified_res = self
            .run_blocking("worktree rebuild unlock and verify failed", move || {
                unlock_worktree_best_effort(&cli_verify, &common_dir, &wt_path);
                let verified = verify_linked_git_worktree(&ws_path, &wt_path)
                    .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
                let merge_base = list_merge_bases(&cli_verify, &common_dir).remove(&branch_owned);
                Ok((verified, merge_base))
            })
            .await;
        drop(branch_guard);
        drop(common_read);
        drop(worktree_admin_guard);

        match verified_res {
            Ok((verified, merge_base)) => Ok((
                prepared.bucket_dir,
                prepared.bucket,
                verified,
                prepared.head_oid,
                merge_base,
            )),
            Err(err) => {
                self.rollback_creation_cleanly(
                    source,
                    &prepared.bucket_dir,
                    &prepared.worktree_path,
                    None,
                )
                .await;
                Err(err)
            }
        }
    }

    /// Prunes stale metadata, validates the preserved branch and monorepo subdir, and allocates a fresh bucket.
    async fn prepare_rebuild_checkout_blocking(
        &self,
        source: &SourceRepo,
        active_root: &std::path::Path,
        branch: &str,
    ) -> Result<PreparedRebuildCheckout, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        let active_root = active_root.to_path_buf();
        let branch = branch.to_string();
        self.run_blocking("worktree rebuild prepare failed", move || {
            prune_worktrees(&cli, &source.git_common_dir)?;
            if !local_branch_exists(&cli, &source.git_common_dir, &branch)? {
                return Err(RuntimeError::Worktree(WorktreeError::BranchNotFound));
            }
            let entries = list_porcelain_worktrees(&cli, &source.checkout_root)?;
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
            let worktree_path = bucket_dir.join(&source.repo_name);
            let execution_path = match source.relative_subdir.as_deref() {
                Some(subdir) => worktree_path.join(subdir),
                None => worktree_path.clone(),
            };
            Ok(PreparedRebuildCheckout {
                bucket_dir,
                bucket,
                worktree_path,
                execution_path,
                head_oid,
            })
        })
        .await
    }

    /// Builds reconciled `ManagedWorktreeInfo` for a freshly rebuilt linked worktree checkout.
    async fn build_rebuilt_worktree_info(
        &self,
        workspace_id: Uuid,
        repo_name: String,
        branch: String,
        rebuilt: RebuiltWorktreeCheckout,
    ) -> Result<ManagedWorktreeInfo, RuntimeError> {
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
        let exec_key = normalize_identity_key(&exec_str);
        let terminal_count = self
            .inner
            .terminals
            .count_for_execution_root(workspace_id, &exec_key);
        Ok(ManagedWorktreeInfo {
            workspace_id,
            path: path_str,
            execution_root_key: exec_key,
            execution_path: exec_str,
            bucket: rebuilt.bucket,
            repo_name,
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
            merged_into_target: false,
            probe_pending: false,
            threads: thread_refs,
            active_operation_id: None,
            terminal_count,
        })
    }
}
