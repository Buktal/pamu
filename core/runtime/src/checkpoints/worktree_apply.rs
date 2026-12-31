//! Worktree-only `git restore --source=... --worktree` execution, symlink/NTFS-junction-safe
//! file deletion with empty parent directory pruning, post-write blob hash verification,
//! and commit-targeted reverse rollback.

use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Component, Path},
    time::Duration,
};

use pamu_platform::{
    fs_atomic::has_symlink_or_reparse_ancestor, paths::is_symlink_or_name_surrogate,
};

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError},
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, batch_literal_pathspecs},
    support::{remove_file_clearing_readonly, unlink_symlink_or_junction},
    workspace::normalize_identity_key,
};

use super::{
    classify::{PlannedRestoreEntry, TreeEntry, is_safe_repo_relative_path, normalize_rel_path},
    git_capture::{TimedGitSpec, run_git_owned_timed, run_git_timed},
};

/// Reads `git ls-tree -r -z` `(mode, blob_oid)` entries for `paths` inside `commit_oid`.
pub(super) fn read_tree_entries_for_paths(
    cli: &GitCli,
    repo_root: &Path,
    commit_oid: &str,
    paths: &[String],
    timeout: Duration,
) -> Result<HashMap<String, TreeEntry>, RuntimeError> {
    let mut map = HashMap::new();
    if paths.is_empty() {
        return Ok(map);
    }
    for batch in batch_literal_pathspecs(paths) {
        let mut args = vec![
            "ls-tree".to_string(),
            "-r".to_string(),
            "-z".to_string(),
            commit_oid.to_string(),
            "--".to_string(),
        ];
        args.extend(batch);
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd: repo_root,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
                cancel: None,
            },
        )?;
        if !out.succeeded() {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
        }
        for record in out.stdout_lossy().split('\0') {
            if let Some((meta, rel_path)) = record.split_once('\t') {
                let mut parts = meta.split_whitespace();
                if let (Some(mode), Some(_kind), Some(oid)) =
                    (parts.next(), parts.next(), parts.next())
                {
                    map.insert(
                        rel_path.to_string(),
                        TreeEntry {
                            mode: mode.to_string(),
                            blob_oid: oid.to_string(),
                        },
                    );
                }
            }
        }
    }
    Ok(map)
}

/// Computes Git blob hashes (applying repository clean filters) for existing regular worktree files.
pub(super) fn hash_worktree_files_batch(
    cli: &GitCli,
    repo_root: &Path,
    paths: &[String],
    timeout: Duration,
) -> Result<HashMap<String, String>, RuntimeError> {
    let mut hashes = HashMap::new();
    if paths.is_empty() {
        return Ok(hashes);
    }
    let (special_paths, simple_paths): (Vec<_>, Vec<_>) = paths
        .iter()
        .partition(|path| path.contains('\n') || path.contains('\r'));

    if !simple_paths.is_empty() {
        let mut stdin = String::new();
        for path in &simple_paths {
            stdin.push_str(path);
            stdin.push('\n');
        }
        let out = run_git_timed(
            cli,
            &["hash-object", "--stdin-paths"],
            TimedGitSpec {
                cwd: repo_root,
                stdin: Some(stdin.as_bytes()),
                extra_env: &[],
                timeout,
                max_stdout_bytes: simple_paths.len().saturating_mul(128).max(4_096),
                cancel: None,
            },
        )?;
        let stdout = out.stdout_lossy();
        let lines: Vec<&str> = stdout.lines().map(str::trim).collect();
        if out.succeeded()
            && lines.len() == simple_paths.len()
            && lines.iter().all(|oid| !oid.is_empty())
        {
            for (path, oid) in simple_paths.iter().zip(lines) {
                hashes.insert((*path).clone(), oid.to_string());
            }
        } else {
            for path in simple_paths {
                let single = run_git_timed(
                    cli,
                    &["hash-object", "--", path],
                    TimedGitSpec {
                        cwd: repo_root,
                        stdin: None,
                        extra_env: &[],
                        timeout,
                        max_stdout_bytes: 256,
                        cancel: None,
                    },
                )?;
                if single.succeeded() {
                    let oid = single.stdout_lossy().trim().to_string();
                    if !oid.is_empty() {
                        hashes.insert(path.clone(), oid);
                    }
                }
            }
        }
    }

    for path in special_paths {
        let out = run_git_timed(
            cli,
            &["hash-object", "--", path],
            TimedGitSpec {
                cwd: repo_root,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: 256,
                cancel: None,
            },
        )?;
        if out.succeeded() {
            let oid = out.stdout_lossy().trim().to_string();
            if !oid.is_empty() {
                hashes.insert(path.clone(), oid);
            }
        }
    }
    Ok(hashes)
}

