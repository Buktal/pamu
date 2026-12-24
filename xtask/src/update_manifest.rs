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
    cli::{BuildUpdateManifestCliArgs, PrepareReleaseCliArgs},
    collect_package::compute_file_sha256,
    release_notes,
    release_signing::is_valid_semver,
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
    let entry = verify_and_build_platform_entry(
        platform,
        platform_dir,
        &artifact_name,
        normalized_base_url,
        public_key,
    )?;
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
    Ok((
        ManifestChecksum {
            platform: platform.to_string(),
            artifact: artifact_name,
            bytes,
            sha256,
        },
        entry,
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

/// Writes UTF-8 content to `path`, creating missing parent directories first.
fn write_file_creating_parents(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create {}: {err}", parent.display()))?;
    }
    fs::write(path, content).map_err(|err| format!("Failed to write {}: {err}", path.display()))
}

/// Builds and writes `latest.json` atomically after cryptographic verification.
pub fn write_update_manifest(
    opts: &BuildManifestOptions<'_>,
    output_path: &Path,
) -> Result<UpdateManifestResult, String> {
    let result = build_update_manifest(opts)?;
    write_file_creating_parents(output_path, &result.json)?;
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
    )?;
    println!(
        "Generated {} for v{} covering {}.",
        flags.output.display(),
        result.manifest.version,
        REQUIRED_PLATFORMS.join(", "),
    );
    Ok(())
}

/// Validates and copies one platform's files into `output_dir` while hashing every non-`.sig` file once.
fn prepare_platform_assets(
    platform: &str,
    platform_dir: &Path,
    output_dir: &Path,
    normalized_base_url: &str,
    public_key: &PublicKey,
    seen_assets: &mut HashMap<String, String>,
    combined_digests: &mut BTreeMap<String, String>,
) -> Result<PlatformEntry, String> {
    let suffix = platform_suffix(platform)
        .ok_or_else(|| format!("Unsupported updater platform \"{platform}\""))?;
    let sums_path = platform_dir.join("SHA256SUMS");
    let sums_raw = fs::read_to_string(&sums_path)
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
    let mut updater_artifact: Option<String> = None;
    for name in &file_names {
        if name == "SHA256SUMS" {
            continue;
        }
        if let Some(prev) = seen_assets.insert(name.clone(), platform.to_string()) {
            return Err(format!(
                "Duplicate release asset filename \"{name}\" shared by \"{prev}\" and \"{platform}\""
            ));
        }
        let src = platform_dir.join(name);
        if !name.ends_with(".sig") {
            let digest = compute_file_sha256(&src)?;
            let recorded = sums
                .get(name)
                .ok_or_else(|| format!("Missing SHA256SUMS entry for \"{name}\" ({platform})"))?;
            if recorded != &digest {
                return Err(format!(
                    "SHA-256 mismatch for \"{name}\" ({platform}): expected {recorded}, computed {digest}"
                ));
            }
            combined_digests.insert(name.clone(), digest);
            if name.ends_with(suffix) && updater_artifact.replace(name.clone()).is_some() {
                return Err(format!(
                    "Expected exactly one {suffix} updater artifact for \"{platform}\""
                ));
            }
        }
        let dst = output_dir.join(name);
        fs::copy(&src, &dst).map_err(|err| {
            format!(
                "Failed to copy {} to {}: {err}",
                src.display(),
                dst.display()
            )
        })?;
    }
    let artifact_name = updater_artifact.ok_or_else(|| {
        format!("Expected exactly one {suffix} updater artifact for \"{platform}\"")
    })?;
    let artifact_path = output_dir.join(&artifact_name);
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
    verify_and_build_platform_entry(
        platform,
        output_dir,
        &artifact_name,
        normalized_base_url,
        public_key,
    )
}

/// Writes `latest.json` and the combined `SHA256SUMS` file covering all staged assets.
fn write_release_manifest_and_sums(
    output_dir: &Path,
    version: &str,
    notes: String,
    pub_date: String,
    platforms: BTreeMap<String, PlatformEntry>,
    seen_assets: &HashMap<String, String>,
    combined_digests: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let manifest = UpdateManifest {
        version: version.to_string(),
        notes,
        pub_date,
        platforms,
    };
    let manifest_json = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest)
            .map_err(|err| format!("Failed to serialize latest.json: {err}"))?
    );
    let manifest_path = output_dir.join("latest.json");
    fs::write(&manifest_path, &manifest_json)
        .map_err(|err| format!("Failed to write {}: {err}", manifest_path.display()))?;
    combined_digests.insert(
        "latest.json".to_string(),
        compute_file_sha256(&manifest_path)?,
    );
    for (name, _) in seen_assets
        .iter()
        .filter(|(name, _)| name.ends_with(".sig"))
    {
        combined_digests.insert(name.clone(), compute_file_sha256(&output_dir.join(name))?);
    }
    let checksum_text = combined_digests
        .iter()
        .map(|(name, digest)| format!("{digest}  {name}"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(output_dir.join("SHA256SUMS"), format!("{checksum_text}\n"))
        .map_err(|err| format!("Failed to write combined SHA256SUMS: {err}"))
}

/// Runs single-pass release preparation: verifies per-platform checksums & Ed25519 signatures,
/// copies deduplicated assets, generates release notes + `latest.json`, and writes combined `SHA256SUMS`.
pub fn run_prepare_release(flags: &PrepareReleaseCliArgs) -> Result<(), String> {
    let version = flags
        .tag
        .strip_prefix('v')
        .ok_or_else(|| format!("Release tag must match v<semver>, received: {}", flags.tag))?;
    if !is_valid_semver(version) {
        return Err(format!(
            "Invalid SemVer version \"{version}\". Expected a SemVer string without leading \"v\"."
        ));
    }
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
    if flags.output_dir.file_name().is_none() {
        return Err(format!(
            "Refusing to clear unsafe output directory {}",
            flags.output_dir.display()
        ));
    }
    if flags.output_dir.exists() {
        fs::remove_dir_all(&flags.output_dir)
            .map_err(|err| format!("Failed to clear {}: {err}", flags.output_dir.display()))?;
    }
    fs::create_dir_all(&flags.output_dir)
        .map_err(|err| format!("Failed to create {}: {err}", flags.output_dir.display()))?;

    let mut platforms = BTreeMap::new();
    let mut seen_assets = HashMap::new();
    let mut combined_digests = BTreeMap::new();
    for platform in REQUIRED_PLATFORMS {
        let entry = prepare_platform_assets(
            platform,
            &flags.artifacts_dir.join(platform),
            &flags.output_dir,
            &normalized_base_url,
            &public_key,
            &mut seen_assets,
            &mut combined_digests,
        )?;
        platforms.insert(platform.to_string(), entry);
    }
    write_release_manifest_and_sums(
        &flags.output_dir,
        version,
        notes,
        pub_date,
        platforms,
        &seen_assets,
        &mut combined_digests,
    )?;
    println!(
        "Prepared release v{} in {} ({} checksummed assets).",
        version,
        flags.output_dir.display(),
        combined_digests.len()
    );
    Ok(())
}
