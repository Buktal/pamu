//! Unified desktop host IPC command module facade.
//! Re-exports the main-window extractor, structured error boundary, and domain IPC command modules.

pub(crate) mod entry;
pub mod extensions;
mod host;
pub mod local_mcp;
pub mod providers;
pub mod runtime;
pub mod scheduled_tasks;
pub mod shell;
pub mod terminal;
mod workspace;

#[cfg(test)]
mod tests;

pub(crate) use entry::HostResult;
pub use entry::{HostCommandError, MainWindow};
pub use host::{data_recovery, diagnostics_bundle, dialogs, lifecycle, updater};
pub use workspace::{checkpoints, git, pull_requests, workspace_files, worktrees};
