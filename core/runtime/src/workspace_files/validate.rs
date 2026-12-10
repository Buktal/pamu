//! Unified `realpath`-bounded workspace path boundary shared across `@` reference validation,
//! single-level lazy directory listing, search, read-only file preview, and controlled external open/reveal.
//! Rejects path traversal, drive/absolute paths, `.git` metadata segments (including NTFS trailing
//! dots/spaces, ADS `:`, and `GIT~1`), out-of-workspace symlinks, broken/cyclic symlinks, and unreadable entries.

use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use pamu_provider_api::{
    WorkspaceReference, WorkspaceReferenceKind, util::is_within_canonical_root,
};

use crate::RuntimeError;

use super::{WorkspaceFilePathChangeReason, WorkspaceReferenceIssue, WorkspaceReferenceValidation};

/// Maximum symlink indirection hops inspected when diagnosing a broken or cyclic symlink.
const MAX_SYMLINK_DIAGNOSTIC_HOPS: usize = 40;

/// Canonical filesystem path proven to reside strictly inside one workspace root without touching `.git` metadata.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedWorkspacePath {
    pub(crate) canonical_path: PathBuf,
    pub(crate) relative_path: String,
    pub(crate) is_symlink: bool,
}

/// Result of resolving a workspace-relative write target through nearest-existing-ancestor `realpath` validation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum WritePathResolution {
    ExistingFile {
        canonical_path: PathBuf,
        relative_path: String,
    },
    Missing {
        canonical_target_path: PathBuf,
        relative_path: String,
    },
    PathChanged {
        relative_path: String,
        reason: WorkspaceFilePathChangeReason,
    },
}

/// Validates and resolves one workspace-relative write target against `canonical_root` using
/// nearest-existing-ancestor `realpath`, rejecting path traversal, dangling/escaped symlinks,
/// and `.git` metadata (both named and canonical paths, including bare-repo folders).
pub(crate) fn resolve_workspace_write_target(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<WritePathResolution, RuntimeError> {
    let Some(rel_path) = parse_safe_relative_path(raw_relative_path) else {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    };
    let relative_path = format_posix_relative(&rel_path);
    let segments: Vec<&std::ffi::OsStr> = rel_path
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect();
    if segments.is_empty() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    }

    // Check the path as named first so a symlink inside `.git/` cannot hide its `.git` prefix.
    let named_candidate = canonical_root.join(&rel_path);
    if contains_git_metadata_relative(canonical_root, &named_candidate)
        || is_inside_git_repository_metadata(canonical_root, &named_candidate)?
    {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    }

    for depth in (1..=segments.len()).rev() {
        let mut candidate = canonical_root.to_path_buf();
        for seg in &segments[..depth] {
            candidate.push(seg);
        }
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(_) => {
                return Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::EntryUnreadable,
                ));
            }
        };
        let real_prefix = match dunce::canonicalize(&candidate) {
            Ok(path) => path,
            Err(_) if meta.file_type().is_symlink() => {
                // Existing symlink that cannot resolve is a dangling or cyclic link, never an absent file.
                return Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::InvalidPath,
                ));
            }
            Err(_) => {
                return Err(RuntimeError::WorkspaceFile(
                    crate::error::WorkspaceFileError::EntryUnreadable,
                ));
            }
        };

        let mut real_target = real_prefix.clone();
        for seg in &segments[depth..] {
            real_target.push(seg);
        }
        if !is_within_canonical_root(canonical_root, &real_target)
            || contains_git_metadata_relative(canonical_root, &real_target)
            || is_inside_git_repository_metadata(canonical_root, &real_target)?
        {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath,
            ));
        }

        if depth == segments.len() {
            let target_meta = fs::metadata(&real_target).map_err(|_| {
                RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
            })?;
            if target_meta.is_dir() {
                return Ok(WritePathResolution::PathChanged {
                    relative_path,
                    reason: WorkspaceFilePathChangeReason::ReplacedByDirectory,
                });
            }
            if !target_meta.is_file() {
                return Ok(WritePathResolution::PathChanged {
                    relative_path,
                    reason: WorkspaceFilePathChangeReason::NotRegularFile,
                });
            }
            return Ok(WritePathResolution::ExistingFile {
                canonical_path: real_target,
                relative_path,
            });
        }

        if !fs::metadata(&real_prefix).is_ok_and(|m| m.is_dir()) {
            return Ok(WritePathResolution::PathChanged {
                relative_path,
                reason: WorkspaceFilePathChangeReason::NotRegularFile,
            });
        }
        return Ok(WritePathResolution::Missing {
            canonical_target_path: real_target,
            relative_path,
        });
    }

    Ok(WritePathResolution::Missing {
        canonical_target_path: named_candidate,
        relative_path,
    })
}

