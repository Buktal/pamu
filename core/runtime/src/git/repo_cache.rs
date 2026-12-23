//! Bounded LRU cache of resolved Git repository geometries, `rev-parse` output parsing,
//! repo-relative path boundary validation, Git operation/HEAD inspection, and UTF-8 safe prefix decoding.

use std::{
    collections::HashSet,
    env,
    num::NonZeroUsize,
    path::{Path, PathBuf},
};

use lru::LruCache;

use pamu_platform::{
    paths::{is_within_canonical_root, local_app_data_dir},
    process::{find_executable_in_path, strip_outer_quotes},
};

use crate::{
    RuntimeError,
    workspace::{GitHeadState, find_git_dir, identity_key_for_stored_path, read_git_head_state},
    workspace_files::validate::{contains_git_metadata_relative, parse_safe_relative_path},
};

use super::{
    cli::ResolvedRepository,
    types::{GitOperationInProgress, GitUnavailableReason},
};

/// Discovers the host `git` binary via `PATH` and platform-standard installation directories.
pub(super) fn discover_git_binary() -> Option<PathBuf> {
    if let Ok(override_path) = env::var("PAMU_GIT_BINARY") {
        let trimmed = strip_outer_quotes(&override_path);
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        return path.is_file().then_some(path);
    }

    let binary_name = if cfg!(windows) { "git.exe" } else { "git" };
    if let Some(found) = find_executable_in_path(binary_name) {
        return Some(found);
    }

    fallback_git_paths()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Returns platform-specific fallback locations where `git` is commonly installed outside minimal `PATH`s.
fn fallback_git_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut paths = vec![
            PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
            PathBuf::from(r"C:\Program Files\Git\bin\git.exe"),
            PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"),
        ];
        if let Some(local_app_data) = local_app_data_dir() {
            paths.push(local_app_data.join(r"Programs\Git\cmd\git.exe"));
        }
        paths
    }
    #[cfg(not(windows))]
    {
        vec![
            PathBuf::from("/usr/bin/git"),
            PathBuf::from("/usr/local/bin/git"),
            PathBuf::from("/opt/homebrew/bin/git"),
        ]
    }
}

/// Maximum number of resolved repository geometries retained in the in-memory LRU cache.
pub(super) const MAX_CACHED_REPOSITORIES: usize = 64;

/// Bounded LRU cache of resolved repository geometries keyed by canonical workspace path.
#[derive(Debug)]
pub(super) struct RepoResolutionCache {
    pub(super) entries: LruCache<PathBuf, ResolvedRepository>,
}

impl Default for RepoResolutionCache {
    /// Initializes an empty LRU cache capped at `MAX_CACHED_REPOSITORIES`.
    fn default() -> Self {
        let cap = NonZeroUsize::new(MAX_CACHED_REPOSITORIES)
            .expect("repo cache capacity must be non-zero");
        Self {
            entries: LruCache::new(cap),
        }
    }
}

impl RepoResolutionCache {
    /// Looks up a cached repository entry and refreshes its LRU recency when present.
    pub(super) fn get(&mut self, canonical_ws: &Path) -> Option<ResolvedRepository> {
        self.entries.get(canonical_ws).cloned()
    }

    /// Inserts or replaces a resolved repository entry while enforcing `MAX_CACHED_REPOSITORIES`.
    pub(super) fn insert(&mut self, canonical_ws: PathBuf, resolved: ResolvedRepository) {
        self.entries.put(canonical_ws, resolved);
    }

    /// Evicts one stale workspace entry from the cache.
    pub(super) fn remove(&mut self, canonical_ws: &Path) {
        self.entries.pop(canonical_ws);
    }
}

/// Verifies a cached repository geometry is still backed by the same live enclosing `.git` directory and `HEAD`.
pub(super) fn is_cached_repository_valid(canonical_ws: &Path, cached: &ResolvedRepository) -> bool {
    if !cached.repo_root.is_dir()
        || !cached.git_common_dir.is_dir()
        || !cached.git_dir.join("HEAD").is_file()
    {
        return false;
    }
    find_git_dir(canonical_ws).is_some_and(|live_git_dir| live_git_dir == cached.git_dir)
}

