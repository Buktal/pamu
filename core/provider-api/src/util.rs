//! Shared cross-crate utilities used by the orchestration core, protocol adapters, and desktop shell:
//! RFC 4648 base64 encoding/decoding, SHA-256 hex digesting, Windows subprocess creation flags,
//! outer-quote normalization, host `PATH` executable discovery, native inline image MIME detection,
//! and canonical path containment.

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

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

/// Windows `CreateProcess` flag (`CREATE_NO_WINDOW`) suppressing transient console windows
/// when spawning background CLI subprocesses.
pub const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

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
        .map_err(|_| "无效的 Base64 编码".to_string())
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

/// Trims surrounding whitespace and at most one matching pair of outer single or double quotes.
pub fn strip_outer_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .or_else(|| {
            trimmed
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .unwrap_or(trimmed)
        .trim()
}

/// Resolves an executable command name or explicit path on the local host (`PATH` / `PATHEXT` via `which`).
pub fn find_executable_in_path(candidate: &str) -> Option<PathBuf> {
    which::which(candidate).ok()
}

/// Returns whether `mime_type` is a natively inlineable raster image across core providers.
pub fn is_native_inline_image(mime_type: &str) -> bool {
    matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Verifies that a canonical target path stays strictly inside `canonical_root` without matching sibling prefixes.
/// Applies case-insensitive, separator-normalized matching on Windows after stripping `\\?\` verbatim prefixes.
pub fn is_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    #[cfg(not(windows))]
    {
        candidate.starts_with(canonical_root)
    }
    #[cfg(windows)]
    {
        let normalize = |path: &Path| {
            dunce::simplified(path)
                .to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_lowercase()
        };
        let root_str = normalize(canonical_root);
        let cand_str = normalize(candidate);
        cand_str == root_str
            || cand_str
                .strip_prefix(&root_str)
                .is_some_and(|rest| rest.starts_with('\\'))
    }
}

/// Error returned by [`read_bounded_regular_file`].
#[derive(Debug)]
pub enum BoundedFileReadError {
    Io(io::Error),
    NotRegularFile,
    TooLarge,
}

/// Opens a regular file once, rejects non-regular targets, and reads at most `max_bytes` bytes.
pub fn read_bounded_regular_file(
    path: &Path,
    max_bytes: u64,
) -> Result<Vec<u8>, BoundedFileReadError> {
    let file = File::open(path).map_err(BoundedFileReadError::Io)?;
    if !file.metadata().map_err(BoundedFileReadError::Io)?.is_file() {
        return Err(BoundedFileReadError::NotRegularFile);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(BoundedFileReadError::Io)?;
    if bytes.len() as u64 > max_bytes {
        return Err(BoundedFileReadError::TooLarge);
    }
    Ok(bytes)
}

/// Returns whether `meta` (obtained via `symlink_metadata`) represents a POSIX symlink or Windows NTFS reparse point.
pub fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Resolves existing path aliases and normalizes missing trailing components without hiding I/O errors.
pub fn canonicalize_future_path(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let mut cursor = absolute.as_path();
    let mut tail = Vec::new();
    loop {
        match dunce::canonicalize(cursor) {
            Ok(mut resolved) => {
                for component in tail.into_iter().rev() {
                    if component == ".." {
                        resolved.pop();
                    } else if component != "." {
                        resolved.push(component);
                    }
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let Some(component) = cursor.components().next_back() else {
                    return Err(error);
                };
                let Some(parent) = cursor.parent() else {
                    return Err(error);
                };
                tail.push(component.as_os_str().to_os_string());
                cursor = parent;
            }
            Err(error) => return Err(error),
        }
    }
}
