//! Windows NTFS junction-safe `.git`-last linked worktree removal and POSIX safe removal.
//! Removal strategy: verify bidirectional `.git` <-> `<admin>/gitdir`
//! ownership, remove business entries without ever following symlinks or Windows NTFS junctions,
//! remove `.git` last (restoring `.git` on failure so partial deletes remain cleanly retryable),
//! and finally drop Git metadata from `git_common_dir` without ever deleting the local branch.

use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli},
    host_contracts::CommandFailureCode,
    workspace::{
        extract_managed_worktree_parts, normalize_identity_key, verify_linked_git_worktree,
    },
};

use super::{
    git_ops::{
        PorcelainWorktree, SourceRepo, detect_initialized_submodules, list_porcelain_worktrees,
        probe_dirty_status, prune_worktrees, unlock_worktree_best_effort,
    },
    service::ManagedWorktreeService,
    types::{
        PruneManagedWorktreesResult, RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult,
        RemoveManagedWorktreeStatus, WorktreeDirtySummary, WorktreeRemovalBlocker,
        WorktreeRemovalBlockerKind,
    },
};

/// Pre-removal safety inspection outcome for an on-disk managed linked worktree.
#[derive(Clone, Debug)]
pub(crate) struct WorktreeRemovalSafetyCheck {
    pub worktree_toplevel: PathBuf,
    pub git_common_dir: PathBuf,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub has_submodules: bool,
    pub dirty: WorktreeDirtySummary,
}

/// Inspects lock status, initialized submodules, and dirty state (`-c status.showUntrackedFiles=normal`)
/// for an existing linked worktree after verifying bidirectional ownership with `workspace_main_path`.
pub(crate) fn inspect_linked_worktree_for_removal(
    cli: &GitCli,
    workspace_main_path: &Path,
    worktree_path: &Path,
) -> Result<WorktreeRemovalSafetyCheck, RuntimeError> {
    let verified = verify_linked_git_worktree(workspace_main_path, worktree_path)
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

    // Confirm `<git_dir>` resides directly inside `<git_common_dir>/worktrees/`.
    let expected_worktrees_parent = verified.git_common_dir.join("worktrees");
    let actual_parent = verified
        .git_dir
        .parent()
        .and_then(|p| dunce::canonicalize(p).ok())
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
    let canonical_expected_parent =
        dunce::canonicalize(&expected_worktrees_parent).unwrap_or(expected_worktrees_parent);
    if normalize_identity_key(&actual_parent.to_string_lossy())
        != normalize_identity_key(&canonical_expected_parent.to_string_lossy())
    {
        return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
    }

    let (locked, lock_reason) = inspect_lock_file(&verified.git_dir)?;
    let has_submodules =
        detect_initialized_submodules(cli, &verified.worktree_toplevel, &verified.git_dir);
    let dirty = probe_dirty_status(cli, &verified.worktree_toplevel)?;

    Ok(WorktreeRemovalSafetyCheck {
        worktree_toplevel: verified.worktree_toplevel,
        git_common_dir: verified.git_common_dir,
        locked,
        lock_reason,
        has_submodules,
        dirty,
    })
}

/// Reads `<admin_dir>/locked` using Git's exact lock semantics (existence means locked; any unreadable
/// metadata error fails closed).
pub(crate) fn inspect_lock_file(admin_dir: &Path) -> Result<(bool, Option<String>), RuntimeError> {
    let lock_file = admin_dir.join("locked");
    match fs::metadata(&lock_file) {
        Ok(_) => {
            let reason = fs::read_to_string(&lock_file)
                .ok()
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty());
            Ok((true, reason))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok((false, None)),
        Err(err) => Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            err.to_string(),
        ))),
    }
}