/// Hashes a symlink's raw link target string via `git hash-object --stdin` matching Git's `120000` blob semantics.
pub(super) fn hash_symlink_target(
    cli: &GitCli,
    repo_root: &Path,
    abs_path: &Path,
    timeout: Duration,
) -> Option<String> {
    let target = fs::read_link(abs_path).ok()?;
    let target_str = target.to_string_lossy().replace('\\', "/");
    let out = run_git_timed(
        cli,
        &["hash-object", "--stdin"],
        TimedGitSpec {
            cwd: repo_root,
            stdin: Some(target_str.as_bytes()),
            extra_env: &[],
            timeout,
            max_stdout_bytes: 256,
            cancel: None,
        },
    )
    .ok()?;
    out.succeeded()
        .then(|| out.stdout_lossy().trim().to_string())
        .filter(|oid| !oid.is_empty())
}

/// Restores `paths` strictly into the working tree (`--worktree`, never `--staged`) from `source_commit`.
pub(super) fn run_git_restore_worktree(
    cli: &GitCli,
    repo_root: &Path,
    source_commit: &str,
    paths: &[String],
    timeout: Duration,
) -> Result<(), RuntimeError> {
    if paths.is_empty() {
        return Ok(());
    }
    for rel_path in paths {
        if let Some(parent) = Path::new(rel_path).parent()
            && !parent.as_os_str().is_empty()
            && has_symlink_or_reparse_ancestor(repo_root, parent)
        {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                format!("Refused to restore through symlink or junction ancestor: {rel_path}"),
            )));
        }
    }
    for batch in batch_literal_pathspecs(paths) {
        let mut args = vec![
            "restore".to_string(),
            format!("--source={source_commit}"),
            "--worktree".to_string(),
            "--".to_string(),
        ];
        args.extend(batch);
        let out = run_git_owned_timed(
            cli,
            &args,
            TimedGitSpec {
                cwd: repo_root,
                stdin: None,
                extra_env: &[],
                timeout,
                max_stdout_bytes: 64 * 1024,
                cancel: None,
            },
        )?;
        if !out.succeeded() {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                out.stderr.trim().to_string(),
            )));
        }
    }
    Ok(())
}

/// Reverts `paths` on disk back to `target_commit` (used for automatic and interrupted `pre-restore` rollback).
pub(super) fn rollback_paths_to_commit(
    cli: &GitCli,
    repo_root: &Path,
    execution_root: &Path,
    target_commit: &str,
    paths: &[String],
    timeout: Duration,
) -> Result<(), RuntimeError> {
    let safe_paths: Vec<String> = paths
        .iter()
        .map(|p| normalize_rel_path(p))
        .filter(|p| is_safe_repo_relative_path(p))
        .collect();
    let tree_entries =
        read_tree_entries_for_paths(cli, repo_root, target_commit, &safe_paths, timeout)?;

    let mut to_restore: Vec<(String, TreeEntry)> = Vec::new();
    let mut to_delete: Vec<String> = Vec::new();
    for path in safe_paths {
        if let Some(entry) = tree_entries.get(&path) {
            to_restore.push((path, entry.clone()));
        } else {
            to_delete.push(path);
        }
    }

    for rel_path in &to_delete {
        safe_delete_worktree_file(repo_root, execution_root, rel_path)?;
    }
    let restore_paths = filter_divergent_restore_paths(cli, repo_root, &to_restore, timeout)?;
    run_git_restore_worktree(cli, repo_root, target_commit, &restore_paths, timeout)?;

    let groups = if to_restore.is_empty() {
        Vec::new()
    } else {
        vec![(target_commit.to_string(), to_restore)]
    };
    verify_restored_worktree(cli, repo_root, &groups, &to_delete, timeout)
}

