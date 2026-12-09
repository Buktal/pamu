//! Assembly-only narrow facade for the desktop host Agent Marketplace subsystem.
//! Exposes `MarketplaceManager` and `COMMAND_FRAGMENT` while keeping discovery,
//! version probing, planning, commands, and service internals private.

mod actions;
mod commands;
mod discovery;
mod service;
#[cfg(test)]
mod tests;
mod version;

pub(crate) use commands::COMMAND_FRAGMENT;
pub use service::MarketplaceManager;
