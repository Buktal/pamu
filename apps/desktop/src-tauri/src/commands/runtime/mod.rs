//! Core runtime Tauri IPC command fragments split by domain (`providers`, `workspaces`,
//! `threads`, `turns`, `followups`, `attachments`, `session_ops`, `usage`).

pub mod attachments;
pub mod followups;
pub mod providers;
pub mod session_ops;
pub mod threads;
pub mod turns;
pub mod usage;
pub mod workspaces;

#[cfg(test)]
mod tests;
