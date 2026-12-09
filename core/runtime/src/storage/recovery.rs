//! Snapshot restore validation, corrupt database quarantine (`agent.sqlite3.corrupt-<ts>`),
//! and cold database replacement preserving `settings.json`, `secrets/`, and original evidence.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use rusqlite::{Connection, OpenFlags};
use uuid::Uuid;

use crate::{error::StorageError, support::now_epoch_millis};

use super::{
    backup::{
        BACKUP_TEMP_PREFIX, DatabaseBackupEntry, DatabaseBackupReason, DiskSpaceProbe,
        MIGRATION_FREE_SPACE_MARGIN_BYTES, SQLITE_SIDECAR_SUFFIXES, atomic_publish_file,
        check_free_space, create_database_snapshot_from_conn, create_managed_backup_from_conn,
        remove_file_and_sidecars, remove_sidecars_only, sidecar_path, verify_connection_integrity,
    },
    migrations::{CURRENT_SCHEMA_VERSION, read_schema_version},
};

/// Maximum snapshot file size accepted for restore (2 GiB).
pub const MAX_RESTORE_SNAPSHOT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Standard 16-byte SQLite 3 database header magic string.
const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Core Pamu tables required across all schema versions (`v1+`) and `v2+`.
const REQUIRED_V1_TABLES: &[&str] = &["threads", "turns"];
const REQUIRED_V2_TABLES: &[&str] = &["workspaces"];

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
    pub pre_restore_backup: Option<DatabaseBackupEntry>,
    pub quarantined_original: Option<PathBuf>,
}

/// Validates that `path` is a non-empty, <= 2 GiB, intact Pamu SQLite database with `1 <= user_version <= CURRENT`.
pub fn validate_restore_snapshot(path: &Path) -> Result<ValidatedSnapshotInfo, StorageError> {
    let meta = fs::metadata(path)
        .map_err(|_| StorageError::InvalidBackup("指定的快照文件不存在或无法读取".to_string()))?;
    if !meta.is_file() {
        return Err(StorageError::InvalidBackup(
            "指定的路径不是有效的快照文件".to_string(),
        ));
    }
    let size_bytes = meta.len();
    if size_bytes < SQLITE_HEADER_MAGIC.len() as u64 {
        return Err(StorageError::InvalidBackup(
            "快照文件为空或已截断".to_string(),
        ));
    }
    if size_bytes > MAX_RESTORE_SNAPSHOT_BYTES {
        return Err(StorageError::InvalidBackup(
            "快照文件超过 2 GiB 恢复上限".to_string(),
        ));
    }

    verify_sqlite_magic_header(path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|_| StorageError::InvalidBackup("无法以 SQLite 数据库打开该快照".to_string()))?;

    let schema_version = read_schema_version(&conn)
        .map_err(|_| StorageError::InvalidBackup("无法读取快照的版本号".to_string()))?;
    if schema_version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedDatabaseVersion);
    }
    if schema_version <= 0 {
        return Err(StorageError::InvalidBackup(
            "该文件不是有效的 Pamu 会话数据库快照（版本号为 0）".to_string(),
        ));
    }

    verify_connection_integrity(&conn)
        .map_err(|_| StorageError::InvalidBackup("快照数据库完整性校验失败".to_string()))?;
    verify_required_core_tables(&conn, schema_version)?;

    Ok(ValidatedSnapshotInfo {
        size_bytes,
        schema_version,
    })
}

/// Moves `db_path` together with `-wal` and `-shm` sidecars to `agent.sqlite3.corrupt-<ts>-<suffix>`.
/// Never deletes originals and never touches `settings.json` or `secrets/`.
pub fn quarantine_database_files(db_path: &Path) -> Result<Option<PathBuf>, StorageError> {
    let has_main = db_path.exists();
    let has_sidecar = SQLITE_SIDECAR_SUFFIXES
        .iter()
        .any(|suffix| sidecar_path(db_path, suffix).exists());
    if !has_main && !has_sidecar {
        return Ok(None);
    }

    let ts = now_epoch_millis();
    let suffix = &Uuid::new_v4().simple().to_string()[..6];
    let file_name = db_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("agent.sqlite3");
    let quarantined_base = db_path.with_file_name(format!("{file_name}.corrupt-{ts}-{suffix}"));

    if has_main {
        fs::rename(db_path, &quarantined_base)?;
    }
    for sidecar in SQLITE_SIDECAR_SUFFIXES {
        let src = sidecar_path(db_path, sidecar);
        if src.exists() {
            let dst = sidecar_path(&quarantined_base, sidecar);
            if let Err(err) = fs::rename(&src, &dst) {
                // Roll back the main DB rename if sidecar isolation fails so no split state remains.
                if has_main && quarantined_base.exists() && !db_path.exists() {
                    let _ = fs::rename(&quarantined_base, db_path);
                }
                return Err(StorageError::Io(err));
            }
        }
    }
    Ok(Some(quarantined_base))
}

