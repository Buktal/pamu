//! Exclusive SQLite persistence subsystem owning `agent.sqlite3`, process file locking,
//! ordered migrations, connection ownership, pager metrics, and storage submodule re-exports.
//!
//! `Store.connection` stays `pub(super)` so no module outside `storage/` can issue ad-hoc SQL.

mod backup;
mod checkpoints;
mod extensions;
mod history;
mod migrations;
mod pull_requests;
mod recovery;
mod search_index;
mod search_query;
mod search_types;
mod session_ops;
mod thread_records;
mod threads;
mod turns;
mod usage;
mod workspaces;

use std::{
    fs::{File, OpenOptions},
    path::Path,
};

use rusqlite::{Connection, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, model::ReconciledTurn};

pub use self::backup::{
    BACKUP_DIR_NAME, BACKUP_TEMP_PREFIX, DatabaseBackupEntry, DatabaseBackupReason, DiskSpaceProbe,
    MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES, MIGRATION_FREE_SPACE_MARGIN_BYTES,
    ORPHAN_TEMP_MAX_AGE, RuntimeDiskFullStatus, StorageFailureKind, StorageOpenFailure,
    SystemDiskSpaceProbe, backups_dir_for_data_dir, check_free_space,
    create_database_snapshot_from_conn, create_managed_backup_from_conn, database_footprint_bytes,
    delete_managed_backup, list_managed_backups, prune_backups, required_migration_free_bytes,
    resolve_managed_backup_path, sweep_orphan_backup_temps,
};
#[allow(dead_code, unused_imports)]
pub(crate) use self::checkpoints::{
    StoredCheckpointRef, StoredCheckpointRestoreTx, StoredTurnCheckpoint,
};
pub use self::history::{HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy};
pub use self::migrations::{
    CURRENT_SCHEMA_VERSION, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};
pub use self::recovery::{
    MAX_RESTORE_SNAPSHOT_BYTES, ReplaceDatabaseOutcome, ValidatedSnapshotInfo,
    export_database_snapshot_from_path, quarantine_database_files, replace_database_from_snapshot,
    validate_restore_snapshot,
};
pub use self::search_query::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy,
};
pub use self::search_types::{
    ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
    ThreadSearchResponse,
};
#[allow(unused_imports)]
pub(crate) use self::session_ops::{
    ApplyProviderSwitchInput, NativeSessionOwnershipMatch, NewContextHandoffInput,
    PersistForkedThreadInput, PersistImportedThreadInput, PersistImportedThreadOutcome,
    UpsertSessionBindingInput, UpsertSubagentInput, UpsertSubagentItemInput,
};
pub(crate) use self::threads::normalize_and_validate_title;
pub use self::threads::{AUTO_THREAD_TITLE_MAX_CHARS, MAX_THREAD_TITLE_CHARS};
pub(crate) use self::turns::{FullThreadExportRecord, TurnCheckpoint};
pub use self::usage::{NewUsageRecordInput, UsageRollupOutcome, UsageScanCursor};
pub(crate) use self::workspaces::StoredWorkspace;

use self::{
    migrations::{
        apply_migrations, ensure_incremental_auto_vacuum, read_schema_version,
        reconcile_interrupted_subagents, reconcile_interrupted_turns,
        reconcile_unfinished_checkpoints,
    },
    thread_records::{THREAD_SELECT, THREAD_TITLE_SQL, read_thread},
    turns::{TURN_COLUMNS, read_turn},
};

/// Raw SQLite pager counters read from `PRAGMA page_size`, `page_count`, and `freelist_count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SqlitePageMetrics {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
}

/// Persists workspaces, threads, turns, turn items, and execution plans behind an exclusive file lock.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(crate) struct Store {
    pub(super) connection: Connection,
    _lock: Option<File>,
    write_tx_count: usize,
}

