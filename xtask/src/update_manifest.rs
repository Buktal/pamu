//! Single-pass release preparation and deterministic Tauri v2 updater manifest (`latest.json`)
//! builder across all four desktop targets, performing in-process Ed25519 verification via
//! `minisign-verify` and failing closed on any checksum, signature, duplicate, or missing-file anomaly.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::Path,
};

use jiff::Timestamp;
use minisign_verify::PublicKey;
use serde::Serialize;
use url::Url;

use crate::{
    cli::PrepareReleaseCliArgs,
    collect_package::{compute_file_sha256, reset_dir},
    release_notes,
    release_signing::parse_release_tag,
    verify_sig,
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

/// Mutable state shared while staging verified release assets into a single output directory.
struct ReleaseStaging<'a> {
    output_dir: &'a Path,
    normalized_base_url: &'a str,
    public_key: &'a PublicKey,
    seen_assets: HashMap<String, String>,
    combined_digests: BTreeMap<String, String>,
    platforms: BTreeMap<String, PlatformEntry>,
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

/// Validates an ISO-8601 UTC timestamp string (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`) without regex.
pub fn is_valid_iso8601_utc(pub_date: &str) -> bool {
    let Some(body) = pub_date.strip_suffix('Z') else {
        return false;
    };
    let date_time = match body.split_once('.') {
        Some((dt, f)) => {
            if f.is_empty() || f.len() > 3 || !f.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            dt
        }
        None => body,
    };
    let bytes = date_time.as_bytes();
    if bytes.len() != 19 {
        return false;
    }
    let seps_ok = bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':';
    let digits_ok = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
        .iter()
        .all(|&idx| bytes[idx].is_ascii_digit());
    seps_ok && digits_ok && pub_date.parse::<Timestamp>().is_ok()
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

/// Verifies a platform updater artifact's signature box and constructs its manifest entry.
fn verify_and_build_platform_entry(
    platform: &str,
    artifact_dir: &Path,
    artifact_name: &str,
    normalized_base_url: &str,
    public_key: &PublicKey,
) -> Result<PlatformEntry, String> {
    let artifact_path = artifact_dir.join(artifact_name);
    let sig_name = format!("{artifact_name}.sig");
    let sig_path = artifact_dir.join(&sig_name);
    let raw_sig = fs::read_to_string(&sig_path).map_err(|err| {
        format!(
            "Missing signature file \"{sig_name}\" for platform \"{platform}\" in {}: {err}",
            artifact_dir.display()
        )
    })?;
    if raw_sig.trim_start().starts_with("untrusted comment:") {
        return Err(format!(
            "Invalid minisign signature for \"{platform}\": plaintext minisign .sig is not accepted in Tauri updater manifests; expected base64-wrapped Tauri signature"
        ));
    }
    verify_sig::verify_artifact_signature(public_key, &artifact_path, &sig_path)
        .map_err(|err| format!("Invalid minisign signature: {err}"))?;
    let normalized_sig: String = raw_sig.chars().filter(|ch| !ch.is_whitespace()).collect();
    let url = build_download_url(normalized_base_url, artifact_name)?;
    Ok(PlatformEntry {
        signature: normalized_sig,
        url,
    })
}

/// Validates and copies one platform's files into `staging.output_dir`, hashing each file once.
fn prepare_platform_assets(
    staging: &mut ReleaseStaging<'_>,
    platform: &str,
    platform_dir: &Path,
) -> Result<(), String> {
    let suffix = platform_suffix(platform)
        .ok_or_else(|| format!("Unsupported updater platform \"{platform}\""))?;
    let sums_raw = fs::read_to_string(platform_dir.join("SHA256SUMS"))
        .map_err(|err| format!("Missing SHA256SUMS for \"{platform}\": {err}"))?;
    let sums = parse_sha256_sums(&sums_raw)?;
    let mut file_names = Vec::new();
    for entry in fs::read_dir(platform_dir)
        .map_err(|err| format!("Missing artifact directory for \"{platform}\": {err}"))?
    {
        let entry = entry.map_err(|err| format!("Failed to read directory entry: {err}"))?;
        if entry.path().is_file()
            && let Some(name) = entry.file_name().to_str()
        {
            file_names.push(name.to_string());
        }
    }
    file_names.sort();
    let mut verified_files = HashSet::new();
    let mut updater_artifact: Option<String> = None;
    for name in &file_names {
        if name == "SHA256SUMS" {
            continue;
        }
        if let Some(prev) = staging
            .seen_assets
            .insert(name.clone(), platform.to_string())
        {
            return Err(format!(
                "Duplicate release asset filename \"{name}\" shared by \"{prev}\" and \"{platform}\""
            ));
        }
        let src = platform_dir.join(name);
        let is_sig = name.ends_with(".sig");
        if !is_sig || sums.contains_key(name) {
            let digest = compute_file_sha256(&src)?;
            let recorded = sums
                .get(name)
                .ok_or_else(|| format!("Missing SHA256SUMS entry for \"{name}\" ({platform})"))?;
            if recorded != &digest {
                return Err(format!(
                    "SHA-256 mismatch for \"{name}\" ({platform}): expected {recorded}, computed {digest}"
                ));
            }
            verified_files.insert(name.as_str());
            staging.combined_digests.insert(name.clone(), digest);
            if !is_sig && name.ends_with(suffix) && updater_artifact.replace(name.clone()).is_some()
            {
                return Err(format!(
                    "Expected exactly one {suffix} updater artifact for \"{platform}\""
                ));
            }
        }
        let dst = staging.output_dir.join(name);
        fs::copy(&src, &dst).map_err(|err| {
            format!(
                "Failed to copy {} to {}: {err}",
                src.display(),
                dst.display()
            )
        })?;
    }
    for expected in sums.keys() {
        if !verified_files.contains(expected.as_str()) {
            return Err(format!(
                "Missing file \"{expected}\" listed in SHA256SUMS for \"{platform}\""
            ));
        }
    }
    let artifact_name = updater_artifact.ok_or_else(|| {
        format!("Expected exactly one {suffix} updater artifact for \"{platform}\"")
    })?;
    let artifact_path = staging.output_dir.join(&artifact_name);
    if fs::metadata(&artifact_path)
        .map_err(|err| format!("Failed to stat {}: {err}", artifact_path.display()))?
        .len()
        == 0
    {
        return Err(format!(
            "Updater artifact is empty for \"{platform}\": {}",
            artifact_path.display()
        ));
    }
    let entry = verify_and_build_platform_entry(
        platform,
        staging.output_dir,
        &artifact_name,
        staging.normalized_base_url,
        staging.public_key,
    )?;
    staging.platforms.insert(platform.to_string(), entry);
    Ok(())
}

/// Writes `latest.json` and the combined `SHA256SUMS` file covering all staged assets.
fn write_release_manifest_and_sums(
    staging: &mut ReleaseStaging<'_>,
    version: &str,
    notes: String,
    pub_date: String,
) -> Result<(), String> {
    let manifest = UpdateManifest {
        version: version.to_string(),
        notes,
        pub_date,
        platforms: std::mem::take(&mut staging.platforms),
    };
    let manifest_json = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest)
            .map_err(|err| format!("Failed to serialize latest.json: {err}"))?
    );
    let manifest_path = staging.output_dir.join("latest.json");
    fs::write(&manifest_path, &manifest_json)
        .map_err(|err| format!("Failed to write {}: {err}", manifest_path.display()))?;
    staging.combined_digests.insert(
        "latest.json".to_string(),
        compute_file_sha256(&manifest_path)?,
    );
    let unhashed_sigs: Vec<String> = staging
        .seen_assets
        .keys()
        .filter(|name| name.ends_with(".sig") && !staging.combined_digests.contains_key(*name))
        .cloned()
        .collect();
    for name in unhashed_sigs {
        let digest = compute_file_sha256(&staging.output_dir.join(&name))?;
        staging.combined_digests.insert(name, digest);
    }
    let checksum_text = staging
        .combined_digests
        .iter()
        .map(|(name, digest)| format!("{digest}  {name}"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(
        staging.output_dir.join("SHA256SUMS"),
        format!("{checksum_text}\n"),
    )
    .map_err(|err| format!("Failed to write combined SHA256SUMS: {err}"))
}

/// Runs single-pass release preparation: verifies per-platform checksums & Ed25519 signatures,
/// copies deduplicated assets, generates release notes + `latest.json`, and writes combined `SHA256SUMS`.
pub fn run_prepare_release(flags: &PrepareReleaseCliArgs) -> Result<(), String> {
    let version = parse_release_tag(&flags.tag)?.to_string();
    let pub_date = flags
        .pub_date
        .clone()
        .unwrap_or_else(|| Timestamp::now().strftime("%Y-%m-%dT%H:%M:%SZ").to_string());
    if !is_valid_iso8601_utc(&pub_date) {
        return Err(format!(
            "Invalid ISO-8601 UTC pub_date \"{pub_date}\". Expected format YYYY-MM-DDTHH:mm:ssZ."
        ));
    }
    let normalized_base_url = validate_https_base_url(&flags.base_url)?;
    let public_key = if let Some(raw) = flags.pubkey.as_deref() {
        verify_sig::parse_public_key(raw)?
    } else {
        verify_sig::load_pubkey_from_tauri_config(&flags.tauri_config)?
    };
    let notes = release_notes::generate_release_notes(
        &flags.repo,
        &flags.tag,
        &flags.cliff_config,
        Some(&flags.notes_output),
    )?;
    reset_dir(&flags.output_dir)?;

    let mut staging = ReleaseStaging {
        output_dir: &flags.output_dir,
        normalized_base_url: &normalized_base_url,
        public_key: &public_key,
        seen_assets: HashMap::new(),
        combined_digests: BTreeMap::new(),
        platforms: BTreeMap::new(),
    };
    for platform in REQUIRED_PLATFORMS {
        prepare_platform_assets(&mut staging, platform, &flags.artifacts_dir.join(platform))?;
    }
    write_release_manifest_and_sums(&mut staging, &version, notes, pub_date)?;
    println!(
        "Prepared release v{} in {} ({} checksummed assets).",
        version,
        flags.output_dir.display(),
        staging.combined_digests.len()
    );
    Ok(())
}
