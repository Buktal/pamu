//! Cross-subsystem foundational utilities for debounced filesystem watching, read-only file removal, and UTC timestamp formatting.

mod filename;
mod fs_removal;
pub(crate) mod observed_debouncer;
mod skills;
#[cfg(test)]
mod tests;
pub mod time;

pub(crate) use filename::sanitize_file_name;
pub(crate) use fs_removal::{
    WindowsFileSymlinkUnlinkMode, clear_readonly_if_needed, remove_file_clearing_readonly,
    unlink_symlink_or_junction,
};
pub(crate) use skills::normalize_and_strip_turn_skills;
pub use time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp, now_epoch_millis};
