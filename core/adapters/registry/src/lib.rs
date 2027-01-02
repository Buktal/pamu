//! Built-in adapter assembly crate: catalog centralizes the 5 first-class built-in providers
//! plus the single generic ACP provider, and the host exchanges a resource path for the adapter set.

pub mod catalog;

#[cfg(test)]
mod tests;
pub use catalog::{ALL_PROVIDERS, BUILTIN_PROVIDERS, builtin_adapters};
pub use pamu_adapter_antigravity as antigravity;
pub use pamu_adapter_codex::{
    AuthFileFingerprint as CodexAuthFileFingerprint,
    fingerprint_auth_file as fingerprint_codex_auth_file, resolve_codex_auth_file_path,
};
pub use pamu_adapter_support::auth::endpoint as api_endpoint;

/// Forcefully terminates all currently tracked Pamu-owned adapter subprocess trees.
pub fn reclaim_managed_processes() -> usize {
    pamu_platform::process::reclaim_all_managed_processes()
}
