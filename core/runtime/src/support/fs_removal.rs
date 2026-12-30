//! Shared filesystem removal helpers for clearing read-only attributes and safely unlinking
//! POSIX symlinks or Windows NTFS junctions without touching link targets.

use std::{fs, io, path::Path};

/// Selects how Windows non-directory file symlinks are unlinked in `unlink_symlink_or_junction`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WindowsFileSymlinkUnlinkMode {
    /// Retries `fs::remove_file` after clearing read-only on `PermissionDenied` and ignores `NotFound`.
    RetryClearingReadonlyIgnoreNotFound,
    /// Clears read-only upfront and propagates `fs::remove_file` errors including `NotFound`.
    ClearReadonlyUpfront,
}

/// Clears the read-only attribute on `path` if set so Windows files and directories can be removed cleanly.
#[expect(
    clippy::permissions_set_readonly_false,
    reason = "clearing read-only attributes is required before deleting Windows worktree or checkpoint files"
)]
pub(crate) fn clear_readonly_if_needed(path: &Path, meta: &fs::Metadata) {
    let mut perms = meta.permissions();
    if perms.readonly() {
        perms.set_readonly(false);
        let _ = fs::set_permissions(path, perms);
    }
}

/// Removes one regular file, clearing the read-only attribute and retrying on `PermissionDenied`.
pub(crate) fn remove_file_clearing_readonly(
    path: &Path,
    meta: Option<&fs::Metadata>,
) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
            if let Some(meta) = meta {
                clear_readonly_if_needed(path, meta);
            } else if let Ok(fetched_meta) = fs::symlink_metadata(path) {
                clear_readonly_if_needed(path, &fetched_meta);
            }
            fs::remove_file(path)
        }
        Err(err) => Err(err),
    }
}

/// Unlinks a POSIX symlink or Windows NTFS junction/directory symlink without touching its target.
pub(crate) fn unlink_symlink_or_junction(
    path: &Path,
    meta: &fs::Metadata,
    windows_file_symlink_mode: WindowsFileSymlinkUnlinkMode,
) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
        if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            // `RemoveDirectoryW` removes only the NTFS junction / directory symlink reparse point.
            return fs::remove_dir(path);
        }
        match windows_file_symlink_mode {
            WindowsFileSymlinkUnlinkMode::RetryClearingReadonlyIgnoreNotFound => {
                remove_file_clearing_readonly(path, Some(meta))
            }
            WindowsFileSymlinkUnlinkMode::ClearReadonlyUpfront => {
                clear_readonly_if_needed(path, meta);
                fs::remove_file(path)
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (meta, windows_file_symlink_mode);
        fs::remove_file(path)
    }
}
