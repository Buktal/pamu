//! Base64 decoding, MIME sniffing, and safe filename/ID helpers for managed attachments.
//! Re-exports shared RFC 4648 base64 encoding and native inline image checks from `pamu_provider_api::util`.

use std::path::Path;

pub(crate) use pamu_provider_api::util::{encode_base64, is_native_inline_image};

/// Decodes a standard base64 string (ignoring ASCII whitespace and optional data URL prefix) into raw bytes.
pub(crate) fn decode_base64(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    let payload = trimmed
        .split_once(";base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    pamu_provider_api::util::decode_base64(payload).map_err(|err| err.to_string())
}

/// Infers a canonical MIME type from optional explicit hint, magic header bytes, and file extension.
pub(crate) fn detect_mime_type(
    file_name: &str,
    explicit_hint: Option<&str>,
    head_bytes: &[u8],
) -> String {
    if let Some(sniffed) = sniff_magic_mime(head_bytes) {
        return sniffed.to_string();
    }
    if let Some(hint) = explicit_hint
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.contains('/'))
    {
        let normalized = hint
            .split(';')
            .next()
            .unwrap_or(hint)
            .trim()
            .to_ascii_lowercase();
        if normalized != "application/octet-stream" {
            return normalized;
        }
    }
    mime_from_extension(file_name)
        .unwrap_or("application/octet-stream")
        .to_string()
}

/// Identifies common inline media and PDF formats via magic-byte inspection (`infer`).
fn sniff_magic_mime(bytes: &[u8]) -> Option<&'static str> {
    let kind = infer::get(bytes)?;
    if kind.matcher_type() == infer::MatcherType::Image || kind.mime_type() == "application/pdf" {
        Some(kind.mime_type())
    } else {
        None
    }
}

/// Maps file extensions to MIME types (`mime_guess` with developer text overrides).
fn mime_from_extension(file_name: &str) -> Option<&'static str> {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "jsonl" => Some("application/json"),
        "ts" | "tsx" | "jsx" => Some("text/typescript"),
        "env" | "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "hpp" | "sh" | "ps1" | "toml"
        | "yaml" | "yml" | "sql" => Some("text/plain"),
        _ => mime_guess::from_path(file_name).first_raw(),
    }
}

/// Sanitizes an arbitrary filename to a cross-platform safe basename (`sanitize-filename`).
pub(crate) fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw)
        .trim();
    let sanitized = sanitize_filename::sanitize_with_options(
        base,
        sanitize_filename::Options {
            windows: true,
            truncate: false,
            replacement: "",
        },
    );
    let capped: String = sanitized.chars().take(180).collect();
    let trimmed = capped.trim().trim_matches('.');
    let re_sanitized = sanitize_filename::sanitize_with_options(
        trimmed,
        sanitize_filename::Options {
            windows: true,
            truncate: false,
            replacement: "",
        },
    );
    let final_name = re_sanitized.trim().trim_matches('.');
    if final_name.is_empty() {
        fallback.to_string()
    } else {
        final_name.to_string()
    }
}

/// Extracts a safe lowercase ASCII file extension (max 10 chars) suitable for claimed storage file names.
pub(crate) fn safe_extension(file_name: &str, mime_type: &str) -> Option<String> {
    if let Some(ext) = Path::new(file_name).extension().and_then(|e| e.to_str()) {
        let cleaned: String = ext
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(10)
            .collect();
        if !cleaned.is_empty() {
            return Some(cleaned.to_ascii_lowercase());
        }
    }
    if mime_type == "image/jpeg" {
        return Some("jpg".to_string());
    }
    mime_guess::get_mime_extensions_str(mime_type)
        .and_then(|exts| exts.first())
        .map(|ext| (*ext).to_string())
}

/// Validates that an attachment identifier contains only safe filename characters without
/// traversal segments, leading/trailing dots, or Windows reserved device names.
pub(crate) fn is_safe_attachment_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 128
        || id.contains("..")
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes[bytes.len() - 1].is_ascii_alphanumeric()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
    {
        return false;
    }
    sanitize_filename::sanitize_with_options(
        id,
        sanitize_filename::Options {
            windows: true,
            truncate: false,
            replacement: "",
        },
    ) == id
}

/// Validates that a staged attachment identifier uses the `pending-` prefix and never collides
/// with `.part` or `.meta.json` internal suffixes.
pub(crate) fn is_safe_staged_attachment_id(id: &str) -> bool {
    is_safe_attachment_id(id)
        && id.starts_with("pending-")
        && !id.ends_with(".part")
        && !id.ends_with(super::META_SUFFIX)
}
