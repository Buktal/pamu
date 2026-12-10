//! Cross-subsystem foundational utilities for atomic file replacement and UTC timestamp formatting.

pub mod fs_atomic;
pub(crate) mod observed_debouncer;
#[cfg(test)]
mod tests;
pub mod time;

pub(crate) use time::now_epoch_millis;
pub use time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp};
