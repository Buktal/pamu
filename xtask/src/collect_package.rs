//! Collects one or more native installers for a Rust target and records source metadata
//! plus streaming SHA-256 checksums for desktop packaging workflows.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{cli::CollectDesktopPackageCliArgs, tauri_config::TauriConfig};

const STREAM_BUFFER_BYTES: usize = 64 * 1024;
const SUPPORTED_FORMATS: [&str; 4] = ["appimage", "deb", "dmg", "nsis"];

/// Supported native desktop bundle formats collected from Cargo's bundle output directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BundleFormat {
    AppImage,
    Deb,
    Dmg,
    Nsis,
}

impl BundleFormat {
    /// Parses a lowercase bundle format name.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "appimage" => Some(Self::AppImage),
            "deb" => Some(Self::Deb),
            "dmg" => Some(Self::Dmg),
            "nsis" => Some(Self::Nsis),
            _ => None,
        }
    }

    /// Returns the directory and manifest name for this bundle format.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AppImage => "appimage",
            Self::Deb => "deb",
            Self::Dmg => "dmg",
            Self::Nsis => "nsis",
        }
    }

    /// Returns the expected installer filename extension for this bundle format.
    pub fn extension(self) -> &'static str {
        match self {
            Self::AppImage => ".AppImage",
            Self::Deb => ".deb",
            Self::Dmg => ".dmg",
            Self::Nsis => ".exe",
        }
    }

    /// Returns true when `--release-stage` requires an updater `.sig` sidecar beside this format.
    pub fn requires_release_sig(self) -> bool {
        matches!(self, Self::AppImage)
    }
}

/// Metadata recorded for a single collected installer artifact.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CollectedArtifact {
    pub format: String,
    pub artifact: String,
    pub bytes: u64,
    pub sha256: String,
}

/// Output structure persisted to `desktop-package/build.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PackageMetadata {
    pub product: String,
    pub identifier: String,
    pub version: String,
    pub revision: String,
    pub target: String,
    pub artifact: String,
    pub bytes: u64,
    pub sha256: String,
    pub artifacts: Vec<CollectedArtifact>,
}

/// Options accepted by [`collect_desktop_package`].
#[derive(Clone, Debug)]
pub struct CollectPackageOptions<'a> {
    pub target: &'a str,
    pub formats: &'a [BundleFormat],
    pub revision: &'a str,
    pub cargo_target_dir: &'a Path,
    pub tauri_config_path: &'a Path,
    pub destination: &'a Path,
    pub release_stage: bool,
}