/// Executes the junction-safe `.git`-last filesystem deletion, cleans up Git admin metadata from
/// `git_common_dir`, and removes the empty `<8-hex>` bucket directory.
/// Never deletes any local Git branch.
pub(crate) fn execute_safe_worktree_removal(
    cli: &GitCli,
    worktree_toplevel: &Path,
    git_common_dir: &Path,
    locked: bool,
    force: bool,
) -> Result<(), RuntimeError> {
    let canonical_wt =
        dunce::canonicalize(worktree_toplevel).unwrap_or_else(|_| worktree_toplevel.to_path_buf());
    remove_worktree_directory_git_last(&canonical_wt)?;

    if locked && force {
        unlock_worktree_best_effort(cli, git_common_dir, &canonical_wt);
    }

    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let path_str = canonical_wt.to_string_lossy().into_owned();
    let mut args = vec![git_dir_arg.as_str(), "worktree", "remove"];
    if force {
        args.push("--force");
        if locked {
            args.push("--force");
        }
    }
    args.push("--");
    args.push(&path_str);

    let out = cli.run(
        git_common_dir,
        &args,
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        // The directory is already gone; `git worktree prune` drops any lingering admin record.
        prune_worktrees(cli, git_common_dir)?;
    }

    // Best-effort cleanup of the empty `<8-hex>` bucket parent directory; never removes non-empty dirs.
    if let Some(bucket_dir) = canonical_wt.parent() {
        let _ = fs::remove_dir(bucket_dir);
    }
    Ok(())
}

/// Removes a linked worktree directory without ever following symlinks or Windows NTFS junctions,
/// deleting all non-`.git` entries first and removing `.git` last. If removing the outer directory
/// fails after `.git` is unlinked, `.git` is immediately restored so the worktree stays retryable.
pub(crate) fn remove_worktree_directory_git_last(worktree_root: &Path) -> Result<(), RuntimeError> {
    remove_worktree_directory_git_last_with(worktree_root, remove_dir_with_transient_retry)
}

/// Test-only seam exercising `.git` restoration when removing the outer worktree directory fails.
#[cfg(test)]
pub(crate) fn remove_worktree_directory_git_last_with_rmdir(
    worktree_root: &Path,
    rmdir: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), RuntimeError> {
    remove_worktree_directory_git_last_with(worktree_root, rmdir)
}

/// Core `.git`-last directory removal accepting a pluggable outer-directory remover.
fn remove_worktree_directory_git_last_with(
    worktree_root: &Path,
    rmdir: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), RuntimeError> {
    let dot_git = worktree_root.join(".git");
    let git_file_contents = fs::read(&dot_git).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read .git file: {err}"
        )))
    })?;

    let entries = fs::read_dir(worktree_root).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read worktree directory: {err}"
        )))
    })?;

    for entry_result in entries {
        let entry = entry_result.map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "read_dir entry: {err}"
            )))
        })?;
        if entry.file_name() == ".git" {
            continue;
        }
        remove_entry_no_follow(&entry.path()).map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "remove entry {:?}: {err}",
                entry.file_name()
            )))
        })?;
    }

    remove_single_file_clearing_readonly(&dot_git).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!("remove .git: {err}")))
    })?;

    if let Err(err) = rmdir(worktree_root) {
        // Restore `.git` so the partially removed worktree remains visible to Git and cleanly retryable.
        let _ = fs::write(&dot_git, &git_file_contents);
        return Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            format!("remove root dir: {err}"),
        )));
    }
    Ok(())
}

/// Recursively deletes any file, symlink, Windows NTFS junction, or directory tree without ever
/// traversing across symlinks or NTFS reparse points.
pub(crate) fn remove_entry_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };

    if is_symlink_or_reparse_point(&meta) {
        return unlink_link_or_junction(path, &meta);
    }

    if meta.is_dir() {
        for child_result in fs::read_dir(path)? {
            let child = child_result?;
            remove_entry_no_follow(&child.path())?;
        }
        clear_readonly_if_needed(path, &meta);
        fs::remove_dir(path)
    } else {
        remove_single_file_clearing_readonly(path)
    }
}

/// Returns whether `meta` (obtained via `symlink_metadata`) represents a symlink or Windows reparse point (NTFS junction).
fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Unlinks a symlink or Windows NTFS directory junction without touching the link target.
fn unlink_link_or_junction(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
        if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            // `RemoveDirectoryW` removes only the NTFS junction / directory symlink reparse point.
            return fs::remove_dir(path);
        }
        clear_readonly_if_needed(path, meta);
        fs::remove_file(path)
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        fs::remove_file(path)
    }
}

/// Removes an empty directory with bounded transient backoff on Windows for recently exited
/// subprocesses (such as ConPTY shells or idle provider sessions) releasing CWD handles.
fn remove_dir_with_transient_retry(dir: &Path) -> io::Result<()> {
    const MAX_ATTEMPTS: usize = 10;
    const BACKOFF: std::time::Duration = std::time::Duration::from_millis(50);

    let mut last_err = None;
    for attempt in 0..MAX_ATTEMPTS {
        match fs::remove_dir(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                let transient = matches!(err.raw_os_error(), Some(5) | Some(32) | Some(145))
                    || err.kind() == io::ErrorKind::PermissionDenied;
                last_err = Some(err);
                if !transient || attempt + 1 >= MAX_ATTEMPTS {
                    break;
                }
                std::thread::sleep(BACKOFF);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("failed to remove worktree directory")))
}

