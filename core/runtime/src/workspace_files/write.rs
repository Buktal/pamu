//! Optimistic-locked (CAS) atomic workspace file writer enforcing the 2 MiB hard upper bound,
//! unified workspace path boundary, UTF-8 BOM and LF/CRLF preservation, original permission bit
//! preservation, same-directory hidden temp replacement with bounded Windows transient-lock retry,
//! stale `.tmp` sweep, and Unix pre-rename symlink-swap protection.

use std::{
    fs::{self, File, OpenOptions, Permissions},
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use pamu_provider_api::util::{format_hex_lower, is_within_canonical_root, sha256_hex};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    RuntimeError,
    support::fs_atomic::{DEFAULT_RENAME_RETRY_DELAYS_MS, rename_with_retry_fn},
    support::now_epoch_millis,
};

use super::{
    WorkspaceFileConflictDiskContent, WorkspaceFilePathChangeReason, WorkspaceFileWriteResult,
    WorkspaceLineEnding, WriteWorkspaceFileRequest, canonicalize_workspace_root,
    preview::{
        UTF8_BOM_BYTES, WORKSPACE_EDIT_MAX_BYTES, detect_line_ending, metadata_modified_unix_ms,
    },
    validate::{
        WritePathResolution, contains_git_metadata_relative, resolve_workspace_write_target,
    },
};

/// Age threshold after which orphaned same-target `.tmp` fragments are swept before writing.
pub const DEFAULT_STALE_TEMP_FILE_AGE: Duration = Duration::from_secs(60);

/// Chunk size used when stream-hashing an oversized (> 2 MiB) conflicting file in O(1) memory.
const HASH_STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Injectable atomicity policy allowing deterministic stale-temp and Windows rename-retry tests.
pub(super) struct WriteAtomicityOptions<'a> {
    pub(super) max_edit_bytes: u64,
    pub(super) stale_temp_age: Duration,
    pub(super) rename_retry_delays_ms: &'a [u64],
    pub(super) rename_fn: &'a mut dyn FnMut(&Path, &Path) -> io::Result<()>,
}

/// RAII guard removing a temporary file on error or early return unless explicitly disarmed.
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    /// Arms automatic cleanup for `path`.
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    /// Disarms cleanup once the temporary file has been atomically renamed into place.
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    /// Performs best-effort deletion of an uncommitted temporary file.
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Outcome of inspecting an existing on-disk file for CAS validation and permission preservation.
enum ExistingFileInspection {
    Ready { permissions: Permissions },
    Conflict(WorkspaceFileWriteResult),
    PathChanged(WorkspaceFilePathChangeReason),
}

/// Atomically writes one workspace text file under the unified path boundary and CAS revision check.
pub(crate) fn write_workspace_file(
    workspace_root: &Path,
    request: &WriteWorkspaceFileRequest,
) -> Result<WorkspaceFileWriteResult, RuntimeError> {
    let mut default_rename = |from: &Path, to: &Path| fs::rename(from, to);
    let mut options = WriteAtomicityOptions {
        max_edit_bytes: WORKSPACE_EDIT_MAX_BYTES,
        stale_temp_age: DEFAULT_STALE_TEMP_FILE_AGE,
        rename_retry_delays_ms: DEFAULT_RENAME_RETRY_DELAYS_MS,
        rename_fn: &mut default_rename,
    };
    write_workspace_file_with_options(workspace_root, request, &mut options)
}

/// Atomically writes one workspace text file using explicit size, stale-temp, and rename retry hooks.
pub(super) fn write_workspace_file_with_options(
    workspace_root: &Path,
    request: &WriteWorkspaceFileRequest,
    options: &mut WriteAtomicityOptions<'_>,
) -> Result<WorkspaceFileWriteResult, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let resolution = resolve_workspace_write_target(&canonical_root, &request.relative_path)?;

    // Encode and enforce the 2 MiB editable bound before performing any filesystem mutations.
    let encoded_bytes = encode_text_for_disk(
        &request.content,
        request.has_utf8_bom,
        request.line_ending,
        options.max_edit_bytes,
    )?;

    let (target_path, relative_path, existing_permissions) = match resolution {
        WritePathResolution::PathChanged {
            relative_path,
            reason,
        } => {
            return Ok(WorkspaceFileWriteResult::PathChanged {
                relative_path,
                reason,
            });
        }
        WritePathResolution::Missing {
            canonical_target_path,
            relative_path,
        } => {
            if !request.allow_create_if_missing {
                return Ok(WorkspaceFileWriteResult::PathChanged {
                    relative_path,
                    reason: WorkspaceFilePathChangeReason::Deleted,
                });
            }
            ensure_parent_dirs_within_root(&canonical_root, &canonical_target_path)?;
            (canonical_target_path, relative_path, None)
        }
        WritePathResolution::ExistingFile {
            canonical_path,
            relative_path,
        } => {
            let inspection = inspect_existing_file_for_cas(
                &canonical_path,
                &relative_path,
                request.expected_revision.as_deref(),
                request.force,
                options.max_edit_bytes,
            )?;
            match inspection {
                ExistingFileInspection::Ready { permissions, .. } => {
                    (canonical_path, relative_path, Some(permissions))
                }
                ExistingFileInspection::Conflict(result) => return Ok(result),
                ExistingFileInspection::PathChanged(reason) => {
                    return Ok(WorkspaceFileWriteResult::PathChanged {
                        relative_path,
                        reason,
                    });
                }
            }
        }
    };

    atomic_replace_file(
        &target_path,
        &relative_path,
        &encoded_bytes,
        existing_permissions,
        request.has_utf8_bom,
        request.line_ending,
        options,
    )
}

