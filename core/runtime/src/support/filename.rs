//! Cross-platform filename sanitization blocking Windows reserved device names and NTFS characters.

use std::path::Path;

/// Sanitizes an arbitrary filename or directory segment to a cross-platform safe basename (`sanitize-filename`).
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