impl Store {
    /// Opens the session store using the default OS disk-space probe, creating a pre-migration
    /// backup before schema upgrades and returning a classified `StorageOpenFailure` on error.
    #[cfg(test)]
    pub fn open(path: &Path) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        Self::open_with_probe(path, &SystemDiskSpaceProbe)
    }

    /// Opens the session store with an injectable `DiskSpaceProbe` for deterministic space testing.
    pub fn open_with_probe(
        path: &Path,
        probe: &dyn DiskSpaceProbe,
    ) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        let lock = acquire_lock(path)?;
        let data_dir = path.parent().unwrap_or_else(|| Path::new("."));
        let backups_dir = backups_dir_for_data_dir(data_dir);
        let now = std::time::SystemTime::now();
        // Sweep >24h orphan backup/restore temps from both `<data_dir>/backups/` and `<data_dir>/`.
        let _ = sweep_orphan_backup_temps(&backups_dir, now, ORPHAN_TEMP_MAX_AGE);
        let _ = sweep_orphan_backup_temps(data_dir, now, ORPHAN_TEMP_MAX_AGE);

        let existed_non_empty = path.is_file()
            && std::fs::metadata(path)
                .map(|m| m.len() > 0)
                .unwrap_or(false);
        if existed_non_empty && recovery::verify_sqlite_magic_header(path).is_err() {
            return Err(open_failure_err(StorageOpenFailure {
                kind: StorageFailureKind::CorruptDatabase,
                summary: "会话数据库文件头无效或已损坏".into(),
                required_bytes: None,
                available_bytes: probe.available_bytes(data_dir),
                pre_migration_backup: None,
                found_version: None,
                supported_version: CURRENT_SCHEMA_VERSION,
            }));
        }

        let mut connection = Connection::open(path).map_err(|err| {
            classify_sqlite_open_error(&err, None, probe.available_bytes(data_dir))
        })?;
        let version = read_schema_version(&connection).map_err(|err| {
            classify_sqlite_open_error(&err, None, probe.available_bytes(data_dir))
        })?;
        if !(0..=CURRENT_SCHEMA_VERSION).contains(&version) {
            return Err(open_failure_err(StorageOpenFailure {
                kind: StorageFailureKind::HigherSchemaVersion,
                summary: crate::diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY.into(),
                required_bytes: None,
                available_bytes: probe.available_bytes(data_dir),
                pre_migration_backup: None,
                found_version: Some(version),
                supported_version: CURRENT_SCHEMA_VERSION,
            }));
        }

        let pre_migration_backup =
            prepare_pre_migration_backup(&connection, path, data_dir, version, probe)?;

        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|err| {
                classify_sqlite_open_error(
                    &err,
                    pre_migration_backup.clone(),
                    probe.available_bytes(data_dir),
                )
            })?;
        // Fresh databases set incremental auto-vacuum before creating tables so no post-migration VACUUM is needed.
        if version == 0 {
            connection
                .execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")
                .map_err(|err| {
                    classify_sqlite_open_error(
                        &err,
                        pre_migration_backup.clone(),
                        probe.available_bytes(data_dir),
                    )
                })?;
        }

        let reconciled = run_open_migrations_and_reconcile(
            &mut connection,
            version,
            pre_migration_backup.clone(),
            probe.available_bytes(data_dir),
        )?;

        // Existing databases upgraded from pre-v4 schemas run one VACUUM outside a transaction to activate INCREMENTAL mode.
        if version < CURRENT_SCHEMA_VERSION {
            ensure_incremental_auto_vacuum(&connection).map_err(|err| {
                classify_migration_sqlite_error(
                    &err,
                    pre_migration_backup.clone(),
                    probe.available_bytes(data_dir),
                )
            })?;
        }
        Ok((
            Self {
                connection,
                _lock: Some(lock),
                write_tx_count: 0,
            },
            reconciled,
        ))
    }

    /// Opens an empty in-memory SQLite store with no OS file lock, used to release disk handles
    /// after runtime shutdown before cold database replacement or pre-uninstall cleanup.
    pub fn open_in_memory() -> Result<Self, RuntimeError> {
        let connection = Connection::open_in_memory()?;
        Ok(Self {
            connection,
            _lock: None,
            write_tx_count: 0,
        })
    }

    /// Exports a verified atomic binary snapshot of the live database to `target_path`.
    pub fn export_snapshot(&self, target_path: &Path) -> Result<u64, RuntimeError> {
        create_database_snapshot_from_conn(&self.connection, target_path)
            .map_err(RuntimeError::Storage)
    }

    /// Creates a verified managed snapshot inside `<data_dir>/backups/` and enforces retention bounds.
    pub fn create_managed_backup(
        &self,
        data_dir: &Path,
        reason: DatabaseBackupReason,
    ) -> Result<DatabaseBackupEntry, RuntimeError> {
        create_managed_backup_from_conn(
            &self.connection,
            data_dir,
            reason,
            Some(CURRENT_SCHEMA_VERSION),
            None,
            &[],
        )
        .map_err(RuntimeError::Storage)
    }

    /// Increments the committed write transaction counter from sibling storage submodules.
    pub(super) fn record_write_tx(&mut self) {
        self.write_tx_count += 1;
    }

    /// Returns the number of committed runtime write transactions since this store was opened.
    #[cfg(test)]
    pub fn write_tx_count(&self) -> usize {
        self.write_tx_count
    }

    /// Queries SQLite pager PRAGMAs to report current file size, active pages, and freelist pages.
    pub fn storage_page_metrics(&self) -> Result<SqlitePageMetrics, RuntimeError> {
        let page_size: i64 = self
            .connection
            .pragma_query_value(None, "page_size", |row| row.get(0))?;
        let page_count: i64 = self
            .connection
            .pragma_query_value(None, "page_count", |row| row.get(0))?;
        let freelist_count: i64 =
            self.connection
                .pragma_query_value(None, "freelist_count", |row| row.get(0))?;
        Ok(SqlitePageMetrics {
            page_size: page_size.max(0) as u64,
            page_count: page_count.max(0) as u64,
            freelist_count: freelist_count.max(0) as u64,
        })
    }
}

