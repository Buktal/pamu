//! Repository automation crate (`cargo xtask`) for release signature verification
//! and runtime-backed smoke database fixture generation.
//!
//! Kept isolated from desktop app crates so development tooling never ships in release bundles.

#![forbid(unsafe_code)]

#[cfg(feature = "seed-smoke-db")]
pub mod seed_smoke_db;
pub mod verify_sig;

#[cfg(test)]
mod tests;

/// Dispatches `cargo xtask <subcommand> [args...]` and returns a concise error on failure.
pub fn run_cli(args: &[String]) -> Result<(), String> {
    let Some((command, rest)) = args.split_first() else {
        return Err("Usage: cargo xtask <verify-sig|seed-smoke-db> [args...]\n\
             Subcommands:\n\
               verify-sig     Verify a release artifact against a minisign Ed25519 signature\n\
               seed-smoke-db  Generate a startup smoke SQLite fixture using pamu-agent-runtime"
            .to_string());
    };

    match command.as_str() {
        "verify-sig" => verify_sig::run_cli(rest),
        "seed-smoke-db" => run_seed_smoke_db(rest),
        other => Err(format!(
            "Unknown xtask subcommand \"{other}\". Expected \"verify-sig\" or \"seed-smoke-db\"."
        )),
    }
}

/// Dispatches `seed-smoke-db` when compiled with the default `seed-smoke-db` feature.
#[cfg(feature = "seed-smoke-db")]
fn run_seed_smoke_db(args: &[String]) -> Result<(), String> {
    seed_smoke_db::run_cli(args)
}

/// Reports a clear error if `seed-smoke-db` is invoked on a verify-only build of `xtask`.
#[cfg(not(feature = "seed-smoke-db"))]
fn run_seed_smoke_db(_args: &[String]) -> Result<(), String> {
    Err("xtask was built without the default \"seed-smoke-db\" feature".to_string())
}