/// Restores target line endings (`lf` or `crlf`) and optional UTF-8 BOM, rejecting payloads over `max_edit_bytes`.
fn encode_text_for_disk(
    content: &str,
    has_utf8_bom: bool,
    line_ending: WorkspaceLineEnding,
    max_edit_bytes: u64,
) -> Result<Vec<u8>, RuntimeError> {
    // Reject absurdly oversized payloads up front before allocating normalized buffers.
    if content.len() as u64 > max_edit_bytes.saturating_mul(2).saturating_add(3) {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::FileTooLarge,
        ));
    }

    let lf_normalized = if content.contains("\r\n") {
        std::borrow::Cow::Owned(content.replace("\r\n", "\n"))
    } else {
        std::borrow::Cow::Borrowed(content)
    };
    let final_text = match line_ending {
        WorkspaceLineEnding::Lf => lf_normalized,
        WorkspaceLineEnding::Crlf => std::borrow::Cow::Owned(lf_normalized.replace('\n', "\r\n")),
    };

    let needs_bom = has_utf8_bom && !final_text.starts_with('\u{FEFF}');
    let total_len = final_text.len() + if needs_bom { UTF8_BOM_BYTES.len() } else { 0 };
    if total_len as u64 > max_edit_bytes {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::FileTooLarge,
        ));
    }

    let mut out = Vec::with_capacity(total_len);
    if needs_bom {
        out.extend_from_slice(&UTF8_BOM_BYTES);
    }
    out.extend_from_slice(final_text.as_bytes());
    Ok(out)
}

/// Creates missing intermediate directories for an explicit recreate save and re-verifies canonical containment.
fn ensure_parent_dirs_within_root(
    canonical_root: &Path,
    target_path: &Path,
) -> Result<(), RuntimeError> {
    let Some(parent) = target_path.parent() else {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    };
    fs::create_dir_all(parent)?;
    let canonical_parent = dunce::canonicalize(parent)
        .map_err(|_| RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::InvalidPath))?;
    if !is_within_canonical_root(canonical_root, &canonical_parent)
        || contains_git_metadata_relative(canonical_root, &canonical_parent)
    {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    }
    Ok(())
}

/// Reads and hashes the current on-disk file for CAS validation, returning a bounded conflict payload on mismatch.
fn inspect_existing_file_for_cas(
    canonical_path: &Path,
    relative_path: &str,
    expected_revision: Option<&str>,
    force: bool,
    max_edit_bytes: u64,
) -> Result<ExistingFileInspection, RuntimeError> {
    let file = match File::open(canonical_path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(ExistingFileInspection::PathChanged(
                WorkspaceFilePathChangeReason::Deleted,
            ));
        }
        Err(_) => {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::EntryUnreadable,
            ));
        }
    };
    let metadata = file.metadata().map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
    })?;
    if metadata.is_dir() {
        return Ok(ExistingFileInspection::PathChanged(
            WorkspaceFilePathChangeReason::ReplacedByDirectory,
        ));
    }
    if !metadata.is_file() {
        return Ok(ExistingFileInspection::PathChanged(
            WorkspaceFilePathChangeReason::NotRegularFile,
        ));
    }
    let permissions = metadata.permissions();
    let modified_unix_ms = metadata_modified_unix_ms(&metadata);
    let reported_size = metadata.len();

    if force {
        return Ok(ExistingFileInspection::Ready { permissions });
    }

    // Stream at most `max_edit_bytes + 1` into RAM; if larger, finish hashing in O(1) memory.
    let mut prefix = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    let mut limited = file.take(max_edit_bytes.saturating_add(1));
    limited.read_to_end(&mut prefix).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
    })?;

    let (current_revision, current_byte_length, disk_content) =
        if prefix.len() as u64 > max_edit_bytes {
            let mut hasher = Sha256::new();
            hasher.update(&prefix);
            let mut total_bytes = prefix.len() as u64;
            let mut inner_file = limited.into_inner();
            let mut chunk = [0u8; HASH_STREAM_CHUNK_BYTES];
            loop {
                let read_n = inner_file.read(&mut chunk).map_err(|_| {
                    RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
                })?;
                if read_n == 0 {
                    break;
                }
                hasher.update(&chunk[..read_n]);
                total_bytes = total_bytes.saturating_add(read_n as u64);
            }
            let digest = hasher.finalize();
            (
                format_hex_lower(&digest),
                total_bytes,
                WorkspaceFileConflictDiskContent::TooLarge {
                    limit_bytes: max_edit_bytes,
                },
            )
        } else {
            let revision = sha256_hex(&prefix);
            let byte_length = prefix.len() as u64;
            let content_state = classify_conflict_disk_bytes(&prefix);
            (revision, byte_length, content_state)
        };

    if expected_revision.is_some_and(|expected| expected == current_revision) {
        return Ok(ExistingFileInspection::Ready { permissions });
    }

    Ok(ExistingFileInspection::Conflict(
        WorkspaceFileWriteResult::Conflict {
            relative_path: relative_path.to_string(),
            current_revision,
            current_byte_length,
            current_modified_unix_ms: modified_unix_ms,
            disk_content,
        },
    ))
}