/// Updates `threads.seq` monotonically without disturbing conversation recency timestamps.
pub(super) fn advance_thread_seq_preserving_recency(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE threads SET seq = MAX(seq, ?) WHERE id = ?",
        params![seq, thread_id],
    )?;
    Ok(())
}

/// Updates `threads.seq` monotonically and refreshes thread/workspace recency inside a transaction.
pub(super) fn advance_thread_seq(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE threads SET seq = MAX(seq, ?), updated_at = ? WHERE id = ?",
        params![seq, now_ms, thread_id],
    )?;
    tx.execute(
        "UPDATE workspaces SET last_opened_at = ? WHERE id = (SELECT workspace_id FROM threads WHERE id = ?)",
        params![now_ms, thread_id],
    )?;
    Ok(())
}

/// Wraps a structured `StorageOpenFailure` into `RuntimeError::Storage`.
fn open_failure_err(failure: StorageOpenFailure) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::OpenFailed(Box::new(failure)))
}

/// Checks same-volume free space and creates a verified pre-migration backup when upgrading an existing DB.
fn prepare_pre_migration_backup(
    connection: &Connection,
    db_path: &Path,
    data_dir: &Path,
    version: i64,
    probe: &dyn DiskSpaceProbe,
) -> Result<Option<String>, RuntimeError> {
    if version <= 0 || version >= CURRENT_SCHEMA_VERSION {
        return Ok(None);
    }
    let required = required_migration_free_bytes(db_path);
    if let Err((req, avail)) = check_free_space(data_dir, required, probe) {
        return Err(open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::DiskFull,
            summary: "磁盘空间不足，已阻止数据库升级以保护原件".into(),
            required_bytes: Some(req),
            available_bytes: Some(avail),
            pre_migration_backup: None,
            found_version: Some(version),
            supported_version: CURRENT_SCHEMA_VERSION,
        }));
    }
    match create_managed_backup_from_conn(
        connection,
        data_dir,
        DatabaseBackupReason::PreMigration,
        Some(version),
        Some(CURRENT_SCHEMA_VERSION),
        &[],
    ) {
        Ok(entry) => Ok(Some(entry.filename)),
        Err(err) if err.is_disk_full() => Err(open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::DiskFull,
            summary: "磁盘空间不足，无法创建升级前备份".into(),
            required_bytes: Some(required),
            available_bytes: probe.available_bytes(data_dir),
            pre_migration_backup: None,
            found_version: Some(version),
            supported_version: CURRENT_SCHEMA_VERSION,
        })),
        Err(crate::error::StorageError::CorruptDatabase) => {
            Err(open_failure_err(StorageOpenFailure {
                kind: StorageFailureKind::CorruptDatabase,
                summary: "会话数据库在升级前校验时检测到损坏".into(),
                required_bytes: None,
                available_bytes: probe.available_bytes(data_dir),
                pre_migration_backup: None,
                found_version: Some(version),
                supported_version: CURRENT_SCHEMA_VERSION,
            }))
        }
        Err(_) => Err(open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::MigrationFailed,
            summary: "无法创建升级前安全快照，已中止数据库迁移".into(),
            required_bytes: None,
            available_bytes: probe.available_bytes(data_dir),
            pre_migration_backup: None,
            found_version: Some(version),
            supported_version: CURRENT_SCHEMA_VERSION,
        })),
    }
}

