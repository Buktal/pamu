//! Builds and validates a deterministic Tauri v2 static updater manifest (`latest.json`)
//! across all four desktop release targets, performing in-process Ed25519 cryptographic
//! verification via `minisign-verify` and failing closed on any anomaly.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
};

use jiff::Timestamp;
use minisign_verify::PublicKey;
use serde::Serialize;
use url::Url;

use crate::{
    cli::BuildUpdateManifestCliArgs, collect_package::compute_file_sha256,
    release_signing::is_valid_semver, verify_sig,
};

/// Deterministic sorted list of required Tauri v2 updater platform keys.
pub const REQUIRED_PLATFORMS: [&str; 4] = [
    "darwin-aarch64",
    "darwin-x86_64",
    "linux-x86_64",
    "windows-x86_64",
];

/// Single platform entry inside `latest.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PlatformEntry {
    pub signature: String,
    pub url: String,
}

/// Serialized Tauri v2 `latest.json` updater manifest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdateManifest {
    pub version: String,
    pub notes: String,
    pub pub_date: String,
    pub platforms: BTreeMap<String, PlatformEntry>,
}

/// Checksum summary row emitted alongside `latest.json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManifestChecksum {
    pub platform: String,
    pub artifact: String,
    pub bytes: u64,
    pub sha256: String,
}

/// Complete manifest build result.
#[derive(Clone, Debug)]
pub struct UpdateManifestResult {
    pub manifest: UpdateManifest,
    pub json: String,
    pub checksums: Vec<ManifestChecksum>,
}

/// Options accepted by [`build_update_manifest`].
#[derive(Clone, Debug)]
pub struct BuildManifestOptions<'a> {
    pub version: &'a str,
    pub notes: &'a str,
    pub pub_date: &'a str,
    pub base_url: &'a str,
    pub artifacts_dir: &'a Path,
    pub public_key: &'a PublicKey,
}

/// Returns the updater artifact filename suffix required for `platform`.
fn platform_suffix(platform: &str) -> Option<&'static str> {
    match platform {
        "darwin-aarch64" | "darwin-x86_64" => Some(".app.tar.gz"),
        "linux-x86_64" => Some(".AppImage"),
        "windows-x86_64" => Some("-setup.exe"),
        _ => None,
    }
}

/// Validates an ISO-8601 UTC timestamp string (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`).
pub fn is_valid_iso8601_utc(pub_date: &str) -> bool {
    let Some(body) = pub_date.strip_suffix('Z') else {
        return false;
    };
    let (main_part, frac_ok) = match body.split_once('.') {
        Some((main, frac)) => (
            main,
            (1..=3).contains(&frac.len()) && frac.bytes().all(|b| b.is_ascii_digit()),
        ),
        None => (body, true),
    };
    let b = main_part.as_bytes();
    let shape_ok = frac_ok
        && b.len() == 19
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':'
        && [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
            .into_iter()
            .all(|idx| b[idx].is_ascii_digit());
    shape_ok && pub_date.parse::<Timestamp>().is_ok()
}

/// Validates and normalizes an HTTPS download base URL with no credentials, query, or fragment.
pub fn validate_https_base_url(raw_base_url: &str) -> Result<String, String> {
    let trimmed = raw_base_url.trim();
    if trimmed.is_empty() {
        return Err("Release download base URL must be a non-empty HTTPS URL".to_string());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| format!("Invalid release download base URL: \"{raw_base_url}\""))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "Release download base URL must use HTTPS, received \"{}:\"",
            parsed.scheme()
        ));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(format!(
            "Release download base URL is missing a hostname: \"{raw_base_url}\""
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Release download base URL must not contain embedded credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(
            "Release download base URL must not contain query or hash fragments".to_string(),
        );
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// Parses a `SHA256SUMS` file into a map of filename to lowercase hex digest.
fn parse_sha256_sums(content: &str) -> Result<HashMap<String, String>, String> {
    let mut map = HashMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((digest, rest)) = line.split_once(char::is_whitespace) else {
            return Err(format!("Malformed SHA256SUMS line: \"{line}\""));
        };
        let filename = rest.trim_start().trim_start_matches('*').trim();
        if digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit())
            || filename.is_empty()
        {
            return Err(format!("Malformed SHA256SUMS line: \"{line}\""));
        }
        map.insert(filename.to_string(), digest.to_ascii_lowercase());
    }
    Ok(map)
}

