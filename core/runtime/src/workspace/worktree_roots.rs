//! Managed worktree root directory validation, union resolution, two-level managed layout
//! verification, and bidirectional Git linked-worktree ownership checks shared by runtime
//! execution-root resolution and the desktop host settings store.

use std::{
    collections::HashSet,
    fs,
    path::{Component, Path, PathBuf},
};

use pamu_platform::{
    paths::{
        canonicalize_future_path, canonicalize_normalized, is_symlink_or_name_surrogate,
        is_within_canonical_root, normalize_extended_path,
    },
    process::strip_outer_quotes,
};

use super::canonical::{find_git_dir, normalize_identity_key};

/// Maximum wall-clock duration (seconds) allowed for a single `git worktree add` operation (ADR 0011).
pub const WORKTREE_CREATE_TIMEOUT_SECS: u64 = 120;

/// Maximum historical managed worktree root directories retained in `settings.json` (`previousWorktreesDirectories`).
pub const MAX_PREVIOUS_WORKTREE_DIRS: usize = 16;

/// Maximum Unicode character length accepted for a custom `worktreesDirectory` setting.
pub const MAX_WORKTREE_DIRECTORY_CHARS: usize = 1_024;

/// Default parent directory name created beneath a configured or home base directory for managed worktrees.
pub const DEFAULT_WORKTREES_NAMESPACE_DIR: &str = ".pamu";

/// Default subfolder name created beneath `.pamu/` for managed worktrees.
pub const DEFAULT_WORKTREES_DIR_NAME: &str = "worktrees";

/// Verified Git linked-worktree geometry proven to share the owning workspace's `git-common-dir`
/// with bidirectional `.git` <-> `<gitdir>/gitdir` agreement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedLinkedWorktree {
    pub worktree_toplevel: PathBuf,
    pub execution_path: PathBuf,
    pub git_dir: PathBuf,
    pub git_common_dir: PathBuf,
}

/// Provides the live deduplicated list of managed worktree root directories
/// (`[default_root, configured_root?, ...previous_roots]`) without coupling `core/runtime` to host settings.
pub trait ManagedWorktreeRootsProvider: Send + Sync {
    /// Returns all currently recognized managed worktree root directories.
    fn managed_worktree_roots(&self) -> Vec<PathBuf>;

    /// Returns the active managed worktree root directory where newly created worktrees are placed.
    fn active_worktree_root(&self) -> Option<PathBuf> {
        self.managed_worktree_roots().into_iter().next()
    }
}

/// Static `ManagedWorktreeRootsProvider` used by default runtime instances and unit tests.
#[derive(Clone, Debug, Default)]
pub struct StaticManagedWorktreeRoots {
    active_root: Option<PathBuf>,
    roots: Vec<PathBuf>,
}

impl StaticManagedWorktreeRoots {
    /// Builds a static provider wrapping `roots` with the first entry as the active creation root.
    pub fn new(roots: impl IntoIterator<Item = PathBuf>) -> Self {
        let roots: Vec<PathBuf> = roots.into_iter().collect();
        let active_root = roots.first().cloned();
        Self { active_root, roots }
    }

    /// Builds a static provider with an explicit active creation root plus additional historical roots.
    pub fn with_active_and_previous(
        active_root: PathBuf,
        additional_roots: impl IntoIterator<Item = PathBuf>,
    ) -> Self {
        let mut roots = vec![active_root.clone()];
        roots.extend(additional_roots);
        Self {
            active_root: Some(active_root),
            roots,
        }
    }
}

impl ManagedWorktreeRootsProvider for StaticManagedWorktreeRoots {
    /// Returns the static managed worktree root list.
    fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.roots.clone()
    }

    /// Returns the active root directory for newly created managed worktrees.
    fn active_worktree_root(&self) -> Option<PathBuf> {
        self.active_root
            .clone()
            .or_else(|| self.roots.first().cloned())
    }
}

/// Computes the default managed worktrees root directory under `base_dir` (`<base_dir>/.pamu/worktrees`).
pub fn default_worktrees_directory(base_dir: &Path) -> PathBuf {
    base_dir
        .join(DEFAULT_WORKTREES_NAMESPACE_DIR)
        .join(DEFAULT_WORKTREES_DIR_NAME)
}