/// Parses the four-line `git rev-parse` output into a canonical `ResolvedRepository`.
pub(super) fn parse_rev_parse_repository(
    canonical_ws: PathBuf,
    stdout: &str,
) -> Result<ResolvedRepository, GitUnavailableReason> {
    let lines: Vec<&str> = stdout.lines().collect();
    let raw_root = lines.first().map(|line| line.trim()).unwrap_or("");
    if raw_root.is_empty() {
        return Err(GitUnavailableReason::NotRepository);
    }

    let repo_root =
        dunce::canonicalize(Path::new(raw_root)).unwrap_or_else(|_| PathBuf::from(raw_root));
    let repo_root_str = repo_root.to_string_lossy().into_owned();
    let (_, repo_lock_key, _) = identity_key_for_stored_path(&repo_root_str);

    let raw_prefix = lines.get(1).copied().unwrap_or("").trim();
    let workspace_prefix = normalize_workspace_prefix(raw_prefix);

    let raw_git_dir = lines.get(2).map(|line| line.trim()).unwrap_or("");
    let git_dir_path = if raw_git_dir.is_empty() {
        repo_root.join(".git")
    } else {
        PathBuf::from(raw_git_dir)
    };
    let git_dir = dunce::canonicalize(&git_dir_path).unwrap_or(git_dir_path);

    // `git rev-parse --git-common-dir` returns a path relative to the command's cwd (`canonical_ws`), NOT `repo_root`.
    let raw_common_dir = lines.get(3).map(|line| line.trim()).unwrap_or("");
    let common_dir_path = if raw_common_dir.is_empty() {
        git_dir.clone()
    } else {
        let candidate = Path::new(raw_common_dir);
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            canonical_ws.join(candidate)
        }
    };
    let git_common_dir = dunce::canonicalize(&common_dir_path).unwrap_or(common_dir_path);

    Ok(ResolvedRepository {
        workspace_path: canonical_ws,
        repo_root,
        repo_root_str,
        repo_lock_key,
        workspace_prefix,
        git_dir,
        git_common_dir,
    })
}

/// Normalizes `--show-prefix` into `None` (at repo root) or a slash-separated relative prefix without trailing `/`.
fn normalize_workspace_prefix(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Normalizes a Git repository-relative path to forward slashes without leading `./`.
pub(crate) fn normalize_git_posix_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    replaced
        .strip_prefix("./")
        .unwrap_or(&replaced)
        .trim_end_matches('/')
        .to_string()
}

/// Computes the workspace-relative path for a repo-relative path when the workspace is a subdirectory.
pub(crate) fn to_workspace_relative_path(
    repo_relative_path: &str,
    workspace_prefix: Option<&str>,
) -> Option<String> {
    let normalized = normalize_git_posix_path(repo_relative_path);
    match workspace_prefix {
        None => Some(normalized),
        Some(prefix) => {
            let prefix_with_slash = format!("{prefix}/");
            normalized
                .strip_prefix(&prefix_with_slash)
                .map(ToOwned::to_owned)
        }
    }
}

/// Validates a user-supplied relative path against workspace/repository boundaries and `.git` guards,
/// returning a deduplicated repo-relative POSIX path suitable for `git -- <path>` arguments.
pub(crate) fn validate_and_resolve_repo_path(
    repo: &ResolvedRepository,
    raw_path: &str,
) -> Result<String, RuntimeError> {
    let Some(clean_rel) = parse_safe_relative_path(raw_path) else {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    };
    let clean_posix = normalize_git_posix_path(&clean_rel.to_string_lossy());

    let repo_relative = if let Some(prefix) = repo.workspace_prefix.as_deref() {
        let prefix_with_slash = format!("{prefix}/");
        if clean_posix == prefix || clean_posix.starts_with(&prefix_with_slash) {
            clean_posix
        } else {
            let ws_candidate = repo.workspace_path.join(&clean_rel);
            let root_candidate = repo.repo_root.join(&clean_rel);
            if ws_candidate.exists() || !root_candidate.exists() {
                format!("{prefix}/{clean_posix}")
            } else {
                clean_posix
            }
        }
    } else {
        clean_posix
    };

    let Some(final_rel) = parse_safe_relative_path(&repo_relative) else {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    };
    let target = repo.repo_root.join(&final_rel);
    if let Ok(resolved) = dunce::canonicalize(&target) {
        if !is_within_canonical_root(&repo.repo_root, &resolved)
            || contains_git_metadata_relative(&repo.repo_root, &resolved)
        {
            return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
                raw_path.to_string(),
            )));
        }
    } else if let Some(existing_ancestor) = nearest_existing_ancestor(&target, &repo.repo_root)
        && let Ok(resolved) = dunce::canonicalize(&existing_ancestor)
        && (!is_within_canonical_root(&repo.repo_root, &resolved)
            || contains_git_metadata_relative(&repo.repo_root, &resolved))
    {
        return Err(RuntimeError::Git(crate::error::GitError::InvalidPath(
            raw_path.to_string(),
        )));
    }

    Ok(normalize_git_posix_path(&final_rel.to_string_lossy()))
}

