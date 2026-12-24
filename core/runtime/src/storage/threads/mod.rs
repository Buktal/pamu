//! Thread table CRUD, row projection/decoding, and organization lifecycle (rename, pin,
//! archive/restore, hard delete with incremental vacuum) facade.

pub(crate) mod lifecycle;
mod records;

pub use self::lifecycle::MAX_THREAD_TITLE_CHARS;
pub(in crate::storage) use self::lifecycle::derive_auto_title;
pub(crate) use self::lifecycle::normalize_and_validate_title;
pub(crate) use self::records::{THREAD_SELECT, THREAD_TITLE_SQL, read_thread};