/// Runs forward migrations and startup reconciliation inside one transaction, classifying errors cleanly.
fn run_open_migrations_and_reconcile(
    connection: &mut Connection,
    version: i64,
    pre_migration_backup: Option<String>,
    available_bytes: Option<u64>,
) -> Result<Vec<ReconciledTurn>, RuntimeError> {
    let tx = connection.transaction().map_err(|err| {
        classify_migration_sqlite_error(&err, pre_migration_backup.clone(), available_bytes)
    })?;
    if let Err(err) = apply_migrations(&tx, version) {
        return Err(classify_migration_runtime_error(
            err,
            pre_migration_backup,
            available_bytes,
            version,
        ));
    }
    let reconciled = reconcile_interrupted_turns(&tx).map_err(|err| {
        classify_migration_sqlite_error(&err, pre_migration_backup.clone(), available_bytes)
    })?;
    reconcile_unfinished_checkpoints(&tx).map_err(|err| {
        classify_migration_sqlite_error(&err, pre_migration_backup.clone(), available_bytes)
    })?;
    reconcile_interrupted_subagents(&tx).map_err(|err| {
        classify_migration_sqlite_error(&err, pre_migration_backup.clone(), available_bytes)
    })?;
    tx.commit().map_err(|err| {
        classify_migration_sqlite_error(&err, pre_migration_backup, available_bytes)
    })?;
    Ok(reconciled)
}

/// Classifies a SQLite error raised while opening or reading schema metadata before migration.
fn classify_sqlite_open_error(
    error: &rusqlite::Error,
    pre_migration_backup: Option<String>,
    available_bytes: Option<u64>,
) -> RuntimeError {
    let (kind, summary) = if crate::error::StorageError::is_disk_full_sqlite(error) {
        (StorageFailureKind::DiskFull, "磁盘空间不足，无法打开数据库")
    } else if crate::error::StorageError::is_corrupt_sqlite(error) {
        (
            StorageFailureKind::CorruptDatabase,
            "会话数据库已损坏或不是有效的 SQLite 数据库",
        )
    } else if crate::error::StorageError::is_locked_or_permission_sqlite(error) {
        (
            StorageFailureKind::DatabaseLocked,
            "会话数据库被占用或无读写权限",
        )
    } else {
        (StorageFailureKind::CorruptDatabase, "无法读取会话数据库")
    };
    open_failure_err(StorageOpenFailure {
        kind,
        summary: summary.into(),
        required_bytes: None,
        available_bytes,
        pre_migration_backup,
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    })
}

