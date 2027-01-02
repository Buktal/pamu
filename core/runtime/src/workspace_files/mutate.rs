//! Strictly contained workspace file/directory creation, rename, and OS trash mutations.
//! Enforces canonical workspace containment on every ancestor and leaf, rejects `.git` metadata
//! segments and symlink/NTFS-junction escapes, never overwrites existing entries on create or
//! rename, and sends deletions to the native OS trash via the `trash` crate.

use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::rename_with_retry,
    paths::{
        canonicalize_normalized, is_symlink_or_name_surrogate, is_within_canonical_root,
        is_wsl_unc_path,
    },
};
use pamu_provider_api::WorkspaceReferenceKind;

use crate::{RuntimeError, error::WorkspaceFileError};

use super::{
    WorkspaceEntryMutationResult, canonicalize_workspace_root,
    validate::{contains_git_metadata_relative, parse_safe_relative_path},
};

/// Returns `RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath)`.
fn invalid_path() -> RuntimeError {
    RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath)
}

/// Maps a filesystem mutation I/O error into a structured `WorkspaceFileError`.
fn map_mutation_io_error(err: std::io::Error) -> RuntimeError {
    match err.kind() {
        ErrorKind::AlreadyExists => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::EntryAlreadyExists)
        }
        ErrorKind::NotFound => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound),
        ErrorKind::NotADirectory => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::PathNotDirectory)
        }
        _ => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable),
    }
}

/// Formats a normalized clean relative `Path` into POSIX forward-slash form.
fn format_posix_relative(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Computes the POSIX parent directory string (`""` for top-level workspace entries).
fn parent_dir_posix(path: &Path) -> String {
    path.parent().map(format_posix_relative).unwrap_or_default()
}

/// Builds a `WorkspaceEntryMutationResult` from a validated relative path and entry kind.
fn build_result(safe_rel: &Path, kind: WorkspaceReferenceKind) -> WorkspaceEntryMutationResult {
    WorkspaceEntryMutationResult {
        relative_path: format_posix_relative(safe_rel),
        parent_dir: parent_dir_posix(safe_rel),
        kind,
    }
}

/// Validates a mutation relative path for containment, `.git` exclusion, and illegal characters.
fn parse_mutation_relative_path(
    raw: &str,
    reject_trailing_sep: bool,
) -> Result<PathBuf, RuntimeError> {
    let trimmed = raw.trim();
    if reject_trailing_sep && (trimmed.ends_with('/') || trimmed.ends_with('\\')) {
        return Err(invalid_path());
    }
    let clean = parse_safe_relative_path(trimmed).ok_or_else(invalid_path)?;
    for component in clean.components() {
        let Component::Normal(part) = component else {
            return Err(invalid_path());
        };
        let Some(name) = part.to_str() else {
            return Err(invalid_path());
        };
        if name
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err(invalid_path());
        }
    }
    Ok(clean)
}

/// Verifies that an existing directory `candidate` is a real non-symlink directory strictly inside
/// `canonical_root` and never touches `.git` metadata.
fn verify_contained_existing_dir(
    canonical_root: &Path,
    candidate: &Path,
) -> Result<(), RuntimeError> {
    let meta = fs::symlink_metadata(candidate).map_err(map_mutation_io_error)?;
    if is_symlink_or_name_surrogate(candidate, &meta).unwrap_or(true) {
        return Err(invalid_path());
    }
    if !meta.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::PathNotDirectory,
        ));
    }
    let canonical = canonicalize_normalized(candidate).map_err(map_mutation_io_error)?;
    if !is_within_canonical_root(canonical_root, &canonical)
        || contains_git_metadata_relative(canonical_root, &canonical)
    {
        return Err(invalid_path());
    }
    Ok(())
}

/// Walks every parent component of `safe_rel` from `canonical_root`, verifying containment and
/// optionally creating missing intermediate directories one component at a time.
fn resolve_parent_dir(
    canonical_root: &Path,
    safe_rel: &Path,
    create_missing: bool,
) -> Result<PathBuf, RuntimeError> {
    let mut current = canonical_root.to_path_buf();
    let Some(parent_rel) = safe_rel.parent() else {
        return Ok(current);
    };
    for component in parent_rel.components() {
        let Component::Normal(part) = component else {
            return Err(invalid_path());
        };
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(_) => verify_contained_existing_dir(canonical_root, &current)?,
            Err(err) if create_missing && err.kind() == ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(map_mutation_io_error)?;
                verify_contained_existing_dir(canonical_root, &current)?;
            }
            Err(err) => return Err(map_mutation_io_error(err)),
        }
    }
    Ok(current)
}