/// Removes one regular file, clearing the read-only attribute first when required on Windows.
fn remove_single_file_clearing_readonly(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
            if let Ok(meta) = fs::symlink_metadata(path) {
                clear_readonly_if_needed(path, &meta);
            }
            fs::remove_file(path)
        }
        Err(err) => Err(err),
    }
}

/// Clears the read-only flag on `path` if set so Git objects/files on Windows can be removed cleanly.
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly_if_needed(path: &Path, meta: &fs::Metadata) {
    let mut perms = meta.permissions();
    if perms.readonly() {
        perms.set_readonly(false);
        let _ = fs::set_permissions(path, perms);
    }
}

/// Resolved target metadata validated at the entry of `ManagedWorktreeService::remove`.
struct RemovalTarget {
    workspace_id: Uuid,
    workspace_path: PathBuf,
    source: SourceRepo,
    porcelain: PorcelainWorktree,
    canonical_wt: PathBuf,
    wt_str: String,
    execution_root_key: String,
}

impl ManagedWorktreeService {
    /// Removes a managed worktree through the synchronous removal gate, enforcing blockers
    /// (creating, turns, interactions, terminals), dirty/locked/submodule confirmation,
    /// and Windows NTFS junction-safe `.git`-last removal while always preserving the Git local branch.
    pub async fn remove(
        &self,
        request: RemoveManagedWorktreeRequest,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let target = self.resolve_removal_target(&request).await?;

        // Synchronously acquire the removal lease BEFORE awaiting anything else.
        let Some(_lease_guard) = self.inner.removal_gate.try_acquire(&target.canonical_wt) else {
            return Ok(blocked_removal_result(
                &target,
                CommandFailureCode::WorktreeRemoving,
                vec![WorktreeRemovalBlocker {
                    kind: WorktreeRemovalBlockerKind::Removing,
                    count: 1,
                    labels: Vec::new(),
                }],
            ));
        };

        // Wait for any turn/thread/terminal startup that entered prior to `try_acquire` to finish registering.
        self.inner.removal_gate.settle().await;

        let blockers = self
            .collect_blockers(
                target.workspace_id,
                &target.canonical_wt,
                &target.execution_root_key,
                None,
            )
            .await;
        if !blockers.is_empty() {
            return Ok(blocked_removal_result(
                &target,
                CommandFailureCode::WorktreeBusy,
                blockers,
            ));
        }

        // Serialize shared repository metadata writes by `git_common_dir`.
        let _common_guard = self
            .lock_common_dir(&target.source.git_common_dir_key)
            .await;

        if !target.canonical_wt.exists() || target.porcelain.prunable {
            return self
                .remove_missing_or_prunable_target(
                    &target,
                    request.force,
                    request.delete_merged_branch,
                )
                .await;
        }
        self.remove_existing_target(&target, request.force, request.delete_merged_branch)
            .await
    }

    /// Resolves and validates that `request.worktree_path` is a registered Pamu-managed worktree.
    async fn resolve_removal_target(
        &self,
        request: &RemoveManagedWorktreeRequest,
    ) -> Result<RemovalTarget, RuntimeError> {
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let raw_path = PathBuf::from(request.worktree_path.trim());
        let candidate_path = dunce::canonicalize(&raw_path).unwrap_or(raw_path);
        if extract_managed_worktree_parts(&candidate_path, &managed_roots).is_none() {
            return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
        }
        let porcelain = self
            .find_registered_porcelain(&source.source_root, &candidate_path)
            .await?
            .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

        let canonical_wt =
            dunce::canonicalize(&porcelain.path).unwrap_or_else(|_| porcelain.path.clone());
        let wt_str = canonical_wt.to_string_lossy().into_owned();
        let execution_path = match source.relative_subdir.as_deref() {
            Some(subdir) => canonical_wt.join(subdir),
            None => canonical_wt.clone(),
        };
        let execution_root_key = normalize_identity_key(&execution_path.to_string_lossy());

        Ok(RemovalTarget {
            workspace_id: request.workspace_id,
            workspace_path,
            source,
            porcelain,
            canonical_wt,
            wt_str,
            execution_root_key,
        })
    }

