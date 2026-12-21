//! Cryptographic Ed25519 verification of Tauri updater artifacts using `minisign-verify`.
//!
//! Supports both Tauri base64-wrapped minisign key/signature boxes and raw minisign files,
//! streaming large release artifacts in fixed-size chunks before checking the signature.

use std::{
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
use minisign_verify::{Error as MinisignError, PublicKey, Signature};

/// Chunk size used when streaming artifact bytes through the BLAKE2b prehash verifier.
const STREAM_BUFFER_BYTES: usize = 64 * 1024;

/// Source from which the minisign public key is loaded for `verify-sig`.
#[derive(Debug, PartialEq, Eq)]
pub enum PubkeySource {
    Inline(String),
    TauriConfig(PathBuf),
}

/// Parsed CLI options for `cargo xtask verify-sig`.
#[derive(Debug, PartialEq, Eq)]
pub struct VerifySigArgs {
    pub pubkey_source: PubkeySource,
    pub artifact: PathBuf,
    pub sig: PathBuf,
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

    let compact: String = trimmed.chars().filter(|ch| !ch.is_whitespace()).collect();
    if let Ok(decoded_bytes) = BASE64_STANDARD.decode(&compact)
        && let Ok(decoded_text) = String::from_utf8(decoded_bytes)
        && decoded_text.contains('\n')
    {
        return PublicKey::decode(decoded_text.trim())
            .map_err(|err| format!("Failed to decode base64-wrapped minisign public key: {err}"));
    }

    PublicKey::from_base64(&compact)
        .map_err(|err| format!("Failed to decode minisign public key: {err}"))
}

/// Loads `plugins.updater.pubkey` from a Tauri configuration JSON file.
pub fn load_pubkey_from_tauri_config(config_path: &Path) -> Result<PublicKey, String> {
    let content = std::fs::read_to_string(config_path).map_err(|err| {
        format!(
            "Failed to read Tauri config at {}: {err}",
            config_path.display()
        )
    })?;
    let json: serde_json::Value = serde_json::from_str(&content).map_err(|err| {
        format!(
            "Failed to parse Tauri config JSON at {}: {err}",
            config_path.display()
        )
    })?;
    let pubkey = json
        .pointer("/plugins/updater/pubkey")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            format!(
                "Missing string field plugins.updater.pubkey in {}",
                config_path.display()
            )
        })?;
    parse_public_key(pubkey)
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

/// Cryptographically verifies `artifact_path` against `sig_path` using `public_key`.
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

    match public_key.verify_stream(&signature) {
        Ok(mut verifier) => {
            let file = File::open(artifact_path).map_err(|err| {
                format!("Failed to open artifact {}: {err}", artifact_path.display())
            })?;
            let mut reader = BufReader::with_capacity(STREAM_BUFFER_BYTES, file);
            let mut buffer = [0u8; STREAM_BUFFER_BYTES];
            loop {
                let read = reader.read(&mut buffer).map_err(|err| {
                    format!("Failed to read artifact {}: {err}", artifact_path.display())
                })?;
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
        Err(MinisignError::UnsupportedLegacyMode) => {
            let payload = std::fs::read(artifact_path).map_err(|err| {
                format!("Failed to read artifact {}: {err}", artifact_path.display())
            })?;
            public_key
                .verify(&payload, &signature, true)
                .map_err(|err| {
                    format!(
                        "Cryptographic signature verification failed for {}: {err}",
                        artifact_path.display()
                    )
                })
        }
        Err(err) => Err(format!(
            "Cryptographic signature verification failed for {}: {err}",
            artifact_path.display()
        )),
    }
}

/// Parses CLI flags for `verify-sig`.
pub fn parse_cli_args(args: &[String]) -> Result<VerifySigArgs, String> {
    let mut pubkey = None;
    let mut tauri_config = None;
    let mut artifact = None;
    let mut sig = None;
    let mut index = 0;

    while index < args.len() {
        let flag = args[index].as_str();
        let next_value = |idx: usize, name: &str| -> Result<String, String> {
            args.get(idx + 1)
                .cloned()
                .ok_or_else(|| format!("Missing value for {name}"))
        };
        match flag {
            "--pubkey" => {
                pubkey = Some(next_value(index, "--pubkey")?);
                index += 2;
            }
            "--tauri-config" => {
                tauri_config = Some(PathBuf::from(next_value(index, "--tauri-config")?));
                index += 2;
            }
            "--artifact" => {
                artifact = Some(PathBuf::from(next_value(index, "--artifact")?));
                index += 2;
            }
            "--sig" => {
                sig = Some(PathBuf::from(next_value(index, "--sig")?));
                index += 2;
            }
            other => {
                return Err(format!(
                    "Unknown option \"{other}\" for verify-sig. Expected --pubkey, --tauri-config, --artifact, --sig."
                ));
            }
        }
    }

    let pubkey_source = match (pubkey, tauri_config) {
        (Some(_), Some(_)) => {
            return Err("Pass either --pubkey or --tauri-config, not both".to_string());
        }
        (None, None) => {
            return Err(
                "Either --pubkey <base64> or --tauri-config <path> is required".to_string(),
            );
        }
        (Some(raw), None) => PubkeySource::Inline(raw),
        (None, Some(path)) => PubkeySource::TauriConfig(path),
    };
    let artifact = artifact.ok_or_else(|| "--artifact <path> is required".to_string())?;
    let sig = sig.ok_or_else(|| "--sig <path> is required".to_string())?;
    Ok(VerifySigArgs {
        pubkey_source,
        artifact,
        sig,
    })
}

/// Runs the `verify-sig` CLI subcommand.
pub fn run_cli(args: &[String]) -> Result<(), String> {
    let parsed = parse_cli_args(args)?;
    let public_key = match &parsed.pubkey_source {
        PubkeySource::Inline(raw) => parse_public_key(raw)?,
        PubkeySource::TauriConfig(config_path) => load_pubkey_from_tauri_config(config_path)?,
    };
    verify_artifact_signature(&public_key, &parsed.artifact, &parsed.sig)
}
