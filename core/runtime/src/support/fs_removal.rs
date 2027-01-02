//! Shared filesystem removal helpers for clearing read-only attributes, safely unlinking
//! POSIX symlinks or Windows NTFS junctions without touching link targets, and recursively
//! deleting directory trees without following links or reparse points.

use std::{fs, io, path::Path};

use pamu_platform::paths::is_symlink_or_name_surrogate;

/// Clears the read-only attribute on `path` if set so Windows files and directories can be removed cleanly.
#[expect(
    clippy::permissions_set_readonly_false,
    reason = "clearing read-only attributes is required before deleting Windows worktree, workspace, or checkpoint files"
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
pub(crate) fn unlink_symlink_or_junction(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
        if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            // `RemoveDirectoryW` removes only the NTFS junction / directory symlink reparse point.
            return match fs::remove_dir(path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                    clear_readonly_if_needed(path, meta);
                    fs::remove_dir(path)
                }
                Err(err) => Err(err),
            };
        }
        remove_file_clearing_readonly(path, Some(meta))
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        fs::remove_file(path)
    }
}

/// Recursively deletes any file, symlink, Windows NTFS junction, or directory tree without ever
/// traversing across symlinks or NTFS reparse points, clearing Windows read-only attributes safely.
pub(crate) fn remove_entry_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };

    if is_symlink_or_name_surrogate(path, &meta).unwrap_or(true) {
        return unlink_symlink_or_junction(path, &meta);
    }

    if meta.is_dir() {
        for child_result in fs::read_dir(path)? {
            let child = child_result?;
            remove_entry_no_follow(&child.path())?;
        }
        clear_readonly_if_needed(path, &meta);
        fs::remove_dir(path)
    } else {
        remove_file_clearing_readonly(path, Some(&meta))
    }
}