/// Checks whether live Unix file permissions match the Git executable bit (`100755` vs `100644`).
fn regular_file_mode_matches(meta: &fs::Metadata, expected_mode: &str) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let is_exec = (meta.permissions().mode() & 0o111) != 0;
        is_exec == (expected_mode == "100755")
    }
    #[cfg(not(unix))]
    {
        let _ = (meta, expected_mode);
        true
    }
}

/// Filters `to_restore` down to paths whose live worktree content differs from `TreeEntry`,
/// avoiding unnecessary overwrites of already-matching (and potentially read-locked) files during rollback.
fn filter_divergent_restore_paths(
    cli: &GitCli,
    repo_root: &Path,
    to_restore: &[(String, TreeEntry)],
    timeout: Duration,
) -> Result<Vec<String>, RuntimeError> {
    let mut regular_paths = Vec::new();
    for (rel_path, expected) in to_restore {
        if expected.mode == "120000" {
            continue;
        }
        let abs = repo_root.join(rel_path);
        if let Ok(meta) = fs::symlink_metadata(&abs)
            && !is_symlink_or_name_surrogate(&abs, &meta).unwrap_or(true)
            && meta.is_file()
            && regular_file_mode_matches(&meta, &expected.mode)
        {
            regular_paths.push(rel_path.clone());
        }
    }
    let actual_hashes = hash_worktree_files_batch(cli, repo_root, &regular_paths, timeout)?;
    let mut divergent = Vec::new();
    for (rel_path, expected) in to_restore {
        let already_matches = expected.mode != "120000"
            && actual_hashes.get(rel_path).map(String::as_str) == Some(expected.blob_oid.as_str());
        if !already_matches {
            divergent.push(rel_path.clone());
        }
    }
    Ok(divergent)
}

/// Safely deletes one newly created worktree file without ever traversing or following symlinks
/// or Windows NTFS junctions, then prunes newly emptied ancestor directories inside the workspace.
pub(super) fn safe_delete_worktree_file(
    repo_root: &Path,
    execution_root: &Path,
    rel_path: &str,
) -> Result<(), RuntimeError> {
    if !is_safe_repo_relative_path(rel_path) {
        return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
            format!("unsafe checkpoint delete path: {rel_path}"),
        )));
    }

    // Walk every intermediate ancestor component and refuse if any parent is a symlink or NTFS junction.
    let components: Vec<&std::ffi::OsStr> = Path::new(rel_path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(seg) => Some(seg),
            _ => None,
        })
        .collect();
    let mut cursor = repo_root.to_path_buf();
    for parent_seg in components.iter().take(components.len().saturating_sub(1)) {
        cursor.push(parent_seg);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if is_symlink_or_name_surrogate(&cursor, &meta).unwrap_or(true) => {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    "refusing to delete through symlink or NTFS junction".into(),
                )));
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    err.to_string(),
                )));
            }
        }
    }

    let abs_path = repo_root.join(rel_path);
    match fs::symlink_metadata(&abs_path) {
        Ok(meta) => {
            if is_symlink_or_name_surrogate(&abs_path, &meta).unwrap_or(true) {
                unlink_symlink_or_junction(&abs_path, &meta).map_err(|err| {
                    RuntimeError::Checkpoint(CheckpointError::RestoreFailed(err.to_string()))
                })?;
            } else if meta.is_dir() {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    "expected file for checkpoint delete but found directory".into(),
                )));
            } else {
                remove_file_clearing_readonly(&abs_path, Some(&meta)).map_err(|err| {
                    RuntimeError::Checkpoint(CheckpointError::RestoreFailed(err.to_string()))
                })?;
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                err.to_string(),
            )));
        }
    }

    prune_empty_ancestor_dirs(abs_path.parent(), repo_root, execution_root);
    Ok(())
}

/// Removes empty ancestor directories created exclusively by the deleted file, stopping before
/// `repo_root` and `execution_root` and never traversing symlinks/junctions.
fn prune_empty_ancestor_dirs(start: Option<&Path>, repo_root: &Path, execution_root: &Path) {
    let repo_key = normalize_identity_key(&repo_root.to_string_lossy());
    let exec_key = normalize_identity_key(&execution_root.to_string_lossy());
    let mut current = start.map(Path::to_path_buf);

    while let Some(dir) = current {
        let dir_key = normalize_identity_key(&dir.to_string_lossy());
        if dir_key == repo_key || dir_key == exec_key || !dir_key.starts_with(&repo_key) {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            break;
        };
        if is_symlink_or_name_surrogate(&dir, &meta).unwrap_or(true) || !meta.is_dir() {
            break;
        }
        if fs::remove_dir(&dir).is_err() {
            break;
        }
        current = dir.parent().map(Path::to_path_buf);
    }
}

