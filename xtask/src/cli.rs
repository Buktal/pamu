//! Command-line parser and subcommand dispatcher for `cargo xtask` backed by `clap`.

use std::{ffi::OsString, path::PathBuf};

use clap::{ArgGroup, Args, Parser, Subcommand, ValueEnum, error::ErrorKind};

use crate::verify_sig;

/// Supported smoke database fixture categories selectable on the CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum SmokeDbKind {
    Current,
    HigherVersion,
    Corrupt,
}

/// Top-level `cargo xtask` CLI specification.
#[derive(Debug, Parser)]
#[command(
    name = "xtask",
    version,
    about = "Repository automation CLI for release verification and runtime smoke fixtures"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

/// Supported `cargo xtask` subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Verify a release artifact against a prehashed minisign Ed25519 signature.
    VerifySig(VerifySigCliArgs),
    /// Generate a startup smoke SQLite fixture via `pamu-agent-runtime` public APIs.
    SeedSmokeDb(SeedSmokeDbCliArgs),
}

/// CLI flags for `cargo xtask verify-sig`.
#[derive(Debug, Args)]
#[command(group(
    ArgGroup::new("pubkey_source")
        .required(true)
        .multiple(false)
        .args(["pubkey", "tauri_config"])
))]
pub struct VerifySigCliArgs {
    /// Base64 or plaintext minisign public key string.
    #[arg(long, value_name = "BASE64")]
    pub pubkey: Option<String>,
    /// Path to a Tauri config JSON containing `plugins.updater.pubkey`.
    #[arg(long = "tauri-config", value_name = "PATH")]
    pub tauri_config: Option<PathBuf>,
    /// Path to the release artifact file to verify.
    #[arg(long, value_name = "PATH")]
    pub artifact: PathBuf,
    /// Path to the minisign `.sig` signature file.
    #[arg(long, value_name = "PATH")]
    pub sig: PathBuf,
}

/// CLI arguments for `cargo xtask seed-smoke-db`.
#[derive(Debug, Args)]
pub struct SeedSmokeDbCliArgs {
    /// Destination path for the generated SQLite fixture file.
    #[arg(value_name = "OUTPUT_PATH")]
    pub output_path: PathBuf,
    /// Fixture variant to generate.
    #[arg(value_enum, default_value_t = SmokeDbKind::Current)]
    pub kind: SmokeDbKind,
}

/// Parses and dispatches `cargo xtask` arguments, treating `--help`/`--version` as success.
pub fn run_cli<I, T>(args: I) -> Result<(), String>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) =>
        {
            err.print()
                .map_err(|io_err| format!("Failed to write CLI help output: {io_err}"))?;
            return Ok(());
        }
        Err(err) => return Err(err.to_string()),
    };
    match cli.command {
        Command::VerifySig(flags) => {
            let public_key = if let Some(raw) = flags.pubkey.as_deref() {
                verify_sig::parse_public_key(raw)?
            } else if let Some(config_path) = flags.tauri_config.as_deref() {
                verify_sig::load_pubkey_from_tauri_config(config_path)?
            } else {
                return Err("Missing required --pubkey or --tauri-config flag".to_string());
            };
            verify_sig::verify_artifact_signature(&public_key, &flags.artifact, &flags.sig)
        }
        Command::SeedSmokeDb(flags) => run_seed_smoke_db(flags),
    }
}

/// Dispatches `seed-smoke-db` when compiled with the default `seed-smoke-db` feature.
#[cfg(feature = "seed-smoke-db")]
fn run_seed_smoke_db(flags: SeedSmokeDbCliArgs) -> Result<(), String> {
    crate::seed_smoke_db::seed_smoke_db(&flags.output_path, flags.kind)?;
    println!(
        "Seeded Pamu smoke database at {}",
        flags.output_path.display()
    );
    Ok(())
}

/// Reports a clear error if `seed-smoke-db` is invoked on a verify-only build of `xtask`.
#[cfg(not(feature = "seed-smoke-db"))]
fn run_seed_smoke_db(_flags: SeedSmokeDbCliArgs) -> Result<(), String> {
    Err("xtask was built without the default \"seed-smoke-db\" feature".to_string())
}
