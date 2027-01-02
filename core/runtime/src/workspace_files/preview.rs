//! Hard-bounded read-only file preview under the unified workspace path boundary (8 MiB text/image,
//! 25 MiB binary documents). Uses streaming `Read::take` reads, NUL-byte + truncation-tolerant UTF-8
//! decoding (trimming 1–3 incomplete trailing UTF-8 bytes at the read cap), `chardetng` +
//! `encoding_rs` read-only fallback for non-UTF-8 text without NUL bytes, base64 raster/document
//! delivery, and SVG text.

use std::{
    fs::{File, Metadata},
    io::{ErrorKind, Read},
    path::Path,
    time::UNIX_EPOCH,
};

use pamu_platform::paths::is_within_canonical_root;
use pamu_provider_api::util::encode_base64;
use sha2::{Digest, Sha256};

use crate::RuntimeError;

use super::{
    WorkspaceDocumentPreviewKind, WorkspaceFilePreview, canonicalize_workspace_root,
    validate::{
        contains_git_metadata_relative, issue_to_runtime_error, parse_safe_relative_path,
        resolve_workspace_path_readonly,
    },
};

/// Hard upper bound (8 MiB) on full text or raster image preview payloads.
pub const WORKSPACE_PREVIEW_MAX_BYTES: u64 = 8 * 1024 * 1024;

/// Hard upper bound (25 MiB) on read-only binary document previews (PDF/DOCX/XLSX/PPTX).
pub const WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES: u64 = 25 * 1024 * 1024;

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

/// Reads a file preview with explicit payload and truncated-prefix limits.
pub(crate) fn read_workspace_file_preview_with_limits(
    workspace_root: &Path,
    relative_path: &str,
    max_bytes: u64,
    truncated_text_bytes: usize,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    let resolved = resolve_workspace_path_readonly(&canonical_root, relative_path, true)
        .map_err(issue_to_runtime_error)?;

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
    let path_editable = !resolved.is_symlink
        && parse_safe_relative_path(&resolved.relative_path).is_some()
        && is_within_canonical_root(&canonical_root, &resolved.canonical_path)
        && !contains_git_metadata_relative(&canonical_root, &resolved.canonical_path);

    let extension = extract_lowercase_extension(&resolved.canonical_path);

    if let Some((document_kind, mime_type)) = extension.as_deref().and_then(document_preview_kind) {
        return read_document_preview(
            file,
            resolved.relative_path,
            document_kind,
            mime_type.to_string(),
            reported_size,
            WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES,
        );
    }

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
            false,
        );
    }

    // Stream at most `max_bytes + 1` bytes to remain resilient even if the file grows concurrently.
    let mut bytes = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    file.take(max_bytes + 1)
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
            false,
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
        path_editable,
    )
}

enum BoundedBase64Outcome {
    Encoded {
        byte_length: u64,
        data_base64: String,
    },
    TooLarge {
        byte_length: u64,
    },
}

/// Streams at most `max_bytes + 1` bytes and base64-encodes the payload when within `max_bytes`.
fn read_bounded_base64_file(
    file: File,
    reported_size: u64,
    max_bytes: u64,
) -> Result<BoundedBase64Outcome, RuntimeError> {
    if reported_size > max_bytes {
        return Ok(BoundedBase64Outcome::TooLarge {
            byte_length: reported_size,
        });
    }
    let mut bytes = Vec::with_capacity((reported_size as usize).min(256 * 1024));
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| {
            RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryUnreadable)
        })?;
    if bytes.len() as u64 > max_bytes {
        return Ok(BoundedBase64Outcome::TooLarge {
            byte_length: reported_size.max(bytes.len() as u64),
        });
    }
    let byte_length = bytes.len() as u64;
    Ok(BoundedBase64Outcome::Encoded {
        byte_length,
        data_base64: encode_base64(&bytes),
    })
}

/// Reads and base64-encodes a supported static raster image when within `max_bytes`, otherwise returns `TooLargeImage`.
fn read_raster_image_preview(
    file: File,
    relative_path: String,
    mime_type: String,
    reported_size: u64,
    max_bytes: u64,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    match read_bounded_base64_file(file, reported_size, max_bytes)? {
        BoundedBase64Outcome::TooLarge { byte_length } => Ok(WorkspaceFilePreview::TooLargeImage {
            relative_path,
            mime_type,
            byte_length,
            limit_bytes: max_bytes,
        }),
        BoundedBase64Outcome::Encoded {
            byte_length,
            data_base64,
        } => Ok(WorkspaceFilePreview::Image {
            relative_path,
            mime_type,
            byte_length,
            data_base64,
        }),
    }
}

/// Decodes a NUL-free non-UTF-8 byte buffer using `chardetng` + `encoding_rs` for read-only preview.
/// Rejects known non-text binary magic headers, BOM-prefixed invalid sequences, decode errors, and
/// decoded C0/DEL control bytes so genuine binary blobs continue mapping to `Binary`.
fn decode_non_utf8_text(bytes: &[u8], truncated: bool) -> Option<(String, String)> {
    if let Some(kind) = infer::get(bytes) {
        let mime = kind.mime_type();
        if !mime.starts_with("text/") && mime != "application/xml" {
            return None;
        }
    }
    if encoding_rs::Encoding::for_bom(bytes).is_some() {
        return None;
    }

    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, !truncated);
    let encoding = detector.guess(None, false);

    let mut decoder = encoding.new_decoder_without_bom_handling();
    let mut decoded = String::with_capacity(bytes.len());
    let mut offset = 0usize;
    loop {
        let (result, read, had_errors) =
            decoder.decode_to_string(&bytes[offset..], &mut decoded, !truncated);
        if had_errors {
            return None;
        }
        offset += read;
        match result {
            encoding_rs::CoderResult::InputEmpty => break,
            encoding_rs::CoderResult::OutputFull => {
                decoded.reserve(bytes.len().saturating_sub(offset).max(64));
            }
        }
    }

    if decoded
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\t' | '\n' | '\r' | '\u{000C}'))
    {
        return None;
    }
    Some((decoded, encoding.name().to_string()))
}