/// Normalizes and validates an optional custom `worktreesDirectory` input.
/// Empty or whitespace-only values resolve to `Ok(None)` (restore default); invalid paths
/// (relative, control/NUL chars, parent traversal, oversized, or filesystem/drive roots) are rejected.
pub fn normalize_and_validate_worktrees_directory(
    raw: Option<&str>,
) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = strip_outer_quotes(raw);
    if trimmed.is_empty() {
        return Ok(None);
    }
    validate_worktrees_directory_str(trimmed)?;
    Ok(Some(trim_non_root_trailing_separators(trimmed)))
}

/// Returns whether a persisted non-empty `worktreesDirectory` or history entry satisfies all validation rules.
pub fn is_valid_worktrees_directory(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && validate_worktrees_directory_str(trimmed).is_ok()
}

/// Validates a non-empty custom worktrees directory string against security and platform path rules.
fn validate_worktrees_directory_str(path_str: &str) -> Result<(), &'static str> {
    if path_str.chars().count() > MAX_WORKTREE_DIRECTORY_CHARS {
        return Err("受管 Worktree 根目录路径过长");
    }
    if path_str.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err("受管 Worktree 根目录不能包含控制字符");
    }
    if !is_absolute_host_path(path_str) {
        return Err("受管 Worktree 根目录必须是绝对路径");
    }
    let path = Path::new(path_str);
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("受管 Worktree 根目录不能包含上级目录跳转（..）");
    }
    let normalized = trim_non_root_trailing_separators(path_str);
    if is_filesystem_root(Path::new(&normalized)) {
        return Err("受管 Worktree 根目录不能设为磁盘或文件系统根目录");
    }
    // Re-check symlink resolution when the path already exists so a symlink to `/` or `C:\` is rejected.
    if let Ok(canonical) = dunce::canonicalize(&normalized)
        && is_filesystem_root(&canonical)
    {
        return Err("受管 Worktree 根目录不能指向磁盘或文件系统根目录");
    }
    Ok(())
}

/// Checks whether `raw` is a full absolute path on the host platform (rejecting Windows drive-relative
/// `C:foo` and root-relative `\foo` paths).
pub(crate) fn is_absolute_host_path(raw: &str) -> bool {
    #[cfg(windows)]
    {
        let bytes = raw.as_bytes();
        // Drive-rooted path: `C:\...` or `C:/...`
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return true;
        }
        // UNC path: `\\server\share...`
        if raw.starts_with(r"\\") || raw.starts_with("//") {
            return Path::new(raw).is_absolute();
        }
        false
    }
    #[cfg(not(windows))]
    {
        Path::new(raw).is_absolute()
    }
}

/// Checks whether `path` is a filesystem or Windows drive/UNC share root (`path.parent().is_none()`).
pub(crate) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
}

/// Trims trailing path separators from a validated non-root path.
fn trim_non_root_trailing_separators(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        raw.trim().to_string()
    } else {
        trimmed.to_string()
    }
}

/// Builds the deduplicated list of recognized managed worktree root directories from
/// `[default_root, configured_root?, ...previous_roots]`.
pub fn managed_worktree_roots_union(
    default_root: &Path,
    configured: Option<&str>,
    previous: &[String],
) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut roots = Vec::new();
    let mut push_root = |candidate: PathBuf| {
        if is_filesystem_root(&candidate) {
            return;
        }
        let resolved = resolve_nearest_real_path(&candidate);
        if is_filesystem_root(&resolved) {
            return;
        }
        let key = normalize_identity_key(&resolved.to_string_lossy());
        if seen.insert(key) {
            roots.push(resolved);
        }
    };

    push_root(default_root.to_path_buf());
    if let Some(active) = configured
        .map(str::trim)
        .filter(|value| is_valid_worktrees_directory(value))
    {
        push_root(PathBuf::from(trim_non_root_trailing_separators(active)));
    }
    for entry in previous {
        let trimmed = entry.trim();
        if is_valid_worktrees_directory(trimmed) {
            push_root(PathBuf::from(trim_non_root_trailing_separators(trimmed)));
        }
    }
    roots
}

