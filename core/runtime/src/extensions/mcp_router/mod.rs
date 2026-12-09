//! Unified External MCP Control Plane (`ExternalMcpRouter`) narrow facade.
//!
//! Re-exports the router, authorized session binding types, redacted diagnostic snapshots,
//! and supporting sub-modules (loopback downstream, upstream stdio/remote clients, `${env:VAR}`
//! expansion, bounded redacted stderr ring, and read-only native config conflict governance).

pub mod downstream;
pub mod env_expand;
pub mod native_discovery;
mod remote;
mod router;
mod rpc;
pub mod stderr_ring;
pub mod upstream;

pub use router::{AuthorizedSessionMcpServer, DiagnosticExternalMcpSnapshot, ExternalMcpRouter};