/// Validates and deduplicates a list of relative paths while preserving caller order.
pub(crate) fn validate_and_dedup_repo_paths(
    repo: &ResolvedRepository,
    paths: &[String],
) -> Result<Vec<String>, RuntimeError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        let resolved = validate_and_resolve_repo_path(repo, raw)?;
        if seen.insert(resolved.clone()) {
            out.push(resolved);
        }
    }
    Ok(out)
}

/// Walks upward from `target` to find the nearest existing ancestor inside `stop_at`.
fn nearest_existing_ancestor(target: &Path, stop_at: &Path) -> Option<PathBuf> {
    let mut current = target.parent()?;
    loop {
        if current.exists() {
            return Some(current.to_path_buf());
        }
        if current == stop_at {
            return None;
        }
        current = current.parent()?;
    }
}

/// Detects whether the repository currently has an in-progress merge, rebase, cherry-pick, revert, or bisect.
pub(crate) fn detect_operation_in_progress(git_dir: &Path) -> Option<GitOperationInProgress> {
    if git_dir.join("MERGE_HEAD").exists() {
        return Some(GitOperationInProgress::Merge);
    }
    if git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
        || git_dir.join("REBASE_HEAD").exists()
    {
        return Some(GitOperationInProgress::Rebase);
    }
    if git_dir.join("CHERRY_PICK_HEAD").exists() {
        return Some(GitOperationInProgress::CherryPick);
    }
    if git_dir.join("REVERT_HEAD").exists() {
        return Some(GitOperationInProgress::Revert);
    }
    if git_dir.join("BISECT_LOG").exists() {
        return Some(GitOperationInProgress::Bisect);
    }
    None
}

/// Reads current branch name and detached-HEAD state directly from `git_dir/HEAD` without spawning a subprocess.
pub(crate) fn read_head_orientation(git_dir: &Path) -> (Option<String>, bool) {
    match read_git_head_state(git_dir) {
        GitHeadState::Branch(branch) => (Some(branch), false),
        GitHeadState::Detached { .. } => (None, true),
        GitHeadState::Unknown => (None, false),
    }
}

/// Decodes a potentially mid-codepoint-truncated byte slice as valid UTF-8, dropping any trailing incomplete sequence.
pub(crate) fn decode_utf8_prefix_tolerant(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(valid) => valid.to_string(),
        Err(err) => {
            if err.error_len().is_none() {
                std::str::from_utf8(&bytes[..err.valid_up_to()])
                    .unwrap_or_default()
                    .to_string()
            } else {
                let safe_end = trim_trailing_incomplete_utf8(bytes);
                String::from_utf8_lossy(&bytes[..safe_end]).into_owned()
            }
        }
    }
}

/// Returns the byte length excluding any trailing incomplete multi-byte UTF-8 sequence at the end of `bytes`.
fn trim_trailing_incomplete_utf8(bytes: &[u8]) -> usize {
    let len = bytes.len();
    let max_back = len.min(4);
    for back in 1..=max_back {
        let start = len - back;
        let first = bytes[start];
        if first & 0b1100_0000 != 0b1000_0000 {
            let expected_len = if first < 0x80 {
                1
            } else if first & 0b1110_0000 == 0b1100_0000 {
                2
            } else if first & 0b1111_0000 == 0b1110_0000 {
                3
            } else if first & 0b1111_1000 == 0b1111_0000 {
                4
            } else {
                return len;
            };
            if back < expected_len {
                return start;
            }
            return len;
        }
    }
    len
}

/// Returns whether a byte buffer contains NUL bytes indicating binary content.
pub(crate) fn contains_nul_byte(bytes: &[u8]) -> bool {
    bytes.contains(&0)
}