    /// Handles removal of a missing or prunable worktree: requires `force` when locked, then unlocks
    /// and prunes Git admin metadata plus the empty bucket directory.
    async fn remove_missing_or_prunable_target(
        &self,
        target: &RemovalTarget,
        force: bool,
        delete_merged_branch: bool,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        if target.porcelain.locked && !force {
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::RequiresForce,
                worktree_path: target.wt_str.clone(),
                branch_preserved: target.porcelain.branch.clone(),
                deleted_branch: None,
                failure_code: Some(CommandFailureCode::WorktreeLocked),
                blockers: Vec::new(),
                dirty: None,
                locked: true,
                lock_reason: target.porcelain.lock_reason.clone(),
                has_submodules: false,
            });
        }

        let locked = target.porcelain.locked;
        let branch_candidate = target.porcelain.branch.clone();
        let deleted_branch = self
            .run_blocking("worktree prune missing failed", {
                let cli = Arc::clone(&self.inner.cli);
                let common_dir = target.source.git_common_dir.clone();
                let wt_clone = target.canonical_wt.clone();
                move || {
                    if locked && force {
                        unlock_worktree_best_effort(&cli, &common_dir, &wt_clone);
                    }
                    prune_worktrees(&cli, &common_dir)?;
                    if let Some(bucket_dir) = wt_clone.parent() {
                        let _ = fs::remove_dir(bucket_dir);
                    }
                    let deleted = if delete_merged_branch
                        && let Some(branch) = branch_candidate.as_deref()
                        && try_delete_merged_branch(&cli, &common_dir, branch)
                    {
                        Some(branch.to_string())
                    } else {
                        None
                    };
                    Ok(deleted)
                }
            })
            .await?;

        Ok(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Removed,
            worktree_path: target.wt_str.clone(),
            branch_preserved: if deleted_branch.is_some() {
                None
            } else {
                target.porcelain.branch.clone()
            },
            deleted_branch,
            failure_code: None,
            blockers: Vec::new(),
            dirty: None,
            locked: false,
            lock_reason: None,
            has_submodules: false,
        })
    }

    /// Inspects dirty/locked/submodule safety for an on-disk worktree, tears down idle providers, and deletes safely.
    async fn remove_existing_target(
        &self,
        target: &RemovalTarget,
        force: bool,
        delete_merged_branch: bool,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        let safety = self
            .run_blocking("worktree removal safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = target.workspace_path.clone();
                let wt_clone = target.canonical_wt.clone();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await?;

        if !force && (safety.dirty.is_dirty || safety.locked || safety.has_submodules) {
            let code = if safety.locked {
                CommandFailureCode::WorktreeLocked
            } else if safety.has_submodules {
                CommandFailureCode::WorktreeHasSubmodules
            } else {
                CommandFailureCode::WorktreeDirty
            };
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::RequiresForce,
                worktree_path: target.wt_str.clone(),
                branch_preserved: target.porcelain.branch.clone(),
                deleted_branch: None,
                failure_code: Some(code),
                blockers: Vec::new(),
                dirty: Some(safety.dirty),
                locked: safety.locked,
                lock_reason: safety.lock_reason,
                has_submodules: safety.has_submodules,
            });
        }

        // Tear down idle provider subprocesses whose CWD is inside this execution root so Windows releases directory handles.
        self.inner
            .runtime
            .teardown_idle_connections_for_execution_root(&target.execution_root_key)
            .await;

        let branch_candidate = target.porcelain.branch.clone();
        let deleted_branch = self
            .run_blocking("worktree safe removal failed", {
                let cli = Arc::clone(&self.inner.cli);
                let wt_toplevel = safety.worktree_toplevel.clone();
                let common_dir = safety.git_common_dir.clone();
                let locked = safety.locked;
                move || {
                    execute_safe_worktree_removal(&cli, &wt_toplevel, &common_dir, locked, force)?;
                    let deleted = if delete_merged_branch
                        && let Some(branch) = branch_candidate.as_deref()
                        && try_delete_merged_branch(&cli, &common_dir, branch)
                    {
                        Some(branch.to_string())
                    } else {
                        None
                    };
                    Ok(deleted)
                }
            })
            .await?;

        Ok(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Removed,
            worktree_path: target.wt_str.clone(),
            branch_preserved: if deleted_branch.is_some() {
                None
            } else {
                target.porcelain.branch.clone()
            },
            deleted_branch,
            failure_code: None,
            blockers: Vec::new(),
            dirty: Some(safety.dirty),
            locked: false,
            lock_reason: None,
            has_submodules: safety.has_submodules,
        })
    }

    /// Prunes stale `prunable` worktree metadata entries for `workspace_id` under the `git_common_dir` lock.
    pub async fn prune(
        &self,
        workspace_id: Uuid,
    ) -> Result<PruneManagedWorktreesResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self.resolve_source_repo_blocking(&workspace_path).await?;

        let _common_guard = self.lock_common_dir(&source.git_common_dir_key).await;
        let pruned_count = self
            .run_blocking("worktree prune failed", {
                let cli = Arc::clone(&self.inner.cli);
                let source_root = source.source_root.clone();
                let common_dir = source.git_common_dir.clone();
                move || {
                    let before: Vec<PathBuf> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .filter(|entry| {
                            !entry.bare
                                && (entry.prunable || !entry.path.is_dir())
                                && extract_managed_worktree_parts(&entry.path, &managed_roots)
                                    .is_some()
                        })
                        .map(|entry| entry.path)
                        .collect();
                    prune_worktrees(&cli, &common_dir)?;
                    let after: HashSet<String> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .map(|entry| normalize_identity_key(&entry.path.to_string_lossy()))
                        .collect();
                    let mut pruned = 0usize;
                    for old_path in before {
                        let key = normalize_identity_key(&old_path.to_string_lossy());
                        if !after.contains(&key) {
                            pruned += 1;
                            if let Some(bucket_dir) = old_path.parent() {
                                let _ = fs::remove_dir(bucket_dir);
                            }
                        }
                    }
                    Ok(pruned)
                }
            })
            .await?;

        Ok(PruneManagedWorktreesResult {
            workspace_id,
            pruned_count,
        })
    }
}

