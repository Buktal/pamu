//! Exclusive SQLite persistence subsystem owning `agent.sqlite3`, process file locking,
//! single-baseline initialization, connection ownership, and storage submodule re-exports.
//!
//! `Store.connection` stays `pub(super)` so no module outside `storage/` can issue ad-hoc SQL.

mod backup;
mod checkpoints;
pub(crate) mod drafts;
mod extensions;
mod handle;
mod history;
mod pull_requests;
mod recovery;
mod schema;
mod search_index;
pub(crate) mod search_query;
pub(crate) mod search_types;
mod session_ops;
mod thread_records;
pub(crate) mod threads;
mod turns;
mod usage;
mod workspaces;

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_platform::paths::{canonicalize_future_path, is_within_canonical_root};

use rusqlite::{Connection, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, model::ReconciledTurn};

pub use self::backup::{
    BACKUP_TEMP_PREFIX, MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES, ORPHAN_TEMP_MAX_AGE,
    StorageFailureKind, StorageOpenFailure, backups_dir_for_data_dir,
    create_database_snapshot_from_conn, prune_backups, sweep_orphan_backup_temps,
};
pub(crate) use self::checkpoints::{StoredCheckpointRef, StoredTurnCheckpoint};
pub(crate) use self::handle::{PendingStoreWrite, StoreHandle};
pub(crate) use self::history::LiveTurnOverlay;
pub use self::history::{HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy};
pub use self::recovery::{
    BackupValidationErrorKind, prepare_database_restore, quarantine_database_files,
    validate_restore_snapshot,
};
pub use self::schema::{
    CURRENT_SCHEMA_VERSION, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};
pub use self::search_query::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS, SEARCH_SHORT_SCAN_LIMIT,
    SEARCH_SNIPPET_MAX_CHARS, SearchPolicy,
};
pub use self::search_types::{
    ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery, ThreadSearchResponse,
};
pub(crate) use self::session_ops::{
    ApplyProviderSwitchInput, NewContextHandoffInput, PersistForkedThreadInput,
    PersistImportedThreadInput, PersistImportedThreadOutcome,
};
pub use self::threads::MAX_THREAD_TITLE_CHARS;
pub(crate) use self::threads::normalize_and_validate_title;
pub(crate) use self::turns::{FullThreadExportRecord, TurnCheckpoint};
pub use self::usage::{NewUsageRecordInput, UsageRollupOutcome};
pub(crate) use self::workspaces::StoredWorkspace;

use self::{
    schema::read_schema_version,
    thread_records::{THREAD_SELECT, THREAD_TITLE_SQL, read_thread},
    turns::{TURN_COLUMNS, read_turn},
};

/// Persists workspaces, threads, turns, turn items, and execution plans.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(crate) struct Store {
    pub(super) connection: Connection,
    read_only: bool,
    origin: Option<Arc<StoreOrigin>>,
}

/// Captures the application data root and live database identity for safe external snapshot export.
pub(super) struct StoreOrigin {
    data_dir: PathBuf,
    database_path: PathBuf,
}

impl StoreOrigin {
    /// Captures physical file identities once after a file-backed database has opened.
    fn capture(path: &Path) -> Result<Option<Arc<Self>>, RuntimeError> {
        if path == Path::new(":memory:") {
            return Ok(None);
        }
        let data_dir = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        Ok(Some(Arc::new(Self {
            data_dir: std::fs::canonicalize(data_dir).map_err(classify_storage_open_error)?,
            database_path: std::fs::canonicalize(path).map_err(classify_storage_open_error)?,
        })))
    }

    /// Rejects application data, the live database, and its sidecar identities before any export writes.
    fn validate_snapshot_target(&self, target: &Path) -> Result<(), crate::StorageError> {
        let target = canonicalize_future_path(target)?;
        if is_within_canonical_root(&self.data_dir, &target)
            || is_within_canonical_root(&self.database_path, &target)
            || backup::SQLITE_SIDECAR_SUFFIXES.iter().any(|suffix| {
                is_within_canonical_root(
                    &backup::sidecar_path(&self.database_path, suffix),
                    &target,
                )
            })
        {
            return Err(crate::StorageError::UnsafeSnapshotTarget);
        }
        Ok(())
    }
}

