//! Canonicalizes local workspace paths, derives stable deduplication keys, and probes directory/Git status.
//! Keeps filesystem inspection read-only and subprocess-free so listing recent workspaces stays fast.

use std::{
    fs,
    path::{Path, PathBuf},
};

use pamu_platform::paths::{
    canonicalize_normalized, is_network_path, strip_windows_extended_prefix_for_compare,
};

use crate::RuntimeError;

/// Validated local workspace directory resolved to its physical filesystem location.
/// `identity_key` enforces single-entry uniqueness across aliases, symlinks, and platform casing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CanonicalWorkspace {
    pub path: PathBuf,
    pub path_str: String,
    pub identity_key: String,
    pub name: String,
}

/// Parsed Git `HEAD` orientation shared by workspace probing and Git metadata watchers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum GitHeadState {
    Branch(String),
    Detached { short_oid: String },
    Unknown,
}

/// Live read-only filesystem and Git metadata probed for a stored workspace path.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WorkspaceProbe {
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
}

/// Canonicalizes an existing local directory and builds its display name and deduplication key.
pub(crate) fn canonicalize_local_workspace(
    path: &Path,
) -> Result<CanonicalWorkspace, RuntimeError> {
    if path.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    if is_network_path(path) {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ));
    }
    let canonical = canonicalize_normalized(path)
        .ok()
        .filter(|resolved| resolved.is_dir())
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ))?;
    if is_network_path(&canonical) {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ));
    }
    let path_str = canonical
        .to_str()
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ))?
        .to_string();
    let identity_key = normalize_identity_key(&path_str);
    let name = workspace_display_name(&canonical, &path_str);
    Ok(CanonicalWorkspace {
        path: canonical,
        path_str,
        identity_key,
        name,
    })
}

/// Derives a normalized deduplication key for an already-persisted workspace path.
/// Computes a normalized identity key for a stored path string without performing filesystem I/O.
pub(crate) fn normalize_stored_path_identity_key(raw_path: &str) -> String {
    normalize_identity_key(trim_trailing_separators(raw_path))
}

pub(crate) fn identity_key_for_stored_path(raw_path: &str) -> (String, String, String) {
    let candidate = Path::new(raw_path);
    if let Ok(resolved) = canonicalize_local_workspace(candidate) {
        return (resolved.path_str, resolved.identity_key, resolved.name);
    }
    let trimmed = trim_trailing_separators(raw_path);
    let identity_key = normalize_identity_key(trimmed);
    let name = workspace_display_name(Path::new(trimmed), trimmed);
    (trimmed.to_string(), identity_key, name)
}

/// Probes whether a workspace directory still exists on disk and whether it sits inside a Git repository.
pub(crate) fn inspect_workspace(path: &Path) -> WorkspaceProbe {
    if !path.is_dir() {
        return WorkspaceProbe::default();
    }
    let Some(git_dir) = find_git_dir(path) else {
        return WorkspaceProbe {
            available: true,
            is_git_repo: false,
            git_branch: None,
        };
    };
    let git_branch = read_git_head_label(&git_dir);
    WorkspaceProbe {
        available: true,
        is_git_repo: true,
        git_branch,
    }
}

