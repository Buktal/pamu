//! Host-owned local storage overview, whitelisted quick cleanup, and cross-platform pre-uninstall
//! Pamu data cleanup. Strictly restricted to Pamu's own data/log directories; never touches user
//! workspaces, Managed Worktrees, external CLI binaries, or external credentials (`~/.claude`, etc.).

use std::{fs, io, path::Path};

use pamu_agent_runtime::{
    BACKUP_DIR_NAME, DiskSpaceProbe, LocalStorageOverview, PreUninstallCleanupRequest,
    PreUninstallCleanupResult, QuickCleanupResult, QuickCleanupTarget, StorageBucketSummary,
    StorageDirectoryCategory, backups_dir_for_data_dir, list_managed_backups,
};

/// Summarizes disk usage across Pamu's six fixed local directories plus managed snapshots.
pub fn collect_local_storage_overview(
    data_dir: &Path,
    log_dir: Option<&Path>,
    worktrees_dir: &Path,
    probe: &dyn DiskSpaceProbe,
) -> LocalStorageOverview {
    let db_path = data_dir.join("agent.sqlite3");
    let (db_bytes, db_files) = measure_database_bucket(data_dir, &db_path);
    let backups_dir = backups_dir_for_data_dir(data_dir);
    let (backups_bytes, backups_files) = measure_dir_recursive(&backups_dir);
    let effective_log_dir = log_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| data_dir.join("logs"));
    let (logs_bytes, logs_files) = measure_dir_recursive(&effective_log_dir);
    let cache_dir = data_dir.join("cache");
    let (cache_bytes, cache_files) = measure_dir_recursive(&cache_dir);
    let (settings_bytes, settings_files) = measure_settings_and_secrets(data_dir);
    let (wt_bytes, wt_files) = measure_dir_recursive(worktrees_dir);

    let buckets = vec![
        StorageBucketSummary {
            category: StorageDirectoryCategory::Database,
            path: db_path.to_string_lossy().into_owned(),
            bytes: db_bytes,
            file_count: db_files,
            cleanable: false,
        },
        StorageBucketSummary {
            category: StorageDirectoryCategory::Backups,
            path: backups_dir.to_string_lossy().into_owned(),
            bytes: backups_bytes,
            file_count: backups_files,
            cleanable: backups_files > 1,
        },
        StorageBucketSummary {
            category: StorageDirectoryCategory::Logs,
            path: effective_log_dir.to_string_lossy().into_owned(),
            bytes: logs_bytes,
            file_count: logs_files,
            cleanable: logs_bytes > 0,
        },
        StorageBucketSummary {
            category: StorageDirectoryCategory::Cache,
            path: cache_dir.to_string_lossy().into_owned(),
            bytes: cache_bytes,
            file_count: cache_files,
            cleanable: cache_bytes > 0,
        },
        StorageBucketSummary {
            category: StorageDirectoryCategory::SettingsAndSecrets,
            path: data_dir
                .join("settings.json")
                .to_string_lossy()
                .into_owned(),
            bytes: settings_bytes,
            file_count: settings_files,
            cleanable: false,
        },
        StorageBucketSummary {
            category: StorageDirectoryCategory::ManagedWorktrees,
            path: worktrees_dir.to_string_lossy().into_owned(),
            bytes: wt_bytes,
            file_count: wt_files,
            cleanable: false,
        },
    ];

    LocalStorageOverview {
        data_dir: data_dir.to_string_lossy().into_owned(),
        available_disk_bytes: probe.available_bytes(data_dir),
        buckets,
        backups: list_managed_backups(data_dir),
    }
}

/// Runs one whitelisted quick cleanup action (Cache, OldLogs, or OldBackups keeping the newest 1).
pub fn run_quick_cleanup(
    data_dir: &Path,
    log_dir: Option<&Path>,
    active_log_file: Option<&Path>,
    target: QuickCleanupTarget,
) -> io::Result<QuickCleanupResult> {
    match target {
        QuickCleanupTarget::Cache => clear_directory_contents(&data_dir.join("cache")),
        QuickCleanupTarget::OldLogs => {
            let effective_log_dir = log_dir
                .map(Path::to_path_buf)
                .unwrap_or_else(|| data_dir.join("logs"));
            clear_old_logs(&effective_log_dir, active_log_file)
        }
        QuickCleanupTarget::OldBackups => clear_old_backups_keeping_newest(data_dir),
    }
}