impl Store {
    /// Opens the current SQLite baseline after read-only format checks and reconciles unfinished history.
    pub fn open(path: &Path) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        let data_dir = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let now = std::time::SystemTime::now();
        if path != Path::new(":memory:") {
            let _ = sweep_orphan_backup_temps(
                &backups_dir_for_data_dir(data_dir),
                now,
                ORPHAN_TEMP_MAX_AGE,
            );
            let _ = sweep_orphan_backup_temps(data_dir, now, ORPHAN_TEMP_MAX_AGE);
        }
        let non_empty = if path == Path::new(":memory:") {
            false
        } else {
            match std::fs::metadata(path) {
                Ok(metadata) => metadata.len() > 0,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                Err(error) => return Err(classify_storage_open_error(error)),
            }
        };
        if non_empty {
            recovery::verify_sqlite_magic_header(path).map_err(classify_storage_open_error)?;
        }
        let connection = Connection::open(path).map_err(classify_storage_open_error)?;
        connection
            .execute_batch("PRAGMA busy_timeout = 5000;")
            .map_err(classify_storage_open_error)?;
        let version = read_schema_version(&connection).map_err(classify_storage_open_error)?;
        if version > CURRENT_SCHEMA_VERSION {
            return Err(open_failure_err(StorageOpenFailure {
                kind: StorageFailureKind::HigherSchemaVersion,
                summary: crate::diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY.into(),
                found_version: Some(version),
                supported_version: CURRENT_SCHEMA_VERSION,
            }));
        }
        if version < 0 {
            return Err(classify_storage_open_error(
                crate::StorageError::CorruptDatabase,
            ));
        }
        if version == 0 {
            let populated: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')",
                    [],
                    |row| row.get(0),
                )
                .map_err(classify_storage_open_error)?;
            if populated {
                return Err(classify_storage_open_error(
                    crate::StorageError::CorruptDatabase,
                ));
            }
            connection
                .execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")
                .map_err(classify_storage_open_error)?;
        } else {
            schema::verify_required_tables(&connection).map_err(classify_storage_open_error)?;
        }
        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -16384;
             PRAGMA mmap_size = 0;
             PRAGMA journal_size_limit = 67108864;",
            )
            .map_err(classify_storage_open_error)?;
        let mut store = Self {
            connection,
            read_only: false,
            origin: StoreOrigin::capture(path)?,
        };
        let reconciled = {
            let tx = store.write_tx().map_err(classify_storage_open_error)?;
            let reconciled = schema::initialize_and_reconcile(&tx, version == 0)
                .map_err(classify_storage_open_error)?;
            tx.commit().map_err(classify_storage_open_error)?;
            reconciled
        };
        Ok((store, reconciled))
    }

    /// Opens an empty in-memory SQLite store with no OS file lock, used to release disk handles
    /// after runtime shutdown before cold database replacement or local-history reset.
    pub fn open_in_memory() -> Result<Self, RuntimeError> {
        let connection = Connection::open_in_memory()?;
        connection.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -16384;
             PRAGMA mmap_size = 0;",
        )?;
        Ok(Self {
            connection,
            read_only: false,
            origin: None,
        })
    }

    /// Wraps a pooled read-only SQLite connection without owning write transactions or shutdown `optimize`.
    pub(super) fn from_read_only_connection(
        connection: Connection,
        origin: Arc<StoreOrigin>,
    ) -> Self {
        Self {
            connection,
            read_only: true,
            origin: Some(origin),
        }
    }

    /// Exports a verified atomic binary snapshot of the live database to `target_path`.
    pub fn export_snapshot(&self, target_path: &Path) -> Result<u64, RuntimeError> {
        if let Some(origin) = &self.origin {
            origin.validate_snapshot_target(target_path)?;
        }
        create_database_snapshot_from_conn(&self.connection, target_path)
            .map_err(RuntimeError::Storage)
    }

    /// Starts a SQLite `BEGIN DEFERRED` read transaction so multi-query reads observe one WAL snapshot.
    pub(super) fn read_tx(&self) -> Result<Transaction<'_>, rusqlite::Error> {
        self.connection.unchecked_transaction()
    }

    /// Starts a SQLite `BEGIN IMMEDIATE` write transaction so `busy_timeout = 5000`
    /// waits cleanly under WAL contention instead of failing deferred read-to-write upgrades.
    pub(super) fn write_tx(&mut self) -> Result<Transaction<'_>, rusqlite::Error> {
        self.connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
    }

    /// Releases non-essential SQLite page-cache memory on this connection during idle maintenance.
    pub fn shrink_memory(&self) -> Result<(), RuntimeError> {
        self.connection.execute_batch("PRAGMA shrink_memory;")?;
        Ok(())
    }

    /// Persists a monotonically increasing `threads.seq` watermark without touching `updated_at`.
    pub(crate) fn advance_thread_seq(
        &mut self,
        thread_id: Uuid,
        seq: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        advance_thread_seq_preserving_recency(&tx, thread_id, seq)?;
        tx.commit()?;
        Ok(())
    }
}

