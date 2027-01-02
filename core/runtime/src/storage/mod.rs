//! Exclusive SQLite persistence subsystem owning `agent.sqlite3`, process file locking,
//! single-baseline initialization, connection ownership, and storage submodule re-exports.
//!
//! `Store.connection` stays `pub(in crate::storage)` so no module outside `storage/` can issue ad-hoc SQL.

mod backup;
mod checkpoints;
pub(crate) mod drafts;
mod extensions;
mod followups;
mod handle;
mod pull_requests;
pub(crate) mod scheduled_tasks;
mod schema;
pub(crate) mod search;
mod session_ops;
mod store;
pub(crate) mod threads;
mod turns;
mod usage;
mod workspaces;

#[cfg(test)]
mod tests;

pub use self::backup::{
    BACKUP_TEMP_PREFIX, BackupValidationErrorKind, MAX_BACKUP_COUNT, MAX_BACKUP_TOTAL_BYTES,
    ORPHAN_TEMP_MAX_AGE, StorageFailureKind, StorageOpenFailure, backups_dir_for_data_dir,
    create_database_snapshot_from_conn, prepare_database_restore, prune_backups,
    quarantine_database_files, sweep_orphan_backup_temps, validate_restore_snapshot,
};
pub(crate) use self::checkpoints::{StoredCheckpointRef, StoredTurnCheckpoint};
pub use self::handle::HEAVY_HISTORY_READ_MAX_CONCURRENCY;
pub(crate) use self::handle::{PendingStoreWrite, StoreHandle};
pub(crate) use self::scheduled_tasks::{
    CompleteScheduledTaskRunRow, InsertScheduledTaskRow, InsertScheduledTaskRunRow,
};
pub use self::schema::{
    CURRENT_SCHEMA_VERSION, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};
pub use self::search::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS, SEARCH_SHORT_SCAN_LIMIT,
    SEARCH_SNIPPET_MAX_CHARS, SearchPolicy, ThreadSearchMatchKind, ThreadSearchMode,
    ThreadSearchQuery, ThreadSearchResponse,
};
pub(crate) use self::session_ops::{
    ApplyProviderSwitchInput, NewContextHandoffInput, PersistForkedThreadInput,
    PersistImportedThreadInput, PersistImportedThreadOutcome, ThreadSessionCursorRecord,
};
pub(crate) use self::store::Store;
pub(in crate::storage) use self::store::{
    StoreOrigin, advance_thread_seq, advance_thread_seq_preserving_recency,
};
pub use self::threads::MAX_THREAD_TITLE_CHARS;
pub(crate) use self::threads::{
    THREAD_SELECT, normalize_and_validate_title, normalize_remove_tag_keys, normalize_tag_list,
    read_thread,
};
pub(crate) use self::turns::{FullThreadExportRecord, LiveTurnOverlay, TurnFlushBatch};
pub use self::turns::{HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy};
pub use self::usage::{NewUsageRecordInput, UsageRollupOutcome};
pub(crate) use self::workspaces::StoredWorkspace;
