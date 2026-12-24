//! Command-line parser and subcommand dispatcher for `cargo xtask` backed by `clap`.

use std::{ffi::OsString, path::PathBuf};

use clap::{Args, Parser, Subcommand, ValueEnum, error::ErrorKind};

use crate::{collect_package, release_notes, release_signing, update_manifest};

const DEFAULT_TAURI_CONFIG_PATH: &str = "apps/desktop/src-tauri/tauri.conf.json";
const DEFAULT_CLIFF_CONFIG_PATH: &str = ".config/cliff.toml";

/// Supported smoke database fixture categories selectable on the CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum SmokeDbKind {
    Current,
    HigherVersion,
    Corrupt,
}

/// Expected startup smoke-log outcome verified by `cargo xtask verify-smoke-log`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum SmokeLogExpectation {
    Ready,
    Activation,
    StorageFailure,
    DbUnchanged,
}

/// Supported release signing preflight modes selectable on the CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum ReleaseSigningMode {
    Release,
    Preview,
}

impl ReleaseSigningMode {
    /// Returns the lowercase CLI label for this signing preflight mode.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Release => "release",
            Self::Preview => "preview",
        }
    }
}

/// Top-level `cargo xtask` CLI specification.
#[derive(Debug, Parser)]
#[command(
    name = "xtask",
    version,
    about = "Repository automation CLI for release tooling and runtime smoke fixtures"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

/// Supported `cargo xtask` subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Validate release signing flags, credentials, updater pubkey, and version alignment.
    CheckReleaseSigning(CheckReleaseSigningCliArgs),
    /// Resolve release metadata, validate version alignment and signing credentials, and emit CI outputs.
    PreflightRelease(PreflightReleaseCliArgs),
    /// Collect native installers for a target and emit `SHA256SUMS` (and `build.json` outside `--release-stage`).
    CollectDesktopPackage(CollectDesktopPackageCliArgs),
    /// Build and verify a deterministic Tauri v2 `latest.json` updater manifest.
    BuildUpdateManifest(BuildUpdateManifestCliArgs),
    /// Verify platform checksums/signatures in one pass, emit release notes, `latest.json`, and combined `SHA256SUMS`.
    PrepareRelease(PrepareReleaseCliArgs),
    /// Generate Markdown release notes for a tag via `git-cliff`.
    GenerateReleaseNotes(GenerateReleaseNotesCliArgs),
    /// Generate a startup smoke SQLite fixture via `pamu-agent-runtime` public APIs.
    SeedSmokeDb(SeedSmokeDbCliArgs),
    /// Poll a startup `pamu.log` JSONL file and/or verify SQLite fixture immutability.
    VerifySmokeLog(VerifySmokeLogCliArgs),
}

/// CLI flags for `cargo xtask preflight-release`.
#[derive(Debug, Args)]
pub struct PreflightReleaseCliArgs {
    /// Triggering GitHub event name (`push` or `workflow_dispatch`).
    #[arg(long = "event-name", value_name = "EVENT")]
    pub event_name: String,
    /// Tag input provided via `workflow_dispatch`.
    #[arg(long = "input-tag", value_name = "TAG")]
    pub input_tag: Option<String>,
    /// Draft boolean string provided via `workflow_dispatch`.
    #[arg(long = "input-draft", value_name = "BOOL")]
    pub input_draft: Option<String>,
    /// Git tag ref name provided on tag pushes.
    #[arg(long = "ref-name", value_name = "TAG")]
    pub ref_name: Option<String>,
    /// Git repository root.
    #[arg(long, default_value = ".", value_name = "PATH")]
    pub repo: PathBuf,
    /// Path to `tauri.conf.json`.
    #[arg(long = "tauri-config", default_value = DEFAULT_TAURI_CONFIG_PATH, value_name = "PATH")]
    pub tauri_config: PathBuf,
    /// Optional `GITHUB_OUTPUT` file path to append normalized outputs to.
    #[arg(long = "github-output", value_name = "PATH")]
    pub github_output: Option<PathBuf>,
}

