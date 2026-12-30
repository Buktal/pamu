//! Atomic SQLite binary snapshot backup engine,
//! dual-bound backup retention (max 5 snapshots / 2 GiB), orphan temp cleanup,
//! and structured storage failure / disk-full status contracts.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use rusqlite::{Connection, backup::Backup};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{error::StorageError, support::now_epoch_millis};

/// Subdirectory inside Pamu's user data directory storing managed database snapshots.
pub const BACKUP_DIR_NAME: &str = "backups";

/// Hidden temporary file prefix used while building and verifying a snapshot before atomic publish.
pub const BACKUP_TEMP_PREFIX: &str = ".pamu-backup-";

/// Maximum number of managed database snapshots retained under `<data_dir>/backups/`.
pub const MAX_BACKUP_COUNT: usize = 5;

/// Maximum aggregate size (2 GiB) of managed database snapshots retained under `<data_dir>/backups/`.
pub const MAX_BACKUP_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Minimum age (24 hours) before crashed `.pamu-backup-*.tmp` files are swept on startup.
pub const ORPHAN_TEMP_MAX_AGE: Duration = Duration::from_secs(24 * 3600);

/// SQLite sidecar file suffixes owned alongside any database file.
pub(crate) const SQLITE_SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];

/// Pages copied per online SQLite backup step to keep locks bounded without busy spinning.
const BACKUP_STEP_PAGES: i32 = 256;

/// Sleep interval between SQLite backup steps when pages remain.
const BACKUP_STEP_PAUSE: Duration = Duration::from_millis(5);

/// Canonical failure categories surfaced when opening `agent.sqlite3`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum StorageFailureKind {
    HigherSchemaVersion,
    CorruptDatabase,
    DiskFull,
    DatabaseError,
    DatabaseLocked,
}

/// Structured startup storage failure payload displayed by the native desktop host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StorageOpenFailure {
    pub kind: StorageFailureKind,
    pub summary: String,
    pub found_version: Option<i64>,
    pub supported_version: i64,
}

/// Resolves the managed `<data_dir>/backups` directory path.
pub fn backups_dir_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUP_DIR_NAME)
}

/// Writes a verified atomic binary snapshot of `source_conn` to `target_path` via `rusqlite::backup::Backup`.
pub fn create_database_snapshot_from_conn(
    source_conn: &Connection,
    target_path: &Path,
) -> Result<u64, StorageError> {
    let parent = target_path.parent().ok_or_else(|| {
        StorageError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "snapshot path has no parent directory",
        ))
    })?;
    fs::create_dir_all(parent)?;

    let temp_name = format!("{BACKUP_TEMP_PREFIX}{}.tmp", Uuid::new_v4().simple());
    let temp_path = parent.join(temp_name);
    let result = write_and_verify_temp_snapshot(source_conn, &temp_path);
    if let Err(err) = result {
        remove_file_and_sidecars(&temp_path);
        return Err(err);
    }

    if let Err(err) = atomic_publish_file(&temp_path, target_path) {
        remove_file_and_sidecars(&temp_path);
        return Err(StorageError::Io(err));
    }
    remove_sidecars_only(&temp_path);
    let size = fs::metadata(target_path).map(|m| m.len()).unwrap_or(0);
    Ok(size)
}

/// Publishes one pre-restore safety snapshot only when its retention policy succeeds.
pub(super) fn create_pre_restore_snapshot(
    source_conn: &Connection,
    data_dir: &Path,
    protected_paths: &[&Path],
) -> Result<PathBuf, StorageError> {
    let backups_dir = backups_dir_for_data_dir(data_dir);
    fs::create_dir_all(&backups_dir)?;
    let target_path = backups_dir.join(build_backup_filename(now_epoch_millis()));
    create_database_snapshot_from_conn(source_conn, &target_path)?;
    let mut protected = Vec::with_capacity(protected_paths.len() + 1);
    protected.push(target_path.as_path());
    protected.extend_from_slice(protected_paths);
    if let Err(error) = prune_backups(
        &backups_dir,
        &protected,
        MAX_BACKUP_COUNT,
        MAX_BACKUP_TOTAL_BYTES,
    ) {
        // Best-effort withdraw the newly published snapshot without masking the retention error.
        let _ = fs::remove_file(&target_path);
        remove_sidecars_only(&target_path);
        return Err(error);
    }
    Ok(target_path)
}

