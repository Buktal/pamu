//! Dedicated Google Antigravity ACP Flavor (`agy acp`) facade:
//! binary discovery, version fingerprinting, isolated profiles, OAuth authentication, catalog
//! caching, and `AcpFlavor` assembly.

mod auth;
mod catalog;
mod discovery;
mod env;
mod flavor;
mod profile;
mod version_cache;

#[cfg(test)]
mod tests;

pub use auth::{AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts};
pub use flavor::{AntigravityFlavor, adapter, probe_antigravity_executable_version};
pub use profile::{resolve_profile_dir, sweep_stale_run_temp_dirs};
pub use version_cache::invalidate_version_cache;
