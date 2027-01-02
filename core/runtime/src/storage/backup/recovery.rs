//! Snapshot restore validation, corrupt database quarantine (`agent.sqlite3.corrupt-<ts>`),
//! and prepared cold replacement preserving settings, encrypted credentials, and original evidence.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use pamu_platform::fs_atomic::rename_with_retry;
use rusqlite::{Connection, OpenFlags};
use uuid::Uuid;

use crate::{
    error::StorageError,
    storage::schema::{CURRENT_SCHEMA_VERSION, read_schema_version, verify_required_tables},
    support::now_epoch_millis,
};

use super::snapshot::{
    BACKUP_TEMP_PREFIX, MAX_BACKUP_TOTAL_BYTES, SQLITE_SIDECAR_SUFFIXES, atomic_publish_file,
    backups_dir_for_data_dir, create_database_snapshot_from_conn, create_pre_restore_snapshot,
    protected_backup_bytes, remove_file_and_sidecars, sidecar_path, verify_connection_integrity,
};

/// Maximum snapshot file size accepted for restore (2 GiB).
pub const MAX_RESTORE_SNAPSHOT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Standard 16-byte SQLite 3 database header magic string.
const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Hardening PRAGMAs applied to every read-only inspection or untrusted snapshot connection.
const READONLY_HARDENING_PRAGMAS: &str = "PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;";

/// Structured reason a candidate SQLite database restore snapshot failed validation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum BackupValidationErrorKind {
    #[error("snapshot file does not exist or cannot be read")]
    FileUnreadable,
    #[error("snapshot path is not a regular file")]
    PathNotRegularFile,
    #[error("snapshot file is empty or truncated")]
    FileEmptyOrTruncated,
    #[error("snapshot file exceeds the 2 GiB restore limit")]
    FileTooLarge,
    #[error("snapshot file does not carry a valid SQLite 3 magic header")]
    InvalidMagic,
    #[error("snapshot database could not be opened as SQLite")]
    SqliteOpenFailed,
    #[error("snapshot schema version could not be read")]
    SchemaVersionUnreadable,
    #[error("snapshot schema version does not match the current database baseline")]
    IncompatibleSchemaVersion,
    #[error("snapshot SQLite integrity check failed")]
    IntegrityCheckFailed,
    #[error("snapshot database is missing required baseline tables")]
    MissingBaselineTables,
}

/// Validated metadata extracted from a candidate `.sqlite3` restore file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedSnapshotInfo {
    pub size_bytes: u64,
    pub schema_version: i64,
}

/// Outcome returned after replacing `agent.sqlite3` cold from a validated snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplaceDatabaseOutcome {
    pub restored_schema_version: i64,
    pub pre_restore_backup: Option<PathBuf>,
    pub quarantined_original: Option<PathBuf>,
}

/// Owns a frozen validated snapshot until cold replacement or cancellation.
pub struct PreparedDatabaseRestore {
    database_path: PathBuf,
    snapshot_path: PathBuf,
    source_path: PathBuf,
    schema_version: i64,
}

impl PreparedDatabaseRestore {
    /// Publishes the owned snapshot after every live database handle has been released.
    pub fn commit(self) -> Result<ReplaceDatabaseOutcome, StorageError> {
        let data_dir = self
            .database_path
            .parent()
            .expect("the database path has a parent");
        let pre_restore_backup =
            try_create_pre_restore_backup(&self.database_path, data_dir, &self.source_path)?;
        let quarantined_original = quarantine_database_files(&self.database_path)?;
        if let Err(error) = atomic_publish_file(&self.snapshot_path, &self.database_path) {
            if let Some(ref original) = quarantined_original {
                restore_quarantined_files(original, &self.database_path);
            }
            return Err(StorageError::Io(error));
        }
        Ok(ReplaceDatabaseOutcome {
            restored_schema_version: self.schema_version,
            pre_restore_backup,
            quarantined_original,
        })
    }
}

impl Drop for PreparedDatabaseRestore {
    /// Removes the owned staging database and sidecars on cancellation or completion.
    fn drop(&mut self) {
        remove_file_and_sidecars(&self.snapshot_path);
    }
}

/// Freezes one validated read transaction into owned storage before host shutdown starts.
pub fn prepare_database_restore(
    database_path: &Path,
    snapshot_path: &Path,
) -> Result<PreparedDatabaseRestore, StorageError> {
    let (source, info) = open_validated_snapshot(snapshot_path)?;
    let data_dir = database_path.parent().ok_or_else(|| {
        StorageError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "database path has no parent directory",
        ))
    })?;
    fs::create_dir_all(data_dir)?;
    // Pre-check schema-version compatibility and safety-backup retention feasibility before host
    // shutdown starts so incompatible or oversized live DBs reject cleanly without tearing down runtime.
    precheck_pre_restore_backup_retention(database_path, data_dir, snapshot_path)?;
    let staging_path = data_dir.join(format!(
        "{BACKUP_TEMP_PREFIX}restore-{}.tmp",
        Uuid::new_v4().simple()
    ));
    if let Err(error) = create_database_snapshot_from_conn(&source, &staging_path) {
        remove_file_and_sidecars(&staging_path);
        return Err(error);
    }
    Ok(PreparedDatabaseRestore {
        database_path: database_path.to_path_buf(),
        snapshot_path: staging_path,
        source_path: snapshot_path.to_path_buf(),
        schema_version: info.schema_version,
    })
}

