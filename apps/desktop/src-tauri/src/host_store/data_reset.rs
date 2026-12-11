//! Resets owned local history after the host releases its runtime and storage handles.

use std::{fs, io, path::Path};

use pamu_agent_runtime::BACKUP_TEMP_PREFIX;

use crate::lifecycle::startup::DATABASE_FILE_NAME;

/// Clears local history while preserving application settings, credentials, and worktrees.
pub fn reset_local_data(data_dir: &Path) -> io::Result<()> {
    for entry in fs::read_dir(data_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == DATABASE_FILE_NAME
            || matches!(
                name.as_ref(),
                "agent.sqlite3-wal" | "agent.sqlite3-shm" | "agent.sqlite3-journal" | "running"
            )
            || name.starts_with("agent.sqlite3.corrupt-")
            || name.starts_with(BACKUP_TEMP_PREFIX)
            || matches!(name.as_ref(), "attachments" | "backups")
        {
            remove_owned_entry(&entry.path())?;
        }
    }
    Ok(())
}

/// Removes one owned entry with standard-library recursive deletion that never follows links.
fn remove_owned_entry(path: &Path) -> io::Result<()> {
    let kind = fs::symlink_metadata(path)?.file_type();
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if kind.is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }
    if kind.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}
