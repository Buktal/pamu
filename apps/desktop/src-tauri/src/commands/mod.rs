//! Unified desktop host IPC command module facade.
//! Re-exports the main-window extractor, structured error boundary, fragment router,
//! and domain IPC command modules.

pub mod checkpoints;
pub mod data_recovery;
pub mod diagnostics_bundle;
pub mod dialogs;
mod entry;
pub mod extensions;
pub mod git;
pub mod lifecycle;
pub mod pull_requests;
pub mod runtime;
pub mod shell;
pub mod terminal;
pub mod updater;
pub mod workspace_files;
pub mod worktrees;

#[cfg(test)]
mod tests;

pub(crate) use entry::{CommandFragment, HostResult, build_invoke_handler};
pub use entry::{HostCommandError, MainWindow};
#[cfg(test)]
pub(crate) use entry::{MAIN_WINDOW_REQUIRED_MESSAGE, ensure_main_window_label, resolve_fragment};
