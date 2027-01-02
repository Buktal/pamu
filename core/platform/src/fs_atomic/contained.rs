//! Ancestor-pinned contained regular-file reads, metadata inspection, and atomic writes.
//! Keeps every ancestor directory pinned (via Unix `openat` directory fds or Windows non-DELETE-
//! sharing handles) so concurrent symlink or NTFS junction swaps cannot escape `canonical_root`.

use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{self, ErrorKind},
    path::Path,
};

#[cfg(unix)]
use std::io::Write as _;

#[cfg(windows)]
use crate::paths::is_symlink_or_name_surrogate;

#[cfg(windows)]
use super::open_regular_file_no_follow;
#[cfg(windows)]
use super::rename_with_retry;
use super::{BoundedFileReadError, read_handle_bounded};
#[cfg(unix)]
use super::{DEFAULT_RENAME_RETRY_DELAYS_MS, is_retryable_rename_error, retry_transient_io};

/// Error returned by [`write_bytes_atomic_contained`].
#[derive(Debug)]
pub enum ContainedAtomicWriteError {
    InvalidPath,
    NotFound,
    Io(io::Error),
}

/// Error returned by ancestor-pinned contained read and metadata helpers.
#[derive(Debug)]
pub enum ContainedFileReadError {
    InvalidPath,
    NotFound,
    NotRegularFile,
    TooLarge,
    Io(io::Error),
}

impl From<ContainedAtomicWriteError> for ContainedFileReadError {
    fn from(err: ContainedAtomicWriteError) -> Self {
        match err {
            ContainedAtomicWriteError::InvalidPath => Self::InvalidPath,
            ContainedAtomicWriteError::NotFound => Self::NotFound,
            ContainedAtomicWriteError::Io(io_err) => Self::Io(io_err),
        }
    }
}

impl From<BoundedFileReadError> for ContainedFileReadError {
    fn from(err: BoundedFileReadError) -> Self {
        match err {
            BoundedFileReadError::NotRegularFile => Self::NotRegularFile,
            BoundedFileReadError::TooLarge => Self::TooLarge,
            BoundedFileReadError::Io(io_err) if io_err.kind() == ErrorKind::NotFound => {
                Self::NotFound
            }
            BoundedFileReadError::Io(io_err) => Self::Io(io_err),
        }
    }
}

/// Validates that `relative_path` consists strictly of normal path components and returns `(parents, leaf)`.
fn split_normal_relative_path(
    relative_path: &Path,
) -> Result<(Vec<&OsStr>, &OsStr), ContainedAtomicWriteError> {
    let mut parts = Vec::new();
    for component in relative_path.components() {
        match component {
            std::path::Component::Normal(part) => parts.push(part),
            _ => return Err(ContainedAtomicWriteError::InvalidPath),
        }
    }
    let Some(leaf) = parts.pop() else {
        return Err(ContainedAtomicWriteError::InvalidPath);
    };
    if leaf.is_empty() {
        return Err(ContainedAtomicWriteError::InvalidPath);
    }
    Ok((parts, leaf))
}

/// Atomically replaces an existing regular file strictly contained inside `canonical_root` while
/// pinning ancestor directories to prevent symlink/junction swap escapes.
/// Returns the written temp-file handle metadata (when available) so callers never need to follow
/// paths via `fs::metadata` after rename.
pub fn write_bytes_atomic_contained(
    canonical_root: &Path,
    relative_path: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
) -> Result<Option<fs::Metadata>, ContainedAtomicWriteError> {
    let (parents, leaf) = split_normal_relative_path(relative_path)?;
    #[cfg(unix)]
    {
        contained_unix::write_bytes_atomic_contained_unix(
            canonical_root,
            &parents,
            leaf,
            bytes,
            permissions,
        )
    }
    #[cfg(windows)]
    {
        write_bytes_atomic_contained_windows(canonical_root, &parents, leaf, bytes, permissions)
    }
}

/// Inspects an existing regular file's metadata strictly inside `canonical_root` while pinning
/// all ancestor directories against concurrent symlink/junction swap escapes.
pub fn inspect_regular_file_metadata_contained(
    canonical_root: &Path,
    relative_path: &Path,
) -> Result<fs::Metadata, ContainedFileReadError> {
    let (parents, leaf) = split_normal_relative_path(relative_path)?;
    #[cfg(unix)]
    {
        let (_dir_fd, _file, metadata) =
            contained_unix::open_contained_regular_file_unix(canonical_root, &parents, leaf)?;
        Ok(metadata)
    }
    #[cfg(windows)]
    {
        let (_pinned_dirs, _file, metadata) =
            open_contained_regular_file_windows(canonical_root, &parents, leaf)?;
        Ok(metadata)
    }
}

