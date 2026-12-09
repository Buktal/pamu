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
    pamu_provider_api::util::decode_base64(payload)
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

/// Identifies common inline media formats from leading file magic bytes.
fn sniff_magic_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 5 && &bytes[..5] == b"%PDF-" {
        return Some("application/pdf");
    }
    None
}

/// Maps common file extensions to MIME types for documents, images, code, and archives.
fn mime_from_extension(file_name: &str) -> Option<&'static str> {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "pdf" => Some("application/pdf"),
        "txt" | "log" | "env" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "json" | "jsonl" => Some("application/json"),
        "csv" => Some("text/csv"),
        "xml" => Some("application/xml"),
        "html" | "htm" => Some("text/html"),
        "css" => Some("text/css"),
        "js" | "mjs" | "cjs" => Some("text/javascript"),
        "ts" | "tsx" | "jsx" => Some("text/typescript"),
        "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "hpp" | "sh" | "ps1" | "toml"
        | "yaml" | "yml" | "sql" => Some("text/plain"),
        "zip" => Some("application/zip"),
        _ => None,
    }
}

/// Sanitizes an arbitrary filename to a safe basename without path separators or control characters.
pub(crate) fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw)
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\' && *ch != ':')
        .take(180)
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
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
    let inferred = match mime_type {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "application/json" => "json",
        _ => return None,
    };
    Some(inferred.to_string())
}

/// Validates that an attachment identifier contains only safe filename characters without traversal segments.
pub(crate) fn is_safe_attachment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
}