/// CLI flags for `cargo xtask prepare-release`.
#[derive(Debug, Args)]
pub struct PrepareReleaseCliArgs {
    /// Target release tag (for example `v0.1.0`).
    #[arg(long, value_name = "TAG")]
    pub tag: String,
    /// Optional ISO-8601 UTC publication timestamp (defaults to current UTC time).
    #[arg(long = "pub-date", value_name = "RFC3339")]
    pub pub_date: Option<String>,
    /// HTTPS base URL hosting uploaded release assets.
    #[arg(long = "base-url", value_name = "URL")]
    pub base_url: String,
    /// Directory containing per-platform subdirectories of artifacts, `.sig`, and `SHA256SUMS`.
    #[arg(long = "artifacts-dir", value_name = "PATH")]
    pub artifacts_dir: PathBuf,
    /// Destination directory for deduplicated release assets, `latest.json`, and combined `SHA256SUMS`.
    #[arg(long = "output-dir", value_name = "PATH")]
    pub output_dir: PathBuf,
    /// Destination path for generated Markdown release notes.
    #[arg(long = "notes-output", value_name = "PATH")]
    pub notes_output: PathBuf,
    /// Git repository root passed to `git-cliff`.
    #[arg(long, default_value = ".", value_name = "PATH")]
    pub repo: PathBuf,
    /// Path to `cliff.toml`.
    #[arg(long = "cliff-config", default_value = DEFAULT_CLIFF_CONFIG_PATH, value_name = "PATH")]
    pub cliff_config: PathBuf,
    /// Optional minisign public key overriding `tauri.conf.json`.
    #[arg(long, value_name = "BASE64")]
    pub pubkey: Option<String>,
    /// Path to `tauri.conf.json` supplying `plugins.updater.pubkey`.
    #[arg(long = "tauri-config", default_value = DEFAULT_TAURI_CONFIG_PATH, value_name = "PATH")]
    pub tauri_config: PathBuf,
}

/// CLI flags for `cargo xtask check-release-signing`.
#[derive(Debug, Args)]
pub struct CheckReleaseSigningCliArgs {
    /// Preflight check mode (`release` or `preview`).
    #[arg(long, value_enum, default_value_t = ReleaseSigningMode::Release)]
    pub mode: ReleaseSigningMode,
    /// Path to `tauri.conf.json`.
    #[arg(long = "tauri-config", default_value = DEFAULT_TAURI_CONFIG_PATH, value_name = "PATH")]
    pub tauri_config: PathBuf,
    /// Expected SemVer release version (without leading `v`) aligned across manifests.
    #[arg(long = "expected-version", value_name = "SEMVER")]
    pub expected_version: Option<String>,
}

/// CLI arguments for `cargo xtask collect-desktop-package`.
#[derive(Debug, Args)]
pub struct CollectDesktopPackageCliArgs {
    /// Rust target triple whose bundle directory contains the built installer(s).
    #[arg(value_name = "TARGET")]
    pub target: String,
    /// Comma-separated bundle formats to collect (`appimage`, `deb`, `dmg`, `nsis`).
    #[arg(value_name = "FORMATS")]
    pub formats: String,
    /// Optional commit revision override (defaults to `GITHUB_SHA`).
    #[arg(long, value_name = "SHA")]
    pub revision: Option<String>,
    /// Optional Cargo target directory override (defaults to `CARGO_TARGET_DIR` or `target`).
    #[arg(long = "cargo-target-dir", value_name = "PATH")]
    pub cargo_target_dir: Option<PathBuf>,
    /// Path to `tauri.conf.json`.
    #[arg(long = "tauri-config", default_value = DEFAULT_TAURI_CONFIG_PATH, value_name = "PATH")]
    pub tauri_config: PathBuf,
    /// Destination directory for copied installers, `SHA256SUMS`, and `build.json`.
    #[arg(long, default_value = "desktop-package", value_name = "PATH")]
    pub destination: PathBuf,
    /// Release staging mode: include required `.sig` files and omit `build.json`.
    #[arg(long = "release-stage", default_value_t = false)]
    pub release_stage: bool,
}

/// CLI flags for `cargo xtask build-update-manifest`.
#[derive(Debug, Args)]
pub struct BuildUpdateManifestCliArgs {
    /// Release SemVer string without leading `v`.
    #[arg(long, value_name = "SEMVER")]
    pub version: String,
    /// Inline release notes string (used when `--notes-file` is omitted).
    #[arg(long, default_value = "", value_name = "TEXT")]
    pub notes: String,
    /// Path to Markdown release notes file.
    #[arg(long = "notes-file", value_name = "PATH")]
    pub notes_file: Option<PathBuf>,
    /// ISO-8601 UTC publication timestamp (defaults to current UTC time).
    #[arg(long = "pub-date", value_name = "RFC3339")]
    pub pub_date: Option<String>,
    /// HTTPS base URL hosting uploaded release assets.
    #[arg(long = "base-url", value_name = "URL")]
    pub base_url: String,
    /// Directory containing per-platform subdirectories of artifacts and `.sig` files.
    #[arg(long = "artifacts-dir", value_name = "PATH")]
    pub artifacts_dir: PathBuf,
    /// Destination path for `latest.json`.
    #[arg(long, value_name = "PATH")]
    pub output: PathBuf,
    /// Optional minisign public key overriding `tauri.conf.json`.
    #[arg(long, value_name = "BASE64")]
    pub pubkey: Option<String>,
    /// Path to `tauri.conf.json` supplying `plugins.updater.pubkey`.
    #[arg(long = "tauri-config", default_value = DEFAULT_TAURI_CONFIG_PATH, value_name = "PATH")]
    pub tauri_config: PathBuf,
}

