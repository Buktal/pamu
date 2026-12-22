//! Assembly-only narrow facade for the desktop host Agent Marketplace subsystem.
//! Exposes `MarketplaceManager` and its `commands` module while keeping discovery,
//! version probing, official-channel guidance, and service internals private.

pub(crate) mod commands;
mod discovery;
mod guidance;
mod service;
#[cfg(test)]
mod tests;
mod version;

pub(crate) use guidance::allowlisted_provider_docs_url;
pub use service::MarketplaceManager;