/// Classifies a bounded byte buffer as UTF-8 text, read-only non-UTF-8 text, or binary.
#[expect(
    clippy::too_many_arguments,
    reason = "internal preview builder carries bounded metadata fields from the open file handle"
)]
fn classify_text_or_binary(
    relative_path: String,
    bytes: &[u8],
    total_byte_length: u64,
    truncated: bool,
    limit_bytes: u64,
    extension: Option<String>,
    modified_unix_ms: Option<u64>,
    path_editable: bool,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    if bytes.contains(&0) {
        let mime_type = binary_hint_mime_type(bytes, extension.as_deref());
        return Ok(WorkspaceFilePreview::Binary {
            relative_path,
            byte_length: total_byte_length,
            extension,
            mime_type,
        });
    }

    let utf8_decoded = match std::str::from_utf8(bytes) {
        Ok(text) => Some(text),
        // When the read stopped at the truncation cap, trim trailing 1–3 incomplete UTF-8 continuation bytes.
        Err(error) if truncated && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).ok()
        }
        Err(_) => None,
    };

    if let Some(text) = utf8_decoded {
        let display_text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
        let editable = !truncated && path_editable;
        // Compute SHA-256 over the exact raw disk bytes only for editable (complete, contained) text files.
        let content_sha256 = editable.then(|| sha256_hex(bytes));

        return Ok(WorkspaceFilePreview::Text {
            relative_path,
            content: display_text.to_string(),
            byte_length: total_byte_length,
            line_count: display_text.lines().count(),
            truncated,
            limit_bytes,
            extension,
            content_sha256,
            modified_unix_ms,
            editable,
            encoding: None,
        });
    }

    let Some((decoded_text, detected_encoding)) = decode_non_utf8_text(bytes, truncated) else {
        let mime_type = binary_hint_mime_type(bytes, extension.as_deref());
        return Ok(WorkspaceFilePreview::Binary {
            relative_path,
            byte_length: total_byte_length,
            extension,
            mime_type,
        });
    };

    let line_count = decoded_text.lines().count();
    Ok(WorkspaceFilePreview::Text {
        relative_path,
        content: decoded_text,
        byte_length: total_byte_length,
        line_count,
        truncated,
        limit_bytes,
        extension,
        content_sha256: None,
        modified_unix_ms,
        editable: false,
        encoding: Some(detected_encoding),
    })
}

/// Computes the lowercase hex SHA-256 digest of a byte slice.
pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Extracts a file's last-modified timestamp in whole Unix milliseconds when available.
pub(super) fn metadata_modified_unix_ms(metadata: &Metadata) -> Option<u64> {
    let modified = metadata.modified().ok()?;
    let duration = modified.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}

/// Extracts a lowercase file extension without leading dot, if present and valid UTF-8.
pub(super) fn extract_lowercase_extension(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(str::to_lowercase)
}

/// Reads and base64-encodes a supported binary document when within `max_bytes`, otherwise returns `TooLargeDocument`.
pub(super) fn read_document_preview(
    file: File,
    relative_path: String,
    document_kind: WorkspaceDocumentPreviewKind,
    mime_type: String,
    reported_size: u64,
    max_bytes: u64,
) -> Result<WorkspaceFilePreview, RuntimeError> {
    match read_bounded_base64_file(file, reported_size, max_bytes)? {
        BoundedBase64Outcome::TooLarge { byte_length } => {
            Ok(WorkspaceFilePreview::TooLargeDocument {
                relative_path,
                document_kind,
                mime_type,
                byte_length,
                limit_bytes: max_bytes,
            })
        }
        BoundedBase64Outcome::Encoded {
            byte_length,
            data_base64,
        } => Ok(WorkspaceFilePreview::Document {
            relative_path,
            document_kind,
            mime_type,
            byte_length,
            data_base64,
        }),
    }
}

/// Maps supported read-only document preview extensions to their preview kind and canonical MIME type.
fn document_preview_kind(ext: &str) -> Option<(WorkspaceDocumentPreviewKind, &'static str)> {
    match ext {
        "pdf" => Some((WorkspaceDocumentPreviewKind::Pdf, "application/pdf")),
        "docx" => Some((
            WorkspaceDocumentPreviewKind::Docx,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )),
        "xlsx" => Some((
            WorkspaceDocumentPreviewKind::Xlsx,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )),
        "xlsm" => Some((
            WorkspaceDocumentPreviewKind::Xlsx,
            "application/vnd.ms-excel.sheet.macroenabled.12",
        )),
        "xls" => Some((
            WorkspaceDocumentPreviewKind::Xlsx,
            "application/vnd.ms-excel",
        )),
        "pptx" => Some((
            WorkspaceDocumentPreviewKind::Pptx,
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        )),
        _ => None,
    }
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

/// Detects optional MIME hints for binary files via `infer` magic bytes, falling back to non-text `mime_guess`.
fn binary_hint_mime_type(bytes: &[u8], ext: Option<&str>) -> Option<String> {
    infer::get(bytes)
        .map(|kind| kind.mime_type().to_string())
        .or_else(|| {
            ext.and_then(|value| mime_guess::from_ext(value).first_raw())
                .filter(|mime| !mime.starts_with("text/"))
                .map(str::to_string)
        })
}