/// Returns true when `rel_path` matches a restored path under Unicode case-folding (Windows/macOS).
#[cfg(any(windows, target_os = "macos"))]
fn is_case_only_rename_target(
    rel_path: &str,
    restore_groups: &[(String, Vec<(String, TreeEntry)>)],
) -> bool {
    let lower = rel_path.to_lowercase();
    restore_groups.iter().any(|(_, entries)| {
        entries.iter().any(|(restored, _)| {
            if restored == rel_path {
                return false;
            }
            if restored.to_lowercase() == lower {
                return true;
            }
            // Also permit case-only parent directory renames (e.g. `Src/a.rs` -> `src/a.rs`).
            let restored_lower = restored.to_lowercase();
            let prefix = format!("{lower}/");
            restored_lower.starts_with(&prefix)
        })
    })
}

/// Walks every normal component under `repo_root` via `read_dir` checking exact filename casing.
#[cfg(any(windows, target_os = "macos"))]
fn exact_path_exists_under_root(repo_root: &Path, rel_path: &str) -> Result<bool, RuntimeError> {
    let mut current = repo_root.to_path_buf();
    for component in Path::new(rel_path).components() {
        let std::path::Component::Normal(seg) = component else {
            return Ok(false);
        };
        let read_dir = fs::read_dir(&current).map_err(|err| {
            RuntimeError::Checkpoint(CheckpointError::RestoreFailed(err.to_string()))
        })?;
        let mut matched = false;
        for entry in read_dir {
            let entry = entry.map_err(|err| {
                RuntimeError::Checkpoint(CheckpointError::RestoreFailed(err.to_string()))
            })?;
            if entry.file_name() == seg {
                matched = true;
                break;
            }
        }
        if !matched {
            return Ok(false);
        }
        current.push(seg);
    }
    Ok(true)
}

/// Post-write verification confirming every restored file matches its target Git blob hash
/// and every newly added file selected for deletion is absent from disk.
pub(super) fn verify_restored_worktree(
    cli: &GitCli,
    repo_root: &Path,
    restore_groups: &[(String, Vec<(String, TreeEntry)>)],
    delete_paths: &[String],
    timeout: Duration,
) -> Result<(), RuntimeError> {
    for rel_path in delete_paths {
        let abs = repo_root.join(rel_path);
        match fs::symlink_metadata(&abs) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Ok(_) => {
                #[cfg(any(windows, target_os = "macos"))]
                if is_case_only_rename_target(rel_path, restore_groups)
                    && !exact_path_exists_under_root(repo_root, rel_path)?
                {
                    continue;
                }
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    format!("deleted path still present after restore: {rel_path}"),
                )));
            }
            Err(err) => {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    err.to_string(),
                )));
            }
        }
    }

    let mut regular_expected: Vec<(&str, &str)> = Vec::new();
    for (_, entries) in restore_groups {
        for (rel_path, expected) in entries {
            let abs = repo_root.join(rel_path);
            let meta = fs::symlink_metadata(&abs).map_err(|err| {
                RuntimeError::Checkpoint(CheckpointError::RestoreFailed(format!(
                    "restored file missing ({rel_path}): {err}"
                )))
            })?;
            if expected.mode == "120000" {
                let actual = hash_symlink_target(cli, repo_root, &abs, timeout);
                if actual.as_deref() != Some(expected.blob_oid.as_str()) {
                    return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                        format!("restored symlink hash mismatch: {rel_path}"),
                    )));
                }
            } else {
                if meta.is_dir() || is_symlink_or_name_surrogate(&abs, &meta).unwrap_or(true) {
                    return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                        format!("restored path type mismatch: {rel_path}"),
                    )));
                }
                if !regular_file_mode_matches(&meta, &expected.mode) {
                    return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                        format!("restored file mode mismatch: {rel_path}"),
                    )));
                }
                regular_expected.push((rel_path.as_str(), expected.blob_oid.as_str()));
            }
        }
    }

    if !regular_expected.is_empty() {
        let paths: Vec<String> = regular_expected
            .iter()
            .map(|(p, _)| (*p).to_string())
            .collect();
        let actual_hashes = hash_worktree_files_batch(cli, repo_root, &paths, timeout)?;
        for (rel_path, expected_oid) in regular_expected {
            if actual_hashes.get(rel_path).map(String::as_str) != Some(expected_oid) {
                return Err(RuntimeError::Checkpoint(CheckpointError::RestoreFailed(
                    format!("restored file hash mismatch: {rel_path}"),
                )));
            }
        }
    }
    Ok(())
}