/// Classifies bounded on-disk bytes (<= 2 MiB) into diffable UTF-8 text or `Binary` for conflict resolution.
fn classify_conflict_disk_bytes(bytes: &[u8]) -> WorkspaceFileConflictDiskContent {
    if bytes.contains(&0) {
        return WorkspaceFileConflictDiskContent::Binary;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return WorkspaceFileConflictDiskContent::Binary;
    };
    let has_utf8_bom = bytes.starts_with(&UTF8_BOM_BYTES);
    let display_text = if has_utf8_bom {
        text.strip_prefix('\u{FEFF}').unwrap_or(text)
    } else {
        text
    };
    WorkspaceFileConflictDiskContent::Text {
        content: display_text.to_string(),
        has_utf8_bom,
        line_ending: detect_line_ending(display_text),
    }
}

/// Writes `encoded_bytes` to a same-directory hidden temp file, restores permissions, sweeps stale `.tmp`
/// fragments, guards against post-check symlink swaps, and atomically renames into `target_path`.
fn atomic_replace_file(
    target_path: &Path,
    relative_path: &str,
    encoded_bytes: &[u8],
    existing_permissions: Option<Permissions>,
    has_utf8_bom: bool,
    line_ending: WorkspaceLineEnding,
    options: &mut WriteAtomicityOptions<'_>,
) -> Result<WorkspaceFileWriteResult, RuntimeError> {
    let Some(parent_dir) = target_path.parent() else {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    };
    let Some(file_name) = target_path.file_name().and_then(|name| name.to_str()) else {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath,
        ));
    };

    let temp_prefix = format!(".{file_name}.pamu-");
    let unique_suffix = &Uuid::new_v4().simple().to_string()[..8];
    let temp_name = format!(
        "{temp_prefix}{}-{}-{unique_suffix}.tmp",
        std::process::id(),
        now_epoch_millis()
    );
    let temp_path = parent_dir.join(&temp_name);

    cleanup_stale_temp_files(parent_dir, &temp_prefix, &temp_path, options.stale_temp_age);

    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    let mut guard = TempFileGuard::new(temp_path.clone());
    temp_file.write_all(encoded_bytes)?;
    temp_file.sync_data()?;
    drop(temp_file);

    if let Some(permissions) = existing_permissions {
        let _ = fs::set_permissions(&temp_path, permissions);
    }

    // Re-check target identity immediately before rename to prevent symlink-swap TOCTOU attacks.
    if let Ok(target_meta) = fs::symlink_metadata(target_path) {
        if target_meta.file_type().is_symlink() {
            return Err(RuntimeError::WorkspaceFile(
                crate::error::WorkspaceFileError::InvalidPath,
            ));
        }
        if target_meta.is_dir() {
            return Ok(WorkspaceFileWriteResult::PathChanged {
                relative_path: relative_path.to_string(),
                reason: WorkspaceFilePathChangeReason::ReplacedByDirectory,
            });
        }
    }

    rename_with_retry_fn(
        &temp_path,
        target_path,
        options.rename_retry_delays_ms,
        options.rename_fn,
    )?;
    guard.disarm();

    let modified_unix_ms = fs::metadata(target_path)
        .ok()
        .and_then(|meta| metadata_modified_unix_ms(&meta));

    Ok(WorkspaceFileWriteResult::Saved {
        relative_path: relative_path.to_string(),
        revision: sha256_hex(encoded_bytes),
        byte_length: encoded_bytes.len() as u64,
        modified_unix_ms,
        has_utf8_bom,
        line_ending,
    })
}

/// Removes orphaned same-target `.tmp` files older than `stale_age` without touching active peers or symlinks.
fn cleanup_stale_temp_files(
    parent_dir: &Path,
    temp_prefix: &str,
    exclude_temp_path: &Path,
    stale_age: Duration,
) {
    let Ok(entries) = fs::read_dir(parent_dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !name_str.starts_with(temp_prefix) || !name_str.ends_with(".tmp") {
            continue;
        }
        let path = entry.path();
        if path == exclude_temp_path {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let is_stale = if stale_age.is_zero() {
            true
        } else {
            meta.modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= stale_age)
        };
        if is_stale {
            let _ = fs::remove_file(&path);
        }
    }
}
