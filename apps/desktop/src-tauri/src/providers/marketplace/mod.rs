//! Assembly-only narrow facade for the desktop host Agent Marketplace subsystem.
//! Exposes `MarketplaceManager` and allowlisted docs lookup while keeping discovery,
//! version probing, official-channel guidance, and service internals private.

mod discovery;
mod guidance;
mod service;
pub(crate) mod terminal_auth;
#[cfg(test)]
mod tests;
mod version;

pub(crate) use guidance::{
    TargetPlatform, allowlisted_provider_docs_url, resolve_builtin_setup_command,
};
pub use service::MarketplaceManager;
