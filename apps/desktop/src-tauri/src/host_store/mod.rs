//! Desktop host exclusive persistent storage: versioned `settings.json` (schema v5),
//! user-level external MCP store + resolver, and owner-restricted credentials under `<data_dir>/secrets/` (ADR 0003).

pub mod data_recovery;
pub mod external_mcp;
mod external_mcp_patches;
pub mod secrets;
pub mod settings;

#[cfg(test)]
mod tests;
