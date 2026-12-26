//! Desktop host lifecycle management: startup sequencing, window creation and bounds persistence,
//! safe exit barrier, unfinished run marker, and local rotating JSONL diagnostic logs.

pub mod auto_archive;
mod crash;
pub mod exit;
pub mod keep_awake;
pub mod local_logs;
mod native_failure;
pub mod run_marker;
pub mod scheduled_tasks;
pub mod startup;
pub mod subscriptions;
pub mod tray;
pub mod window;

#[cfg(test)]
mod tests;

pub(crate) use window::MAIN_WINDOW;

pub(crate) use native_failure::show_cold_data_failure;
