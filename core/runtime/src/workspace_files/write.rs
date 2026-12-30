//! Strictly contained, optimistic-concurrency atomic file writes for inline workspace editing.
//! Enforces `canonical_root` containment via `resolve_contained_workspace_file`, caps payload size
//! at `WORKSPACE_PREVIEW_MAX_BYTES` (8 MiB), verifies `expected_sha256` unless `force_overwrite`
//! is explicitly requested, preserves original file permissions, and writes atomically via a
//! same-directory temporary file followed by rename.

use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::Path,
};

use pamu_platform::fs_atomic::rename_with_retry;
use tempfile::NamedTempFile;

use crate::{RuntimeError, error::WorkspaceFileError};

use super::{
    WORKSPACE_PREVIEW_MAX_BYTES, WorkspaceFilePreview, WorkspaceFileWriteRequest,
    canonicalize_workspace_root,
    preview::{extract_lowercase_extension, metadata_modified_unix_ms, sha256_hex},
    validate::{
        issue_to_runtime_error, parse_safe_relative_path, resolve_contained_workspace_file,
    },
};

/// Atomically writes updated UTF-8 content to an existing contained workspace file.
pub(crate) fn write_workspace_file(
    workspace_root: &Path,
    request: &WorkspaceFileWriteRequest,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    write_workspace_file_with_limit(workspace_root, request, WORKSPACE_PREVIEW_MAX_BYTES)
}

/// Atomically writes updated UTF-8 content with an explicit maximum byte bound.
pub(crate) fn write_workspace_file_with_limit(
    workspace_root: &Path,
    request: &WorkspaceFileWriteRequest,
    max_bytes: u64,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    let new_bytes = request.content.as_bytes();
    if new_bytes.len() as u64 > max_bytes {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
    }

    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let resolved_path = resolve_contained_workspace_file(&canonical_root, &request.relative_path)
        .map_err(issue_to_runtime_error)?;
    let normalized_relative = normalize_relative_path(&request.relative_path)?;

    let (existing_bytes, permissions) = read_bounded_existing_file(&resolved_path, max_bytes)?;
    let current_sha256 = sha256_hex(&existing_bytes);

    if !request.force_overwrite {
        let matches = request
            .expected_sha256
            .as_deref()
            .is_some_and(|expected| expected == current_sha256);
        if !matches {
            return Err(RuntimeError::WorkspaceFile(WorkspaceFileError::Conflict));
        }
    }

    let parent_dir = resolved_path
        .parent()
        .ok_or_else(|| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable))?;

    let mut temp_file = NamedTempFile::new_in(parent_dir)
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable))?;
    temp_file
        .write_all(new_bytes)
        .and_then(|()| temp_file.flush())
        .and_then(|()| temp_file.as_file().sync_all())
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable))?;
    #[cfg(unix)]
    temp_file
        .as_file()
        .set_permissions(permissions)
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable))?;
    #[cfg(not(unix))]
    let _ = permissions;
    let temp_path = temp_file.into_temp_path();
    rename_with_retry(&temp_path, &resolved_path)
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable))?;
    let _ = temp_path.keep();

    let updated_meta = fs::metadata(&resolved_path).ok();
    let modified_unix_ms = updated_meta.as_ref().and_then(metadata_modified_unix_ms);
    let extension = extract_lowercase_extension(&resolved_path);
    let display_text = request
        .content
        .strip_prefix('\u{FEFF}')
        .unwrap_or(&request.content);

    Ok(WorkspaceFilePreview::Text {
        relative_path: normalized_relative,
        content: display_text.to_string(),
        byte_length: new_bytes.len() as u64,
        line_count: display_text.lines().count(),
        truncated: false,
        limit_bytes: max_bytes,
        extension,
        content_sha256: Some(sha256_hex(new_bytes)),
        modified_unix_ms,
    })
}

/// Normalizes a validated relative path into POSIX forward-slash form.
fn normalize_relative_path(raw: &str) -> Result<String, RuntimeError> {
    let clean = parse_safe_relative_path(raw)
        .ok_or_else(|| RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath))?;
    let segments = clean
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>();
    Ok(segments.join("/"))
}

/// Reads an existing file bounded by `max_bytes` and returns its raw bytes plus permissions.
fn read_bounded_existing_file(
    path: &Path,
    max_bytes: u64,
) -> Result<(Vec<u8>, fs::Permissions), RuntimeError> {
    let file = File::open(path).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
        } else {
            RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnreadable)
        }
    })?;
    let metadata = file
        .metadata()
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnreadable))?;
    let reported_size = metadata.len();
    if reported_size > max_bytes {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
    }
    let permissions = metadata.permissions();
    let mut bytes = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnreadable))?;
    if bytes.len() as u64 > max_bytes {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
    }
    Ok((bytes, permissions))
}
