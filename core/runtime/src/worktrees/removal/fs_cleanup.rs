//! Lock-free filesystem helpers for managed worktree removal: pre-removal safety inspection,
//! same-volume atomic trash staging with Windows transient retries, junction-safe `.git`-last
//! direct-removal fallback, background trash deletion, and startup stale-trash sweeping.

use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::{
        DEFAULT_RENAME_RETRY_DELAYS_MS, is_retryable_rename_error, remove_dir_with_transient_retry,
        rename_with_retry, retry_transient_io,
    },
    paths::is_symlink_or_name_surrogate,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::GitCli,
    support::{
        clear_readonly_if_needed, remove_file_clearing_readonly, unlink_symlink_or_junction,
    },
    workspace::normalize_identity_key,
    worktrees::{
        git_ops::{detect_initialized_submodules_strict, probe_dirty_status},
        types::WorktreeDirtySummary,
    },
};

/// Directory-name prefix for same-volume trashed worktrees deleted asynchronously lock-free.
pub(crate) const WORKTREE_TRASH_DIR_PREFIX: &str = ".pamu-trash-";

/// Outcome of lock-free filesystem staging before Git metadata cleanup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum StagedWorktreeDeletion {
    /// Atomically renamed `<wt>` to `<bucket>/.pamu-trash-<uuid>` for lock-free background deletion.
    Trashed(PathBuf),
    /// Rename failed (e.g. persistent Windows directory lock); removed directly lock-free `.git`-last.
    RemovedDirectly,
}

/// Pre-removal safety inspection outcome for an on-disk managed linked worktree.
#[derive(Clone, Debug)]
pub(crate) struct WorktreeRemovalSafetyCheck {
    pub worktree_toplevel: PathBuf,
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
    let verified = crate::workspace::verify_linked_git_worktree_for_cleanup(
        workspace_main_path,
        worktree_path,
    )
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
        detect_initialized_submodules_strict(cli, &verified.worktree_toplevel, &verified.git_dir)?;
    let dirty = probe_dirty_status(cli, &verified.worktree_toplevel)?;