/// Computes the lowercase hex SHA-256 digest for `file_path` via fixed-buffer streaming.
pub(crate) fn compute_file_sha256(file_path: &Path) -> Result<String, String> {
    let mut file = File::open(file_path)
        .map_err(|err| format!("Failed to open {} for hashing: {err}", file_path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; STREAM_BUFFER_BYTES];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| format!("Failed to read {} for hashing: {err}", file_path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Parses and validates a comma-separated bundle format list (for example `deb,appimage`).
pub fn parse_bundle_formats(raw_formats: &str) -> Result<Vec<BundleFormat>, String> {
    if raw_formats.trim().is_empty() {
        return Err("Expected at least one bundle format".to_string());
    }
    let mut parsed = Vec::new();
    let mut seen = HashSet::new();
    for token in raw_formats.split(',') {
        let name = token.trim();
        if name.is_empty() {
            return Err(format!("Empty bundle format entry in \"{raw_formats}\""));
        }
        let format = BundleFormat::parse(name).ok_or_else(|| {
            format!(
                "Unsupported bundle format \"{name}\". Supported formats: {}",
                SUPPORTED_FORMATS.join(", ")
            )
        })?;
        if !seen.insert(format) {
            return Err(format!("Duplicate bundle format \"{name}\""));
        }
        parsed.push(format);
    }
    Ok(parsed)
}

/// Locates and hashes the single installer matching `format` inside `cargo_target_dir`.
fn collect_format_artifact(
    cargo_target_dir: &Path,
    target: &str,
    format: BundleFormat,
) -> Result<(CollectedArtifact, PathBuf), String> {
    let extension = format.extension();
    let bundles_dir = cargo_target_dir
        .join(target)
        .join("release")
        .join("bundle")
        .join(format.as_str());
    let entries = fs::read_dir(&bundles_dir).map_err(|err| {
        format!(
            "Failed to read bundle directory {}: {err}",
            bundles_dir.display()
        )
    })?;
    let mut installers = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("Failed to read directory entry: {err}"))?;
        let path = entry.path();
        if path.is_file()
            && let Some(name) = path.file_name().and_then(|n| n.to_str())
            && name.ends_with(extension)
        {
            installers.push((name.to_string(), path));
        }
    }
    if installers.len() != 1 {
        return Err(format!(
            "Expected one {extension} installer in {}, found {}",
            bundles_dir.display(),
            installers.len()
        ));
    }
    let (artifact, source) = installers.remove(0);
    let sha256 = compute_file_sha256(&source)?;
    let bytes = fs::metadata(&source)
        .map_err(|err| format!("Failed to stat {}: {err}", source.display()))?
        .len();
    Ok((
        CollectedArtifact {
            format: format.as_str().to_string(),
            artifact,
            bytes,
            sha256,
        },
        source,
    ))
}

/// Collects installers matching `opts`, copies them to `opts.destination`, and writes `SHA256SUMS` (plus `build.json` outside `--release-stage`).
pub fn collect_desktop_package(
    opts: &CollectPackageOptions<'_>,
) -> Result<PackageMetadata, String> {
    if opts.target.is_empty() || opts.formats.is_empty() || opts.revision.is_empty() {
        return Err("Expected a Rust target, bundle format(s), and GITHUB_SHA".to_string());
    }
    let config = TauriConfig::load(opts.tauri_config_path)?;

    let mut collected = Vec::with_capacity(opts.formats.len());
    for &format in opts.formats {
        collected.push(collect_format_artifact(
            opts.cargo_target_dir,
            opts.target,
            format,
        )?);
    }

    if opts.destination.file_name().is_none() {
        return Err(format!(
            "Refusing to clear unsafe destination path {}",
            opts.destination.display()
        ));
    }
    if opts.destination.exists() {
        fs::remove_dir_all(opts.destination).map_err(|err| {
            format!(
                "Failed to clear stale destination {}: {err}",
                opts.destination.display()
            )
        })?;
    }
    fs::create_dir_all(opts.destination).map_err(|err| {
        format!(
            "Failed to create destination {}: {err}",
            opts.destination.display()
        )
    })?;
    for (item, source) in &collected {
        let dest = opts.destination.join(&item.artifact);
        fs::copy(source, &dest).map_err(|err| {
            format!(
                "Failed to copy {} to {}: {err}",
                source.display(),
                dest.display()
            )
        })?;
        if opts.release_stage
            && BundleFormat::parse(&item.format).is_some_and(BundleFormat::requires_release_sig)
        {
            let sig_source = PathBuf::from(format!("{}.sig", source.display()));
            if !sig_source.is_file() {
                return Err(format!(
                    "Missing Ed25519 signature file for release artifact: {}",
                    sig_source.display()
                ));
            }
            let sig_dest = opts.destination.join(format!("{}.sig", item.artifact));
            fs::copy(&sig_source, &sig_dest).map_err(|err| {
                format!(
                    "Failed to copy {} to {}: {err}",
                    sig_source.display(),
                    sig_dest.display()
                )
            })?;
        }
    }

    let checksum_lines = collected
        .iter()
        .map(|(item, _)| format!("{}  {}", item.sha256, item.artifact))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(
        opts.destination.join("SHA256SUMS"),
        format!("{checksum_lines}\n"),
    )
    .map_err(|err| format!("Failed to write SHA256SUMS: {err}"))?;

    let artifacts: Vec<CollectedArtifact> = collected.into_iter().map(|(item, _)| item).collect();
    let primary = &artifacts[0];
    let metadata = PackageMetadata {
        product: config.required_product_name()?.to_string(),
        identifier: config.required_identifier()?.to_string(),
        version: config.required_version()?.to_string(),
        revision: opts.revision.to_string(),
        target: opts.target.to_string(),
        artifact: primary.artifact.clone(),
        bytes: primary.bytes,
        sha256: primary.sha256.clone(),
        artifacts,
    };
    if !opts.release_stage {
        let json = serde_json::to_string_pretty(&metadata)
            .map_err(|err| format!("Failed to serialize build.json: {err}"))?;
        fs::write(opts.destination.join("build.json"), format!("{json}\n"))
            .map_err(|err| format!("Failed to write build.json: {err}"))?;
    }
    Ok(metadata)
}

/// Runs the `collect-desktop-package` CLI subcommand.
pub fn run_collect_desktop_package(flags: &CollectDesktopPackageCliArgs) -> Result<(), String> {
    let revision = flags
        .revision
        .clone()
        .or_else(|| std::env::var("GITHUB_SHA").ok())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Expected a Rust target, bundle format(s), and GITHUB_SHA".to_string())?;
    let cargo_target_dir = flags
        .cargo_target_dir
        .clone()
        .or_else(|| {
            std::env::var_os("CARGO_TARGET_DIR")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from("target"));
    let formats = parse_bundle_formats(&flags.formats)?;
    collect_desktop_package(&CollectPackageOptions {
        target: &flags.target,
        formats: &formats,
        revision: &revision,
        cargo_target_dir: &cargo_target_dir,
        tauri_config_path: &flags.tauri_config,
        destination: &flags.destination,
        release_stage: flags.release_stage,
    })?;
    Ok(())
}