/// Extracts `(bucket, repo_name)` when `candidate` resides at the exact two-level managed worktree
/// layout `<managed_root>/<bucket>/<repoName>` under any root in `managed_roots`.
pub fn extract_managed_worktree_parts(
    candidate: &Path,
    managed_roots: &[PathBuf],
) -> Option<(String, String)> {
    let real_candidate = resolve_nearest_real_path(candidate);
    if is_filesystem_root(&real_candidate) {
        return None;
    }
    for root in managed_roots {
        let real_root = resolve_nearest_real_path(root);
        if is_filesystem_root(&real_root) {
            continue;
        }
        if let Some(segments) = relative_normal_segments(&real_root, &real_candidate)
            && segments.len() == 2
        {
            // Preserve the original path segment casing for display (`repo_name`, `bucket`).
            let repo_name = real_candidate
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_string)
                .unwrap_or_else(|| segments[1].clone());
            let bucket = real_candidate
                .parent()
                .and_then(|parent| parent.file_name())
                .and_then(|name| name.to_str())
                .map(str::to_string)
                .unwrap_or_else(|| segments[0].clone());
            return Some((bucket, repo_name));
        }
    }
    None
}

/// Returns whether `candidate` resides at the exact two-level managed worktree layout
/// `<managed_root>/<bucket>/<repoName>` under any root in `managed_roots`.
pub fn is_managed_worktree_layout(candidate: &Path, managed_roots: &[PathBuf]) -> bool {
    extract_managed_worktree_parts(candidate, managed_roots).is_some()
}

/// Verifies that `candidate` is a genuine Git linked worktree belonging to `workspace_main_path`'s
/// Git repository (`git-common-dir`) with bidirectional `.git` <-> `<gitdir>/gitdir` agreement.
/// Supports monorepo workspaces located in a subdirectory of the main repository.
pub fn verify_linked_git_worktree(
    workspace_main_path: &Path,
    candidate: &Path,
) -> Option<VerifiedLinkedWorktree> {
    verify_linked_git_worktree_inner(workspace_main_path, candidate, false)
}

/// Verifies bidirectional linked worktree ownership even if a monorepo subdirectory has already been
/// partially removed or never finished checking out (used by cleanup/reconciliation paths).
pub(crate) fn verify_linked_git_worktree_for_cleanup(
    workspace_main_path: &Path,
    candidate: &Path,
) -> Option<VerifiedLinkedWorktree> {
    verify_linked_git_worktree_inner(workspace_main_path, candidate, true)
}

/// Shared implementation verifying bidirectional linked worktree ownership.
fn verify_linked_git_worktree_inner(
    workspace_main_path: &Path,
    candidate: &Path,
    allow_missing_subdir: bool,
) -> Option<VerifiedLinkedWorktree> {
    let canonical_main = canonicalize_normalized(workspace_main_path)
        .ok()
        .filter(|path| path.is_dir())?;
    let canonical_candidate = canonicalize_normalized(candidate)
        .ok()
        .filter(|path| path.is_dir())?;

    let (main_toplevel, main_git_dir) = find_git_toplevel_and_dir(&canonical_main)?;
    let main_common_dir = resolve_git_common_dir(&main_git_dir)?;
    let main_common_key = normalize_identity_key(&main_common_dir.to_string_lossy());

    let (wt_toplevel, wt_git_dir) = find_git_toplevel_and_dir(&canonical_candidate)?;
    // A linked worktree MUST have a regular non-symlink `.git` file (never a symlink or `.git/` directory).
    let wt_dot_git = wt_toplevel.join(".git");
    let wt_dot_git_meta = fs::symlink_metadata(&wt_dot_git).ok()?;
    if is_symlink_or_name_surrogate(&wt_dot_git, &wt_dot_git_meta).unwrap_or(true)
        || !wt_dot_git_meta.file_type().is_file()
    {
        return None;
    }
    if normalize_identity_key(&wt_toplevel.to_string_lossy())
        == normalize_identity_key(&main_toplevel.to_string_lossy())
    {
        return None;
    }

    let wt_common_dir = resolve_git_common_dir(&wt_git_dir)?;
    if normalize_identity_key(&wt_common_dir.to_string_lossy()) != main_common_key {
        return None;
    }

    // Reverse backlink check: `<wt_git_dir>/gitdir` must point back to `<wt_toplevel>/.git`,
    // preventing forged `.git` files outside Git's registered worktrees.
    if !verify_gitdir_backlink(&wt_git_dir, &wt_dot_git) {
        return None;
    }

    // Preserve monorepo subdirectory offset when the owning workspace lives inside a repo subdir.
    let workspace_subpath = canonical_main.strip_prefix(&main_toplevel).ok()?;
    let execution_path = if workspace_subpath.as_os_str().is_empty() {
        if normalize_identity_key(&canonical_candidate.to_string_lossy())
            != normalize_identity_key(&wt_toplevel.to_string_lossy())
        {
            return None;
        }
        wt_toplevel.clone()
    } else {
        let expected_subdir = wt_toplevel.join(workspace_subpath);
        let candidate_key = normalize_identity_key(&canonical_candidate.to_string_lossy());
        let toplevel_key = normalize_identity_key(&wt_toplevel.to_string_lossy());
        match canonicalize_normalized(&expected_subdir)
            .ok()
            .filter(|path| path.is_dir() && is_within_canonical_root(&wt_toplevel, path))
        {
            Some(canonical_expected) => {
                let expected_key = normalize_identity_key(&canonical_expected.to_string_lossy());
                if candidate_key != toplevel_key && candidate_key != expected_key {
                    return None;
                }
                canonical_expected
            }
            None if allow_missing_subdir && candidate_key == toplevel_key => expected_subdir,
            None => return None,
        }
    };

    Some(VerifiedLinkedWorktree {
        worktree_toplevel: wt_toplevel,
        execution_path,
        git_dir: wt_git_dir,
        git_common_dir: wt_common_dir,
    })
}

