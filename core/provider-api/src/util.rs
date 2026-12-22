//! Shared cross-crate pure contract utilities used by the orchestration core, protocol adapters,
//! and desktop shell: serde patch helpers, RFC 4648 base64 encoding/decoding, SHA-256 hex
//! digesting, and native inline image MIME detection.

use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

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

/// Decodes a standard RFC 4648 base64 string (ignoring ASCII whitespace) into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&cleaned)
        .map_err(|_| "Invalid Base64 encoding".to_string())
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
