//! Atomic SQLite binary snapshot backup engine, same-volume free-space prechecks,
//! dual-bound backup retention (max 5 snapshots / 1 GiB), orphan temp cleanup,
//! and structured storage failure / disk-full status contracts.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, backup::Backup};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{error::StorageError, model::CONTRACTS_FILE, support::now_epoch_millis};

/// Subdirectory inside Pamu's user data directory storing managed database snapshots.
pub const BACKUP_DIR_NAME: &str = "backups";

/// Hidden temporary file prefix used while building and verifying a snapshot before atomic publish.
pub const BACKUP_TEMP_PREFIX: &str = ".pamu-backup-";

/// Maximum number of managed database snapshots retained under `<data_dir>/backups/`.
pub const MAX_BACKUP_COUNT: usize = 5;

/// Maximum aggregate size (1 GiB) of managed database snapshots retained under `<data_dir>/backups/`.
pub const MAX_BACKUP_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;

/// Additional free-space safety margin (32 MiB) required on `<data_dir>` before migration or restore.
pub const MIGRATION_FREE_SPACE_MARGIN_BYTES: u64 = 32 * 1024 * 1024;

/// Minimum age (24 hours) before crashed `.pamu-backup-*.tmp` files are swept on startup.
pub const ORPHAN_TEMP_MAX_AGE: Duration = Duration::from_secs(24 * 3600);

/// SQLite sidecar file suffixes owned alongside any database file.
pub(crate) const SQLITE_SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];

/// Pages copied per online SQLite backup step to keep locks bounded without busy spinning.
const BACKUP_STEP_PAGES: i32 = 256;

/// Sleep interval between SQLite backup steps when pages remain.
const BACKUP_STEP_PAUSE: Duration = Duration::from_millis(5);

/// Records why a managed `agent.sqlite3` snapshot was created.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum DatabaseBackupReason {
    PreMigration,
    PreRestore,
    Manual,
}

impl DatabaseBackupReason {
    /// Returns the deterministic filename prefix corresponding to this snapshot trigger.
    pub const fn file_prefix(self) -> &'static str {
        match self {
            Self::PreMigration => "pre-migration",
            Self::PreRestore => "pre-restore",
            Self::Manual => "manual",
        }
    }

    /// Infers the snapshot trigger reason from a managed backup filename.
    pub fn from_filename(filename: &str) -> Self {
        if filename.starts_with("pre-migration") {
            Self::PreMigration
        } else if filename.starts_with("pre-restore") {
            Self::PreRestore
        } else {
            Self::Manual
        }
    }
}

/// Metadata describing one managed database snapshot inside `<data_dir>/backups/`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DatabaseBackupEntry {
    pub filename: String,
    #[ts(type = "number")]
    pub size_bytes: u64,
    #[ts(type = "number")]
    pub created_at_ms: i64,
    pub reason: DatabaseBackupReason,
    #[ts(type = "number | null")]
    pub schema_version: Option<i64>,
}

/// Five canonical failure categories surfaced when opening or migrating `agent.sqlite3`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum StorageFailureKind {
    HigherSchemaVersion,
    CorruptDatabase,
    DiskFull,
    MigrationFailed,
    DatabaseLocked,
}

/// Structured startup storage failure payload powering read-only Startup Recovery Mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct StorageOpenFailure {
    pub kind: StorageFailureKind,
    pub summary: String,
    #[ts(type = "number | null")]
    pub required_bytes: Option<u64>,
    #[ts(type = "number | null")]
    pub available_bytes: Option<u64>,
    pub pre_migration_backup: Option<String>,
    #[ts(type = "number | null")]
    pub found_version: Option<i64>,
    #[ts(type = "number")]
    pub supported_version: i64,
}

/// Live runtime physical disk-full degradation state broadcast to the desktop UI.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RuntimeDiskFullStatus {
    pub disk_full: bool,
    pub message: Option<String>,
    #[ts(type = "number | null")]
    pub required_bytes: Option<u64>,
    #[ts(type = "number | null")]
    pub available_bytes: Option<u64>,
    #[ts(type = "number | null")]
    pub detected_at_ms: Option<i64>,
}

/// Dependency-inverted probe querying available free disk bytes for the volume containing `path`.
pub trait DiskSpaceProbe: Send + Sync {
    /// Returns available bytes for the current user on the volume containing `path`, or `None` if unavailable.
    fn available_bytes(&self, path: &Path) -> Option<u64>;
}

/// Default OS-backed `DiskSpaceProbe` querying Windows `GetDiskFreeSpaceExW` or Unix `statvfs`.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemDiskSpaceProbe;