/// Verifies a regular (non-symlink) leaf entry resolves strictly inside `canonical_root` and
/// outside `.git`. Symlink and Windows junction leaves are intentionally not followed because
/// rename, trash, and unlink operate solely on the contained directory entry inside `parent`.
fn verify_regular_leaf_contained(
    canonical_root: &Path,
    target_path: &Path,
    meta: &fs::Metadata,
) -> Result<bool, RuntimeError> {
    if is_symlink_or_name_surrogate(target_path, meta).unwrap_or(true) {
        return Ok(true);
    }
    let canonical = canonicalize_normalized(target_path).map_err(map_mutation_io_error)?;
    if !is_within_canonical_root(canonical_root, &canonical)
        || contains_git_metadata_relative(canonical_root, &canonical)
    {
        return Err(invalid_path());
    }
    Ok(false)
}

/// Classifies `trash::Error` into structured `WorkspaceFileError` variants, separating
/// unsupported/unavailable OS trash backends (`TrashUnavailable`) from missing or unwritable items.
pub(super) fn map_trash_error(target: &Path, err: trash::Error) -> RuntimeError {
    match err {
        trash::Error::TargetedRoot
        | trash::Error::CanonicalizePath { .. }
        | trash::Error::ConvertOsString { .. } => invalid_path(),
        trash::Error::CouldNotAccess { .. } => {
            if fs::symlink_metadata(target).is_err() {
                RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
            } else {
                RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable)
            }
        }
        trash::Error::Os { code, .. } => map_trash_os_code(code),
        #[cfg(all(
            unix,
            not(target_os = "macos"),
            not(target_os = "ios"),
            not(target_os = "android"),
        ))]
        trash::Error::FileSystem { path, source } => match source.kind() {
            ErrorKind::CrossesDevices | ErrorKind::Unsupported => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
            }
            ErrorKind::NotFound if path != target => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
            }
            ErrorKind::NotFound => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound),
            ErrorKind::PermissionDenied if path != target => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
            }
            _ => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable),
        },
        trash::Error::Unknown { .. } => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
        }
        _ => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable),
    }
}

/// Maps platform-specific OS error codes from the `trash` crate to `WorkspaceFileError`.
fn map_trash_os_code(code: i32) -> RuntimeError {
    #[cfg(windows)]
    {
        const COPYENGINE_E_PATH_NOT_FOUND_SRC: i32 = 0x8027_000A_u32 as i32;
        const COPYENGINE_E_RECYCLE_FORCE_NUKE: i32 = 0x8027_0035_u32 as i32;
        const COPYENGINE_E_RECYCLE_SIZE_TOO_BIG: i32 = 0x8027_0036_u32 as i32;
        const COPYENGINE_E_RECYCLE_PATH_TOO_LONG: i32 = 0x8027_0037_u32 as i32;
        const COPYENGINE_E_RECYCLE_BIN_NOT_FOUND: i32 = 0x8027_0038_u32 as i32;
        match code {
            COPYENGINE_E_RECYCLE_FORCE_NUKE
            | COPYENGINE_E_RECYCLE_SIZE_TOO_BIG
            | COPYENGINE_E_RECYCLE_PATH_TOO_LONG
            | COPYENGINE_E_RECYCLE_BIN_NOT_FOUND => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
            }
            COPYENGINE_E_PATH_NOT_FOUND_SRC => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
            }
            _ => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable),
        }
    }
    #[cfg(target_os = "macos")]
    {
        const NS_FEATURE_UNSUPPORTED_ERROR: i32 = 3328;
        const NS_FILE_NO_SUCH_FILE_ERROR: i32 = 4;
        const NS_FILE_READ_NO_SUCH_FILE_ERROR: i32 = 260;
        match code {
            NS_FEATURE_UNSUPPORTED_ERROR => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::TrashUnavailable)
            }
            NS_FILE_NO_SUCH_FILE_ERROR | NS_FILE_READ_NO_SUCH_FILE_ERROR => {
                RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
            }
            _ => RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable),
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = code;
        RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable)
    }
}

/// Creates a new empty file strictly inside `workspace_root`, creating missing intermediate
/// directories as needed and rejecting collisions with existing entries.
pub(crate) fn create_workspace_file(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let safe_rel = parse_mutation_relative_path(relative_path, true)?;
    let parent = resolve_parent_dir(&canonical_root, &safe_rel, true)?;
    let leaf = safe_rel.file_name().ok_or_else(invalid_path)?;
    let target = parent.join(leaf);

    if fs::symlink_metadata(&target).is_ok() {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::EntryAlreadyExists,
        ));
    }
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(map_mutation_io_error)?;

    let canonical = canonicalize_normalized(&target).map_err(map_mutation_io_error)?;
    if !is_within_canonical_root(&canonical_root, &canonical)
        || contains_git_metadata_relative(&canonical_root, &canonical)
    {
        return Err(invalid_path());
    }
    Ok(build_result(&safe_rel, WorkspaceReferenceKind::File))
}

/// Creates a new directory strictly inside `workspace_root`, creating missing intermediate
/// directories as needed and rejecting collisions with existing entries.
pub(crate) fn create_workspace_directory(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let safe_rel = parse_mutation_relative_path(relative_path, false)?;
    let parent = resolve_parent_dir(&canonical_root, &safe_rel, true)?;
    let leaf = safe_rel.file_name().ok_or_else(invalid_path)?;
    let target = parent.join(leaf);

    if fs::symlink_metadata(&target).is_ok() {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::EntryAlreadyExists,
        ));
    }
    fs::create_dir(&target).map_err(map_mutation_io_error)?;
    verify_contained_existing_dir(&canonical_root, &target)?;
    Ok(build_result(&safe_rel, WorkspaceReferenceKind::Directory))
}

