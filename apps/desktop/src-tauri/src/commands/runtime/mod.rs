//! Core runtime Tauri IPC command fragments split by domain (`providers`, `workspaces`,
//! `threads`, `turns`, `attachments`, `session_ops`) plus shared stream subscription registry re-exports.

pub mod attachments;
pub mod providers;
pub mod session_ops;
mod subscriptions;
pub mod threads;
pub mod turns;
pub mod usage;
pub mod workspaces;

#[cfg(test)]
mod tests;

pub use subscriptions::IpcSubscriptions;
pub(crate) use subscriptions::{
    MAX_IPC_SUBSCRIPTIONS, subscription_conflict, subscription_limit_reached,
    subscription_state_unavailable,
};
