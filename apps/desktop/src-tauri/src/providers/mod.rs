//! Host-side provider support: multi-instance provider resolver and CRUD, Antigravity in-app
//! OAuth control plane, Codex credential file watcher, and the serial built-in installer engine.

pub mod antigravity_auth;
pub mod codex_auth_watcher;
pub mod installer;
mod instance_patches;
pub mod instances;
pub mod marketplace;

#[cfg(test)]
mod tests;