/// Cold-replaces `db_path` from `snapshot_path` (caller MUST hold no open `Store` on `db_path`).
/// Validates the snapshot, creates a pre-restore safety snapshot when `db_path` is readable,
/// verifies free space, quarantines the replaced database files, and atomically publishes the copy.
pub fn replace_database_from_snapshot(
    db_path: &Path,
    snapshot_path: &Path,
    probe: &dyn DiskSpaceProbe,
) -> Result<ReplaceDatabaseOutcome, StorageError> {
    let info = validate_restore_snapshot(snapshot_path)?;
    let data_dir = db_path.parent().ok_or_else(|| {
        StorageError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "database path has no parent directory",
        ))
    })?;
    fs::create_dir_all(data_dir)?;

    let required_bytes = info
        .size_bytes
        .saturating_add(MIGRATION_FREE_SPACE_MARGIN_BYTES);
    if check_free_space(data_dir, required_bytes, probe).is_err() {
        return Err(StorageError::DiskFull);
    }

    // Best-effort pre-restore safety backup if the existing DB is still readable and intact.
    let pre_restore_backup = try_create_pre_restore_backup(db_path, data_dir, snapshot_path);

    // Copy snapshot via SQLite online backup into a hidden staging file in `data_dir` and verify it.
    let staging_path = data_dir.join(format!(
        "{BACKUP_TEMP_PREFIX}restore-{}.tmp",
        Uuid::new_v4().simple()
    ));
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let source_conn = Connection::open_with_flags(snapshot_path, flags)
        .map_err(|_| StorageError::InvalidBackup("无法打开待恢复快照文件".to_string()))?;
    if let Err(err) = create_database_snapshot_from_conn(&source_conn, &staging_path) {
        remove_file_and_sidecars(&staging_path);
        return Err(err);
    }
    drop(source_conn);

    // Quarantine original files so evidence is never deleted, then atomically publish the staging DB.
    let quarantined_original = match quarantine_database_files(db_path) {
        Ok(path) => path,
        Err(err) => {
            remove_file_and_sidecars(&staging_path);
            return Err(err);
        }
    };
    if let Err(err) = atomic_publish_file(&staging_path, db_path) {
        remove_file_and_sidecars(&staging_path);
        if let Some(ref quarantined) = quarantined_original {
            restore_quarantined_files(quarantined, db_path);
        }
        return Err(StorageError::Io(err));
    }
    remove_sidecars_only(&staging_path);

    Ok(ReplaceDatabaseOutcome {
        restored_schema_version: info.schema_version,
        pre_restore_backup,
        quarantined_original,
    })
}

/// Exports a cold (not runtime-opened) SQLite database at `db_path` via the SQLite Online Backup API,
/// preserving `-wal` frames, running `PRAGMA integrity_check`, and atomically publishing to `target_path`.
pub fn export_database_snapshot_from_path(
    db_path: &Path,
    target_path: &Path,
) -> Result<u64, StorageError> {
    if !db_path.is_file() {
        return Err(StorageError::InvalidBackup(
            "未找到可导出的会话数据库文件".to_string(),
        ));
    }
    validate_restore_snapshot(db_path)?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(db_path, flags).map_err(|_| StorageError::CorruptDatabase)?;
    create_database_snapshot_from_conn(&conn, target_path)
}

/// Checks the first 16 bytes of `path` against the SQLite 3 database magic header.
pub(crate) fn verify_sqlite_magic_header(path: &Path) -> Result<(), StorageError> {
    let mut file = fs::File::open(path)?;
    let mut header = [0u8; 16];
    file.read_exact(&mut header)
        .map_err(|_| StorageError::InvalidBackup("快照文件不是有效的 SQLite 数据库".to_string()))?;
    if &header != SQLITE_HEADER_MAGIC {
        return Err(StorageError::InvalidBackup(
            "快照文件头部校验失败，不是有效的 SQLite 数据库".to_string(),
        ));
    }
    Ok(())
}

/// Confirms every required Pamu core table for `schema_version` exists in `sqlite_master` on `conn`.
fn verify_required_core_tables(conn: &Connection, schema_version: i64) -> Result<(), StorageError> {
    let tables = REQUIRED_V1_TABLES.iter().chain(if schema_version >= 2 {
        REQUIRED_V2_TABLES.iter()
    } else {
        [].iter()
    });
    for table in tables {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .map_err(|_| StorageError::InvalidBackup("无法校验快照数据表结构".to_string()))?;
        if exists == 0 {
            return Err(StorageError::InvalidBackup(format!(
                "快照缺少 Pamu 核心数据表（{table}）"
            )));
        }
    }
    Ok(())
}

/// Attempts to snapshot a readable existing database before replacing it, protecting `snapshot_path`.
fn try_create_pre_restore_backup(
    db_path: &Path,
    data_dir: &Path,
    snapshot_path: &Path,
) -> Option<DatabaseBackupEntry> {
    if !db_path.is_file() || verify_sqlite_magic_header(db_path).is_err() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags).ok()?;
    verify_connection_integrity(&conn).ok()?;
    let version = read_schema_version(&conn).ok()?;
    if version <= 0 || version > CURRENT_SCHEMA_VERSION {
        return None;
    }
    create_managed_backup_from_conn(
        &conn,
        data_dir,
        DatabaseBackupReason::PreRestore,
        Some(version),
        None,
        &[snapshot_path],
    )
    .ok()
}

/// Best-effort restores previously quarantined database files if final publish fails.
fn restore_quarantined_files(quarantined: &Path, db_path: &Path) {
    if quarantined.exists() && !db_path.exists() {
        let _ = fs::rename(quarantined, db_path);
    }
    for sidecar in SQLITE_SIDECAR_SUFFIXES {
        let src = sidecar_path(quarantined, sidecar);
        let dst = sidecar_path(db_path, sidecar);
        if src.exists() && !dst.exists() {
            let _ = fs::rename(src, dst);
        }
    }
}