/// Detects whether `target` sits inside a Git repository metadata directory (including renamed bare repos),
/// stopping cleanly at linked worktree `.git` files.
fn is_inside_git_repository_metadata(
    canonical_root: &Path,
    target: &Path,
) -> Result<bool, RuntimeError> {
    let mut current = target.parent();
    while let Some(folder) = current {
        if !is_within_canonical_root(canonical_root, folder) {
            break;
        }
        let head = probe_entry_exists(&folder.join("HEAD"))?;
        let commondir = probe_entry_exists(&folder.join("commondir"))?;
        let objects = probe_entry_exists(&folder.join("objects"))?;
        let refs = probe_entry_exists(&folder.join("refs"))?;
        if head && (commondir || (objects && refs)) {
            return Ok(true);
        }
        if let Ok(dot_git_meta) = fs::symlink_metadata(folder.join(".git"))
            && dot_git_meta.is_file()
        {
            return Ok(false);
        }
        if folder == canonical_root {
            break;
        }
        current = folder.parent();
    }
    Ok(false)
}

/// Probes whether a path exists via `symlink_metadata`, distinguishing `NotFound`/`NotADirectory` from I/O errors.
fn probe_entry_exists(path: &Path) -> Result<bool, RuntimeError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::PermissionDenied
            ) =>
        {
            Ok(false)
        }
        Err(_) => Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::EntryUnreadable,
        )),
    }
}

/// Validates and resolves one non-empty workspace-relative path against an already-canonicalized workspace root.
pub(crate) fn resolve_workspace_path(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<ResolvedWorkspacePath, WorkspaceReferenceIssue> {
    let Some(rel_path) = parse_safe_relative_path(raw_relative_path) else {
        return Err(WorkspaceReferenceIssue::OutOfWorkspace);
    };

    let candidate = canonical_root.join(&rel_path);
    let metadata = match fs::symlink_metadata(&candidate) {
        Ok(meta) => meta,
        Err(error) => {
            let issue = match error.kind() {
                ErrorKind::NotFound => WorkspaceReferenceIssue::Missing,
                _ => WorkspaceReferenceIssue::Unreadable,
            };
            return Err(issue);
        }
    };

    let resolved = match dunce::canonicalize(&candidate) {
        Ok(path) => path,
        Err(error) => {
            let issue =
                classify_canonicalize_failure(canonical_root, &candidate, &metadata, &error);
            return Err(issue);
        }
    };

    if !is_within_canonical_root(canonical_root, &resolved)
        || contains_git_metadata_relative(canonical_root, &resolved)
    {
        return Err(WorkspaceReferenceIssue::OutOfWorkspace);
    }

    Ok(ResolvedWorkspacePath {
        canonical_path: resolved,
        relative_path: format_posix_relative(&rel_path),
        is_symlink: metadata.file_type().is_symlink(),
    })
}

/// Resolves an optional workspace-relative directory (`None`, `""`, `"."`, or `"./"` maps to root)
/// through the unified workspace path boundary and verifies the canonical target is a directory.
pub(crate) fn resolve_workspace_directory_path(
    canonical_root: &Path,
    relative_dir: Option<&str>,
) -> Result<ResolvedWorkspacePath, RuntimeError> {
    let trimmed = relative_dir.map(str::trim).unwrap_or("");
    if is_root_relative_spec(trimmed) {
        return Ok(ResolvedWorkspacePath {
            canonical_path: canonical_root.to_path_buf(),
            relative_path: String::new(),
            is_symlink: false,
        });
    }

    let resolved =
        resolve_workspace_path(canonical_root, trimmed).map_err(issue_to_runtime_error)?;
    if !resolved.canonical_path.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory,
        ));
    }
    Ok(resolved)
}