/// Executes user-selected pre-uninstall or reset cleanup strictly within Pamu's own directories.
/// Caller MUST have already settled and dropped `AgentRuntime` so SQLite files are unlocked.
/// Never touches Managed Worktrees, user workspaces, or external CLI directories.
pub fn run_pre_uninstall_cleanup(
    data_dir: &Path,
    log_dir: Option<&Path>,
    worktrees_dir: &Path,
    request: &PreUninstallCleanupRequest,
) -> io::Result<PreUninstallCleanupResult> {
    let mut freed_bytes = 0u64;

    if request.delete_database_and_backups {
        freed_bytes = freed_bytes.saturating_add(remove_database_and_backups(data_dir)?);
    }
    if request.delete_cache_and_logs {
        let cache = clear_directory_contents(&data_dir.join("cache"))?;
        freed_bytes = freed_bytes.saturating_add(cache.freed_bytes);
        let effective_log_dir = log_dir
            .map(Path::to_path_buf)
            .unwrap_or_else(|| data_dir.join("logs"));
        let logs = clear_old_logs(&effective_log_dir, None)?;
        freed_bytes = freed_bytes.saturating_add(logs.freed_bytes);
    }
    if request.delete_settings_and_secrets {
        freed_bytes = freed_bytes.saturating_add(remove_settings_and_secrets(data_dir)?);
    }

    let preserved_worktrees_path =
        has_non_empty_dir(worktrees_dir).then(|| worktrees_dir.to_string_lossy().into_owned());

    Ok(PreUninstallCleanupResult {
        cleaned: true,
        freed_bytes,
        exiting: request.exit_after_cleanup,
        preserved_worktrees_path,
    })
}

/// Measures `agent.sqlite3`, its SQLite sidecars, quarantined DB copies, and `attachments/`.
fn measure_database_bucket(data_dir: &Path, db_path: &Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut files = 0u64;
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if (name == "agent.sqlite3"
                || name.starts_with("agent.sqlite3-")
                || name.starts_with("agent.sqlite3.corrupt-")
                || name == "agent.lock")
                && let Ok(meta) = entry.metadata()
                && meta.is_file()
            {
                bytes = bytes.saturating_add(meta.len());
                files = files.saturating_add(1);
            }
        }
    }
    let (att_bytes, att_files) = measure_dir_recursive(&data_dir.join("attachments"));
    if files == 0 && db_path.is_file() {
        bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
        files = 1;
    }
    (
        bytes.saturating_add(att_bytes),
        files.saturating_add(att_files),
    )
}

/// Measures `settings.json`, quarantined settings files, and the `secrets/` directory.
fn measure_settings_and_secrets(data_dir: &Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut files = 0u64;
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if (name == "settings.json" || name.starts_with("settings.json.corrupt-"))
                && let Ok(meta) = entry.metadata()
                && meta.is_file()
            {
                bytes = bytes.saturating_add(meta.len());
                files = files.saturating_add(1);
            }
        }
    }
    let (sec_bytes, sec_files) = measure_dir_recursive(&data_dir.join("secrets"));
    (
        bytes.saturating_add(sec_bytes),
        files.saturating_add(sec_files),
    )
}

/// Recursively sums regular file bytes and file counts under `dir` without following symlinks.
fn measure_dir_recursive(dir: &Path) -> (u64, u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut bytes = 0u64;
    let mut files = 0u64;
    for entry in entries.flatten() {
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let (sub_b, sub_f) = measure_dir_recursive(&entry.path());
            bytes = bytes.saturating_add(sub_b);
            files = files.saturating_add(sub_f);
        } else if meta.is_file() {
            bytes = bytes.saturating_add(meta.len());
            files = files.saturating_add(1);
        }
    }
    (bytes, files)
}

/// Deletes all children of `dir` (skipping symlinks) while keeping `dir` itself intact.
fn clear_directory_contents(dir: &Path) -> io::Result<QuickCleanupResult> {
    if !dir.is_dir() {
        return Ok(QuickCleanupResult {
            freed_bytes: 0,
            removed_items: 0,
        });
    }
    let mut freed_bytes = 0u64;
    let mut removed_items = 0u64;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let (sub_bytes, sub_files) = measure_dir_recursive(&path);
            if fs::remove_dir_all(&path).is_ok() {
                freed_bytes = freed_bytes.saturating_add(sub_bytes);
                removed_items = removed_items.saturating_add(sub_files.max(1));
            }
        } else if meta.is_file() && fs::remove_file(&path).is_ok() {
            freed_bytes = freed_bytes.saturating_add(meta.len());
            removed_items = removed_items.saturating_add(1);
        }
    }
    Ok(QuickCleanupResult {
        freed_bytes,
        removed_items,
    })
}

