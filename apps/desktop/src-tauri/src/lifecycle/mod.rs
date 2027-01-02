//! Desktop host lifecycle management: early CLI dispatch, two-phase startup sequencing,
//! headless idle auto-exit, window creation and bounds persistence, safe exit barrier,
//! unfinished run marker, and local rotating JSONL diagnostic logs.

pub mod auto_archive;
pub mod autostart;
pub mod cli;
mod crash;
pub mod deep_link;
pub mod exit;
pub mod idle_exit;
pub mod keep_awake;
pub mod local_logs;
mod native_failure;
pub mod run_marker;
pub mod scheduled_tasks;
pub mod startup;
pub mod subscriptions;
pub mod tray;
pub mod wake_monitor;
pub mod window;

#[cfg(test)]
mod tests;

pub(crate) use window::MAIN_WINDOW;

pub(crate) use native_failure::show_cold_data_failure;