/// Classifies a SQLite error raised during schema migration or reconciliation.
fn classify_migration_sqlite_error(
    error: &rusqlite::Error,
    pre_migration_backup: Option<String>,
    available_bytes: Option<u64>,
) -> RuntimeError {
    let (kind, summary) = if crate::error::StorageError::is_disk_full_sqlite(error) {
        (
            StorageFailureKind::DiskFull,
            "迁移期间磁盘空间不足，已回滚本次修改",
        )
    } else if crate::error::StorageError::is_corrupt_sqlite(error) {
        (
            StorageFailureKind::CorruptDatabase,
            "迁移期间检测到会话数据库损坏",
        )
    } else if crate::error::StorageError::is_locked_or_permission_sqlite(error) {
        (
            StorageFailureKind::DatabaseLocked,
            "迁移期间数据库被占用或无写权限",
        )
    } else {
        (
            StorageFailureKind::MigrationFailed,
            "会话数据库迁移失败，已回滚本次修改",
        )
    };
    open_failure_err(StorageOpenFailure {
        kind,
        summary: summary.into(),
        required_bytes: None,
        available_bytes,
        pre_migration_backup,
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    })
}

/// Classifies a `RuntimeError` raised by `apply_migrations` into a structured `StorageOpenFailure`.
fn classify_migration_runtime_error(
    error: RuntimeError,
    pre_migration_backup: Option<String>,
    available_bytes: Option<u64>,
    version: i64,
) -> RuntimeError {
    match error {
        RuntimeError::Storage(crate::error::StorageError::Database(ref err)) => {
            classify_migration_sqlite_error(err, pre_migration_backup, available_bytes)
        }
        RuntimeError::Storage(crate::error::StorageError::OpenFailed(failure)) => {
            RuntimeError::Storage(crate::error::StorageError::OpenFailed(failure))
        }
        _ => open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::MigrationFailed,
            summary: "会话数据库迁移中断，请从升级前快照恢复或导出诊断包".into(),
            required_bytes: None,
            available_bytes,
            pre_migration_backup,
            found_version: Some(version),
            supported_version: CURRENT_SCHEMA_VERSION,
        }),
    }
}

/// Acquires an exclusive sidecar lock file so only one runtime writes the database at a time.
fn acquire_lock(path: &Path) -> Result<File, RuntimeError> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|err| {
            let kind = if crate::error::StorageError::is_disk_full_io(&err) {
                StorageFailureKind::DiskFull
            } else {
                StorageFailureKind::DatabaseLocked
            };
            open_failure_err(StorageOpenFailure {
                kind,
                summary: if kind == StorageFailureKind::DiskFull {
                    "磁盘空间不足，无法创建数据库锁文件".into()
                } else {
                    "无法访问或创建数据库锁文件".into()
                },
                required_bytes: None,
                available_bytes: None,
                pre_migration_backup: None,
                found_version: None,
                supported_version: CURRENT_SCHEMA_VERSION,
            })
        })?;
    lock.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::DatabaseLocked,
            summary: "已有一个 Pamu 进程打开此数据库".into(),
            required_bytes: None,
            available_bytes: None,
            pre_migration_backup: None,
            found_version: None,
            supported_version: CURRENT_SCHEMA_VERSION,
        }),
        std::fs::TryLockError::Error(error) => open_failure_err(StorageOpenFailure {
            kind: StorageFailureKind::DatabaseLocked,
            summary: format!("无法锁定会话数据库：{error}"),
            required_bytes: None,
            available_bytes: None,
            pre_migration_backup: None,
            found_version: None,
            supported_version: CURRENT_SCHEMA_VERSION,
        }),
    })?;
    Ok(lock)
}

#[cfg(test)]
mod tests;