/// Renames a contained file or directory inside `workspace_root` without overwriting existing entries.
pub(crate) fn rename_workspace_entry(
    workspace_root: &Path,
    from_relative_path: &str,
    to_relative_path: &str,
) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let from_rel = parse_mutation_relative_path(from_relative_path, false)?;
    let to_rel = parse_mutation_relative_path(to_relative_path, false)?;

    let from_parent = resolve_parent_dir(&canonical_root, &from_rel, false)?;
    let from_leaf = from_rel.file_name().ok_or_else(invalid_path)?;
    let from_path = from_parent.join(from_leaf);
    let from_meta = fs::symlink_metadata(&from_path).map_err(map_mutation_io_error)?;
    verify_regular_leaf_contained(&canonical_root, &from_path, &from_meta)?;

    let kind = if from_meta.is_dir() {
        WorkspaceReferenceKind::Directory
    } else {
        WorkspaceReferenceKind::File
    };
    let from_norm = format_posix_relative(&from_rel);
    let to_norm = format_posix_relative(&to_rel);
    if to_norm.starts_with(&format!("{from_norm}/")) {
        return Err(invalid_path());
    }
    if from_norm == to_norm {
        return Ok(build_result(&to_rel, kind));
    }

    let to_parent = resolve_parent_dir(&canonical_root, &to_rel, true)?;
    let to_leaf = to_rel.file_name().ok_or_else(invalid_path)?;
    let to_path = to_parent.join(to_leaf);

    if fs::symlink_metadata(&to_path).is_ok() {
        let same_case_only = from_norm.eq_ignore_ascii_case(&to_norm)
            && same_file::is_same_file(&from_path, &to_path).unwrap_or(false);
        if !same_case_only {
            return Err(RuntimeError::WorkspaceFile(
                WorkspaceFileError::EntryAlreadyExists,
            ));
        }
    }

    rename_with_retry(&from_path, &to_path).map_err(map_mutation_io_error)?;
    Ok(build_result(&to_rel, kind))
}

/// Moves a contained file, symlink/junction, or directory inside `workspace_root` to the OS trash.
/// Validates parent containment without following symlink leaves and returns `TrashUnavailable`
/// when the host volume or WSL2 namespace does not support system trash.
pub(crate) fn trash_workspace_entry(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let safe_rel = parse_mutation_relative_path(relative_path, false)?;
    let parent = resolve_parent_dir(&canonical_root, &safe_rel, false)?;
    let leaf = safe_rel.file_name().ok_or_else(invalid_path)?;
    let target = parent.join(leaf);

    let meta = fs::symlink_metadata(&target).map_err(map_mutation_io_error)?;
    verify_regular_leaf_contained(&canonical_root, &target, &meta)?;
    let kind = if meta.is_dir() {
        WorkspaceReferenceKind::Directory
    } else {
        WorkspaceReferenceKind::File
    };

    if cfg!(windows) && is_wsl_unc_path(&target) {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::TrashUnavailable,
        ));
    }

    trash::delete(&target).map_err(|err| map_trash_error(&target, err))?;
    Ok(build_result(&safe_rel, kind))
}

/// Permanently deletes a contained file, symlink/junction (without following its target), or
/// directory inside `workspace_root` after explicit user confirmation when OS trash is unavailable.
pub(crate) fn delete_workspace_entry_permanently(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<WorkspaceEntryMutationResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let safe_rel = parse_mutation_relative_path(relative_path, false)?;
    let parent = resolve_parent_dir(&canonical_root, &safe_rel, false)?;
    let leaf = safe_rel.file_name().ok_or_else(invalid_path)?;
    let target = parent.join(leaf);

    let meta = fs::symlink_metadata(&target).map_err(map_mutation_io_error)?;
    let is_link = verify_regular_leaf_contained(&canonical_root, &target, &meta)?;
    let kind = if meta.is_dir() {
        WorkspaceReferenceKind::Directory
    } else {
        WorkspaceReferenceKind::File
    };

    if is_link {
        remove_link_entry_only(&target, &meta).map_err(map_mutation_io_error)?;
    } else if meta.is_dir() {
        fs::remove_dir_all(&target).map_err(map_mutation_io_error)?;
    } else {
        fs::remove_file(&target).map_err(map_mutation_io_error)?;
    }

    Ok(build_result(&safe_rel, kind))
}

/// Removes a symlink or Windows directory junction entry itself without touching its target.
fn remove_link_entry_only(target: &Path, meta: &fs::Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if meta.file_type().is_symlink_dir() || meta.is_dir() {
            fs::remove_dir(target)
        } else {
            fs::remove_file(target)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        fs::remove_file(target)
    }
}
