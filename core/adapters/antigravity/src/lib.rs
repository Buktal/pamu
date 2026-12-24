//! Dedicated Google Antigravity ACP Flavor (`agy acp`) facade:
//! binary discovery, version fingerprinting, isolated profiles, OAuth authentication, catalog
//! caching, and `AcpFlavor` assembly.

pub mod auth;
pub mod catalog;
pub mod discovery;
pub mod env;
mod flavor;
pub mod profile;
pub mod version_cache;

#[cfg(test)]
mod tests;

pub use auth::{AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts};
pub use discovery::{candidate_search_dirs, locate_agy};
pub use flavor::{AntigravityFlavor, adapter};
pub use profile::{
    invalidate_model_catalog_cache, load_model_catalog_cache, load_runtime_modes,
    resolve_profile_dir, sweep_stale_run_temp_dirs,
};
pub use version_cache::invalidate_version_cache;
