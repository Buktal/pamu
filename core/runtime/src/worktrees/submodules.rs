//! Submodule presence detection for managed worktrees: `.gitmodules` lookup via `GitCli`
//! (zero spawns when `.gitmodules` is absent) and fail-closed full-index `160000` gitlink scan
//! for destructive removal safety.

use std::path::{Component, Path};

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli},
};

/// Detects initialized submodules for worktree listing without scanning the full Git index:
/// checks `<admin_dir>/modules` first, then queries `.gitmodules` via `git config -z` only when present.
pub(crate) fn detect_initialized_submodules(
    cli: &GitCli,
    worktree_root: &Path,
    admin_dir: &Path,
) -> bool {
    if admin_dir.join("modules").exists() {
        return true;
    }
    let gitmodules_path = worktree_root.join(".gitmodules");
    let Ok(gitmodules_meta) = std::fs::symlink_metadata(&gitmodules_path) else {
        return false;
    };
    if !gitmodules_meta.is_file()
        || pamu_platform::paths::is_symlink_or_name_surrogate(&gitmodules_path, &gitmodules_meta)
            .unwrap_or(true)
    {
        return false;
    }
    let Ok(output) = cli.run(
        worktree_root,
        &[
            "config",
            "--no-includes",
            "-z",
            "--file",
            ".gitmodules",
            "--get-regexp",
            r"^submodule\..*\.path$",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    ) else {
        // Fail closed when git config cannot spawn or times out while `.gitmodules` is present.
        return true;
    };
    if output.exit_code == Some(1) {
        return false;
    }
    if !output.succeeded() || output.truncated {
        // Fail closed on corrupt .gitmodules, git config errors (> 1), or truncated output.
        return true;
    }
    parse_git_config_z_paths(&output.stdout)
        .into_iter()
        .any(|rel_path| {
            is_safe_relative_submodule_path(&rel_path)
                && worktree_root.join(&rel_path).join(".git").exists()
        })
}

/// Strictly detects initialized submodules for destructive removal safety, failing closed on any
/// `git ls-files --stage -z` error, timeout, or non-zero exit so bare `160000` gitlinks are never lost.
pub(crate) fn detect_initialized_submodules_strict(
    cli: &GitCli,
    worktree_root: &Path,
    admin_dir: &Path,
) -> Result<bool, RuntimeError> {
    if detect_initialized_submodules(cli, worktree_root, admin_dir) {
        return Ok(true);
    }
    let dot_git = worktree_root.join(".git");
    let git_dir_str = dot_git.to_string_lossy().into_owned();
    let work_tree_str = worktree_root.to_string_lossy().into_owned();
    let extra_env = [
        ("GIT_DIR", git_dir_str.as_str()),
        ("GIT_WORK_TREE", work_tree_str.as_str()),
    ];
    let output = cli.run(
        worktree_root,
        &["ls-files", "--stage", "-z"],
        &extra_env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !output.succeeded() || output.truncated {
        return Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            "Unable to verify submodule gitlinks before removing worktree".into(),
        )));
    }
    for record in output.stdout.split(|&b| b == 0) {
        if !record.starts_with(b"160000 ") {
            continue;
        }
        if let Some(tab_pos) = record.iter().position(|&b| b == b'\t') {
            let rel_path = path_from_git_bytes(&record[tab_pos + 1..]);
            if is_safe_relative_submodule_path(&rel_path)
                && worktree_root.join(&rel_path).join(".git").exists()
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Parses NUL-delimited `submodule.<name>.path\nvalue\0` output from `git config --get-regexp ... -z`.
fn parse_git_config_z_paths(stdout: &[u8]) -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    for record in stdout.split(|&b| b == 0) {
        if record.is_empty() {
            continue;
        }
        // Match the `.path\n` key boundary so subsection names containing embedded newlines do not shift the split.
        let Some(pos) = record
            .windows(6)
            .position(|window| window == b".path\n")
            .map(|idx| idx + 6)
            .or_else(|| record.iter().position(|&b| b == b'\n').map(|idx| idx + 1))
        else {
            continue;
        };
        let value = &record[pos..];
        if !value.is_empty() {
            paths.push(path_from_git_bytes(value));
        }
    }
    paths
}

/// Converts raw Git `-z` path bytes losslessly on Unix and via UTF-8 lossy decoding elsewhere.
fn path_from_git_bytes(bytes: &[u8]) -> std::path::PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        std::path::PathBuf::from(std::ffi::OsStr::from_bytes(bytes))
    }
    #[cfg(not(unix))]
    {
        std::path::PathBuf::from(String::from_utf8_lossy(bytes).into_owned())
    }
}

/// Returns whether a `.gitmodules` path stays strictly inside the worktree root without traversal.
fn is_safe_relative_submodule_path(rel_path: &Path) -> bool {
    rel_path.is_relative()
        && rel_path
            .components()
            .all(|component| matches!(component, Component::Normal(_) | Component::CurDir))
}