/// CLI flags for `cargo xtask generate-release-notes`.
#[derive(Debug, Args)]
pub struct GenerateReleaseNotesCliArgs {
    /// Target release tag (for example `v0.1.0`).
    #[arg(long, value_name = "TAG")]
    pub tag: String,
    /// Optional output file path (prints to stdout when omitted).
    #[arg(long, value_name = "PATH")]
    pub output: Option<PathBuf>,
    /// Git repository root passed to `git-cliff`.
    #[arg(long, default_value = ".", value_name = "PATH")]
    pub repo: PathBuf,
    /// Path to `cliff.toml`.
    #[arg(long, default_value = DEFAULT_CLIFF_CONFIG_PATH, value_name = "PATH")]
    pub config: PathBuf,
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
    /// Optional path where the fixture's lowercase hex SHA-256 digest is written.
    #[arg(long = "sha256-out", value_name = "PATH")]
    pub sha256_out: Option<PathBuf>,
}

/// CLI arguments for `cargo xtask verify-smoke-log`.
#[derive(Debug, Args)]
pub struct VerifySmokeLogCliArgs {
    /// Expected milestone or immutability check.
    #[arg(long, value_enum)]
    pub expect: SmokeLogExpectation,
    /// Path to `pamu.log` JSONL file (required except for `db-unchanged`).
    #[arg(long, value_name = "PATH")]
    pub log: Option<PathBuf>,
    /// Optional path to `agent.sqlite3` checked for non-empty readiness or immutability.
    #[arg(long, value_name = "PATH")]
    pub database: Option<PathBuf>,
    /// Expected hex SHA-256 of `database` when asserting fixture immutability.
    #[arg(long = "expected-sha256", value_name = "HEX")]
    pub expected_sha256: Option<String>,
    /// Maximum wait time in milliseconds before timing out.
    #[arg(long = "timeout-ms", default_value_t = 20_000, value_name = "MS")]
    pub timeout_ms: u64,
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
        Command::CheckReleaseSigning(flags) => release_signing::run_check_release_signing(&flags),
        Command::PreflightRelease(flags) => release_signing::run_preflight_release(&flags),
        Command::CollectDesktopPackage(flags) => {
            collect_package::run_collect_desktop_package(&flags)
        }
        Command::BuildUpdateManifest(flags) => update_manifest::run_build_update_manifest(&flags),
        Command::PrepareRelease(flags) => update_manifest::run_prepare_release(&flags),
        Command::GenerateReleaseNotes(flags) => release_notes::run_generate_release_notes(&flags),
        Command::SeedSmokeDb(flags) => run_seed_smoke_db(flags),
        Command::VerifySmokeLog(flags) => run_verify_smoke_log(&flags),
    }
}

/// Dispatches `verify-smoke-log` (available even with `--no-default-features`).
fn run_verify_smoke_log(flags: &VerifySmokeLogCliArgs) -> Result<(), String> {
    crate::smoke_log::run_verify_smoke_log(flags)
}

/// Dispatches `seed-smoke-db` when compiled with the default `seed-smoke-db` feature.
#[cfg(feature = "seed-smoke-db")]
fn run_seed_smoke_db(flags: SeedSmokeDbCliArgs) -> Result<(), String> {
    crate::seed_smoke_db::seed_smoke_db(&flags.output_path, flags.kind)?;
    let sha256 = collect_package::compute_file_sha256(&flags.output_path)?;
    if let Some(sha_out) = flags.sha256_out.as_deref() {
        if let Some(parent) = sha_out.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create directory {}: {err}", parent.display()))?;
        }
        std::fs::write(sha_out, format!("{sha256}\n")).map_err(|err| {
            format!(
                "Failed to write fixture digest {}: {err}",
                sha_out.display()
            )
        })?;
    }
    println!(
        "Seeded Pamu smoke database at {} (sha256={sha256})",
        flags.output_path.display()
    );
    Ok(())
}

/// Reports a clear error if `seed-smoke-db` is invoked on a verify-only build of `xtask`.
#[cfg(not(feature = "seed-smoke-db"))]
fn run_seed_smoke_db(_flags: SeedSmokeDbCliArgs) -> Result<(), String> {
    Err("xtask was built without the default \"seed-smoke-db\" feature".to_string())
}
