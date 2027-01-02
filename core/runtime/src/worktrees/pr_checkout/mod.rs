//! Controlled managed worktree creation from a fetched PR/MR commit under ADR 0011 lock ordering,
//! with collision-safe local branch allocation (`pamu/pr-<num>-<hex>` / `pamu/mr-<num>-<hex>`),
//! `branch.<name>.pamu-pr-ref` persistence, temporary fetch-ref cleanup, and atomic rollback.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, map_git_command_error},
    git_delivery::{CheckedOutPullRequestRef, PullRequestForgeKind},
    workspace::{VerifiedLinkedWorktree, normalize_identity_key, verify_linked_git_worktree},
};

use super::{
    creation::{WorktreeAddSpec, run_cancellable_worktree_add},
    git_ops::{
        SourceRepo, choose_worktree_branch_name, list_local_branch_names, random_8_hex,
        set_merge_base_config, unlock_worktree_best_effort, verify_monorepo_subdir_in_commit,
    },
    service::ManagedWorktreeService,
    types::{
        ManagedWorktreeHealth, ManagedWorktreeInfo, WorktreeBootstrapSummary, WorktreeCreationPhase,
    },
};

/// Maximum collision-free PR/MR local branch suffix attempts before failing.
const MAX_PR_BRANCH_CANDIDATE_ATTEMPTS: usize = 64;

/// Parameters specifying one PR/MR worktree checkout from an already-fetched temporary local ref.
#[derive(Clone, Debug)]
pub(crate) struct PrWorktreeCheckoutSpec {
    pub workspace_id: Uuid,
    pub workspace_path: PathBuf,
    pub operation_id: Uuid,
    pub temp_fetch_ref: String,
    pub target_remote_name: String,
    pub preferred_head_branch: String,
    pub custom_branch_name: Option<String>,
    pub base_branch: String,
    pub checked_out_pr: CheckedOutPullRequestRef,
}

/// Pure ref-namespace collision resolver for PR/MR checkout branches.
/// Prefers `preferred_head` when collision-free; otherwise allocates `pamu/pr-<num>-<hex>` or
/// `pamu/mr-<num>-<hex>` (flattening to `pamu-{pr|mr}-<num>-<hex>` if `refs/heads/pamu` exists).
pub fn resolve_pr_branch_name_against_existing(
    existing_branches: &[String],
    forge_kind: PullRequestForgeKind,
    pr_number: u64,
    preferred_head: Option<&str>,
    hex_candidates: impl IntoIterator<Item = String>,
) -> Result<(String, bool), RuntimeError> {
    let branches: HashSet<String> = existing_branches
        .iter()
        .map(|name| name.to_lowercase())
        .collect();
    let mut blocked_names = branches.clone();
    for branch in &branches {
        let segments: Vec<&str> = branch.split('/').collect();
        for idx in 1..segments.len() {
            blocked_names.insert(segments[..idx].join("/"));
        }
    }
    let has_parent_collision = |candidate: &str| {
        let segments: Vec<&str> = candidate.split('/').collect();
        (1..segments.len()).any(|idx| branches.contains(&segments[..idx].join("/").to_lowercase()))
    };

    if let Some(head) = preferred_head.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = head.to_lowercase();
        if !blocked_names.contains(&lower) && !has_parent_collision(head) {
            return Ok((head.to_string(), false));
        }
    }

    let kind_slug = if forge_kind == PullRequestForgeKind::GitLab {
        "mr"
    } else {
        "pr"
    };
    let parent_pamu_blocked = branches.contains("pamu");
    for suffix in hex_candidates {
        let candidate = if parent_pamu_blocked {
            format!("pamu-{kind_slug}-{pr_number}-{suffix}")
        } else {
            format!("pamu/{kind_slug}-{pr_number}-{suffix}")
        };
        if !blocked_names.contains(&candidate.to_lowercase()) && !has_parent_collision(&candidate) {
            return Ok((candidate, true));
        }
    }
    Err(RuntimeError::Worktree(WorktreeError::BranchAlreadyExists))
}

/// Chooses the local branch name for PR/MR checkout, respecting explicit custom branch overrides
/// or falling back to a collision-free `pamu/{pr|mr}-<num>-<8-hex>` branch when the PR head collides.
fn choose_pr_checkout_branch_name(
    cli: &GitCli,
    checkout_root: &Path,
    spec: &PrWorktreeCheckoutSpec,
) -> Result<(String, bool), RuntimeError> {
    if let Some(custom) = spec.custom_branch_name.as_deref() {
        let chosen = choose_worktree_branch_name(cli, checkout_root, Some(custom))?;
        return Ok((chosen, false));
    }

    let trimmed_head = spec.preferred_head_branch.trim();
    let valid_head = (!trimmed_head.is_empty()
        && trimmed_head != "HEAD"
        && trimmed_head != "@"
        && cli
            .run(
                checkout_root,
                &["check-ref-format", "--branch", trimmed_head],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )
            .is_ok_and(|out| out.succeeded()))
    .then_some(trimmed_head);

    let existing = list_local_branch_names(cli, checkout_root)?;
    let hex_stream = (0..MAX_PR_BRANCH_CANDIDATE_ATTEMPTS).map(|_| random_8_hex());
    resolve_pr_branch_name_against_existing(
        &existing,
        spec.checked_out_pr.forge_kind,
        spec.checked_out_pr.pr_number,
        valid_head,
        hex_stream,
    )
}