/// Validates that `path` is a non-empty, <= 2 GiB, intact Pamu SQLite database with the current schema version.
pub fn validate_restore_snapshot(path: &Path) -> Result<ValidatedSnapshotInfo, StorageError> {
    let (_, info) = open_validated_snapshot(path)?;
    Ok(info)
}

/// Validates a stable source read transaction, including main-file and logical WAL size bounds.
fn open_validated_snapshot(
    path: &Path,
) -> Result<(Connection, ValidatedSnapshotInfo), StorageError> {
    let meta = fs::metadata(path)
        .map_err(|_| StorageError::InvalidBackup(BackupValidationErrorKind::FileUnreadable))?;
    if !meta.is_file() {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::PathNotRegularFile,
        ));
    }
    let size_bytes = meta.len();
    if size_bytes < SQLITE_HEADER_MAGIC.len() as u64 {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::FileEmptyOrTruncated,
        ));
    }
    if size_bytes > MAX_RESTORE_SNAPSHOT_BYTES {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::FileTooLarge,
        ));
    }

    verify_sqlite_magic_header(path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|_| StorageError::InvalidBackup(BackupValidationErrorKind::SqliteOpenFailed))?;
    // Disable trusted schema before reading schema or running integrity checks on untrusted input files.
    conn.execute_batch(READONLY_HARDENING_PRAGMAS)?;

    conn.execute_batch("BEGIN DEFERRED;")?;
    let schema_version = read_schema_version(&conn).map_err(|_| {
        StorageError::InvalidBackup(BackupValidationErrorKind::SchemaVersionUnreadable)
    })?;
    if schema_version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedDatabaseVersion);
    }
    if schema_version != CURRENT_SCHEMA_VERSION {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::IncompatibleSchemaVersion,
        ));
    }

    let page_size: i64 = conn.pragma_query_value(None, "page_size", |row| row.get(0))?;
    let page_count: i64 = conn.pragma_query_value(None, "page_count", |row| row.get(0))?;
    if page_count.saturating_mul(page_size) > MAX_RESTORE_SNAPSHOT_BYTES as i64 {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::FileTooLarge,
        ));
    }

    verify_connection_integrity(&conn).map_err(|_| {
        StorageError::InvalidBackup(BackupValidationErrorKind::IntegrityCheckFailed)
    })?;
    verify_required_tables(&conn)?;
    verify_foreign_keys_intact(&conn)?;

    Ok((
        conn,
        ValidatedSnapshotInfo {
            size_bytes,
            schema_version,
        },
    ))
}

/// Moves `db_path` together with `-wal` and `-shm` sidecars to `agent.sqlite3.corrupt-<ts>-<suffix>`.
/// Preserves original bytes and never touches settings or encrypted credentials.
pub fn quarantine_database_files(db_path: &Path) -> Result<Option<PathBuf>, StorageError> {
    let ts = now_epoch_millis();
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    let file_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("agent.sqlite3");
    let quarantined_base = db_path.with_file_name(format!("{file_name}.corrupt-{ts}-{suffix}"));
    let mut entries = Vec::with_capacity(SQLITE_SIDECAR_SUFFIXES.len() + 1);
    if db_path.try_exists()? {
        entries.push((db_path.to_path_buf(), quarantined_base.clone()));
    }
    for sidecar in SQLITE_SIDECAR_SUFFIXES {
        let src = sidecar_path(db_path, sidecar);
        if src.try_exists()? {
            entries.push((src, sidecar_path(&quarantined_base, sidecar)));
        }
    }
    if entries.is_empty() {
        return Ok(None);
    }
    for (index, (src, dst)) in entries.iter().enumerate() {
        if let Err(error) = rename_with_retry(src, dst) {
            // Compensate in reverse order; failed compensation retains evidence at its quarantine path.
            for (original, quarantined) in entries[..index].iter().rev() {
                let _ = rename_with_retry(quarantined, original);
            }
            return Err(StorageError::Io(error));
        }
    }
    Ok(Some(quarantined_base))
}

/// Rejects any candidate snapshot containing dangling foreign-key references.
fn verify_foreign_keys_intact(conn: &Connection) -> Result<(), StorageError> {
    let has_violation: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check LIMIT 1)",
            [],
            |row| row.get(0),
        )
        .map_err(|_| {
            StorageError::InvalidBackup(BackupValidationErrorKind::IntegrityCheckFailed)
        })?;
    if has_violation {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::IntegrityCheckFailed,
        ));
    }
    Ok(())
}

