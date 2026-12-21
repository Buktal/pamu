//! SQLite persistence, backup/recovery, and disk-full error classification.
//! Extracted from `error/mod.rs` so each error module stays compact and focused.

use crate::{diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY, host_contracts::CommandFailureCode};

/// Failure variants owned by local SQLite persistence, history pagination, and storage backup/recovery.
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("磁盘可用空间不足，请释放磁盘空间后重试")]
    DiskFull,
    #[error("会话数据库已损坏或不是有效的 SQLite 数据库")]
    CorruptDatabase,
    #[error("数据库快照无效：{0}")]
    InvalidBackup(String),
    #[error("请选择 Pamu 用户数据目录之外的位置保存快照")]
    UnsafeSnapshotTarget,
    #[error("受保护快照超过备份保留上限，无法创建恢复安全点")]
    SnapshotRetentionExceeded,
    #[error("{}", .0.summary)]
    OpenFailed(Box<crate::storage::StorageOpenFailure>),
    #[error("历史分页游标无效")]
    InvalidHistoryCursor,
    #[error("已有一个 Pamu 进程打开此数据库")]
    DatabaseInUse,
    #[error("{UNSUPPORTED_DATA_VERSION_SUMMARY}")]
    UnsupportedDatabaseVersion,
    #[error("文件系统错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("会话数据库错误：{0}")]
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
            Self::InvalidBackup(_) => CommandFailureCode::InvalidBackup,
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
            Self::DatabaseInUse => CommandFailureCode::DatabaseInUse,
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

    /// Returns a controlled static summary dropping OS file paths and SQLite internal messages.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::DiskFull => "磁盘可用空间不足，请释放磁盘空间后重试",
            Self::CorruptDatabase => "会话数据库已损坏或无法读取",
            Self::InvalidBackup(_) => "数据库快照无效",
            Self::UnsafeSnapshotTarget => "请选择 Pamu 用户数据目录之外的位置保存快照",
            Self::SnapshotRetentionExceeded => "受保护快照超过备份保留上限，无法创建恢复安全点",
            Self::OpenFailed(failure) => match failure.kind {
                crate::storage::StorageFailureKind::HigherSchemaVersion => {
                    UNSUPPORTED_DATA_VERSION_SUMMARY
                }
                crate::storage::StorageFailureKind::CorruptDatabase => "会话数据库已损坏或无法读取",
                crate::storage::StorageFailureKind::DiskFull => "磁盘空间不足，无法打开数据库",
                crate::storage::StorageFailureKind::DatabaseError => "无法打开会话数据库",
                crate::storage::StorageFailureKind::DatabaseLocked => "数据库被占用或无访问权限",
            },
            Self::InvalidHistoryCursor => "历史分页游标无效",
            Self::DatabaseInUse => "已有一个 Pamu 进程打开此数据库",
            Self::UnsupportedDatabaseVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
            Self::Io(err) if Self::is_disk_full_io(err) => "磁盘可用空间不足，请释放磁盘空间后重试",
            Self::Io(_) => "文件系统错误",
            Self::Database(err) if Self::is_disk_full_sqlite(err) => {
                "磁盘可用空间不足，请释放磁盘空间后重试"
            }
            Self::Database(err) if Self::is_corrupt_sqlite(err) => "会话数据库已损坏或无法读取",
            Self::Database(_) => "会话数据库错误",
        }
    }
}
