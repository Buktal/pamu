//! Single-baseline SQLite schema initialization (`user_version = 2`, 19 `STRICT` tables,
//! 37 explicit indexes, FTS5 delete trigger), safe v1->v2 forward migration, and startup crash reconciliation facade.

mod ddl;
pub(super) mod reconcile;

pub(super) use self::reconcile::interrupted_failure_detail_json;
pub use self::reconcile::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};

use rusqlite::{Connection, Transaction};

use crate::{error::StorageError, model::ReconciledTurn};

/// Current SQLite schema version supported by this runtime build.
pub const CURRENT_SCHEMA_VERSION: i64 = 2;

/// Reads SQLite's `PRAGMA user_version` without starting a write transaction.
pub(super) fn read_schema_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Verifies all 19 baseline tables exist read-only before switching WAL or restoring a snapshot.
pub(super) fn verify_required_tables(connection: &Connection) -> Result<(), StorageError> {
    ddl::verify_required_tables(connection)
}

/// Verifies all 18 v1 baseline tables exist read-only before migrating a `user_version = 1` database.
pub(super) fn verify_v1_baseline_tables(connection: &Connection) -> Result<(), StorageError> {
    ddl::verify_v1_baseline_tables(connection)
}

/// Initializes a fresh schema or migrates `user_version = 1` to v2, confirms all 19 baseline tables,
/// and reconciles unfinished state.
pub(super) fn initialize_and_reconcile(
    tx: &Transaction<'_>,
    found_version: i64,
) -> Result<Vec<ReconciledTurn>, StorageError> {
    if found_version == 0 {
        ddl::initialize_schema(tx, CURRENT_SCHEMA_VERSION)?;
    } else if found_version == 1 {
        ddl::migrate_v1_to_v2(tx, CURRENT_SCHEMA_VERSION)?;
    }
    ddl::verify_required_tables(tx)?;
    Ok(reconcile::reconcile_unfinished_state(tx)?)
}
