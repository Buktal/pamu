//! Cryptographic Ed25519 verification of Tauri updater artifacts using `minisign-verify`.
//!
//! Streams release artifacts in fixed-size chunks through the BLAKE2b prehash verifier and
//! rejects legacy non-prehashed signatures fail-closed so unbounded artifact reads never occur.

use std::{fs::File, io::Read, path::Path};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
use minisign_verify::{Error as MinisignError, PublicKey, Signature};
use serde::Deserialize;

/// Chunk size used when streaming artifact bytes through the BLAKE2b prehash verifier.
const STREAM_BUFFER_BYTES: usize = 64 * 1024;

/// Strongly typed projection of `tauri.conf.json` for extracting `plugins.updater.pubkey`.
#[derive(Deserialize)]
struct TauriUpdaterConfigFile {
    plugins: TauriPluginsConfig,
}

/// Strongly typed `plugins` section inside `tauri.conf.json`.
#[derive(Deserialize)]
struct TauriPluginsConfig {
    updater: TauriUpdaterPluginConfig,
}

/// Strongly typed `plugins.updater` section inside `tauri.conf.json`.
#[derive(Deserialize)]
struct TauriUpdaterPluginConfig {
    pubkey: String,
}

/// Strictly parses a Tauri v2 base64-wrapped minisign Ed25519 public key box from `tauri.conf.json`.
pub fn parse_tauri_base64_pubkey(raw_pubkey: &str) -> Result<PublicKey, String> {
    if raw_pubkey.trim().is_empty() {
        return Err("tauri.conf.json plugins.updater.pubkey is missing or empty".to_string());
    }
    let normalized: String = raw_pubkey
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    let decoded_bytes = BASE64_STANDARD
        .decode(&normalized)
        .map_err(|_| "tauri.conf.json plugins.updater.pubkey is not valid base64".to_string())?;
    let decoded = String::from_utf8(decoded_bytes).map_err(|_| {
        "tauri.conf.json plugins.updater.pubkey must decode to a minisign public key block"
            .to_string()
    })?;
    PublicKey::decode(decoded.trim())
        .map_err(|err| format!("tauri.conf.json plugins.updater.pubkey is invalid: {err}"))
}

/// Parses a minisign public key from raw base64, plaintext `minisign.pub`, or Tauri base64-wrapped text.
pub fn parse_public_key(raw: &str) -> Result<PublicKey, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Minisign public key is empty".to_string());
    }
    if trimmed.contains('\n') {
        return PublicKey::decode(trimmed)
            .map_err(|err| format!("Failed to decode minisign public key box: {err}"));
    }
    if let Ok(pubkey) = parse_tauri_base64_pubkey(trimmed) {
        return Ok(pubkey);
    }
    let compact: String = trimmed.chars().filter(|ch| !ch.is_whitespace()).collect();
    PublicKey::from_base64(&compact)
        .map_err(|err| format!("Failed to decode minisign public key: {err}"))
}

/// Loads `plugins.updater.pubkey` from a Tauri configuration JSON file via typed deserialization.
pub fn load_pubkey_from_tauri_config(config_path: &Path) -> Result<PublicKey, String> {
    let content = std::fs::read_to_string(config_path).map_err(|err| {
        format!(
            "Failed to read Tauri config at {}: {err}",
            config_path.display()
        )
    })?;
    let config: TauriUpdaterConfigFile = serde_json::from_str(&content).map_err(|err| {
        format!(
            "Failed to parse plugins.updater.pubkey from Tauri config {}: {err}",
            config_path.display()
        )
    })?;
    parse_tauri_base64_pubkey(&config.plugins.updater.pubkey)
}

/// Parses a minisign `.sig` payload from Tauri's base64-wrapped box or plaintext 4-line box.
pub fn parse_signature(raw: &str) -> Result<Signature, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Minisign signature payload is empty".to_string());
    }
    if trimmed.starts_with("untrusted comment:") {
        return Signature::decode(trimmed)
            .map_err(|err| format!("Failed to decode minisign signature: {err}"));
    }

    let compact: String = trimmed.chars().filter(|ch| !ch.is_whitespace()).collect();
    let decoded_bytes = BASE64_STANDARD
        .decode(&compact)
        .map_err(|err| format!("Invalid base64 in minisign signature: {err}"))?;
    let decoded_text = String::from_utf8(decoded_bytes)
        .map_err(|err| format!("Minisign signature base64 payload is not valid UTF-8: {err}"))?;
    Signature::decode(decoded_text.trim())
        .map_err(|err| format!("Failed to decode minisign signature box: {err}"))
}

/// Cryptographically verifies `artifact_path` against a prehashed `sig_path` using `public_key`.
pub fn verify_artifact_signature(
    public_key: &PublicKey,
    artifact_path: &Path,
    sig_path: &Path,
) -> Result<(), String> {
    let sig_raw = std::fs::read_to_string(sig_path).map_err(|err| {
        format!(
            "Failed to read signature file {}: {err}",
            sig_path.display()
        )
    })?;
    let signature = parse_signature(&sig_raw)?;

    let mut verifier = match public_key.verify_stream(&signature) {
        Ok(verifier) => verifier,
        Err(MinisignError::UnsupportedLegacyMode) => {
            return Err(format!(
                "Rejected legacy non-prehashed minisign signature for {}: Tauri v2 requires prehashed Ed25519 signatures",
                artifact_path.display()
            ));
        }
        Err(err) => {
            return Err(format!(
                "Cryptographic signature verification failed for {}: {err}",
                artifact_path.display()
            ));
        }
    };

    let mut file = File::open(artifact_path)
        .map_err(|err| format!("Failed to open artifact {}: {err}", artifact_path.display()))?;
    let mut buffer = [0u8; STREAM_BUFFER_BYTES];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| format!("Failed to read artifact {}: {err}", artifact_path.display()))?;
        if read == 0 {
            break;
        }
        verifier.update(&buffer[..read]);
    }
    verifier.finalize().map_err(|err| {
        format!(
            "Cryptographic signature verification failed for {}: {err}",
            artifact_path.display()
        )
    })
}