/// Enforces snapshot count and byte limits without deleting protected files or attempting infeasible eviction.
pub fn prune_backups(
    backups_dir: &Path,
    protected_paths: &[&Path],
    max_count: usize,
    max_total_bytes: u64,
) -> Result<usize, StorageError> {
    let iter = match fs::read_dir(backups_dir) {
        Ok(iter) => iter,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(StorageError::Io(error)),
    };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = Vec::new();
    for entry in iter {
        let path = entry?.path();
        if !is_published_backup_file(&path) {
            continue;
        }
        let metadata = fs::metadata(&path)?;
        if metadata.is_file() {
            files.push((path, metadata.modified()?, metadata.len()));
        }
    }
    if files.is_empty() {
        return Ok(0);
    }

    // Oldest first; tie-break deterministically by filename.
    files.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let protected: Vec<_> = files
        .iter()
        .enumerate()
        .map(|(index, (path, _, _))| {
            index == files.len() - 1
                || protected_paths
                    .iter()
                    .any(|protected| same_path(path, protected))
        })
        .collect();
    let (protected_count, protected_bytes) = files
        .iter()
        .zip(&protected)
        .filter(|(_, protected)| **protected)
        .fold((0usize, 0u64), |(count, bytes), ((_, _, size), _)| {
            (count + 1, bytes + size)
        });
    if protected_count > max_count || protected_bytes > max_total_bytes {
        return Err(StorageError::SnapshotRetentionExceeded);
    }
    let mut kept_count = files.len();
    let mut kept_bytes: u64 = files.iter().map(|(_, _, len)| *len).sum();
    let mut removed = 0usize;

    for ((path, _, len), protected) in files.iter().zip(protected) {
        let over_count = kept_count > max_count;
        let over_bytes = kept_bytes > max_total_bytes;
        if !over_count && !over_bytes {
            break;
        }
        if protected {
            continue;
        }
        fs::remove_file(path)?;
        remove_sidecars_only(path);
        kept_count -= 1;
        kept_bytes -= *len;
        removed += 1;
    }
    Ok(removed)
}

/// Removes crashed `.pamu-backup-*.tmp` files (and sidecars) older than `max_age` from `backups_dir`.
pub fn sweep_orphan_backup_temps(backups_dir: &Path, now: SystemTime, max_age: Duration) -> usize {
    let Ok(entries) = fs::read_dir(backups_dir) else {
        return 0;
    };
    let mut swept = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_backup_temp_name(name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        if age >= max_age && fs::remove_file(&path).is_ok() {
            swept += 1;
        }
    }
    swept
}

/// Runs online SQLite backup into `temp_path` and validates `PRAGMA integrity_check == "ok"`.
fn write_and_verify_temp_snapshot(
    source_conn: &Connection,
    temp_path: &Path,
) -> Result<(), StorageError> {
    let mut dest_conn = Connection::open(temp_path)?;
    {
        let backup = Backup::new(source_conn, &mut dest_conn)?;
        backup.run_to_completion(BACKUP_STEP_PAGES, BACKUP_STEP_PAUSE, None)?;
    }
    verify_connection_integrity(&dest_conn)?;
    dest_conn
        .close()
        .map_err(|(_, err)| StorageError::Database(err))?;
    crate::storage::store::restrict_database_file_permissions(temp_path);
    Ok(())
}

/// Verifies `PRAGMA integrity_check` returns a single `"ok"` row on `conn`.
pub(crate) fn verify_connection_integrity(conn: &Connection) -> Result<(), StorageError> {
    let mut stmt = conn.prepare("PRAGMA integrity_check;")?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(StorageError::CorruptDatabase)
    }
}

/// Constructs a timestamped, collision-resistant filename for a pre-restore snapshot.
fn build_backup_filename(created_at_ms: i64) -> String {
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    format!("pre-restore-{created_at_ms}-{suffix}.sqlite3")
}

/// Atomically moves `temp_path` to `target_path` using Pamu's shared Windows-safe retried rename.
pub(crate) fn atomic_publish_file(temp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    pamu_platform::fs_atomic::rename_with_retry(temp_path, target_path)
}

/// Builds the sidecar path by appending `suffix` (e.g. `"-wal"`) directly to `base`.
pub(crate) fn sidecar_path(base: &Path, suffix: &str) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Best-effort removes `path` and its SQLite sidecar files (`-wal`, `-shm`, `-journal`).
pub(crate) fn remove_file_and_sidecars(path: &Path) {
    let _ = fs::remove_file(path);
    remove_sidecars_only(path);
}

/// Best-effort removes SQLite sidecar files belonging to `path`.
pub(crate) fn remove_sidecars_only(path: &Path) {
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let _ = fs::remove_file(sidecar_path(path, suffix));
    }
}

/// Returns whether `path` is a published managed `.sqlite3` snapshot (not a hidden temp file).
fn is_published_backup_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    !name.starts_with('.') && name.ends_with(".sqlite3")
}

/// Returns whether `name` is a `.pamu-backup-*.tmp` file or one of its SQLite sidecars.
fn is_backup_temp_name(name: &str) -> bool {
    name.starts_with(BACKUP_TEMP_PREFIX)
        && (name.ends_with(".tmp")
            || SQLITE_SIDECAR_SUFFIXES
                .iter()
                .any(|suffix| name.ends_with(&format!(".tmp{suffix}"))))
}

/// Sums byte sizes of published managed backup files in `backups_dir` matching `protected_paths`.
pub(super) fn protected_backup_bytes(backups_dir: &Path, protected_paths: &[&Path]) -> u64 {
    let Ok(entries) = fs::read_dir(backups_dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_published_backup_file(&path) {
            continue;
        }
        if !protected_paths
            .iter()
            .any(|protected| same_path(&path, protected))
        {
            continue;
        }
        if let Ok(meta) = fs::metadata(&path)
            && meta.is_file()
        {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

/// Compares two paths canonically when possible, falling back to lexical equality.
fn same_path(left: &Path, right: &Path) -> bool {
    match (dunce::canonicalize(left), dunce::canonicalize(right)) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}
