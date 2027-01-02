//! Shared atomic file replacement, bounded transient I/O retries absorbing Windows antivirus and
//! sharing locks, bounded regular-file reads, and symlink/NTFS-reparse ancestor guards.

mod contained;

use std::{
    fs::{self, File},
    io::{self, ErrorKind, Read, Write as _},
    path::Path,
    thread,
    time::Duration,
};

use crate::paths::is_symlink_or_name_surrogate;

#[cfg(windows)]
pub use self::contained::windows_ancestor_pin_share_mode;
pub use self::contained::{
    ContainedAtomicWriteError, ContainedFileReadError, inspect_regular_file_metadata_contained,
    read_bounded_regular_file_contained, read_bounded_regular_file_contained_with_metadata,
    write_bytes_atomic_contained,
};
pub use tempfile::TempDir;

/// Creates an isolated temporary directory prefixed with `prefix` via `tempfile::Builder`.
pub fn create_ephemeral_temp_dir(prefix: &str) -> io::Result<TempDir> {
    tempfile::Builder::new().prefix(prefix).tempdir()
}

/// Bounded exponential retry backoff delays (ms) absorbing transient OS file locks on rename.
pub const DEFAULT_RENAME_RETRY_DELAYS_MS: &[u64] = &[50, 100, 200, 400];

/// Bounded backoff delays (ms) for removing recently released worktree directories on Windows.
const DEFAULT_RMDIR_RETRY_DELAYS_MS: &[u64] = &[50; 9];

// Windows ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33),
// and ERROR_DIR_NOT_EMPTY (145).
#[cfg(windows)]
pub const WIN_ERROR_ACCESS_DENIED: i32 = 5;
#[cfg(windows)]
pub const WIN_ERROR_SHARING_VIOLATION: i32 = 32;
#[cfg(windows)]
pub const WIN_ERROR_LOCK_VIOLATION: i32 = 33;
#[cfg(windows)]
pub const WIN_ERROR_DIR_NOT_EMPTY: i32 = 145;

/// Retries `operation` across `retry_delays_ms` whenever `is_retryable(&err)` returns true.
pub fn retry_transient_io<T, E>(
    retry_delays_ms: &[u64],
    mut is_retryable: impl FnMut(&E) -> bool,
    mut operation: impl FnMut() -> Result<T, E>,
) -> Result<T, E> {
    let mut attempt = 0usize;
    loop {
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) if is_retryable(&error) => {
                let Some(&delay_ms) = retry_delays_ms.get(attempt) else {
                    return Err(error);
                };
                attempt += 1;
                if delay_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_ms));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// Retries `std::fs::rename` over `DEFAULT_RENAME_RETRY_DELAYS_MS` to absorb transient file locks.
pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    rename_with_retry_fn(from, to, DEFAULT_RENAME_RETRY_DELAYS_MS, &mut |src, dst| {
        fs::rename(src, dst)
    })
}

/// Atomically writes `bytes` to `path` via `tempfile::NamedTempFile`, `sync_all`, and retry-hardened rename.
pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_file_atomic_inner(path, false, |file| file.write_all(bytes))
}

/// Atomically writes `bytes` to `path` with owner-only `0600` permissions on Unix before rename.
pub fn write_bytes_atomic_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_file_atomic_inner(path, true, |file| file.write_all(bytes))
}

