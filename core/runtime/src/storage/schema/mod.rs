//! Single-baseline SQLite schema initialization (`user_version = 1`, 18 `STRICT` tables,
//! 33 explicit indexes, FTS5 delete trigger) and startup crash reconciliation facade.

mod ddl;
pub(super) mod reconcile;

pub(super) use self::reconcile::interrupted_failure_detail_json;
pub use self::reconcile::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};

use rusqlite::{Connection, Transaction};

use crate::{error::StorageError, model::ReconciledTurn};

/// Current single-baseline SQLite schema version supported by this runtime build.
pub const CURRENT_SCHEMA_VERSION: i64 = 1;

/// Reads SQLite's `PRAGMA user_version` without starting a write transaction.
pub(super) fn read_schema_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Verifies all 18 baseline tables exist read-only before switching WAL or restoring a snapshot.
pub(super) fn verify_required_tables(connection: &Connection) -> Result<(), StorageError> {
    ddl::verify_required_tables(connection)
}

/// Initializes a fresh schema when requested, confirms all 18 baseline tables, and reconciles unfinished state.
pub(super) fn initialize_and_reconcile(
    tx: &Transaction<'_>,
    initialize: bool,
) -> Result<Vec<ReconciledTurn>, StorageError> {
    if initialize {
        ddl::initialize_schema(tx, CURRENT_SCHEMA_VERSION)?;
    }
    ddl::verify_required_tables(tx)?;
    Ok(reconcile::reconcile_unfinished_state(tx)?)
}
