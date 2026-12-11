//! Shared cross-crate utilities used by the orchestration core, protocol adapters, and desktop shell:
//! RFC 4648 base64 encoding/decoding, SHA-256 hex digesting, Windows subprocess creation flags,
//! outer-quote normalization, host `PATH` executable discovery, native inline image MIME detection,
//! and canonical path containment.

use std::{
    env,
    fmt::Write as _,
    fs, io,
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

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
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02x}");
    }
    out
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

/// Resolves an executable command name or explicit path on the local host (`PATH` / `PATHEXT` on Windows,
/// direct path or `PATH` on Unix).
pub fn find_executable_in_path(candidate: &str) -> Option<PathBuf> {
    let candidate_path = Path::new(candidate);
    if candidate_path.is_absolute()
        || candidate.contains(std::path::MAIN_SEPARATOR)
        || candidate.contains('/')
    {
        return candidate_path
            .is_file()
            .then(|| candidate_path.to_path_buf());
    }

    let path_var = env::var_os("PATH")?;
    #[cfg(windows)]
    let extensions: Vec<String> = env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .filter(|ext| !ext.trim().is_empty())
        .map(|ext| ext.trim().to_string())
        .collect();

    for dir in env::split_paths(&path_var) {
        let direct = dir.join(candidate);
        if direct.is_file() {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            if candidate_path.extension().is_none() {
                for ext in &extensions {
                    let with_ext = dir.join(format!("{candidate}{ext}"));
                    if with_ext.is_file() {
                        return Some(with_ext);
                    }
                }
            }
        }
    }
    None
}

/// Returns whether `mime_type` is a natively inlineable raster image across core providers.
pub fn is_native_inline_image(mime_type: &str) -> bool {
    matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Verifies that a canonical target path stays strictly inside `canonical_root` without matching sibling prefixes.
/// Applies case-insensitive prefix matching on Windows while requiring a path separator boundary.
pub fn is_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    #[cfg(not(windows))]
    {
        candidate.starts_with(canonical_root)
    }
    #[cfg(windows)]
    {
        if candidate.starts_with(canonical_root) {
            return true;
        }
        let root_str = canonical_root
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        let cand_str = candidate
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if cand_str == root_str {
            return true;
        }
        cand_str
            .strip_prefix(&root_str)
            .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
    }
}

/// Resolves existing path aliases and normalizes missing trailing components without hiding I/O errors.
pub fn canonicalize_future_path(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let mut cursor = absolute.as_path();
    let mut tail = Vec::new();
    loop {
        match fs::canonicalize(cursor) {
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