    Ok(WorktreeRemovalSafetyCheck {
        worktree_toplevel: verified.worktree_toplevel,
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

/// Stages a linked worktree directory out of its live path lock-free by atomically renaming it
/// to `<bucket>/.pamu-trash-<uuid>` with Windows transient-lock retries, falling back to lock-free
/// junction-safe `.git`-last direct removal if renaming fails.
pub(crate) fn stage_worktree_for_deletion(
    canonical_wt: &Path,
) -> Result<StagedWorktreeDeletion, RuntimeError> {
    stage_worktree_for_deletion_with(canonical_wt, rename_with_retry)
}

/// Core lock-free staging logic accepting an injectable directory renamer.
pub(crate) fn stage_worktree_for_deletion_with(
    canonical_wt: &Path,
    rename_fn: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<StagedWorktreeDeletion, RuntimeError> {
    if let Some(bucket_dir) = canonical_wt.parent() {
        let trash_name = format!("{WORKTREE_TRASH_DIR_PREFIX}{}", Uuid::new_v4().simple());
        let trash_path = bucket_dir.join(trash_name);
        match rename_fn(canonical_wt, &trash_path) {
            Ok(()) => return Ok(StagedWorktreeDeletion::Trashed(trash_path)),
            Err(err) => {
                log::warn!(
                    target: "pamu::worktrees",
                    "same-volume trash rename failed ({err}); falling back to lock-free direct removal"
                );
            }
        }
    }
    remove_worktree_directory_git_last(canonical_wt)?;
    Ok(StagedWorktreeDeletion::RemovedDirectly)
}

/// Deletes a trashed worktree directory without following symlinks/junctions and cleans up its
/// enclosing `<8-hex>` bucket directory once empty.
pub(crate) fn remove_trash_dir_and_empty_bucket(trash_path: &Path) -> bool {
    let outcome = retry_transient_io(
        DEFAULT_RENAME_RETRY_DELAYS_MS,
        is_retryable_rename_error,
        || remove_entry_no_follow(trash_path),
    );
    match outcome {
        Ok(()) => {
            if let Some(bucket_dir) = trash_path.parent() {
                let _ = fs::remove_dir(bucket_dir);
            }
            true
        }
        Err(err) => {
            log::warn!(
                target: "pamu::worktrees",
                "background worktree trash cleanup deferred to next startup sweep: {err}"
            );
            false
        }
    }
}

/// Spawns a completely lock-free blocking background task to delete a staged `.pamu-trash-*` directory.
pub(crate) fn spawn_background_trash_cleanup(trash_path: PathBuf) {
    tokio::task::spawn_blocking(move || {
        let _ = remove_trash_dir_and_empty_bucket(&trash_path);
    });
}

/// Sweeps leftover `<managed_root>/<bucket>/.pamu-trash-*` directories across all configured
/// managed worktree roots without ever following symlinks or Windows NTFS junctions, removing
/// bucket directories that become empty while preserving active worktrees.
pub(crate) fn sweep_stale_worktree_trash_dirs_blocking(managed_roots: &[PathBuf]) -> usize {
    let mut seen_roots = HashSet::new();
    let mut swept = 0usize;
    for root in managed_roots {
        let canonical_root = dunce::canonicalize(root).unwrap_or_else(|_| root.clone());
        if !seen_roots.insert(normalize_identity_key(&canonical_root.to_string_lossy())) {
            continue;
        }
        let Ok(buckets) = fs::read_dir(&canonical_root) else {
            continue;
        };
        for bucket_entry in buckets.flatten() {
            swept += sweep_single_bucket_trash(&bucket_entry.path());
        }
    }
    swept
}

/// Removes `.pamu-trash-*` children inside one bucket directory without following links/junctions
/// and removes the bucket itself if it becomes empty.
fn sweep_single_bucket_trash(bucket_path: &Path) -> usize {
    let Ok(bucket_meta) = fs::symlink_metadata(bucket_path) else {
        return 0;
    };
    if is_symlink_or_name_surrogate(bucket_path, &bucket_meta).unwrap_or(true)
        || !bucket_meta.is_dir()
    {
        return 0;
    }
    let Ok(children) = fs::read_dir(bucket_path) else {
        return 0;
    };
    let mut swept = 0usize;
    for child in children.flatten() {
        let name = child.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(WORKTREE_TRASH_DIR_PREFIX)
            && remove_entry_no_follow(&child.path()).is_ok()
        {
            swept += 1;
        }
    }
    if swept > 0 {
        let _ = fs::remove_dir(bucket_path);
    }
    swept
}

/// Removes a linked worktree directory without ever following symlinks or Windows NTFS junctions,
/// deleting all non-`.git` entries first and removing `.git` last. If removing the outer directory
/// fails after `.git` is unlinked, `.git` is immediately restored so the worktree stays retryable.
pub(crate) fn remove_worktree_directory_git_last(worktree_root: &Path) -> Result<(), RuntimeError> {
    remove_worktree_directory_git_last_with(worktree_root, remove_dir_with_transient_retry)
}

/// Core `.git`-last directory removal accepting a pluggable outer-directory remover.
pub(crate) fn remove_worktree_directory_git_last_with(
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

    remove_file_clearing_readonly(&dot_git, None).map_err(|err| {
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

    if is_symlink_or_name_surrogate(path, &meta).unwrap_or(true) {
        return unlink_symlink_or_junction(path, &meta);
    }

    if meta.is_dir() {
        for child_result in fs::read_dir(path)? {
            let child = child_result?;
            remove_entry_no_follow(&child.path())?;
        }
        clear_readonly_if_needed(path, &meta);
        fs::remove_dir(path)
    } else {
        remove_file_clearing_readonly(path, Some(&meta))
    }
}

/// Checks whether an ephemeral managed worktree remains clean and still sits on `initial_head`.
pub(crate) fn is_ephemeral_worktree_untouched_blocking(
    cli: &GitCli,
    worktree_path: &Path,
    initial_head: &str,
) -> bool {
    let Ok(status_out) = cli.run(
        worktree_path,
        &[
            "-c",
            "status.showUntrackedFiles=normal",
            "status",
            "--porcelain",
        ],
        &[],
        64 * 1024,
        None,
    ) else {
        return false;
    };
    if !status_out.succeeded() || !status_out.stdout.is_empty() {
        return false;
    }
    let Ok(head_out) = cli.run(worktree_path, &["rev-parse", "HEAD"], &[], 1024, None) else {
        return false;
    };
    if !head_out.succeeded() {
        return false;
    }
    head_out.stdout_lossy().trim() == initial_head.trim()
}