impl DiskSpaceProbe for SystemDiskSpaceProbe {
    /// Queries OS-reported free space available to the current user on the volume hosting `path`.
    fn available_bytes(&self, path: &Path) -> Option<u64> {
        os_available_disk_bytes(path)
    }
}

/// Resolves the managed `<data_dir>/backups` directory path.
pub fn backups_dir_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUP_DIR_NAME)
}

/// Computes the total on-disk bytes of a database file and its active `-wal` sidecar.
pub fn database_footprint_bytes(db_path: &Path) -> u64 {
    let main_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    let wal_path = sidecar_path(db_path, "-wal");
    let wal_bytes = fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
    main_bytes.saturating_add(wal_bytes)
}

/// Computes the required free space (`2 × DB + 32 MiB`) before running pre-migration backup and migration.
pub fn required_migration_free_bytes(db_path: &Path) -> u64 {
    database_footprint_bytes(db_path)
        .saturating_mul(2)
        .saturating_add(MIGRATION_FREE_SPACE_MARGIN_BYTES)
}

/// Checks same-volume free space on `dir` against `required_bytes` using `probe`.
pub fn check_free_space(
    dir: &Path,
    required_bytes: u64,
    probe: &dyn DiskSpaceProbe,
) -> Result<Option<u64>, (u64, u64)> {
    let Some(available) = probe.available_bytes(dir) else {
        return Ok(None);
    };
    if available < required_bytes {
        Err((required_bytes, available))
    } else {
        Ok(Some(available))
    }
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

/// Creates a managed snapshot inside `<data_dir>/backups/`, enforces dual retention bounds, and returns its metadata.
pub fn create_managed_backup_from_conn(
    source_conn: &Connection,
    data_dir: &Path,
    reason: DatabaseBackupReason,
    from_version: Option<i64>,
    to_version: Option<i64>,
    protected_paths: &[&Path],
) -> Result<DatabaseBackupEntry, StorageError> {
    let backups_dir = backups_dir_for_data_dir(data_dir);
    fs::create_dir_all(&backups_dir)?;

    let created_at_ms = now_epoch_millis();
    let filename = build_backup_filename(reason, from_version, to_version, created_at_ms);
    let target_path = backups_dir.join(&filename);
    let size_bytes = create_database_snapshot_from_conn(source_conn, &target_path)?;

    let mut protected = Vec::with_capacity(protected_paths.len() + 1);
    protected.push(target_path.as_path());
    protected.extend_from_slice(protected_paths);
    let _ = prune_backups(
        &backups_dir,
        &protected,
        MAX_BACKUP_COUNT,
        MAX_BACKUP_TOTAL_BYTES,
    );

    let schema_version = from_version.or_else(|| {
        source_conn
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .ok()
    });
    Ok(DatabaseBackupEntry {
        filename,
        size_bytes,
        created_at_ms,
        reason,
        schema_version,
    })
}

/// Lists all valid published `.sqlite3` snapshots under `<data_dir>/backups/`, newest first.
pub fn list_managed_backups(data_dir: &Path) -> Vec<DatabaseBackupEntry> {
    let backups_dir = backups_dir_for_data_dir(data_dir);
    let Ok(entries) = fs::read_dir(&backups_dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_published_backup_file(&path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(filename) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        let created_at_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let schema_version = parse_schema_version_from_filename(&filename)
            .or_else(|| read_readonly_user_version(&path));
        items.push(DatabaseBackupEntry {
            reason: DatabaseBackupReason::from_filename(&filename),
            filename,
            size_bytes: meta.len(),
            created_at_ms,
            schema_version,
        });
    }
    items.sort_by(|a, b| {
        b.created_at_ms
            .cmp(&a.created_at_ms)
            .then_with(|| b.filename.cmp(&a.filename))
    });
    items
}

/// Deletes one managed backup file by bare filename inside `<data_dir>/backups/`, rejecting path traversal.
pub fn delete_managed_backup(data_dir: &Path, filename: &str) -> Result<u64, StorageError> {
    let path = resolve_managed_backup_path(data_dir, filename)?;
    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    fs::remove_file(&path)?;
    remove_sidecars_only(&path);
    Ok(size)
}

/// Resolves and validates a bare managed backup filename inside `<data_dir>/backups/`.
pub fn resolve_managed_backup_path(
    data_dir: &Path,
    filename: &str,
) -> Result<PathBuf, StorageError> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
        || !filename.ends_with(".sqlite3")
        || filename.starts_with('.')
    {
        return Err(StorageError::InvalidBackup("快照文件名无效".to_string()));
    }
    let path = backups_dir_for_data_dir(data_dir).join(filename);
    if !path.is_file() {
        return Err(StorageError::InvalidBackup(
            "指定的数据库快照不存在".to_string(),
        ));
    }
    Ok(path)
}

/// Evicts oldest snapshots when count exceeds `max_count` or total size exceeds `max_total_bytes`,
/// strictly protecting the newest snapshot and every path in `protected_paths`.
pub fn prune_backups(
    backups_dir: &Path,
    protected_paths: &[&Path],
    max_count: usize,
    max_total_bytes: u64,
) -> Result<usize, StorageError> {
    let Ok(iter) = fs::read_dir(backups_dir) else {
        return Ok(0);
    };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = iter
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| is_published_backup_file(path))
        .filter_map(|path| {
            let meta = fs::metadata(&path).ok()?;
            if !meta.is_file() {
                return None;
            }
            let modified = meta.modified().unwrap_or(UNIX_EPOCH);
            Some((path, modified, meta.len()))
        })
        .collect();
    if files.is_empty() {
        return Ok(0);
    }

    // Oldest first; tie-break deterministically by filename.
    files.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let newest = files.last().map(|(path, _, _)| path.clone());
    let mut kept_count = files.len();
    let mut kept_bytes: u64 = files.iter().map(|(_, _, len)| *len).sum();
    let mut removed = 0usize;

    for (path, _, len) in &files {
        let over_count = kept_count > max_count;
        let over_bytes = kept_bytes > max_total_bytes;
        if !over_count && !over_bytes {
            break;
        }
        if newest.as_ref() == Some(path)
            || protected_paths
                .iter()
                .any(|protected| same_path(path, protected))
        {
            continue;
        }
        if fs::remove_file(path).is_ok() {
            remove_sidecars_only(path);
            kept_count = kept_count.saturating_sub(1);
            kept_bytes = kept_bytes.saturating_sub(*len);
            removed += 1;
        }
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

/// Constructs a timestamped, collision-resistant filename for a managed backup.
fn build_backup_filename(
    reason: DatabaseBackupReason,
    from_version: Option<i64>,
    to_version: Option<i64>,
    created_at_ms: i64,
) -> String {
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    match (reason, from_version, to_version) {
        (DatabaseBackupReason::PreMigration, Some(from), Some(to)) => {
            format!("pre-migration-v{from}-to-v{to}-{created_at_ms}-{suffix}.sqlite3")
        }
        _ => format!("{}-{created_at_ms}-{suffix}.sqlite3", reason.file_prefix()),
    }
}

/// Parses `v<N>` from `pre-migration-v<N>-to-v<M>-...` filenames when present.
fn parse_schema_version_from_filename(filename: &str) -> Option<i64> {
    let rest = filename.strip_prefix("pre-migration-v")?;
    let (ver, _) = rest.split_once("-to-v")?;
    ver.parse::<i64>().ok()
}

/// Opens a snapshot read-only to inspect its `PRAGMA user_version` without modifying files.
fn read_readonly_user_version(path: &Path) -> Option<i64> {
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .ok()
}

/// Atomically moves `temp_path` to `target_path` using Pamu's shared Windows-safe retried rename.
pub(crate) fn atomic_publish_file(temp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    crate::fs_atomic::rename_with_retry(temp_path, target_path)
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

/// Compares two paths canonically when possible, falling back to lexical equality.
fn same_path(left: &Path, right: &Path) -> bool {
    match (dunce::canonicalize(left), dunce::canonicalize(right)) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}

/// Queries OS available disk space for the volume hosting `path` (walking up to the nearest existing ancestor).
fn os_available_disk_bytes(path: &Path) -> Option<u64> {
    let mut target = path;
    while !target.exists() {
        target = target.parent()?;
    }
    os_available_disk_bytes_existing(target)
}

/// Queries Windows `GetDiskFreeSpaceExW` for caller-available bytes on the volume hosting `path`.
#[cfg(windows)]
fn os_available_disk_bytes_existing(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            lp_directory_name: *const u16,
            lp_free_bytes_available_to_caller: *mut u64,
            lp_total_number_of_bytes: *mut u64,
            lp_total_number_of_free_bytes: *mut u64,
        ) -> i32;
    }
    let dir = if path.is_dir() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free_available: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_available,
            &mut total,
            &mut total_free,
        )
    };
    (ok != 0).then_some(free_available)
}

/// Queries POSIX `statvfs` for unprivileged available bytes on the filesystem hosting `path`.
#[cfg(unix)]
fn os_available_disk_bytes_existing(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(not(any(windows, unix)))]
fn os_available_disk_bytes_existing(_path: &Path) -> Option<u64> {
    None
}