/// Groups concrete restore and delete operations from validated preview entries by source commit.
#[expect(
    clippy::type_complexity,
    reason = "internal tuple mirrors ConcreteRestoreOps fields cleanly"
)]
pub(super) fn group_restore_operations(
    selected_entries: &[&PlannedRestoreEntry],
) -> (
    Vec<String>,
    Vec<(String, Vec<(String, TreeEntry)>)>,
    Vec<String>,
) {
    let mut commit_order: Vec<String> = Vec::new();
    let mut restore_map: HashMap<String, Vec<(String, TreeEntry)>> = HashMap::new();
    let mut delete_paths: Vec<String> = Vec::new();
    let mut concrete_seen = HashSet::new();
    let mut all_concrete_paths = Vec::new();

    for entry in selected_entries {
        if concrete_seen.insert(entry.path.clone()) {
            all_concrete_paths.push(entry.path.clone());
            if let Some(ref tree_entry) = entry.before_entry {
                push_restore_entry(
                    &mut commit_order,
                    &mut restore_map,
                    &entry.target_before_commit,
                    entry.path.clone(),
                    tree_entry.clone(),
                );
            } else {
                delete_paths.push(entry.path.clone());
            }
        }
        if let Some(ref old_p) = entry.old_path
            && concrete_seen.insert(old_p.clone())
        {
            all_concrete_paths.push(old_p.clone());
            if let Some(ref old_entry) = entry.old_path_before_entry {
                let old_commit = entry
                    .old_path_before_commit
                    .as_deref()
                    .unwrap_or(&entry.target_before_commit);
                push_restore_entry(
                    &mut commit_order,
                    &mut restore_map,
                    old_commit,
                    old_p.clone(),
                    old_entry.clone(),
                );
            }
        }
    }

    let restore_by_commit = commit_order
        .into_iter()
        .filter_map(|commit| restore_map.remove(&commit).map(|items| (commit, items)))
        .collect();
    (all_concrete_paths, restore_by_commit, delete_paths)
}

/// Appends one `(path, TreeEntry)` restore item grouped by its source commit while preserving order.
fn push_restore_entry(
    order: &mut Vec<String>,
    map: &mut HashMap<String, Vec<(String, TreeEntry)>>,
    commit: &str,
    path: String,
    entry: TreeEntry,
) {
    let bucket = map.entry(commit.to_string()).or_insert_with(|| {
        order.push(commit.to_string());
        Vec::new()
    });
    bucket.push((path, entry));
}

/// Executes deletion, worktree restore, `post_apply`, and post-write verification synchronously.
pub(super) fn execute_apply_and_verify<F>(
    cli: &GitCli,
    repo: &Path,
    exec: &Path,
    restore_by_commit: &[(String, Vec<(String, TreeEntry)>)],
    delete_paths: &[String],
    timeout: Duration,
    post_apply: F,
) -> Result<(), RuntimeError>
where
    F: FnOnce(&Path) -> Result<(), RuntimeError>,
{
    // Delete paths created after the checkpoint BEFORE restoring so file<->directory swaps never collide.
    for rel_path in delete_paths {
        safe_delete_worktree_file(repo, exec, rel_path)?;
    }
    for (before_commit, entries) in restore_by_commit {
        let paths: Vec<String> = entries.iter().map(|(p, _)| p.clone()).collect();
        run_git_restore_worktree(cli, repo, before_commit, &paths, timeout)?;
    }
    post_apply(repo)?;
    verify_restored_worktree(cli, repo, restore_by_commit, delete_paths, timeout)
}
