//! Split workspace path boundary distinguishing read-only browsing/preview/reference resolution
//! from strictly contained file serving and destructive operations.
//! Read-only resolution follows symlinks and Windows NTFS junctions targeting local non-network
//! paths, bounds hop chains against cycles, blocks SMB/UNC network paths, rejects traversal,
//! drive/absolute paths, NUL bytes, and obfuscated NTFS `.git` aliases, and permits explicit
//! read-only file access inside `.git/` (e.g. `.git/config`, `.git/hooks/*`).

use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

#[cfg(windows)]
use pamu_platform::paths::strip_windows_extended_prefix_for_compare;
use pamu_platform::paths::{
    LocalPathError, is_within_canonical_root, resolve_local_canonical_path,
    resolve_local_canonical_path_from_base,
};
use pamu_provider_api::{WorkspaceReference, WorkspaceReferenceKind};

use crate::RuntimeError;

use super::{WorkspaceReferenceIssue, WorkspaceReferenceValidation};

/// Resolved path returned by the read-only workspace path boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedWorkspacePath {
    pub(crate) canonical_path: PathBuf,
    pub(crate) relative_path: String,
    pub(crate) is_symlink: bool,
}

/// Validates and resolves one workspace-relative path under the read-only policy:
/// allows local non-network symlinks/Windows NTFS junctions, blocks traversal and UNC/network
/// targets, and allows explicit readable files under `.git/` only when `allow_git_files` is true.
pub(crate) fn resolve_workspace_path_readonly(
    canonical_root: &Path,
    raw_relative_path: &str,
    allow_git_files: bool,
) -> Result<ResolvedWorkspacePath, WorkspaceReferenceIssue> {
    let rel_path = if allow_git_files {
        parse_safe_relative_path_allowing_git(raw_relative_path)
    } else {
        parse_safe_relative_path(raw_relative_path)
    }
    .ok_or(WorkspaceReferenceIssue::OutOfWorkspace)?;

    let (resolved, is_symlink) = resolve_local_canonical_path_from_base(canonical_root, &rel_path)
        .map_err(local_path_error_to_issue)?;

    let targets_git_path = path_has_exact_git_segment(&rel_path)
        || (is_within_canonical_root(canonical_root, &resolved)
            && contains_git_metadata_relative(canonical_root, &resolved));
    if targets_git_path && (!allow_git_files || !resolved.is_file()) {
        return Err(WorkspaceReferenceIssue::OutOfWorkspace);
    }

    Ok(ResolvedWorkspacePath {
        canonical_path: resolved,
        relative_path: format_posix_relative(&rel_path),
        is_symlink,
    })
}

/// Resolves an optional workspace-relative directory (`None`, `""`, `"."`, or `"./"` maps to root)
/// through the read-only directory boundary (allowing local non-network junctions/symlinks while
/// keeping `.git` directories blocked) and verifies the target is a directory.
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

    let resolved = resolve_workspace_path_readonly(canonical_root, trimmed, false)
        .map_err(issue_to_runtime_error)?;
    if !resolved.canonical_path.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory,
        ));
    }
    Ok(resolved)
}

/// Resolves a workspace file or directory path for controlled host operations (`open_path` / `reveal_item_in_dir`).
/// Allows empty or `"."` to resolve the root, follows local non-network symlinks/junctions, and
/// permits explicit readable `.git/*` files.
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
    resolve_workspace_path_readonly(&canonical_root, trimmed, true).map_err(issue_to_runtime_error)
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

