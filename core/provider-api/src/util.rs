//! Shared cross-crate pure contract utilities used by the orchestration core, protocol adapters,
//! and desktop shell: serde patch helpers, RFC 4648 base64 encoding/decoding, SHA-256 hex
//! digesting, and native inline image MIME detection.

use std::collections::HashSet;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

use crate::{ProviderEnvVarEntry, is_valid_env_var_name, is_valid_secret_ref};

/// Maximum UTF-8 byte length permitted for one non-sensitive environment variable or HTTP header value.
pub const MAX_ENV_VAR_VALUE_BYTES: usize = 8192;

/// Validates a slice of persisted `ProviderEnvVarEntry` records against count, identifier,
/// case-insensitive uniqueness, secret-safety, and value-byte limits.
pub fn validate_provider_env_entries(
    entries: &[ProviderEnvVarEntry],
    max_entries: usize,
    subject: &str,
) -> Result<(), String> {
    if entries.len() > max_entries {
        return Err(format!(
            "{subject} environment variable count cannot exceed {max_entries}"
        ));
    }
    let mut seen_names = HashSet::with_capacity(entries.len());
    for entry in entries {
        if !is_valid_env_var_name(&entry.name) {
            return Err(format!("Invalid environment variable name: {}", entry.name));
        }
        if !seen_names.insert(entry.name.to_ascii_uppercase()) {
            return Err(format!(
                "Duplicate environment variable name: {}",
                entry.name
            ));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err(format!(
                    "Sensitive environment variable {} must not store plaintext value",
                    entry.name
                ));
            }
            if let Some(secret_ref) = entry.secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err(format!(
                    "Invalid secret reference on sensitive environment variable {}",
                    entry.name
                ));
            }
        } else {
            if entry.secret_ref.is_some() {
                return Err(format!(
                    "Non-sensitive environment variable {} must not carry a secret reference",
                    entry.name
                ));
            }
            if entry
                .value
                .as_deref()
                .is_some_and(|v| v.contains('\0') || v.len() > MAX_ENV_VAR_VALUE_BYTES)
            {
                return Err(format!(
                    "Environment variable {} contains NUL byte or exceeds max length",
                    entry.name
                ));
            }
        }
    }
    Ok(())
}

/// Serde module distinguishing omitted JSON keys (`None`), explicit `null` (`Some(None)`),
/// and concrete values (`Some(Some(T))`) across patch DTOs.
pub mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    /// Serializes `Some(inner)` so `Some(None)` emits explicit `null` when paired with `skip_serializing_if`.
    pub fn serialize<T, S>(value: &Option<Option<T>>, serializer: S) -> Result<S::Ok, S::Error>
    where
        T: Serialize,
        S: Serializer,
    {
        match value {
            Some(inner) => inner.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    /// Deserializes a JSON patch field preserving explicit `null` as `Some(None)`.
    pub fn deserialize<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
    where
        T: Deserialize<'de>,
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

/// Encodes raw bytes into standard RFC 4648 base64 with `=` padding.
pub fn encode_base64(input: &[u8]) -> String {
    STANDARD.encode(input)
}

/// Error returned when decoding malformed RFC 4648 base64 input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("Invalid Base64 encoding")]
pub struct Base64DecodeError;

/// Decodes a standard RFC 4648 base64 string (ignoring ASCII whitespace) into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, Base64DecodeError> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    STANDARD.decode(&cleaned).map_err(|_| Base64DecodeError)
}

/// Formats an arbitrary byte slice as a lowercase hexadecimal string.
pub fn format_hex_lower(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Computes the standard FIPS 180-4 lowercase 64-character SHA-256 hexadecimal digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format_hex_lower(&digest)
}

/// Returns whether `mime_type` is a natively inlineable raster image across core providers.
pub fn is_native_inline_image(mime_type: &str) -> bool {
    matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}
