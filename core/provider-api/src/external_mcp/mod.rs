//! Secret-free external MCP server configuration contracts, explicit capacity bounds,
//! validation helpers, and the `ExternalMcpResolver` runtime dependency-inversion seam.

mod config;
mod patch;
#[cfg(test)]
mod tests;

pub use config::*;
pub use patch::{
    CreateExternalMcpServerInput, DefaultExternalMcpResolver, ExternalMcpAuthPatch,
    ExternalMcpHeaderPatch, ExternalMcpRemoteTransportInput, ExternalMcpResolveError,
    ExternalMcpResolver, ExternalMcpTransportInput, HydratedExternalMcpRemoteTransport,
    HydratedExternalMcpTransport, HydratedMcpEnvEntry, ResolvedExternalMcpServer,
    UpdateExternalMcpServerInput, compute_external_mcp_fingerprint,
    compute_session_mcp_policy_hash,
};