/// Resolves a workspace file or directory path for controlled host operations (`open_path` / `reveal_item_in_dir`).
/// Allows empty or `"."` to resolve the workspace root itself while enforcing the unified boundary on all other inputs.
pub(crate) fn resolve_workspace_entry(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<ResolvedWorkspacePath, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let trimmed = relative_path.trim();
    if is_root_relative_spec(trimmed) {
        return Ok(ResolvedWorkspacePath {
            canonical_path: canonical_root,
            relative_path: String::new(),
            is_symlink: false,
        });
    }
    resolve_workspace_path(&canonical_root, trimmed).map_err(issue_to_runtime_error)
}

/// Maps a low-level path boundary validation issue to the corresponding public `RuntimeError`.
pub(crate) fn issue_to_runtime_error(issue: WorkspaceReferenceIssue) -> RuntimeError {
    match issue {
        WorkspaceReferenceIssue::OutOfWorkspace => {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath)
        }
        WorkspaceReferenceIssue::Missing => {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
        }
        WorkspaceReferenceIssue::Unreadable => {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        }
    }
}

/// Validates one structured workspace reference against an already-canonicalized workspace root.
pub(super) fn validate_single_reference(
    canonical_root: &Path,
    reference: &WorkspaceReference,
) -> WorkspaceReferenceValidation {
    match resolve_workspace_path(canonical_root, &reference.relative_path) {
        Ok(resolved) => verify_readability(reference, &resolved.canonical_path),
        Err(issue) => invalid_reference(reference, issue),
    }
}

/// Returns whether a trimmed relative path denotes the workspace root directory itself.
pub(crate) fn is_root_relative_spec(trimmed: &str) -> bool {
    trimmed.is_empty() || trimmed == "." || trimmed == "./" || trimmed == ".\\"
}

/// Formats a normalized clean `PathBuf` using POSIX forward slashes.
fn format_posix_relative(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(segment) => segment.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Checks live filesystem readability on a canonicalized file or directory target.
fn verify_readability(
    reference: &WorkspaceReference,
    resolved: &Path,
) -> WorkspaceReferenceValidation {
    if resolved.is_file() {
        match fs::File::open(resolved) {
            Ok(_) => valid_reference(reference, WorkspaceReferenceKind::File),
            Err(error) => invalid_reference(reference, io_error_to_issue(&error)),
        }
    } else if resolved.is_dir() {
        match fs::read_dir(resolved) {
            Ok(_) => valid_reference(reference, WorkspaceReferenceKind::Directory),
            Err(error) => invalid_reference(reference, io_error_to_issue(&error)),
        }
    } else {
        invalid_reference(reference, WorkspaceReferenceIssue::Unreadable)
    }
}

/// Builds a successful `WorkspaceReferenceValidation` result.
fn valid_reference(
    reference: &WorkspaceReference,
    kind: WorkspaceReferenceKind,
) -> WorkspaceReferenceValidation {
    WorkspaceReferenceValidation {
        relative_path: reference.relative_path.clone(),
        valid: true,
        kind: Some(kind),
        issue: None,
    }
}

/// Builds a failed `WorkspaceReferenceValidation` result with a specific diagnostic issue.
fn invalid_reference(
    reference: &WorkspaceReference,
    issue: WorkspaceReferenceIssue,
) -> WorkspaceReferenceValidation {
    WorkspaceReferenceValidation {
        relative_path: reference.relative_path.clone(),
        valid: false,
        kind: None,
        issue: Some(issue),
    }
}

/// Maps an I/O open/read failure to `Missing` or `Unreadable`.
fn io_error_to_issue(error: &std::io::Error) -> WorkspaceReferenceIssue {
    if error.kind() == ErrorKind::NotFound {
        WorkspaceReferenceIssue::Missing
    } else {
        WorkspaceReferenceIssue::Unreadable
    }
}

/// Classifies why `dunce::canonicalize` failed for an existing path (detecting escaped symlinks, `.git` targets, cycles, or dangling links).
fn classify_canonicalize_failure(
    canonical_root: &Path,
    candidate: &Path,
    metadata: &fs::Metadata,
    error: &std::io::Error,
) -> WorkspaceReferenceIssue {
    if metadata.file_type().is_symlink() {
        let mut current = candidate.to_path_buf();
        let mut seen = HashSet::new();
        for _ in 0..MAX_SYMLINK_DIAGNOSTIC_HOPS {
            if !seen.insert(current.clone()) {
                return WorkspaceReferenceIssue::Unreadable;
            }
            let Ok(target) = fs::read_link(&current) else {
                break;
            };
            let next = if target.is_absolute() {
                target
            } else {
                current
                    .parent()
                    .map(|parent| parent.join(&target))
                    .unwrap_or(target)
            };
            let normalized = normalize_lexical_path(&next);
            if !is_within_canonical_root(canonical_root, &normalized)
                || contains_git_metadata_relative(canonical_root, &normalized)
            {
                return WorkspaceReferenceIssue::OutOfWorkspace;
            }
            match fs::symlink_metadata(&normalized) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    current = normalized;
                }
                Ok(_) => break,
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return WorkspaceReferenceIssue::Missing;
                }
                Err(_) => return WorkspaceReferenceIssue::Unreadable,
            }
        }
        return WorkspaceReferenceIssue::Unreadable;
    }

    io_error_to_issue(error)
}

