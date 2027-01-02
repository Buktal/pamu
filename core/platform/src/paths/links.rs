//! Managed symlink/junction helpers, physical path equality, and empty MCP scratch directory setup.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use super::resolve::{canonicalize_normalized, is_symlink_or_name_surrogate};

/// Returns whether two paths resolve to the same physical location via `canonicalize_normalized`.
pub fn same_physical_path(a: &Path, b: &Path) -> bool {
    match (canonicalize_normalized(a), canonicalize_normalized(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// Ensures `link` is a directory symlink (Unix) or NTFS junction (Windows) pointing to `target`.
/// Preserves any existing real non-link directory untouched and replaces stale links safely.
pub fn ensure_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    if let Ok(existing_target) = fs::read_link(link) {
        let resolved_existing = if existing_target.is_relative() {
            link.parent()
                .map(|parent| parent.join(&existing_target))
                .unwrap_or(existing_target)
        } else {
            existing_target
        };
        if same_physical_path(&resolved_existing, target) {
            return Ok(());
        }
        remove_existing_dir_link(link)?;
    } else if fs::symlink_metadata(link).is_ok() {
        // Real directory or file already exists at `link`; preserve user data untouched.
        return Ok(());
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|err| {
            format!(
                "Failed to create directory symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )
        })
    }
    #[cfg(windows)]
    {
        crate::process::create_windows_junction(link, target)
    }
}

/// Removes an existing directory symlink or Windows NTFS junction without touching its target.
fn remove_existing_dir_link(link: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        fs::remove_dir(link)
            .or_else(|_| fs::remove_file(link))
            .map_err(|err| format!("Failed to replace existing link {}: {err}", link.display()))
    }
    #[cfg(unix)]
    {
        fs::remove_file(link)
            .map_err(|err| format!("Failed to replace existing link {}: {err}", link.display()))
    }
}

/// Ensures `link` mirrors the regular file `target` via symlink (Unix, or Windows with privilege)
/// with same-volume hard-link fallback on Windows when symlink creation returns
/// `ERROR_PRIVILEGE_NOT_HELD` (1314) or `PermissionDenied`.
pub fn ensure_file_link(link: &Path, target: &Path) -> Result<(), String> {
    let target_meta = fs::metadata(target)
        .map_err(|err| format!("Failed to inspect link target {}: {err}", target.display()))?;
    if !target_meta.is_file() {
        return Err(format!(
            "File link target is not a regular file: {}",
            target.display()
        ));
    }

    if let Ok(existing_target) = fs::read_link(link) {
        let resolved_existing = if existing_target.is_relative() {
            link.parent()
                .map(|parent| parent.join(&existing_target))
                .unwrap_or(existing_target)
        } else {
            existing_target
        };
        if same_physical_path(&resolved_existing, target) {
            return Ok(());
        }
        fs::remove_file(link)
            .map_err(|err| format!("Failed to replace file link {}: {err}", link.display()))?;
    } else if fs::symlink_metadata(link).is_ok() {
        #[cfg(windows)]
        {
            if files_share_identity(link, target) {
                return Ok(());
            }
            // Refresh stale hard-link copy if `target` was atomically replaced by an editor.
            fs::remove_file(link).map_err(|err| {
                format!(
                    "Failed to refresh stale file link {}: {err}",
                    link.display()
                )
            })?;
        }
        #[cfg(unix)]
        {
            // Preserve existing real non-symlink file untouched on Unix.
            return Ok(());
        }
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|err| {
            format!(
                "Failed to create file symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )
        })
    }
    #[cfg(windows)]
    {
        match std::os::windows::fs::symlink_file(target, link) {
            Ok(()) => Ok(()),
            Err(err)
                if err.raw_os_error() == Some(1314)
                    || err.kind() == io::ErrorKind::PermissionDenied =>
            {
                fs::hard_link(target, link).map_err(|hl_err| {
                    format!(
                        "Failed to link file {} -> {} (symlink denied: {err}; hard_link failed: {hl_err})",
                        link.display(),
                        target.display()
                    )
                })
            }
            Err(err) => Err(format!(
                "Failed to create file symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )),
        }
    }
}

/// Returns whether two Windows files refer to the same physical file identity.
#[cfg(windows)]
fn files_share_identity(a: &Path, b: &Path) -> bool {
    same_file::is_same_file(a, b).unwrap_or(false)
}

/// Subdirectory inside Pamu's user data directory reserved as an empty read-only execution root
/// for workspace-less local MCP advisory queries (`pamu_ask`).
pub const MCP_SCRATCH_DIR_NAME: &str = "mcp-scratch";

/// Returns the `<data_dir>/mcp-scratch` path for `data_dir`.
pub fn mcp_scratch_dir_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(MCP_SCRATCH_DIR_NAME)
}

/// Ensures `<data_dir>/mcp-scratch` exists as a real (non-symlink), owner-private (`0700` on Unix),
/// strictly empty directory and returns its canonical path.
pub fn ensure_mcp_scratch_dir(data_dir: &Path) -> io::Result<PathBuf> {
    let scratch_dir = mcp_scratch_dir_for_data_dir(data_dir);
    match fs::symlink_metadata(&scratch_dir) {
        Ok(meta) => {
            if is_symlink_or_name_surrogate(&scratch_dir, &meta).unwrap_or(true) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "mcp-scratch path must be a real directory",
                ));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&scratch_dir)?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(&scratch_dir)?;
            }
        }
        Err(err) => return Err(err),
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&scratch_dir, fs::Permissions::from_mode(0o700))?;
    }

    // Sweep any unexpected entries without following symlinks or junctions so the directory stays empty.
    for entry in fs::read_dir(&scratch_dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if is_symlink_or_name_surrogate(&path, &meta).unwrap_or(true) {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
                if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                    fs::remove_dir(&path)?;
                    continue;
                }
            }
            fs::remove_file(&path)?;
        } else if meta.is_dir() {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
    }

    canonicalize_normalized(&scratch_dir)
}