/// Resolves the fetched commit OID from `temp_fetch_ref`, validates monorepo subdir, and computes merge-base.
fn resolve_fetched_pr_commit_and_base(
    cli: &GitCli,
    source: &SourceRepo,
    temp_fetch_ref: &str,
    target_remote_name: &str,
    base_branch: &str,
) -> Result<(String, String), RuntimeError> {
    let commit_spec = format!("{temp_fetch_ref}^{{commit}}");
    let resolved = cli.run(
        &source.checkout_root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &commit_spec,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    let commit_oid = resolved.stdout_lossy().trim().to_string();
    if !resolved.succeeded() || commit_oid.is_empty() {
        return Err(RuntimeError::Worktree(WorktreeError::InvalidStartRef));
    }

    if let Some(subdir) = source.relative_subdir.as_deref() {
        verify_monorepo_subdir_in_commit(cli, &source.checkout_root, &commit_oid, subdir)?;
    }

    let trimmed_base = base_branch.trim();
    let merge_base = if trimmed_base.is_empty() {
        commit_oid.clone()
    } else {
        let remote_base_ref = format!("refs/remotes/{target_remote_name}/{trimmed_base}");
        let remote_exists = cli
            .run(
                &source.checkout_root,
                &["rev-parse", "--verify", "--quiet", &remote_base_ref],
                &[],
                DEFAULT_GIT_METADATA_MAX_BYTES,
                None,
            )
            .is_ok_and(|out| out.succeeded());
        if remote_exists {
            format!("{target_remote_name}/{trimmed_base}")
        } else {
            trimmed_base.to_string()
        }
    };
    Ok((commit_oid, merge_base))
}

/// Persists `branch.<branch_name>.pamu-pr-ref` inside the shared repository Git config.
fn set_pr_ref_config(
    cli: &GitCli,
    git_common_dir: &Path,
    branch_name: &str,
    pr_ref: &CheckedOutPullRequestRef,
) -> Result<(), RuntimeError> {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let key = format!("branch.{branch_name}.pamu-pr-ref");
    let value = pr_ref.format_git_config_value();
    let out = cli.run(
        git_common_dir,
        &[&git_dir_arg, "config", &key, &value],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        return Err(map_git_command_error("git config pamu-pr-ref", &out));
    }
    Ok(())
}

/// Best-effort deletion of a temporary fetch ref inside `git_common_dir`.
fn delete_ref_best_effort(cli: &GitCli, git_common_dir: &Path, full_ref: &str) {
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let _ = cli.run(
        git_common_dir,
        &[&git_dir_arg, "update-ref", "-d", full_ref],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    );
}

impl ManagedWorktreeService {
    /// Registers an active PR/MR checkout operation in `ActiveCreationRegistry` and returns its cancel token.
    pub(crate) fn start_pr_checkout_operation(
        &self,
        operation_id: Uuid,
        workspace_id: Uuid,
        reference_label: Option<String>,
    ) -> CancellationToken {
        self.inner.creations.start_with_parent(
            operation_id,
            workspace_id,
            reference_label,
            None,
            None,
        )
    }

    /// Appends bounded output text to an active creation record so the UI streams PR fetch/checkout progress.
    pub(crate) fn append_creation_output(&self, operation_id: Uuid, chunk: &str) {
        self.inner.creations.append_output(operation_id, chunk);
    }

    /// Marks a PR/MR checkout creation operation as `Completed` with its bootstrap summary.
    pub(crate) fn finish_pr_checkout_success(
        &self,
        operation_id: Uuid,
        bootstrap: WorktreeBootstrapSummary,
    ) {
        self.inner
            .creations
            .finish_completed(operation_id, bootstrap);
    }

    /// Marks a PR/MR checkout creation operation as `Cancelled` or `Failed` from `err`.
    pub(crate) fn finish_pr_checkout_error(&self, operation_id: Uuid, err: &RuntimeError) {
        let phase = if matches!(err, RuntimeError::Worktree(WorktreeError::CreateCancelled)) {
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
    }

    /// Checks out a fetched PR/MR commit into a fresh managed worktree under ADR 0011 lock order,
    /// returning `(worktree_info, bootstrap_summary, branch_renamed_on_collision)` with atomic rollback.
    pub(crate) async fn create_worktree_from_fetched_pr(
        &self,
        spec: PrWorktreeCheckoutSpec,
        cancel: &CancellationToken,
    ) -> Result<(ManagedWorktreeInfo, WorktreeBootstrapSummary, bool), RuntimeError> {
        if cancel.is_cancelled() {
            return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
        }
        let active_root = self
            .inner
            .runtime
            .active_worktree_root()
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::InvalidPath,
            ))?;
        let source = self
            .resolve_source_repo_blocking(&spec.workspace_path)
            .await?;

        let (start_commit, merge_base) = match self.resolve_fetched_pr_commit(&source, &spec).await
        {
            Ok(pair) => pair,
            Err(err) => {
                self.cleanup_temp_ref_with_write_lock(&source, &spec.temp_fetch_ref)
                    .await;
                return Err(err);
            }
        };

        let (bucket_dir, bucket, worktree_path, execution_path) =
            match self.allocate_creation_paths(&active_root, &source).await {
                Ok(paths) => paths,
                Err(err) => {
                    self.cleanup_temp_ref_with_write_lock(&source, &spec.temp_fetch_ref)
                        .await;
                    return Err(err);
                }
            };

        let (branch_name, renamed_on_collision, verified) = self
            .add_and_configure_pr_worktree(
                &source,
                &spec,
                &bucket_dir,
                &worktree_path,
                &execution_path,
                &start_commit,
                &merge_base,
                cancel,
            )
            .await?;

        if cancel.is_cancelled() {
            self.rollback_with_write_lock(&source, &bucket_dir, &worktree_path, Some(&branch_name))
                .await;
            return Err(RuntimeError::Worktree(WorktreeError::CreateCancelled));
        }

        let (dirty, bootstrap) = match self
            .bootstrap_and_probe_worktree(spec.workspace_id, &source, &verified)
            .await
        {
            Ok(data) => data,
            Err(err) => {
                self.rollback_with_write_lock(
                    &source,
                    &bucket_dir,
                    &worktree_path,
                    Some(&branch_name),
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
                workspace_id: spec.workspace_id,
                path: path_str,
                execution_path: exec_str,
                execution_root_key: exec_key,
                bucket,
                repo_name: source.repo_name,
                branch: Some(branch_name),
                head_oid: Some(start_commit),
                merge_base: Some(merge_base),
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
            renamed_on_collision,
        ))
    }

    /// Resolves the fetched PR commit OID and merge-base under shared `read_common_dir`.
    async fn resolve_fetched_pr_commit(
        &self,
        source: &SourceRepo,
        spec: &PrWorktreeCheckoutSpec,
    ) -> Result<(String, String), RuntimeError> {
        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        let temp_ref = spec.temp_fetch_ref.clone();
        let remote_name = spec.target_remote_name.clone();
        let base_branch = spec.base_branch.clone();
        self.run_blocking("worktree resolve fetched pr commit failed", move || {
            resolve_fetched_pr_commit_and_base(&cli, &source, &temp_ref, &remote_name, &base_branch)
        })
        .await
    }

    /// Runs locked branch allocation + `git worktree add`, then writes `pamu-merge-base` & `pamu-pr-ref`
    /// and deletes the temporary fetch ref under short exclusive `write_common_dir`.
    #[expect(
        clippy::too_many_arguments,
        reason = "carries validated checkout coordinates between locked creation phases"
    )]
    async fn add_and_configure_pr_worktree(
        &self,
        source: &SourceRepo,
        spec: &PrWorktreeCheckoutSpec,
        bucket_dir: &Path,
        worktree_path: &Path,
        execution_path: &Path,
        start_commit: &str,
        merge_base: &str,
        cancel: &CancellationToken,
    ) -> Result<(String, bool, VerifiedLinkedWorktree), RuntimeError> {
        let (add_res, allocated_branch, renamed, branch_may_exist) = self
            .run_locked_pr_worktree_add(
                source,
                spec,
                worktree_path,
                execution_path,
                start_commit,
                cancel,
            )
            .await;

        if let Err(err) = add_res {
            let rollback_branch = branch_may_exist
                .then_some(allocated_branch.as_deref())
                .flatten();
            self.rollback_pr_checkout_with_write_lock(
                source,
                bucket_dir,
                worktree_path,
                rollback_branch,
                &spec.temp_fetch_ref,
            )
            .await;
            return Err(err);
        }

        let branch_name = allocated_branch.unwrap_or_default();
        let _write_guard = self.write_common_dir(&source.git_common_dir_key).await;
        match self
            .configure_pr_worktree_blocking(source, spec, worktree_path, &branch_name, merge_base)
            .await
        {
            Ok(verified) => Ok((branch_name, renamed, verified)),
            Err(err) => {
                let cli = Arc::clone(&self.inner.cli);
                let common_dir = source.git_common_dir.clone();
                let temp_ref = spec.temp_fetch_ref.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    delete_ref_best_effort(&cli, &common_dir, &temp_ref);
                })
                .await;
                self.rollback_creation_blocking(
                    source,
                    bucket_dir,
                    worktree_path,
                    Some(&branch_name),
                )
                .await;
                Err(err)
            }
        }
    }

    /// Acquires `read_common_dir -> worktree_add -> branch`, chooses a collision-free branch name,
    /// and runs cancellable `git worktree add` for the fetched PR commit.
    async fn run_locked_pr_worktree_add(
        &self,
        source: &SourceRepo,
        spec: &PrWorktreeCheckoutSpec,
        worktree_path: &Path,
        execution_path: &Path,
        start_commit: &str,
        cancel: &CancellationToken,
    ) -> (Result<(), RuntimeError>, Option<String>, bool, bool) {
        let common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let worktree_add_guard = self
            .inner
            .git_locks
            .lock_worktree_add(&source.git_common_dir_key)
            .await;

        let cli_branch = Arc::clone(&self.inner.cli);
        let checkout_root = source.checkout_root.clone();
        let spec_for_branch = spec.clone();
        let (branch_name, renamed) = match self
            .run_blocking("worktree pr branch choose failed", move || {
                choose_pr_checkout_branch_name(&cli_branch, &checkout_root, &spec_for_branch)
            })
            .await
        {
            Ok(pair) => pair,
            Err(err) => return (Err(err), None, false, false),
        };

        self.inner.creations.set_allocated(
            spec.operation_id,
            branch_name.clone(),
            worktree_path.to_string_lossy().into_owned(),
            execution_path.to_string_lossy().into_owned(),
        );

        let branch_guard = self
            .lock_branch(&source.git_common_dir_key, &branch_name)
            .await;
        let add_result = run_cancellable_worktree_add(WorktreeAddSpec {
            cli: &self.inner.cli,
            source,
            operation_id: spec.operation_id,
            branch_name: &branch_name,
            worktree_path,
            start_commit,
            no_checkout: false,
            hooks_dir: None,
            timeout: self.inner.policy.create_timeout,
            cancel,
            registry: &self.inner.creations,
        })
        .await;
        drop(branch_guard);
        drop(worktree_add_guard);
        drop(common_read);

        (add_result, Some(branch_name), renamed, true)
    }

    /// Writes `pamu-merge-base` and `pamu-pr-ref`, unlocks the worktree, removes `temp_fetch_ref`,
    /// and verifies linked worktree ownership under the caller's exclusive `write_common_dir`.
    async fn configure_pr_worktree_blocking(
        &self,
        source: &SourceRepo,
        spec: &PrWorktreeCheckoutSpec,
        worktree_path: &Path,
        branch_name: &str,
        merge_base: &str,
    ) -> Result<VerifiedLinkedWorktree, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let common_dir = source.git_common_dir.clone();
        let wt_path = worktree_path.to_path_buf();
        let ws_path = spec.workspace_path.clone();
        let branch = branch_name.to_string();
        let base = merge_base.to_string();
        let pr_ref = spec.checked_out_pr.clone();
        let temp_ref = spec.temp_fetch_ref.clone();
        self.run_blocking("worktree configure pr checkout failed", move || {
            set_merge_base_config(&cli, &common_dir, &branch, &base)?;
            set_pr_ref_config(&cli, &common_dir, &branch, &pr_ref)?;
            unlock_worktree_best_effort(&cli, &common_dir, &wt_path);
            delete_ref_best_effort(&cli, &common_dir, &temp_ref);
            verify_linked_git_worktree(&ws_path, &wt_path)
                .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))
        })
        .await
    }

    /// Acquires exclusive `write_common_dir` to delete a temporary fetch ref cleanly.
    async fn cleanup_temp_ref_with_write_lock(&self, source: &SourceRepo, temp_ref: &str) {
        let _write_guard = self.write_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let common_dir = source.git_common_dir.clone();
        let full_ref = temp_ref.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            delete_ref_best_effort(&cli, &common_dir, &full_ref);
        })
        .await;
    }

    /// Acquires exclusive `write_common_dir` to clean both the temporary fetch ref and partial worktree.
    async fn rollback_pr_checkout_with_write_lock(
        &self,
        source: &SourceRepo,
        bucket_dir: &Path,
        worktree_path: &Path,
        created_branch: Option<&str>,
        temp_ref: &str,
    ) {
        let _write_guard = self.write_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let common_dir = source.git_common_dir.clone();
        let full_ref = temp_ref.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            delete_ref_best_effort(&cli, &common_dir, &full_ref);
        })
        .await;
        self.rollback_creation_blocking(source, bucket_dir, worktree_path, created_branch)
            .await;
    }
}