/// Checks the first 16 bytes of `path` against the SQLite 3 database magic header.
pub(crate) fn verify_sqlite_magic_header(path: &Path) -> Result<(), StorageError> {
    let mut file = fs::File::open(path)?;
    let mut header = [0u8; 16];
    file.read_exact(&mut header)
        .map_err(|_| StorageError::InvalidBackup(BackupValidationErrorKind::InvalidMagic))?;
    if &header != SQLITE_HEADER_MAGIC {
        return Err(StorageError::InvalidBackup(
            BackupValidationErrorKind::InvalidMagic,
        ));
    }
    Ok(())
}

/// Creates a required safety snapshot for a readable current database without hiding I/O failures.
fn try_create_pre_restore_backup(
    db_path: &Path,
    data_dir: &Path,
    snapshot_path: &Path,
) -> Result<Option<PathBuf>, StorageError> {
    match fs::metadata(db_path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StorageError::Io(error)),
        Ok(metadata) if !metadata.is_file() => {
            return Err(StorageError::InvalidBackup(
                BackupValidationErrorKind::PathNotRegularFile,
            ));
        }
        Ok(_) => {}
    }
    match verify_sqlite_magic_header(db_path) {
        Err(StorageError::InvalidBackup(_)) => return Ok(None),
        Err(error) => return Err(error),
        Ok(()) => {}
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(db_path, flags) {
        Ok(conn) => conn,
        Err(error) if StorageError::is_corrupt_sqlite(&error) => return Ok(None),
        Err(error) => return Err(StorageError::Database(error)),
    };
    if let Err(error) = conn.execute_batch(READONLY_HARDENING_PRAGMAS) {
        return if StorageError::is_corrupt_sqlite(&error) {
            Ok(None)
        } else {
            Err(StorageError::Database(error))
        };
    }
    let version = match read_schema_version(&conn) {
        Ok(version) => version,
        Err(error) if StorageError::is_corrupt_sqlite(&error) => return Ok(None),
        Err(error) => return Err(StorageError::Database(error)),
    };
    if version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedDatabaseVersion);
    }
    if version <= 0 {
        return Ok(None);
    }
    match verify_connection_integrity(&conn) {
        Err(StorageError::CorruptDatabase) => return Ok(None),
        Err(error) => return Err(error),
        Ok(()) => {}
    }
    create_pre_restore_snapshot(&conn, data_dir, &[snapshot_path]).map(Some)
}

/// Checks before host shutdown whether the live database has an unsupported higher schema version
/// or would exceed the 2 GiB safety-backup retention budget. Uses SQLite logical page bytes when
/// readable (already covering committed WAL pages without double-counting WAL physical size),
/// falling back to `main_file + -wal` physical bytes only if page metadata cannot be read.
fn precheck_pre_restore_backup_retention(
    db_path: &Path,
    data_dir: &Path,
    snapshot_path: &Path,
) -> Result<(), StorageError> {
    let Ok(meta) = fs::metadata(db_path) else {
        return Ok(());
    };
    if !meta.is_file() {
        return Ok(());
    }
    if verify_sqlite_magic_header(db_path).is_err() {
        return Ok(());
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(db_path, flags) else {
        return Ok(());
    };
    if conn.execute_batch(READONLY_HARDENING_PRAGMAS).is_err() {
        return Ok(());
    }
    let Ok(version) = read_schema_version(&conn) else {
        return Ok(());
    };
    if version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedDatabaseVersion);
    }
    if version <= 0 {
        return Ok(());
    }
    let page_size: i64 = conn
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .unwrap_or(0);
    let page_count: i64 = conn
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap_or(0);
    let logical_bytes = if page_size > 0 && page_count > 0 {
        (page_size as u64).saturating_mul(page_count as u64)
    } else {
        0
    };
    let estimated_backup_bytes = if logical_bytes > 0 {
        logical_bytes
    } else {
        let wal_bytes = fs::metadata(sidecar_path(db_path, "-wal"))
            .ok()
            .filter(|m| m.is_file())
            .map_or(0, |m| m.len());
        meta.len().saturating_add(wal_bytes)
    };
    let protected_bytes =
        protected_backup_bytes(&backups_dir_for_data_dir(data_dir), &[snapshot_path]);
    if estimated_backup_bytes.saturating_add(protected_bytes) > MAX_BACKUP_TOTAL_BYTES {
        return Err(StorageError::SnapshotRetentionExceeded);
    }
    Ok(())
}

/// Best-effort restores previously quarantined database files if final publish fails.
fn restore_quarantined_files(quarantined: &Path, db_path: &Path) {
    if quarantined.exists() && !db_path.exists() {
        let _ = rename_with_retry(quarantined, db_path);
    }
    for sidecar in SQLITE_SIDECAR_SUFFIXES {
        let src = sidecar_path(quarantined, sidecar);
        let dst = sidecar_path(db_path, sidecar);
        if src.exists() && !dst.exists() {
            let _ = rename_with_retry(&src, &dst);
        }
    }
}
