//! Atomic SQLite snapshot backup engine, retention pruning, restore validation, and corrupt
//! database quarantine facade.

mod recovery;
mod snapshot;

pub(super) use self::recovery::verify_sqlite_magic_header;
pub use self::recovery::{
    BackupValidationErrorKind, prepare_database_restore, quarantine_database_files,
    validate_restore_snapshot,
};
pub use self::snapshot::{
    BACKUP_TEMP_PREFIX, MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES, ORPHAN_TEMP_MAX_AGE,
    StorageFailureKind, StorageOpenFailure, backups_dir_for_data_dir,
    create_database_snapshot_from_conn, prune_backups, sweep_orphan_backup_temps,
};
pub(super) use self::snapshot::{SQLITE_SIDECAR_SUFFIXES, sidecar_path};
