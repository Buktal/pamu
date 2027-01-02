//! Thread table CRUD, row projection/decoding, and organization lifecycle (rename, pin,
//! archive/restore, hard delete with incremental vacuum) facade.

mod archive;
pub(crate) mod lifecycle;
mod records;
mod tags;

pub use self::lifecycle::MAX_THREAD_TITLE_CHARS;
pub(crate) use self::lifecycle::normalize_and_validate_title;
pub(in crate::storage) use self::lifecycle::{
    DEFAULT_INCREMENTAL_VACUUM_PAGES, MAX_VACUUM_BATCHES_PER_BATCH_DELETE, derive_auto_title,
    reconcile_bound_scheduled_tasks_on_thread_inactive_tx,
};
pub(crate) use self::records::{THREAD_SELECT, compute_worktree_identity_key, read_thread};
pub(in crate::storage) use self::records::{normalize_stored_title, trim_non_empty};
pub(crate) use self::tags::{normalize_remove_tag_keys, normalize_tag_list};
