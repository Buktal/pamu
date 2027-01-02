//! Host-side provider support: multi-instance provider resolver and CRUD, Antigravity in-app
//! OAuth control plane, Codex credential file watcher, and official ACP Registry discovery/guidance.

pub mod antigravity_auth;
pub mod codex_auth_watcher;
pub mod connection_test;
mod instance_patches;
pub mod instances;
pub mod marketplace;

#[cfg(test)]
mod tests;
