//! Repository automation crate (`cargo xtask`) for release preflight, packaging collection,
//! updater manifest generation, release notes, signature verification, and smoke database fixtures.
//!
//! Kept isolated from desktop app crates so development tooling never ships in release bundles.

mod cli;
pub mod collect_package;
pub mod release_notes;
pub mod release_signing;
#[cfg(feature = "seed-smoke-db")]
pub mod seed_smoke_db;
#[cfg(feature = "seed-smoke-db")]
pub mod smoke_log;
pub mod update_manifest;
pub mod verify_sig;

#[cfg(test)]
mod tests;

pub use cli::{SmokeDbKind, run_cli};