impl Drop for Store {
    /// Refreshes SQLite planner statistics cleanly before closing the exclusive write connection.
    fn drop(&mut self) {
        if !self.read_only {
            let _ = self.connection.execute_batch("PRAGMA optimize;");
        }
    }
}

/// Updates `threads.seq` monotonically without disturbing conversation recency timestamps.
pub(super) fn advance_thread_seq_preserving_recency(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
) -> Result<(), rusqlite::Error> {
    let mut stmt = tx.prepare_cached("UPDATE threads SET seq = MAX(seq, ?) WHERE id = ?")?;
    stmt.execute(params![seq, thread_id])?;
    Ok(())
}

/// Updates `threads.seq` monotonically and refreshes thread/workspace recency inside a transaction.
pub(super) fn advance_thread_seq(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    {
        let mut stmt =
            tx.prepare_cached("UPDATE threads SET seq = MAX(seq, ?), updated_at = ? WHERE id = ?")?;
        stmt.execute(params![seq, now_ms, thread_id])?;
    }
    {
        let mut stmt = tx.prepare_cached(
            "UPDATE workspaces SET last_opened_at = ? WHERE id = (SELECT workspace_id FROM threads WHERE id = ?)",
        )?;
        stmt.execute(params![now_ms, thread_id])?;
    }
    Ok(())
}

/// Wraps a structured `StorageOpenFailure` into `RuntimeError::Storage`.
fn open_failure_err(failure: StorageOpenFailure) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::OpenFailed(Box::new(failure)))
}

/// Classifies filesystem and SQLite startup failures once without probing free space.
fn classify_storage_open_error(error: impl Into<crate::StorageError>) -> RuntimeError {
    use crate::StorageError;
    let error = error.into();
    let (kind, summary) = if error.is_disk_full() {
        (StorageFailureKind::DiskFull, "磁盘空间不足，无法打开数据库")
    } else if matches!(
        &error,
        StorageError::CorruptDatabase | StorageError::InvalidBackup(_)
    ) || matches!(&error, StorageError::Database(error) if StorageError::is_corrupt_sqlite(error))
    {
        (
            StorageFailureKind::CorruptDatabase,
            "会话数据库已损坏或不是有效的当前数据库",
        )
    } else if matches!(&error, StorageError::Database(error) if StorageError::is_locked_or_permission_sqlite(error))
        || matches!(&error, StorageError::Io(error) if error.kind() == std::io::ErrorKind::PermissionDenied
            || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))))
    {
        (
            StorageFailureKind::DatabaseLocked,
            "会话数据库被占用或无读写权限",
        )
    } else {
        (StorageFailureKind::DatabaseError, "无法打开会话数据库")
    };
    open_failure_err(StorageOpenFailure {
        kind,
        summary: summary.into(),
        found_version: None,
        supported_version: CURRENT_SCHEMA_VERSION,
    })
}

#[cfg(test)]
mod tests;
