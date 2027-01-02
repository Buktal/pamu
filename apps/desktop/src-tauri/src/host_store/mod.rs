//! Desktop host exclusive persistent storage: versioned `settings.json` (schema v1),
//! user-level external MCP store + resolver, shared secret patch staging, and encrypted vault
//! `<data_dir>/secrets.enc` (ADR 0003).

pub mod data_reset;
pub mod external_mcp;
mod external_mcp_patches;
pub mod local_mcp;
pub(crate) mod secret_patches;
pub mod secrets;
pub mod settings;
pub(crate) mod settings_patch;
mod settings_recovery;
mod settings_shortcuts;
pub(crate) mod settings_transfer;
pub(crate) mod transaction;

#[cfg(test)]
pub(crate) mod tests;