/// Removes non-active log files under `log_dir` without failing on an open active log handle.
fn clear_old_logs(
    log_dir: &Path,
    active_log_file: Option<&Path>,
) -> io::Result<QuickCleanupResult> {
    if !log_dir.is_dir() {
        return Ok(QuickCleanupResult {
            freed_bytes: 0,
            removed_items: 0,
        });
    }
    let active_canonical = active_log_file.and_then(|p| dunce::canonicalize(p).ok());
    let mut freed_bytes = 0u64;
    let mut removed_items = 0u64;
    for entry in fs::read_dir(log_dir)? {
        let entry = entry?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        // Never unlink the active log directory lease lock file (`pamu-log.lock`).
        if entry.file_name().to_string_lossy() == "pamu-log.lock" {
            continue;
        }
        if let Some(ref active) = active_canonical
            && dunce::canonicalize(&path).ok().as_ref() == Some(active)
        {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            freed_bytes = freed_bytes.saturating_add(meta.len());
            removed_items = removed_items.saturating_add(1);
        }
    }
    Ok(QuickCleanupResult {
        freed_bytes,
        removed_items,
    })
}

/// Deletes older managed snapshots under `<data_dir>/backups/`, always preserving the newest 1.
fn clear_old_backups_keeping_newest(data_dir: &Path) -> io::Result<QuickCleanupResult> {
    let backups = list_managed_backups(data_dir);
    if backups.len() <= 1 {
        return Ok(QuickCleanupResult {
            freed_bytes: 0,
            removed_items: 0,
        });
    }
    let mut freed_bytes = 0u64;
    let mut removed_items = 0u64;
    for entry in backups.into_iter().skip(1) {
        if let Ok(bytes) = pamu_agent_runtime::delete_managed_backup(data_dir, &entry.filename) {
            freed_bytes = freed_bytes.saturating_add(bytes);
            removed_items = removed_items.saturating_add(1);
        }
    }
    Ok(QuickCleanupResult {
        freed_bytes,
        removed_items,
    })
}

/// Removes `agent.sqlite3`, sidecars, corrupt quarantines, `attachments/`, `backups/`, and `run.marker`.
fn remove_database_and_backups(data_dir: &Path) -> io::Result<u64> {
    let mut freed = 0u64;
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name == "agent.sqlite3"
                || name.starts_with("agent.sqlite3-")
                || name.starts_with("agent.sqlite3.corrupt-")
                || name == "agent.lock"
                || name == "run.marker"
            {
                let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if fs::remove_file(&path).is_ok() {
                    freed = freed.saturating_add(len);
                }
            }
        }
    }
    for subdir in [BACKUP_DIR_NAME, "attachments"] {
        let dir = data_dir.join(subdir);
        if dir.is_dir() {
            let (bytes, _) = measure_dir_recursive(&dir);
            if fs::remove_dir_all(&dir).is_ok() {
                freed = freed.saturating_add(bytes);
            }
        }
    }
    Ok(freed)
}

/// Removes `settings.json`, quarantined settings files, and `secrets/` inside `data_dir`.
fn remove_settings_and_secrets(data_dir: &Path) -> io::Result<u64> {
    let mut freed = 0u64;
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name == "settings.json" || name.starts_with("settings.json.corrupt-") {
                let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if fs::remove_file(&path).is_ok() {
                    freed = freed.saturating_add(len);
                }
            }
        }
    }
    let secrets_dir = data_dir.join("secrets");
    if secrets_dir.is_dir() {
        let (bytes, _) = measure_dir_recursive(&secrets_dir);
        if fs::remove_dir_all(&secrets_dir).is_ok() {
            freed = freed.saturating_add(bytes);
        }
    }
    Ok(freed)
}

/// Returns whether `dir` exists and contains at least one entry.
fn has_non_empty_dir(dir: &Path) -> bool {
    fs::read_dir(dir)
        .ok()
        .and_then(|mut iter| iter.next())
        .is_some()
}
