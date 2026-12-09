//! 8 MiB hard-bounded read-only file preview under the unified workspace path boundary.
//! Uses streaming `Read::take` reads, NUL-byte + truncation-tolerant UTF-8 binary detection
//! (trimming 1–3 incomplete trailing UTF-8 bytes at the read cap so split multi-byte CJK/emoji
//! characters are never misclassified as binary), base64 raster image delivery, and UTF-8 SVG text.

use std::{
    fs::{File, Metadata},
    io::{ErrorKind, Read},
    path::Path,
    time::UNIX_EPOCH,
};

use pamu_provider_api::util::{encode_base64, sha256_hex};

use crate::RuntimeError;

use super::{
    WorkspaceFilePreview, WorkspaceLineEnding, canonicalize_workspace_root,
    validate::{issue_to_runtime_error, resolve_workspace_path},
};

/// UTF-8 byte order mark sequence preserved across read-edit-write round trips.
pub(super) const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// Hard upper bound (8 MiB) on full text or raster image preview payloads.
pub const WORKSPACE_PREVIEW_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// Hard upper bound (2 MiB) on editable UTF-8 text files opened or saved in the desktop editor.
pub const WORKSPACE_EDIT_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum UTF-8 prefix bytes (256 KiB) returned when a text file exceeds the 8 MiB preview bound.
pub const WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES: usize = 256 * 1024;

/// Reads a bounded read-only preview of `relative_path` inside `workspace_root` with the production 8 MiB / 256 KiB limits.
pub(crate) fn read_workspace_file_preview(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    read_workspace_file_preview_with_limits(
        workspace_root,
        relative_path,
        WORKSPACE_PREVIEW_MAX_BYTES,
        WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    )
}

/// Reads a bounded read-only file preview using explicit size limits (for deterministic boundary tests).
pub(crate) fn read_workspace_file_preview_with_limits(
    workspace_root: &Path,
    relative_path: &str,
    max_bytes: u64,
    truncated_text_bytes: usize,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let resolved =
        resolve_workspace_path(&canonical_root, relative_path).map_err(issue_to_runtime_error)?;

    if !resolved.canonical_path.is_file() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotFile,
        ));
    }

    let file = File::open(&resolved.canonical_path).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
        } else {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        }
    })?;
    let metadata = file.metadata().map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
    })?;
    let reported_size = metadata.len();
    let modified_unix_ms = metadata_modified_unix_ms(&metadata);

    let extension = extract_lowercase_extension(&resolved.canonical_path);

    if let Some(mime_type) = extension.as_deref().and_then(raster_image_mime_type) {
        return read_raster_image_preview(
            file,
            resolved.relative_path,
            mime_type.to_string(),
            reported_size,
            max_bytes,
        );
    }

    if reported_size > max_bytes {
        let mut prefix = Vec::with_capacity(truncated_text_bytes.min(64 * 1024));
        file.take(truncated_text_bytes as u64)
            .read_to_end(&mut prefix)
            .map_err(|_| {
                RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
            })?;
        return classify_text_or_binary(
            resolved.relative_path,
            &prefix,
            reported_size,
            true,
            max_bytes,
            extension,
            modified_unix_ms,
        );
    }

    // Stream at most `max_bytes + 1` bytes to remain resilient even if the file grows concurrently.
    let mut bytes = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        })?;

    if bytes.len() as u64 > max_bytes {
        let actual_size = reported_size.max(bytes.len() as u64);
        let slice_len = bytes.len().min(truncated_text_bytes);
        return classify_text_or_binary(
            resolved.relative_path,
            &bytes[..slice_len],
            actual_size,
            true,
            max_bytes,
            extension,
            modified_unix_ms,
        );
    }

    let actual_size = bytes.len() as u64;
    classify_text_or_binary(
        resolved.relative_path,
        &bytes,
        actual_size,
        false,
        max_bytes,
        extension,
        modified_unix_ms,
    )
}