/// Walks ancestors from `start` to locate `(repo_toplevel, canonical_git_dir)`.
fn find_git_toplevel_and_dir(start: &Path) -> Option<(PathBuf, PathBuf)> {
    let git_dir = find_git_dir(start)?;
    for ancestor in start.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() || dot_git.is_file() {
            let toplevel =
                canonicalize_normalized(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
            return Some((toplevel, git_dir));
        }
    }
    None
}

/// Resolves the canonical `git-common-dir` from a `.git` directory or linked worktree `gitdir`.
fn resolve_git_common_dir(git_dir: &Path) -> Option<PathBuf> {
    let commondir_file = git_dir.join("commondir");
    if commondir_file.is_file() {
        let raw = fs::read_to_string(&commondir_file).ok()?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let target = Path::new(trimmed);
        let resolved = if target.is_absolute() {
            target.to_path_buf()
        } else {
            git_dir.join(target)
        };
        let canonical = canonicalize_normalized(&resolved).ok()?;
        return canonical.is_dir().then_some(canonical);
    }
    let canonical = canonicalize_normalized(git_dir).ok()?;
    canonical.is_dir().then_some(canonical)
}

/// Confirms `<wt_git_dir>/gitdir` exists and points back to `expected_dot_git`.
fn verify_gitdir_backlink(wt_git_dir: &Path, expected_dot_git: &Path) -> bool {
    let backlink_file = wt_git_dir.join("gitdir");
    let Ok(backlink_meta) = fs::symlink_metadata(&backlink_file) else {
        return false;
    };
    if is_symlink_or_name_surrogate(&backlink_file, &backlink_meta).unwrap_or(true)
        || !backlink_meta.file_type().is_file()
    {
        return false;
    }
    let Ok(raw) = fs::read_to_string(&backlink_file) else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let backlink_path = Path::new(trimmed);
    let resolved = if backlink_path.is_absolute() {
        backlink_path.to_path_buf()
    } else {
        wt_git_dir.join(backlink_path)
    };
    let Ok(canonical_backlink) = canonicalize_normalized(&resolved) else {
        return false;
    };
    let Ok(canonical_expected) = canonicalize_normalized(expected_dot_git) else {
        return false;
    };
    normalize_identity_key(&canonical_backlink.to_string_lossy())
        == normalize_identity_key(&canonical_expected.to_string_lossy())
}

/// Resolves authorized root identities while retaining unreachable stored paths for discovery.
pub(crate) fn resolve_nearest_real_path(path: &Path) -> PathBuf {
    canonicalize_future_path(path)
        .map(|resolved| normalize_extended_path(&resolved))
        .unwrap_or_else(|_| path.to_path_buf())
}

/// Returns the normal relative path segments of `candidate` strictly beneath `root`,
/// handling platform case rules on Windows and returning `None` if outside `root`.
fn relative_normal_segments(root: &Path, candidate: &Path) -> Option<Vec<String>> {
    let root_norm = normalize_identity_key(&root.to_string_lossy()).replace('\\', "/");
    let cand_norm = normalize_identity_key(&candidate.to_string_lossy()).replace('\\', "/");
    let prefix = if root_norm.ends_with('/') {
        root_norm
    } else {
        format!("{root_norm}/")
    };
    let tail = cand_norm.strip_prefix(&prefix)?;
    if tail.is_empty() {
        return None;
    }
    let mut segments = Vec::new();
    for segment in tail.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        segments.push(segment.to_string());
    }
    Some(segments)
}
