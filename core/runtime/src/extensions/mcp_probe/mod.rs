//! External MCP on-demand probe coordinator, credential expansion, stderr redaction, and
//! read-only native config discovery narrow facade.

pub mod env_expand;
mod ide_discovery;
mod legacy_sse;
pub mod native_discovery;
pub mod native_import;
pub mod probe;
mod prober;
mod session_probe;
pub mod stderr_ring;

pub use prober::{DiagnosticExternalMcpSnapshot, ExternalMcpProber};