/// Reads at most `max_bytes` from a regular file strictly inside `canonical_root` with pinned ancestors.
pub fn read_bounded_regular_file_contained(
    canonical_root: &Path,
    relative_path: &Path,
    max_bytes: u64,
) -> Result<Vec<u8>, ContainedFileReadError> {
    read_bounded_regular_file_contained_with_metadata(canonical_root, relative_path, max_bytes)
        .map(|(bytes, _)| bytes)
}

/// Opens a regular file strictly inside `canonical_root` with pinned ancestors, validates its size
/// against `max_bytes`, and returns `(bytes, metadata)`.
pub fn read_bounded_regular_file_contained_with_metadata(
    canonical_root: &Path,
    relative_path: &Path,
    max_bytes: u64,
) -> Result<(Vec<u8>, fs::Metadata), ContainedFileReadError> {
    let (parents, leaf) = split_normal_relative_path(relative_path)?;
    #[cfg(unix)]
    {
        let (_dir_fd, file, metadata) =
            contained_unix::open_contained_regular_file_unix(canonical_root, &parents, leaf)?;
        read_handle_bounded(file, metadata, max_bytes).map_err(ContainedFileReadError::from)
    }
    #[cfg(windows)]
    {
        let (pinned_dirs, file, metadata) =
            open_contained_regular_file_windows(canonical_root, &parents, leaf)?;
        let result =
            read_handle_bounded(file, metadata, max_bytes).map_err(ContainedFileReadError::from);
        drop(pinned_dirs);
        result
    }
}

#[cfg(unix)]
mod contained_unix {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    fn to_cstring(part: &OsStr) -> Result<CString, ContainedAtomicWriteError> {
        CString::new(part.as_bytes()).map_err(|_| ContainedAtomicWriteError::InvalidPath)
    }

    fn map_open_errno(err: io::Error) -> ContainedAtomicWriteError {
        match err.raw_os_error() {
            Some(libc::ELOOP | libc::ENOTDIR) => ContainedAtomicWriteError::InvalidPath,
            Some(libc::ENOENT) => ContainedAtomicWriteError::NotFound,
            _ => ContainedAtomicWriteError::Io(err),
        }
    }

