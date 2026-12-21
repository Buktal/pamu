//! Shared atomic file-replacement retry helper absorbing transient Windows antivirus,
//! search-indexer, and sharing locks (`ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION`,
//! `ERROR_LOCK_VIOLATION`, `PermissionDenied`, and `ResourceBusy`) across core and desktop host.

use std::{
    fs,
    io::{self, ErrorKind, Write as _},
    path::Path,
    thread,
    time::Duration,
};

/// Bounded exponential retry backoff delays (ms) absorbing transient OS file locks on rename.
pub const DEFAULT_RENAME_RETRY_DELAYS_MS: &[u64] = &[50, 100, 200, 400];

// Windows ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), and ERROR_LOCK_VIOLATION (33).
#[cfg(windows)]
pub(crate) const WIN_ERROR_ACCESS_DENIED: i32 = 5;
#[cfg(windows)]
pub(crate) const WIN_ERROR_SHARING_VIOLATION: i32 = 32;
#[cfg(windows)]
pub(crate) const WIN_ERROR_LOCK_VIOLATION: i32 = 33;

/// Retries `std::fs::rename` over `DEFAULT_RENAME_RETRY_DELAYS_MS` to absorb transient file locks.
pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    rename_with_retry_fn(from, to, DEFAULT_RENAME_RETRY_DELAYS_MS, &mut |src, dst| {
        fs::rename(src, dst)
    })
}

/// Atomically writes `bytes` to `path` via `tempfile::NamedTempFile`, `sync_all`, and retry-hardened rename.
pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let temp_path = tmp.into_temp_path();
    rename_with_retry(&temp_path, path)?;
    let _ = temp_path.keep();
    Ok(())
}

/// Retries an injectable atomic rename operation over caller-provided backoff delays.
pub fn rename_with_retry_fn(
    from: &Path,
    to: &Path,
    retry_delays_ms: &[u64],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut attempt = 0usize;
    loop {
        match rename_fn(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if is_retryable_rename_error(&error) => {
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

/// Classifies transient OS errors (`EPERM`/`EACCES`/`EBUSY` and Windows sharing/lock errors) eligible for retry.
pub fn is_retryable_rename_error(error: &io::Error) -> bool {
    if matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    ) {
        return true;
    }
    #[cfg(windows)]
    {
        matches!(
            error.raw_os_error(),
            Some(WIN_ERROR_ACCESS_DENIED | WIN_ERROR_SHARING_VIOLATION | WIN_ERROR_LOCK_VIOLATION)
        )
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Returns whether `meta` (obtained via `symlink_metadata`) represents a POSIX symlink or Windows NTFS reparse point.
pub fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Returns whether any existing path component along `rel` under `root` is a symlink or NTFS reparse point.
pub fn has_symlink_or_reparse_ancestor(root: &Path, rel: &Path) -> bool {
    let mut current = root.to_path_buf();
    for component in rel.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) {
                    return true;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(_) => return true,
        }
    }
    false
}