/// Reads and base64-encodes a supported static raster image when within `max_bytes`, otherwise returns `TooLargeImage`.
fn read_raster_image_preview(
    file: File,
    relative_path: String,
    mime_type: String,
    reported_size: u64,
    max_bytes: u64,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    if reported_size > max_bytes {
        return Ok(WorkspaceFilePreview::TooLargeImage {
            relative_path,
            mime_type,
            byte_length: reported_size,
            limit_bytes: max_bytes,
        });
    }

    let mut bytes = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        })?;

    if bytes.len() as u64 > max_bytes {
        return Ok(WorkspaceFilePreview::TooLargeImage {
            relative_path,
            mime_type,
            byte_length: reported_size.max(bytes.len() as u64),
            limit_bytes: max_bytes,
        });
    }

    let byte_length = bytes.len() as u64;
    let data_base64 = encode_base64(&bytes);
    Ok(WorkspaceFilePreview::Image {
        relative_path,
        mime_type,
        byte_length,
        data_base64,
    })
}

/// Classifies a bounded byte buffer as UTF-8 text or binary using NUL check + truncation-tolerant UTF-8 decoding.
fn classify_text_or_binary(
    relative_path: String,
    bytes: &[u8],
    total_byte_length: u64,
    truncated: bool,
    limit_bytes: u64,
    extension: Option<String>,
    modified_unix_ms: Option<i64>,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    if bytes.contains(&0) {
        let mime_type = extension
            .as_deref()
            .and_then(binary_hint_mime_type)
            .map(str::to_string);
        return Ok(WorkspaceFilePreview::Binary {
            relative_path,
            byte_length: total_byte_length,
            extension,
            mime_type,
        });
    }

    let decoded = match std::str::from_utf8(bytes) {
        Ok(text) => Some(text),
        // When the read stopped at the truncation cap, trim trailing 1–3 incomplete UTF-8 continuation bytes.
        Err(error) if truncated && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).ok()
        }
        Err(_) => None,
    };

    let Some(text) = decoded else {
        let mime_type = extension
            .as_deref()
            .and_then(binary_hint_mime_type)
            .map(str::to_string);
        return Ok(WorkspaceFilePreview::Binary {
            relative_path,
            byte_length: total_byte_length,
            extension,
            mime_type,
        });
    };

    let has_utf8_bom = bytes.starts_with(&UTF8_BOM_BYTES);
    // Strip the leading UTF-8 BOM from preview text while preserving `has_utf8_bom` so saves restore it cleanly.
    let display_text = if has_utf8_bom {
        text.strip_prefix('\u{FEFF}').unwrap_or(text)
    } else {
        text
    };
    let line_ending = detect_line_ending(display_text);
    let revision = (!truncated).then(|| sha256_hex(bytes));

    Ok(WorkspaceFilePreview::Text {
        relative_path,
        content: display_text.to_string(),
        byte_length: total_byte_length,
        line_count: display_text.lines().count(),
        truncated,
        limit_bytes,
        extension,
        revision,
        modified_unix_ms,
        has_utf8_bom,
        line_ending,
    })
}

/// Converts a file metadata modification timestamp into UTC epoch milliseconds when available.
pub(super) fn metadata_modified_unix_ms(metadata: &Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
}

/// Detects the dominant line ending convention (`lf` vs `crlf`) in a decoded UTF-8 text string.
pub(super) fn detect_line_ending(text: &str) -> WorkspaceLineEnding {
    let bytes = text.as_bytes();
    let mut crlf_count = 0usize;
    let mut lf_only_count = 0usize;
    for (idx, &byte) in bytes.iter().enumerate() {
        if byte == b'\n' {
            if idx > 0 && bytes[idx - 1] == b'\r' {
                crlf_count += 1;
            } else {
                lf_only_count += 1;
            }
        }
    }
    if crlf_count > 0 && crlf_count >= lf_only_count {
        WorkspaceLineEnding::Crlf
    } else {
        WorkspaceLineEnding::Lf
    }
}

/// Extracts a lowercase file extension without leading dot, if present and valid UTF-8.
fn extract_lowercase_extension(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(str::to_lowercase)
}

/// Maps supported static raster image extensions to their MIME types (SVG is intentionally handled as text).
fn raster_image_mime_type(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Provides optional MIME hints for common non-text binary file extensions.
fn binary_hint_mime_type(ext: &str) -> Option<&'static str> {
    match ext {
        "pdf" => Some("application/pdf"),
        "zip" => Some("application/zip"),
        "gz" | "tgz" => Some("application/gzip"),
        "wasm" => Some("application/wasm"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "ttf" => Some("font/ttf"),
        "otf" => Some("font/otf"),
        "woff" => Some("font/woff"),
        "woff2" => Some("font/woff2"),
        "sqlite" | "sqlite3" | "db" => Some("application/vnd.sqlite3"),
        _ => None,
    }
}
