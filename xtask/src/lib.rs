//! Repository automation crate (`cargo xtask`) for release signature verification
//! and runtime-backed smoke database fixture generation.
//!
//! Kept isolated from desktop app crates so development tooling never ships in release bundles.

#![forbid(unsafe_code)]

mod cli;
#[cfg(feature = "seed-smoke-db")]
pub mod seed_smoke_db;
pub mod verify_sig;

#[cfg(test)]
mod tests;

pub use cli::{SmokeDbKind, run_cli};