/// Safely deletes a local branch only after proving via `git merge-base --is-ancestor` that it is
/// fully merged into its recorded `pamu-merge-base` (or main repo `HEAD`), never relying on `git branch -d`
/// alone (which would delete unmerged branches that happen to match their pushed upstream ref).
pub(super) fn try_delete_merged_branch(cli: &GitCli, git_common_dir: &Path, branch: &str) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    // Never delete the currently checked-out HEAD branch of the primary repository.
    if let Ok(head_out) = cli.run(
        git_common_dir,
        &[
            git_dir_arg.as_str(),
            "symbolic-ref",
            "--short",
            "-q",
            "HEAD",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) && head_out.succeeded()
        && head_out.stdout_lossy().trim() == trimmed
    {
        return false;
    }
    let merge_base_key = format!("branch.{trimmed}.pamu-merge-base");
    let base_ref = cli
        .run(
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "config",
                "--get",
                merge_base_key.as_str(),
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .ok()
        .filter(|out| out.succeeded())
        .map(|out| out.stdout_lossy().trim().to_string())
        .filter(|s| !s.is_empty() && !s.starts_with('-'))
        .unwrap_or_else(|| "HEAD".to_string());

    let branch_ref = format!("refs/heads/{trimmed}");
    let is_merged = cli
        .run(
            git_common_dir,
            &[
                git_dir_arg.as_str(),
                "merge-base",
                "--is-ancestor",
                branch_ref.as_str(),
                base_ref.as_str(),
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )
        .is_ok_and(|out| out.succeeded());
    if !is_merged {
        return false;
    }
    cli.run(
        git_common_dir,
        &[git_dir_arg.as_str(), "branch", "-D", "--", trimmed],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )
    .is_ok_and(|out| out.succeeded())
}

/// Builds a `Blocked` removal outcome sharing metadata from `target`.
fn blocked_removal_result(
    target: &RemovalTarget,
    failure_code: CommandFailureCode,
    blockers: Vec<WorktreeRemovalBlocker>,
) -> RemoveManagedWorktreeResult {
    RemoveManagedWorktreeResult {
        status: RemoveManagedWorktreeStatus::Blocked,
        worktree_path: target.wt_str.clone(),
        branch_preserved: target.porcelain.branch.clone(),
        deleted_branch: None,
        failure_code: Some(failure_code),
        blockers,
        dirty: None,
        locked: target.porcelain.locked,
        lock_reason: target.porcelain.lock_reason.clone(),
        has_submodules: false,
    }
}
