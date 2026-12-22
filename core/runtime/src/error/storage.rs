//! SQLite persistence, backup/recovery, and disk-full error classification.
//! Extracted from `error/mod.rs` so each error module stays compact and focused.

use crate::{host_contracts::CommandFailureCode, storage::BackupValidationErrorKind};

/// Failure variants owned by local SQLite persistence, history pagination, and storage backup/recovery.
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("Insufficient disk space; free up space and retry")]
    DiskFull,
    #[error("Session database is corrupted or not a valid SQLite database")]
    CorruptDatabase,
    #[error("Invalid database snapshot: {0}")]
    InvalidBackup(BackupValidationErrorKind),
    #[error("Choose a snapshot location outside the Pamu data directory")]
    UnsafeSnapshotTarget,
    #[error("Protected snapshots exceed the backup retention limit")]
    SnapshotRetentionExceeded,
    #[error("{}", .0.summary)]
    OpenFailed(Box<crate::storage::StorageOpenFailure>),
    #[error("Invalid history pagination cursor")]
    InvalidHistoryCursor,
    #[error("Local data was created by a newer version of Pamu; upgrade Pamu before opening")]
    UnsupportedDatabaseVersion,
    #[error("Filesystem error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Session database error: {0}")]
    Database(#[from] rusqlite::Error),
}

impl StorageError {
    /// Returns whether an `io::Error` indicates physical disk exhaustion (`ENOSPC` / `ERROR_DISK_FULL`).
    pub fn is_disk_full_io(error: &std::io::Error) -> bool {
        if error.kind() == std::io::ErrorKind::StorageFull {
            return true;
        }
        #[cfg(windows)]
        {
            matches!(error.raw_os_error(), Some(39 | 112))
        }
        #[cfg(unix)]
        {
            matches!(error.raw_os_error(), Some(28))
        }
        #[cfg(not(any(windows, unix)))]
        {
            false
        }
    }

    /// Returns whether a `rusqlite::Error` indicates physical disk exhaustion (`SQLITE_FULL` / `ENOSPC`).
    pub fn is_disk_full_sqlite(error: &rusqlite::Error) -> bool {
        match error {
            rusqlite::Error::SqliteFailure(ffi, msg) => {
                ffi.code == rusqlite::ErrorCode::DiskFull
                    || ffi.extended_code == rusqlite::ffi::SQLITE_FULL
                    || msg.as_deref().is_some_and(|m| {
                        m.to_ascii_lowercase().contains("database or disk is full")
                    })
            }
            _ => false,
        }
    }

    /// Returns whether a `rusqlite::Error` indicates database file corruption (`SQLITE_CORRUPT` / `SQLITE_NOTADB`).
    pub fn is_corrupt_sqlite(error: &rusqlite::Error) -> bool {
        match error {
            rusqlite::Error::SqliteFailure(ffi, _) => matches!(
                ffi.code,
                rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
            ),
            _ => false,
        }
    }

    /// Returns whether a `rusqlite::Error` indicates database lock contention or permission failure.
    pub fn is_locked_or_permission_sqlite(error: &rusqlite::Error) -> bool {
        match error {
            rusqlite::Error::SqliteFailure(ffi, _) => matches!(
                ffi.code,
                rusqlite::ErrorCode::DatabaseBusy
                    | rusqlite::ErrorCode::DatabaseLocked
                    | rusqlite::ErrorCode::CannotOpen
                    | rusqlite::ErrorCode::PermissionDenied
                    | rusqlite::ErrorCode::ReadOnly
            ),
            _ => false,
        }
    }

    /// Returns whether this storage error represents physical disk exhaustion (`SQLITE_FULL` / `ENOSPC`).
    pub fn is_disk_full(&self) -> bool {
        match self {
            Self::DiskFull => true,
            Self::OpenFailed(failure) => {
                failure.kind == crate::storage::StorageFailureKind::DiskFull
            }
            Self::Io(err) => Self::is_disk_full_io(err),
            Self::Database(err) => Self::is_disk_full_sqlite(err),
            _ => false,
        }
    }

    /// Returns the structured `StorageOpenFailure` when this error originated from startup database opening.
    pub fn open_failure(&self) -> Option<&crate::storage::StorageOpenFailure> {
        match self {
            Self::OpenFailed(failure) => Some(failure.as_ref()),
            _ => None,
        }
    }