/// Joins a validated base URL and single artifact filename with safe path-segment encoding.
fn build_download_url(normalized_base_url: &str, artifact_name: &str) -> Result<String, String> {
    let mut url = Url::parse(normalized_base_url)
        .map_err(|err| format!("Failed to parse base URL \"{normalized_base_url}\": {err}"))?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|()| "Release download base URL cannot be a base URL".to_string())?;
        segments.pop_if_empty();
        segments.push(artifact_name);
    }
    Ok(url.to_string())
}

/// Validates a single platform directory and verifies its Ed25519 signature and checksum.
fn collect_platform_entry(
    platform: &str,
    platform_dir: &Path,
    normalized_base_url: &str,
    public_key: &PublicKey,
) -> Result<(ManifestChecksum, PlatformEntry), String> {
    let suffix = platform_suffix(platform)
        .ok_or_else(|| format!("Unsupported updater platform \"{platform}\""))?;
    let entries = fs::read_dir(platform_dir).map_err(|_| {
        format!(
            "Missing artifact directory for required platform \"{platform}\": {}",
            platform_dir.display()
        )
    })?;
    let mut file_names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("Failed to read directory entry: {err}"))?;
        if entry.path().is_file()
            && let Some(name) = entry.file_name().to_str()
        {
            file_names.push(name.to_string());
        }
    }
    let matching: Vec<&String> = file_names
        .iter()
        .filter(|name| name.ends_with(suffix))
        .collect();
    if matching.len() != 1 {
        return Err(format!(
            "Expected exactly one {suffix} updater artifact for \"{platform}\" in {}, found {}",
            platform_dir.display(),
            matching.len()
        ));
    }
    let artifact_name = matching[0].clone();
    let artifact_path = platform_dir.join(&artifact_name);
    let bytes = fs::metadata(&artifact_path)
        .map_err(|err| format!("Failed to stat {}: {err}", artifact_path.display()))?
        .len();
    if bytes == 0 {
        return Err(format!(
            "Updater artifact is empty for \"{platform}\": {}",
            artifact_path.display()
        ));
    }
    let sig_name = format!("{artifact_name}.sig");
    if !file_names.contains(&sig_name) {
        return Err(format!(
            "Missing signature file \"{sig_name}\" for platform \"{platform}\" in {}",
            platform_dir.display()
        ));
    }
    let sig_path = platform_dir.join(&sig_name);
    let raw_sig = fs::read_to_string(&sig_path)
        .map_err(|err| format!("Failed to read {}: {err}", sig_path.display()))?;
    if raw_sig.trim_start().starts_with("untrusted comment:") {
        return Err(format!(
            "Invalid minisign signature for \"{platform}\": plaintext minisign .sig is not accepted in Tauri updater manifests; expected base64-wrapped Tauri signature"
        ));
    }
    verify_sig::verify_artifact_signature(public_key, &artifact_path, &sig_path)
        .map_err(|err| format!("Invalid minisign signature: {err}"))?;
    let normalized_sig: String = raw_sig.chars().filter(|ch| !ch.is_whitespace()).collect();
    let sha256 = compute_file_sha256(&artifact_path)?;
    if file_names.iter().any(|name| name == "SHA256SUMS") {
        let sums_raw = fs::read_to_string(platform_dir.join("SHA256SUMS"))
            .map_err(|err| format!("Failed to read SHA256SUMS for \"{platform}\": {err}"))?;
        let sums = parse_sha256_sums(&sums_raw)?;
        let recorded = sums.get(&artifact_name).ok_or_else(|| {
            format!("Missing SHA256SUMS entry for \"{artifact_name}\" ({platform})")
        })?;
        if recorded != &sha256 {
            return Err(format!(
                "SHA-256 mismatch for \"{artifact_name}\" ({platform}): expected {recorded}, computed {sha256}"
            ));
        }
    }
    let url = build_download_url(normalized_base_url, &artifact_name)?;
    Ok((
        ManifestChecksum {
            platform: platform.to_string(),
            artifact: artifact_name,
            bytes,
            sha256,
        },
        PlatformEntry {
            signature: normalized_sig,
            url,
        },
    ))
}