    #[expect(
        unsafe_code,
        reason = "opens canonical_root directory fd with O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC to anchor subsequent openat calls"
    )]
    fn open_root_dir(root: &Path) -> Result<OwnedFd, ContainedAtomicWriteError> {
        let c_root = to_cstring(root.as_os_str())?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let fd = unsafe { libc::open(c_root.as_ptr(), flags) };
        if fd < 0 {
            return Err(map_open_errno(io::Error::last_os_error()));
        }
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    #[expect(
        unsafe_code,
        reason = "steps one directory component relative to a pinned parent fd without following symlinks"
    )]
    fn open_child_dir(
        parent: &OwnedFd,
        name: &OsStr,
    ) -> Result<OwnedFd, ContainedAtomicWriteError> {
        let c_name = to_cstring(name)?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let fd = unsafe { libc::openat(parent.as_raw_fd(), c_name.as_ptr(), flags) };
        if fd < 0 {
            return Err(map_open_errno(io::Error::last_os_error()));
        }
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    fn open_contained_parent_dir(
        canonical_root: &Path,
        parents: &[&OsStr],
    ) -> Result<OwnedFd, ContainedAtomicWriteError> {
        let mut dir_fd = open_root_dir(canonical_root)?;
        for part in parents {
            dir_fd = open_child_dir(&dir_fd, part)?;
        }
        Ok(dir_fd)
    }

    #[expect(
        unsafe_code,
        reason = "opens leaf regular file relative to pinned parent fd using O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC"
    )]
    pub(super) fn open_contained_regular_file_unix(
        canonical_root: &Path,
        parents: &[&OsStr],
        leaf: &OsStr,
    ) -> Result<(OwnedFd, File, fs::Metadata), ContainedFileReadError> {
        let dir_fd = open_contained_parent_dir(canonical_root, parents)?;
        let c_leaf = to_cstring(leaf)?;
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
        let fd = unsafe { libc::openat(dir_fd.as_raw_fd(), c_leaf.as_ptr(), flags) };
        if fd < 0 {
            return Err(ContainedFileReadError::from(map_open_errno(
                io::Error::last_os_error(),
            )));
        }
        let file = unsafe { File::from_raw_fd(fd) };
        let metadata = file.metadata().map_err(ContainedFileReadError::Io)?;
        if !metadata.is_file() {
            return Err(ContainedFileReadError::NotRegularFile);
        }
        Ok((dir_fd, file, metadata))
    }

    #[expect(
        unsafe_code,
        reason = "inspects leaf entry relative to pinned parent fd using AT_SYMLINK_NOFOLLOW"
    )]
    fn verify_existing_regular_leaf(
        parent: &OwnedFd,
        c_leaf: &CString,
    ) -> Result<(), ContainedAtomicWriteError> {
        let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                c_leaf.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            return Err(map_open_errno(io::Error::last_os_error()));
        }
        let st = unsafe { st.assume_init() };
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err(ContainedAtomicWriteError::InvalidPath);
        }
        Ok(())
    }

    #[expect(
        unsafe_code,
        reason = "creates an exclusive sibling temp file inside the pinned parent directory fd"
    )]
    fn create_temp_file_at(
        parent: &OwnedFd,
        mode: u32,
    ) -> Result<(File, CString), ContainedAtomicWriteError> {
        let pid = std::process::id();
        let flags =
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        for _ in 0..16 {
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let name = format!(".pamu-tmp-{pid}-{seq}");
            let c_name = CString::new(name).map_err(|_| ContainedAtomicWriteError::InvalidPath)?;
            let fd = unsafe {
                libc::openat(
                    parent.as_raw_fd(),
                    c_name.as_ptr(),
                    flags,
                    mode as libc::c_uint,
                )
            };
            if fd >= 0 {
                return Ok((unsafe { File::from_raw_fd(fd) }, c_name));
            }
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EEXIST) {
                return Err(ContainedAtomicWriteError::Io(err));
            }
        }
        Err(ContainedAtomicWriteError::Io(io::Error::from(
            ErrorKind::AlreadyExists,
        )))
    }

    #[expect(
        unsafe_code,
        reason = "atomically renames sibling temp file onto leaf within the pinned parent directory fd"
    )]
    fn rename_at_parent(
        parent: &OwnedFd,
        c_tmp: &CString,
        c_leaf: &CString,
    ) -> Result<(), io::Error> {
        let rc = unsafe {
            libc::renameat(
                parent.as_raw_fd(),
                c_tmp.as_ptr(),
                parent.as_raw_fd(),
                c_leaf.as_ptr(),
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    #[expect(
        unsafe_code,
        reason = "removes an uncommitted temp file relative to the pinned parent directory fd"
    )]
    fn unlink_at_parent(parent: &OwnedFd, c_tmp: &CString) {
        unsafe {
            libc::unlinkat(parent.as_raw_fd(), c_tmp.as_ptr(), 0);
        }
    }

    pub(super) fn write_bytes_atomic_contained_unix(
        canonical_root: &Path,
        parents: &[&OsStr],
        leaf: &OsStr,
        bytes: &[u8],
        permissions: Option<fs::Permissions>,
    ) -> Result<Option<fs::Metadata>, ContainedAtomicWriteError> {
        let dir_fd = open_contained_parent_dir(canonical_root, parents)?;
        let c_leaf = to_cstring(leaf)?;
        verify_existing_regular_leaf(&dir_fd, &c_leaf)?;
        let mode = permissions.as_ref().map_or(0o600, |p| p.mode() & 0o7777);
        let (mut tmp_file, c_tmp) = create_temp_file_at(&dir_fd, mode)?;
        let write_res = (|| -> io::Result<Option<fs::Metadata>> {
            if let Some(perms) = permissions {
                tmp_file.set_permissions(perms)?;
            }
            tmp_file.write_all(bytes)?;
            tmp_file.sync_all()?;
            Ok(tmp_file.metadata().ok())
        })();
        drop(tmp_file);
        let written_meta = match write_res {
            Ok(meta) => meta,
            Err(err) => {
                unlink_at_parent(&dir_fd, &c_tmp);
                return Err(ContainedAtomicWriteError::Io(err));
            }
        };
        if let Err(err) = retry_transient_io(
            DEFAULT_RENAME_RETRY_DELAYS_MS,
            is_retryable_rename_error,
            || rename_at_parent(&dir_fd, &c_tmp, &c_leaf),
        ) {
            unlink_at_parent(&dir_fd, &c_tmp);
            return Err(ContainedAtomicWriteError::Io(err));
        }
        Ok(written_meta)
    }
}

/// Returns the Win32 `share_mode` used when pinning ancestor directories on Windows.
/// Native NTFS keeps `FILE_SHARE_DELETE` withheld so concurrent renames/junction swaps fail;
/// validated WSL2 9P paths enable `FILE_SHARE_DELETE` so atomic sibling renames succeed over 9P.
#[cfg(windows)]
pub fn windows_ancestor_pin_share_mode(path: &Path) -> u32 {
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    if crate::paths::is_wsl_unc_path(path) {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE
    }
}