    /// Maps this storage error exhaustively to its stable `CommandFailureCode`.
    pub fn code(&self) -> CommandFailureCode {
        match self {
            Self::DiskFull => CommandFailureCode::DiskFull,
            Self::CorruptDatabase => CommandFailureCode::CorruptDatabase,
            Self::InvalidBackup(kind) => match kind {
                BackupValidationErrorKind::FileUnreadable => {
                    CommandFailureCode::BackupFileUnreadable
                }
                BackupValidationErrorKind::PathNotRegularFile => {
                    CommandFailureCode::BackupPathNotRegularFile
                }
                BackupValidationErrorKind::FileEmptyOrTruncated => {
                    CommandFailureCode::BackupFileTruncated
                }
                BackupValidationErrorKind::FileTooLarge => CommandFailureCode::BackupFileTooLarge,
                BackupValidationErrorKind::InvalidMagic => CommandFailureCode::BackupInvalidMagic,
                BackupValidationErrorKind::SqliteOpenFailed => {
                    CommandFailureCode::BackupSqliteOpenFailed
                }
                BackupValidationErrorKind::SchemaVersionUnreadable
                | BackupValidationErrorKind::IncompatibleSchemaVersion => {
                    CommandFailureCode::BackupIncompatibleVersion
                }
                BackupValidationErrorKind::IntegrityCheckFailed => {
                    CommandFailureCode::BackupIntegrityCheckFailed
                }
                BackupValidationErrorKind::MissingBaselineTables => {
                    CommandFailureCode::BackupMissingBaselineTables
                }
            },
            Self::UnsafeSnapshotTarget => CommandFailureCode::UnsafeSnapshotTarget,
            Self::SnapshotRetentionExceeded => CommandFailureCode::SnapshotRetentionExceeded,
            Self::OpenFailed(failure) => match failure.kind {
                crate::storage::StorageFailureKind::HigherSchemaVersion => {
                    CommandFailureCode::UnsupportedDataVersion
                }
                crate::storage::StorageFailureKind::CorruptDatabase => {
                    CommandFailureCode::CorruptDatabase
                }
                crate::storage::StorageFailureKind::DiskFull => CommandFailureCode::DiskFull,
                crate::storage::StorageFailureKind::DatabaseError => {
                    CommandFailureCode::DatabaseError
                }
                crate::storage::StorageFailureKind::DatabaseLocked => {
                    CommandFailureCode::DatabaseInUse
                }
            },
            Self::InvalidHistoryCursor => CommandFailureCode::InvalidHistoryCursor,
            Self::UnsupportedDatabaseVersion => CommandFailureCode::UnsupportedDataVersion,
            Self::Io(err) if Self::is_disk_full_io(err) => CommandFailureCode::DiskFull,
            Self::Io(_) => CommandFailureCode::IoError,
            Self::Database(err) if Self::is_disk_full_sqlite(err) => CommandFailureCode::DiskFull,
            Self::Database(err) if Self::is_corrupt_sqlite(err) => {
                CommandFailureCode::CorruptDatabase
            }
            Self::Database(_) => CommandFailureCode::DatabaseError,
        }
    }

    /// Returns a controlled static English summary dropping OS file paths and SQLite internal messages.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::DiskFull => "Insufficient disk space",
            Self::CorruptDatabase => "Session database is corrupted or unreadable",
            Self::InvalidBackup(kind) => match kind {
                BackupValidationErrorKind::FileUnreadable => "Snapshot file is unreadable",
                BackupValidationErrorKind::PathNotRegularFile => {
                    "Snapshot path is not a regular file"
                }
                BackupValidationErrorKind::FileEmptyOrTruncated => {
                    "Snapshot file is empty or truncated"
                }
                BackupValidationErrorKind::FileTooLarge => {
                    "Snapshot file exceeds the 2 GiB restore limit"
                }
                BackupValidationErrorKind::InvalidMagic => {
                    "Snapshot file is not a valid SQLite database"
                }
                BackupValidationErrorKind::SqliteOpenFailed => {
                    "Failed to open snapshot as a SQLite database"
                }
                BackupValidationErrorKind::SchemaVersionUnreadable
                | BackupValidationErrorKind::IncompatibleSchemaVersion => {
                    "Snapshot schema version is incompatible"
                }
                BackupValidationErrorKind::IntegrityCheckFailed => {
                    "Snapshot database integrity check failed"
                }
                BackupValidationErrorKind::MissingBaselineTables => {
                    "Snapshot database is missing required baseline tables"
                }
            },
            Self::UnsafeSnapshotTarget => "Snapshot target must be outside the Pamu data directory",
            Self::SnapshotRetentionExceeded => "Protected snapshots exceed the retention limit",
            Self::OpenFailed(failure) => match failure.kind {
                crate::storage::StorageFailureKind::HigherSchemaVersion => {
                    "Local data was created by a newer version of Pamu"
                }
                crate::storage::StorageFailureKind::CorruptDatabase => {
                    "Session database is corrupted or unreadable"
                }
                crate::storage::StorageFailureKind::DiskFull => {
                    "Insufficient disk space to open database"
                }
                crate::storage::StorageFailureKind::DatabaseError => {
                    "Could not open session database"
                }
                crate::storage::StorageFailureKind::DatabaseLocked => {
                    "Database is in use or inaccessible"
                }
            },
            Self::InvalidHistoryCursor => "Invalid history pagination cursor",
            Self::UnsupportedDatabaseVersion => "Local data was created by a newer version of Pamu",
            Self::Io(err) if Self::is_disk_full_io(err) => "Insufficient disk space",
            Self::Io(_) => "Filesystem error",
            Self::Database(err) if Self::is_disk_full_sqlite(err) => "Insufficient disk space",
            Self::Database(err) if Self::is_corrupt_sqlite(err) => {
                "Session database is corrupted or unreadable"
            }
            Self::Database(_) => "Session database error",
        }
    }
}