/// Aggregates all four desktop platforms into a deterministic Tauri v2 update manifest.
pub fn build_update_manifest(
    opts: &BuildManifestOptions<'_>,
) -> Result<UpdateManifestResult, String> {
    if !is_valid_semver(opts.version) {
        return Err(format!(
            "Invalid SemVer version \"{}\". Expected a SemVer string without leading \"v\".",
            opts.version
        ));
    }
    if !is_valid_iso8601_utc(opts.pub_date) {
        return Err(format!(
            "Invalid ISO-8601 UTC pub_date \"{}\". Expected format YYYY-MM-DDTHH:mm:ssZ.",
            opts.pub_date
        ));
    }
    let normalized_base_url = validate_https_base_url(opts.base_url)?;

    let mut platforms = BTreeMap::new();
    let mut checksums = Vec::with_capacity(REQUIRED_PLATFORMS.len());
    let mut seen_assets: HashMap<String, &str> = HashMap::new();
    for platform in REQUIRED_PLATFORMS {
        let (checksum, entry) = collect_platform_entry(
            platform,
            &opts.artifacts_dir.join(platform),
            &normalized_base_url,
            opts.public_key,
        )?;
        if let Some(previous) = seen_assets.insert(checksum.artifact.clone(), platform) {
            return Err(format!(
                "Duplicate release asset filename \"{}\" shared by \"{previous}\" and \"{platform}\"",
                checksum.artifact
            ));
        }
        platforms.insert(platform.to_string(), entry);
        checksums.push(checksum);
    }
    checksums.sort_by(|left, right| left.artifact.cmp(&right.artifact));
    let manifest = UpdateManifest {
        version: opts.version.to_string(),
        notes: opts.notes.to_string(),
        pub_date: opts.pub_date.to_string(),
        platforms,
    };
    let json = serde_json::to_string_pretty(&manifest)
        .map_err(|err| format!("Failed to serialize latest.json: {err}"))?;
    Ok(UpdateManifestResult {
        manifest,
        json: format!("{json}\n"),
        checksums,
    })
}

/// Builds and writes `latest.json` plus an optional combined `SHA256SUMS` file.
pub fn write_update_manifest(
    opts: &BuildManifestOptions<'_>,
    output_path: &Path,
    checksums_output_path: Option<&Path>,
) -> Result<UpdateManifestResult, String> {
    let result = build_update_manifest(opts)?;
    if let Some(parent) = output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create {}: {err}", parent.display()))?;
    }
    fs::write(output_path, &result.json)
        .map_err(|err| format!("Failed to write {}: {err}", output_path.display()))?;
    if let Some(sums_path) = checksums_output_path {
        if let Some(parent) = sums_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create {}: {err}", parent.display()))?;
        }
        let lines = result
            .checksums
            .iter()
            .map(|item| format!("{}  {}", item.sha256, item.artifact))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(sums_path, format!("{lines}\n"))
            .map_err(|err| format!("Failed to write {}: {err}", sums_path.display()))?;
    }
    Ok(result)
}

/// Runs the `build-update-manifest` CLI subcommand.
pub fn run_build_update_manifest(flags: &BuildUpdateManifestCliArgs) -> Result<(), String> {
    let public_key = if let Some(raw) = flags.pubkey.as_deref() {
        verify_sig::parse_public_key(raw)?
    } else {
        verify_sig::load_pubkey_from_tauri_config(&flags.tauri_config)?
    };
    let notes = if let Some(notes_file) = flags.notes_file.as_deref() {
        fs::read_to_string(notes_file)
            .map_err(|err| format!("Failed to read notes file {}: {err}", notes_file.display()))?
    } else {
        flags.notes.clone()
    };
    let pub_date = flags
        .pub_date
        .clone()
        .unwrap_or_else(|| Timestamp::now().strftime("%Y-%m-%dT%H:%M:%SZ").to_string());
    let result = write_update_manifest(
        &BuildManifestOptions {
            version: &flags.version,
            notes: &notes,
            pub_date: &pub_date,
            base_url: &flags.base_url,
            artifacts_dir: &flags.artifacts_dir,
            public_key: &public_key,
        },
        &flags.output,
        flags.checksums_output.as_deref(),
    )?;
    println!(
        "Generated {} for v{} covering {}.",
        flags.output.display(),
        result.manifest.version,
        REQUIRED_PLATFORMS.join(", "),
    );
    Ok(())
}