/// Normalizes `.` and `..` lexically for diagnosing broken symlink targets that do not exist on disk.
fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Parses and validates a clean workspace-relative path, rejecting absolute paths, drive prefixes,
/// `..` traversal segments, NUL bytes, and `.git` metadata segments.
pub(crate) fn parse_safe_relative_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return None;
    }
    // Reject Windows drive-letter or scheme-like prefixes (e.g., `C:\foo` or `C:foo`).
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }

    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized
        .strip_prefix("./")
        .unwrap_or(&normalized)
        .trim_end_matches('/');
    if stripped.is_empty() {
        return None;
    }

    let mut clean = PathBuf::new();
    for segment in stripped.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || is_git_metadata_name(segment) {
            return None;
        }
        clean.push(segment);
    }

    if clean.as_os_str().is_empty() {
        return None;
    }
    for component in clean.components() {
        if !matches!(component, Component::Normal(_)) {
            return None;
        }
    }
    Some(clean)
}

/// Detects `.git` metadata segments including NTFS trailing dot/space, alternate data stream, and `GIT~1` aliases.
pub(crate) fn is_git_metadata_name(segment: &str) -> bool {
    let base = segment.split(':').next().unwrap_or(segment);
    let cleaned = base.trim_end_matches(['.', ' ']);
    cleaned.eq_ignore_ascii_case(".git") || cleaned.eq_ignore_ascii_case("git~1")
}

/// Checks whether any relative segment between `canonical_root` and `resolved` targets `.git` metadata.
pub(crate) fn contains_git_metadata_relative(canonical_root: &Path, resolved: &Path) -> bool {
    let Ok(relative) = resolved.strip_prefix(canonical_root) else {
        #[cfg(windows)]
        {
            let root_str = canonical_root.to_string_lossy().to_lowercase();
            let res_str = resolved.to_string_lossy().to_lowercase();
            if let Some(tail) = res_str.strip_prefix(&root_str) {
                return tail
                    .split(['\\', '/'])
                    .filter(|s| !s.is_empty())
                    .any(is_git_metadata_name);
            }
        }
        return false;
    };
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .any(is_git_metadata_name)
}

/// Validates a batch of structured workspace references against `workspace_root` using `realpath` boundary,
/// existence, and read-accessibility checks.
pub(crate) fn validate_workspace_references(
    workspace_root: &Path,
    references: &[WorkspaceReference],
) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    Ok(references
        .iter()
        .map(|reference| validate_single_reference(&canonical_root, reference))
        .collect())
}

/// Validates structural relative-path hygiene for remote workspaces where local `realpath` is unavailable.
pub(crate) fn validate_remote_workspace_references(
    references: &[WorkspaceReference],
) -> Result<(), RuntimeError> {
    for reference in references {
        if parse_safe_relative_path(&reference.relative_path).is_none() {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidReference,
            ));
        }
    }
    Ok(())
}

/// Canonicalizes a local workspace root directory, returning `WorkspaceNotFound` when missing or non-directory.
pub(crate) fn canonicalize_workspace_root(workspace_root: &Path) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    dunce::canonicalize(workspace_root)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ))
}
