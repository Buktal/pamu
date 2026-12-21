//! Built-in adapter assembly crate: catalog centralizes the 5 first-class built-in drivers
//! plus the single generic ACP driver, and the host exchanges a resource path for the adapter set.

#![forbid(unsafe_code)]

pub mod catalog;

#[cfg(test)]
mod tests;
pub use catalog::{ALL_DRIVERS, BUILTIN_DRIVERS, builtin_adapters};
pub use pamu_adapter_antigravity as antigravity;
pub use pamu_adapter_codex::{
    AuthFileFingerprint as CodexAuthFileFingerprint,
    fingerprint_auth_file as fingerprint_codex_auth_file, resolve_codex_auth_file_path,
};

/// Forcefully terminates all currently tracked Pamu-owned adapter subprocess trees.
pub fn reclaim_managed_processes() -> usize {
    pamu_adapter_support::process::reclaim_all_managed_processes()
}