/// Validates one structured workspace reference against the read-only workspace path boundary.
pub(super) fn validate_single_reference(
    canonical_root: &Path,
    reference: &WorkspaceReference,
) -> WorkspaceReferenceValidation {
    match resolve_workspace_path_readonly(canonical_root, &reference.relative_path, true) {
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

/// Maps a `LocalPathError` into the corresponding `WorkspaceReferenceIssue`.
pub(crate) fn local_path_error_to_issue(error: LocalPathError) -> WorkspaceReferenceIssue {
    match error {
        LocalPathError::NetworkPath | LocalPathError::AboveRoot => {
            WorkspaceReferenceIssue::OutOfWorkspace
        }
        LocalPathError::TooManyHops => WorkspaceReferenceIssue::Unreadable,
        LocalPathError::Io(err) => io_error_to_issue(&err),
    }
}

/// Parses and validates a clean workspace-relative path, rejecting absolute paths, drive prefixes,
/// `..` traversal segments, NUL bytes, and `.git` metadata segments.
pub fn parse_safe_relative_path(raw: &str) -> Option<PathBuf> {
    parse_relative_path_inner(raw, false)
}

/// Parses a workspace-relative path permitting exact case-insensitive `.git` segments only when
/// addressing nested files (e.g. `.git/config`, `.git/hooks/*`), while still rejecting traversal,
/// drive/absolute paths, NUL bytes, ADS `:`, and obfuscated NTFS `.git` aliases.
pub(crate) fn parse_safe_relative_path_allowing_git(raw: &str) -> Option<PathBuf> {
    let clean = parse_relative_path_inner(raw, true)?;
    let segments: Vec<&str> = clean
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect();
    if segments.len() == 1 && segments[0].eq_ignore_ascii_case(".git") {
        return None;
    }
    Some(clean)
}

/// Returns whether any normal component of `path` is an exact case-insensitive `.git` segment.
fn path_has_exact_git_segment(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(part) => part
            .to_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(".git")),
        _ => false,
    })
}

/// Shared parser enforcing traversal, absolute, drive-letter, NUL, ADS, and `.git` alias rules.
fn parse_relative_path_inner(raw: &str, allow_exact_git: bool) -> Option<PathBuf> {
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
        if segment == ".." {
            return None;
        }
        if is_git_metadata_name(segment)
            && !(allow_exact_git && segment.eq_ignore_ascii_case(".git"))
        {
            return None;
        }
        #[cfg(windows)]
        if segment.contains(':') {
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
            let root_raw = canonical_root.to_string_lossy();
            let root_str = strip_windows_extended_prefix_for_compare(&root_raw)
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_lowercase();
            let res_raw = resolved.to_string_lossy();
            let res_str = strip_windows_extended_prefix_for_compare(&res_raw)
                .replace('/', "\\")
                .to_lowercase();
            if let Some(tail) = res_str.strip_prefix(&root_str)
                && (tail.is_empty() || tail.starts_with('\\'))
            {
                return tail
                    .split('\\')
                    .filter(|s| !s.is_empty())
                    .any(is_git_metadata_name);
            }
        }
        // Fail closed when `resolved` cannot be stripped against `canonical_root`.
        return true;
    };
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .any(is_git_metadata_name)
}

/// Canonicalizes a registered local workspace directory under the non-network path boundary.
pub(crate) fn canonicalize_workspace_root(root: &Path) -> Result<PathBuf, RuntimeError> {
    let (canonical, _) = resolve_local_canonical_path(root).map_err(|error| match error {
        LocalPathError::NetworkPath | LocalPathError::AboveRoot => {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath)
        }
        LocalPathError::TooManyHops => {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        }
        LocalPathError::Io(io_err) => match io_err.kind() {
            ErrorKind::NotFound | ErrorKind::NotADirectory => {
                RuntimeError::Core(crate::error::RuntimeCoreError::WorkspaceNotFound)
            }
            _ => RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable),
        },
    })?;
    if !canonical.is_dir() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    Ok(canonical)
}

/// Validates structured references against one canonical workspace path boundary.
pub(crate) fn validate_workspace_references(
    root: &Path,
    references: &[WorkspaceReference],
) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
    let root = canonicalize_workspace_root(root)?;
    Ok(references
        .iter()
        .map(|reference| validate_single_reference(&root, reference))
        .collect())
}

/// Strictly resolves a workspace-relative regular file confined inside `canonical_root` without
/// touching `.git` metadata or external symlink/junction targets (used by loopback HTTP preview).
pub fn resolve_contained_workspace_file(
    canonical_root: &Path,
    raw_relative_path: &str,
) -> Result<PathBuf, WorkspaceReferenceIssue> {
    let rel_path = parse_safe_relative_path(raw_relative_path)
        .ok_or(WorkspaceReferenceIssue::OutOfWorkspace)?;
    let (resolved, _) = resolve_local_canonical_path_from_base(canonical_root, &rel_path)
        .map_err(local_path_error_to_issue)?;
    if !is_within_canonical_root(canonical_root, &resolved)
        || contains_git_metadata_relative(canonical_root, &resolved)
    {
        return Err(WorkspaceReferenceIssue::OutOfWorkspace);
    }
    let meta = fs::metadata(&resolved).map_err(|error| io_error_to_issue(&error))?;
    if !meta.is_file() {
        return Err(WorkspaceReferenceIssue::OutOfWorkspace);
    }
    Ok(resolved)
}
