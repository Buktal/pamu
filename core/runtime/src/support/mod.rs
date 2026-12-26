//! Cross-subsystem foundational utilities for debounced filesystem watching and UTC timestamp formatting.

mod filename;
pub(crate) mod observed_debouncer;
#[cfg(test)]
mod tests;
pub mod time;

pub(crate) use filename::sanitize_file_name;
pub use time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp, now_epoch_millis};
