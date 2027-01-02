//! Strictly contained, optimistic-concurrency atomic file writes for inline workspace editing.
//! Uses ancestor-pinned reads and atomic writes from `pamu_platform::fs_atomic`, rejects overwriting
//! binary files, preserves existing UTF-8 BOMs on roundtrip, and caps payloads at
//! `WORKSPACE_PREVIEW_MAX_BYTES` (8 MiB).

use std::{
    collections::HashMap,
    io::ErrorKind,
    path::Path,
    sync::{Arc, Mutex, OnceLock, Weak},
};

use pamu_platform::fs_atomic::{
    ContainedAtomicWriteError, ContainedFileReadError, inspect_regular_file_metadata_contained,
    read_bounded_regular_file_contained_with_metadata, write_bytes_atomic_contained,
};

use crate::{RuntimeError, error::WorkspaceFileError};

use super::{
    WORKSPACE_PREVIEW_MAX_BYTES, WorkspaceFilePreview, WorkspaceFileWriteRequest,
    canonicalize_workspace_root,
    preview::{extract_lowercase_extension, metadata_modified_unix_ms, sha256_hex},
    validate::parse_safe_relative_path,
};

const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";
const MAX_CACHED_FILE_WRITE_LOCKS: usize = 256;

static FILE_WRITE_LOCKS: OnceLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();

/// Acquires a per-path mutex so intra-process concurrent saves serialize read, SHA-256 check, and
/// atomic rename (external processes editing outside Pamu remain subject to a residual replace window).
fn acquire_file_write_lock(canonical_root: &Path, safe_rel: &Path) -> Arc<Mutex<()>> {
    let joined = canonical_root.join(safe_rel);
    #[cfg(any(windows, target_os = "macos"))]
    let key = joined.to_string_lossy().to_ascii_lowercase();
    #[cfg(not(any(windows, target_os = "macos")))]
    let key = joined.to_string_lossy().into_owned();

    let table = FILE_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = table
        .lock()
        .expect("workspace file write lock table poisoned");
    if map.len() > MAX_CACHED_FILE_WRITE_LOCKS {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let fresh = Arc::new(Mutex::new(()));
    map.insert(key, Arc::downgrade(&fresh));
    fresh
}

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
    if request.content.len() as u64 > max_bytes {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
    }

    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let safe_rel = parse_safe_relative_path(&request.relative_path)
        .ok_or_else(|| RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath))?;
    let normalized_relative = normalize_relative_path(&safe_rel);
    let file_lock = acquire_file_write_lock(&canonical_root, &safe_rel);
    let _write_guard = file_lock
        .lock()
        .expect("workspace file write lock poisoned");

    let (existing_bytes, metadata) =
        read_bounded_regular_file_contained_with_metadata(&canonical_root, &safe_rel, max_bytes)
            .map_err(|err| match err {
                ContainedFileReadError::TooLarge => {
                    RuntimeError::WorkspaceFile(WorkspaceFileError::FileTooLarge)
                }
                ContainedFileReadError::InvalidPath | ContainedFileReadError::NotRegularFile => {
                    RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath)
                }
                ContainedFileReadError::NotFound => {
                    RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
                }
                ContainedFileReadError::Io(io_err) if io_err.kind() == ErrorKind::NotFound => {
                    RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
                }
                ContainedFileReadError::Io(_) => {
                    RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnreadable)
                }
            })?;
    if existing_bytes.contains(&0) || std::str::from_utf8(&existing_bytes).is_err() {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::EntryUnwritable,
        ));
    }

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

    // Preserve an existing UTF-8 BOM across lossless preview-edit-save roundtrips.
    let mut disk_bytes: Vec<u8> = Vec::with_capacity(
        request.content.len() + usize::from(existing_bytes.starts_with(UTF8_BOM)),
    );
    if existing_bytes.starts_with(UTF8_BOM) && !request.content.starts_with('\u{FEFF}') {
        disk_bytes.extend_from_slice(UTF8_BOM);
    }
    disk_bytes.extend_from_slice(request.content.as_bytes());
    if disk_bytes.len() as u64 > max_bytes {
        return Err(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
    }

    let written_meta = write_bytes_atomic_contained(
        &canonical_root,
        &safe_rel,
        &disk_bytes,
        Some(metadata.permissions()),
    )
    .map_err(|err| match err {
        ContainedAtomicWriteError::InvalidPath => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::InvalidPath)
        }
        ContainedAtomicWriteError::NotFound => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::EntryNotFound)
        }
        ContainedAtomicWriteError::Io(_) => {
            RuntimeError::WorkspaceFile(WorkspaceFileError::EntryUnwritable)
        }
    })?;

    let updated_meta = written_meta
        .or_else(|| inspect_regular_file_metadata_contained(&canonical_root, &safe_rel).ok());
    let modified_unix_ms = updated_meta.as_ref().and_then(metadata_modified_unix_ms);
    let extension = extract_lowercase_extension(&safe_rel);
    let display_text = request
        .content
        .strip_prefix('\u{FEFF}')
        .unwrap_or(&request.content);

    Ok(WorkspaceFilePreview::Text {
        relative_path: normalized_relative,
        content: display_text.to_string(),
        byte_length: disk_bytes.len() as u64,
        line_count: display_text.lines().count(),
        truncated: false,
        limit_bytes: max_bytes,
        extension,
        content_sha256: Some(sha256_hex(&disk_bytes)),
        modified_unix_ms,
        editable: true,
        encoding: None,
    })
}

/// Normalizes a validated relative path into POSIX forward-slash form.
fn normalize_relative_path(clean: &Path) -> String {
    clean
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}