#[cfg(windows)]
fn open_pinned_windows_dir(
    path: &Path,
    canonical_root: &Path,
) -> Result<File, ContainedAtomicWriteError> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let share_mode = if crate::paths::is_wsl_unc_path(canonical_root) {
        windows_ancestor_pin_share_mode(path)
    } else {
        windows_ancestor_pin_share_mode(canonical_root)
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .share_mode(share_mode)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                ContainedAtomicWriteError::NotFound
            } else {
                ContainedAtomicWriteError::Io(err)
            }
        })?;
    let meta = file.metadata().map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ContainedAtomicWriteError::NotFound
        } else {
            ContainedAtomicWriteError::Io(err)
        }
    })?;
    let is_surrogate = if meta.file_type().is_symlink() {
        true
    } else if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        match crate::paths::query_windows_handle_is_name_surrogate(&file) {
            Ok(flag) => flag,
            Err(err) if crate::paths::should_fallback_wsl_reparse_attr_query(path, &err) => {
                fs::read_link(path).is_ok()
            }
            Err(_) => true,
        }
    } else {
        false
    };
    if !meta.is_dir() || is_surrogate {
        return Err(ContainedAtomicWriteError::InvalidPath);
    }
    Ok(file)
}

#[cfg(windows)]
fn pin_windows_ancestors(
    canonical_root: &Path,
    parents: &[&OsStr],
) -> Result<(Vec<File>, std::path::PathBuf), ContainedAtomicWriteError> {
    // Keep non-DELETE-sharing handles open on `canonical_root` and every ancestor directory on
    // native NTFS so concurrent renames or junction swaps cannot escape; validated WSL2 9P paths
    // include `FILE_SHARE_DELETE` so atomic sibling renames remain permitted over 9P.
    let mut pinned_dirs = Vec::with_capacity(parents.len() + 1);
    pinned_dirs.push(open_pinned_windows_dir(canonical_root, canonical_root)?);
    let mut parent_path = canonical_root.to_path_buf();
    for part in parents {
        parent_path.push(part);
        pinned_dirs.push(open_pinned_windows_dir(&parent_path, canonical_root)?);
    }
    let canonical_parent = crate::paths::canonicalize_normalized(&parent_path).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ContainedAtomicWriteError::NotFound
        } else {
            ContainedAtomicWriteError::Io(err)
        }
    })?;
    if !crate::paths::is_within_canonical_root(canonical_root, &canonical_parent) {
        return Err(ContainedAtomicWriteError::InvalidPath);
    }
    Ok((pinned_dirs, canonical_parent))
}

#[cfg(windows)]
fn open_contained_regular_file_windows(
    canonical_root: &Path,
    parents: &[&OsStr],
    leaf: &OsStr,
) -> Result<(Vec<File>, File, fs::Metadata), ContainedFileReadError> {
    let (pinned_dirs, canonical_parent) = pin_windows_ancestors(canonical_root, parents)?;
    let target_path = canonical_parent.join(leaf);
    let (file, metadata) = open_regular_file_no_follow(&target_path)?;
    Ok((pinned_dirs, file, metadata))
}

#[cfg(windows)]
fn verify_regular_leaf_windows(target: &Path) -> Result<(), ContainedAtomicWriteError> {
    let meta = fs::symlink_metadata(target).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ContainedAtomicWriteError::NotFound
        } else {
            ContainedAtomicWriteError::Io(err)
        }
    })?;
    if !meta.is_file() || is_symlink_or_name_surrogate(target, &meta).unwrap_or(true) {
        return Err(ContainedAtomicWriteError::InvalidPath);
    }
    Ok(())
}

#[cfg(windows)]
fn write_bytes_atomic_contained_windows(
    canonical_root: &Path,
    parents: &[&OsStr],
    leaf: &OsStr,
    bytes: &[u8],
    _permissions: Option<fs::Permissions>,
) -> Result<Option<fs::Metadata>, ContainedAtomicWriteError> {
    use std::io::Write as _;

    let (pinned_dirs, canonical_parent) = pin_windows_ancestors(canonical_root, parents)?;
    let target_path = canonical_parent.join(leaf);
    verify_regular_leaf_windows(&target_path)?;
    let mut tmp = tempfile::NamedTempFile::new_in(&canonical_parent)
        .map_err(ContainedAtomicWriteError::Io)?;
    tmp.as_file_mut()
        .write_all(bytes)
        .map_err(ContainedAtomicWriteError::Io)?;
    tmp.as_file()
        .sync_all()
        .map_err(ContainedAtomicWriteError::Io)?;
    let written_meta = tmp.as_file().metadata().ok();
    verify_regular_leaf_windows(&target_path)?;
    let temp_path = tmp.into_temp_path();
    rename_with_retry(&temp_path, &target_path).map_err(ContainedAtomicWriteError::Io)?;
    let _ = temp_path.keep();
    drop(pinned_dirs);
    Ok(written_meta)
}