/// Streams output produced by `writer` into a sibling temporary file, syncs it to disk, and
/// atomically replaces `path` with bounded transient rename retries.
pub fn write_file_atomic<T, E>(
    path: &Path,
    writer: impl FnOnce(&mut File) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<io::Error>,
{
    write_file_atomic_inner(path, false, writer)
}

/// Shared atomic-write implementation backing byte and streaming atomic writes.
fn write_file_atomic_inner<T, E>(
    path: &Path,
    private_mode: bool,
    writer: impl FnOnce(&mut File) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<io::Error>,
{
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    if private_mode {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = private_mode;
    let output = writer(tmp.as_file_mut())?;
    tmp.as_file().sync_all()?;
    let temp_path = tmp.into_temp_path();
    rename_with_retry(&temp_path, path)?;
    let _ = temp_path.keep();
    Ok(output)
}

/// Retries an injectable atomic rename operation over caller-provided backoff delays.
pub fn rename_with_retry_fn(
    from: &Path,
    to: &Path,
    retry_delays_ms: &[u64],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    retry_transient_io(retry_delays_ms, is_retryable_rename_error, || {
        rename_fn(from, to)
    })
}

/// Classifies transient OS errors (`EPERM`/`EACCES`/`EBUSY` and Windows sharing/lock errors) eligible for retry.
pub fn is_retryable_rename_error(error: &io::Error) -> bool {
    let common = matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    );
    #[cfg(windows)]
    {
        common
            || matches!(
                error.raw_os_error(),
                Some(
                    WIN_ERROR_ACCESS_DENIED
                        | WIN_ERROR_SHARING_VIOLATION
                        | WIN_ERROR_LOCK_VIOLATION
                )
            )
    }
    #[cfg(not(windows))]
    {
        common
    }
}

/// Error returned by [`read_bounded_regular_file`].
#[derive(Debug)]
pub enum BoundedFileReadError {
    Io(io::Error),
    NotRegularFile,
    TooLarge,
}

/// Opens a regular file once, rejects symlinks/non-regular targets, and reads at most `max_bytes` bytes.
pub fn read_bounded_regular_file(
    path: &Path,
    max_bytes: u64,
) -> Result<Vec<u8>, BoundedFileReadError> {
    let (file, metadata) = open_regular_file_no_follow(path)?;
    read_handle_bounded(file, metadata, max_bytes).map(|(bytes, _)| bytes)
}

/// Opens a regular file without following symlinks or Windows name-surrogate reparse points,
/// returning the validated handle and metadata. Uses `O_NONBLOCK` on Unix so FIFOs never block.
pub(super) fn open_regular_file_no_follow(
    path: &Path,
) -> Result<(fs::File, fs::Metadata), BoundedFileReadError> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|err| {
        #[cfg(unix)]
        if err.raw_os_error() == Some(libc::ELOOP) {
            return BoundedFileReadError::NotRegularFile;
        }
        BoundedFileReadError::Io(err)
    })?;
    let metadata = file.metadata().map_err(BoundedFileReadError::Io)?;
    #[cfg(windows)]
    let (file, metadata) = {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_type().is_symlink() {
            return Err(BoundedFileReadError::NotRegularFile);
        }
        if (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            let is_surrogate = match crate::paths::query_windows_handle_is_name_surrogate(&file) {
                Ok(flag) => flag,
                Err(err) if crate::paths::should_fallback_wsl_reparse_attr_query(path, &err) => {
                    fs::read_link(path).is_ok()
                }
                Err(err) => return Err(BoundedFileReadError::Io(err)),
            };
            if is_surrogate {
                return Err(BoundedFileReadError::NotRegularFile);
            }
            // Transparent non-surrogate reparse points (OneDrive, CompactOS, ProjFS, Dedup) must
            // be reopened without `FILE_FLAG_OPEN_REPARSE_POINT` so reads hydrate/decompress.
            // Keep `initial_handle` open across the identity check so Windows cannot reuse its file index.
            let initial_handle =
                same_file::Handle::from_file(file).map_err(BoundedFileReadError::Io)?;
            let reopened = fs::File::open(path).map_err(BoundedFileReadError::Io)?;
            let reopened_handle = same_file::Handle::from_file(
                reopened.try_clone().map_err(BoundedFileReadError::Io)?,
            )
            .map_err(BoundedFileReadError::Io)?;
            if reopened_handle != initial_handle {
                return Err(BoundedFileReadError::NotRegularFile);
            }
            drop(reopened_handle);
            drop(initial_handle);
            let reopened_metadata = reopened.metadata().map_err(BoundedFileReadError::Io)?;
            (reopened, reopened_metadata)
        } else {
            (file, metadata)
        }
    };
    if !metadata.is_file() {
        return Err(BoundedFileReadError::NotRegularFile);
    }
    Ok((file, metadata))
}

/// Validates an open regular-file handle's size against `max_bytes` and reads its contents.
pub(super) fn read_handle_bounded(
    file: File,
    metadata: fs::Metadata,
    max_bytes: u64,
) -> Result<(Vec<u8>, fs::Metadata), BoundedFileReadError> {
    if metadata.len() > max_bytes {
        return Err(BoundedFileReadError::TooLarge);
    }
    let mut bytes = Vec::with_capacity((metadata.len() as usize).min(256 * 1024));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(BoundedFileReadError::Io)?;
    if bytes.len() as u64 > max_bytes {
        return Err(BoundedFileReadError::TooLarge);
    }
    Ok((bytes, metadata))
}

/// Returns whether any existing path component along `rel` under `root` is a symlink or NTFS reparse point.
pub fn has_symlink_or_reparse_ancestor(root: &Path, rel: &Path) -> bool {
    let mut current = root.to_path_buf();
    for component in rel.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_name_surrogate(&current, &meta).unwrap_or(true) {
                    return true;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(_) => return true,
        }
    }
    false
}

/// Removes an empty directory with bounded transient backoff on Windows for recently exited
/// subprocesses releasing CWD handles.
pub fn remove_dir_with_transient_retry(dir: &Path) -> io::Result<()> {
    retry_transient_io(
        DEFAULT_RMDIR_RETRY_DELAYS_MS,
        is_retryable_rmdir_error,
        || match fs::remove_dir(dir) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        },
    )
}

/// Classifies transient directory-removal errors eligible for retry.
fn is_retryable_rmdir_error(error: &io::Error) -> bool {
    let common = error.kind() == ErrorKind::PermissionDenied;
    #[cfg(windows)]
    {
        common
            || matches!(
                error.raw_os_error(),
                Some(
                    WIN_ERROR_ACCESS_DENIED | WIN_ERROR_SHARING_VIOLATION | WIN_ERROR_DIR_NOT_EMPTY
                )
            )
    }
    #[cfg(not(windows))]
    {
        common
    }
}
