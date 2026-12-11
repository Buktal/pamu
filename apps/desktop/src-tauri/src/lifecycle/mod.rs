//! Desktop host lifecycle management: startup sequencing, window creation and bounds persistence,
//! safe exit barrier, unfinished run marker, and local rotating JSONL diagnostic logs.

pub mod exit;
pub mod local_logs;
mod native_failure;
pub mod run_marker;
pub mod startup;
pub mod window;

#[cfg(test)]
mod tests;

pub(crate) use window::MAIN_WINDOW;

pub(crate) use native_failure::{open_data_directory, show_cold_data_failure};