/// Normalizes a filesystem path into a separator- and case-aware deduplication key for the host platform.
pub fn normalize_identity_key(path: &str) -> String {
    let stripped = strip_windows_extended_prefix_for_compare(path.trim());
    let unified = stripped.replace('\\', "/");
    let trimmed = trim_trailing_separators(&unified);
    #[cfg(windows)]
    {
        trimmed.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Extracts a concise folder display name, falling back to the full root string for drive/root paths.
fn workspace_display_name(path: &Path, fallback: &str) -> String {
    path.file_name()
        .and_then(|segment| segment.to_str())
        .filter(|segment| !segment.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| fallback.to_string())
}

/// Trims trailing path separators while preserving filesystem roots like `/` or `C:\`.
fn trim_trailing_separators(path: &str) -> &str {
    let trimmed = path.trim();
    if trimmed == "/" {
        return trimmed;
    }
    #[cfg(windows)]
    {
        if trimmed.len() == 3 && trimmed.as_bytes()[1] == b':' {
            return trimmed;
        }
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        trimmed
    } else {
        stripped
    }
}

/// Walks parent directories to locate `(canonical_toplevel, canonical_git_dir)` for a standard
/// `.git` directory or validated linked worktree `gitdir:` file. Stops at broken `.git` files
/// just like `git rev-parse` instead of climbing to an outer parent repository.
pub(crate) fn find_git_toplevel_and_dir(start: &Path) -> Option<(PathBuf, PathBuf)> {
    for ancestor in start.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() {
            let toplevel =
                canonicalize_normalized(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
            let git_dir = canonicalize_normalized(&dot_git).unwrap_or(dot_git);
            return Some((toplevel, git_dir));
        }
        if dot_git.is_file() {
            let content = fs::read_to_string(&dot_git).ok()?;
            let raw_target = content
                .lines()
                .find_map(|line| line.trim().strip_prefix("gitdir:"))?
                .trim();
            if raw_target.is_empty() {
                return None;
            }
            let target_path = Path::new(raw_target);
            let resolved = if target_path.is_absolute() {
                target_path.to_path_buf()
            } else {
                ancestor.join(target_path)
            };
            if resolved.is_dir() {
                let toplevel =
                    canonicalize_normalized(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
                let git_dir = canonicalize_normalized(&resolved).unwrap_or(resolved);
                return Some((toplevel, git_dir));
            }
            // Stop at a broken `.git` file just like `git rev-parse` instead of climbing to an outer parent repo.
            return None;
        }
    }
    None
}

/// Walks parent directories to locate the canonical enclosing `.git` directory or linked worktree `gitdir`.
pub(crate) fn find_git_dir(start: &Path) -> Option<PathBuf> {
    find_git_toplevel_and_dir(start).map(|(_, git_dir)| git_dir)
}

/// Parses a Git `HEAD` file without spawning a subprocess into a branch name, detached commit OID, or unknown state.
pub(crate) fn read_git_head_state(git_dir: &Path) -> GitHeadState {
    let Ok(content) = fs::read_to_string(git_dir.join("HEAD")) else {
        return GitHeadState::Unknown;
    };
    let head = content.trim();
    if head.is_empty() {
        return GitHeadState::Unknown;
    }
    if let Some(branch) = head.strip_prefix("ref: refs/heads/") {
        let cleaned = branch.trim();
        if !cleaned.is_empty() {
            return GitHeadState::Branch(cleaned.to_string());
        }
        return GitHeadState::Unknown;
    }
    if let Some(reference) = head.strip_prefix("ref:") {
        let cleaned = reference.trim();
        let short = cleaned.rsplit('/').next().unwrap_or(cleaned);
        if !short.is_empty() {
            return GitHeadState::Branch(short.to_string());
        }
        return GitHeadState::Unknown;
    }
    if head.len() >= 7 && head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return GitHeadState::Detached {
            short_oid: head[..7].to_string(),
        };
    }
    GitHeadState::Unknown
}

/// Reads a Git `HEAD` file into a branch name or short detached commit SHA.
fn read_git_head_label(git_dir: &Path) -> Option<String> {
    match read_git_head_state(git_dir) {
        GitHeadState::Branch(branch) => Some(branch),
        GitHeadState::Detached { short_oid } => Some(short_oid),
        GitHeadState::Unknown => None,
    }
}

/// Resolves the canonical repository root key for `path` without spawning `git`, so the main
/// repository and every linked Git worktree share one normalized key. Falls back to the
/// canonicalized (or normalized) folder path for non-Git or unavailable directories.
pub fn resolve_canonical_repo_root_key(path: &Path) -> String {
    let canonical = canonicalize_normalized(path).ok();
    let probe_path = canonical.as_deref().unwrap_or(path);
    if let Some(git_dir) = find_git_dir(probe_path) {
        let common_dir = resolve_git_common_dir(&git_dir);
        let repo_root = if common_dir.file_name().and_then(|n| n.to_str()) == Some(".git") {
            common_dir.parent().unwrap_or(&common_dir)
        } else {
            &common_dir
        };
        let resolved_root =
            canonicalize_normalized(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        return normalize_identity_key(&resolved_root.to_string_lossy());
    }
    normalize_identity_key(&probe_path.to_string_lossy())
}

/// Resolves the shared Git common directory (`<repo>/.git`) from a `.git` dir or linked worktree `gitdir`.
fn resolve_git_common_dir(git_dir: &Path) -> PathBuf {
    let commondir_file = git_dir.join("commondir");
    if let Ok(raw) = fs::read_to_string(&commondir_file) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let target = Path::new(trimmed);
            let joined = if target.is_absolute() {
                target.to_path_buf()
            } else {
                git_dir.join(target)
            };
            if joined.is_dir() {
                return canonicalize_normalized(&joined).unwrap_or(joined);
            }
        }
    }
    git_dir.to_path_buf()
}
