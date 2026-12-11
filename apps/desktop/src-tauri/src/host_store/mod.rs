//! Desktop host exclusive persistent storage: versioned `settings.json` (schema v5),
//! user-level external MCP store + resolver, and encrypted vault `<data_dir>/secrets.enc` (ADR 0003).

pub mod data_recovery;
pub mod data_reset;
pub mod external_mcp;
mod external_mcp_patches;
pub mod secrets;
pub mod settings;

#[cfg(test)]
pub(crate) mod tests;
