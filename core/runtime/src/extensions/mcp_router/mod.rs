//! External MCP on-demand probe coordinator, credential expansion, stderr redaction, and
//! read-only native config discovery narrow facade.

pub mod env_expand;
mod legacy_sse;
pub mod native_discovery;
pub mod native_import;
pub mod probe;
mod router;
pub mod stderr_ring;

pub use router::{DiagnosticExternalMcpSnapshot, ExternalMcpRouter};
