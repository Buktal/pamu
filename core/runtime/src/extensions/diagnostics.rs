//! Shared mapping from local path boundary errors to typed extension discovery diagnostics
//! and bounded local-only JSON configuration file reading.

use std::path::Path;

use pamu_platform::{
    fs_atomic::{BoundedFileReadError, read_bounded_regular_file},
    paths::{LocalPathError, resolve_local_canonical_path},
};
use serde_json::Value;

use super::{ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic};

/// Parameters controlling diagnostic emission for [`read_bounded_local_text`] and [`read_bounded_local_json`].
pub(crate) struct BoundedLocalReadSpec<'a> {
    pub domain: ExtensionDiagnosticDomain,
    pub code_prefix: &'a str,
    pub display_path: Option<String>,
    pub source_label: &'a str,
    pub max_bytes: u64,
}

/// Validates that `path` resolves to a local non-network regular file, reads at most `max_bytes`,
/// decodes UTF-8 text, and optionally emits isolated warning diagnostics on any failure.
pub(crate) fn read_bounded_local_text(
    path: &Path,
    spec: BoundedLocalReadSpec<'_>,
    diagnostics: Option<&mut Vec<ExtensionDiscoveryDiagnostic>>,
) -> Option<String> {
    let (resolved, _) = match resolve_local_canonical_path(path) {
        Ok(resolved) => resolved,
        Err(LocalPathError::Io(io_err)) if io_err.kind() == std::io::ErrorKind::NotFound => {
            return None;
        }
        Err(err) => {
            if let Some(out) = diagnostics {
                out.push(local_path_error_diagnostic(
                    spec.domain,
                    spec.display_path,
                    &err,
                    &format!("{}_unreadable", spec.code_prefix),
                    ExtensionDiagnosticSeverity::Warning,
                    spec.source_label,
                ));
            }
            return None;
        }
    };
    read_canonical_local_text(&resolved, spec, diagnostics)
}

/// Reads at most `max_bytes` of UTF-8 text from an already-canonicalized local regular file,
/// optionally emitting isolated warning diagnostics on any failure.
pub(crate) fn read_canonical_local_text(
    resolved: &Path,
    spec: BoundedLocalReadSpec<'_>,
    diagnostics: Option<&mut Vec<ExtensionDiscoveryDiagnostic>>,
) -> Option<String> {
    let bytes = match read_bounded_regular_file(resolved, spec.max_bytes) {
        Ok(bytes) => bytes,
        Err(BoundedFileReadError::NotRegularFile) => return None,
        Err(BoundedFileReadError::TooLarge) => {
            if let Some(out) = diagnostics {
                out.push(extension_diagnostic(
                    spec.domain,
                    &format!("{}_too_large", spec.code_prefix),
                    ExtensionDiagnosticSeverity::Warning,
                    spec.display_path,
                    format!(
                        "Skipped {} because it exceeds the size bound",
                        spec.source_label
                    ),
                ));
            }
            return None;
        }
        Err(BoundedFileReadError::Io(err)) => {
            if let Some(out) = diagnostics {
                out.push(extension_diagnostic(
                    spec.domain,
                    &format!("{}_unreadable", spec.code_prefix),
                    ExtensionDiagnosticSeverity::Warning,
                    spec.display_path,
                    format!("Unable to read {}: {err}", spec.source_label),
                ));
            }
            return None;
        }
    };
    match String::from_utf8(bytes) {
        Ok(content) => Some(content),
        Err(err) => {
            if let Some(out) = diagnostics {
                out.push(extension_diagnostic(
                    spec.domain,
                    &format!("{}_unreadable", spec.code_prefix),
                    ExtensionDiagnosticSeverity::Warning,
                    spec.display_path,
                    format!("Unable to decode {} as UTF-8: {err}", spec.source_label),
                ));
            }
            None
        }
    }
}

/// Validates that `path` resolves to a local non-network regular file, reads at most `max_bytes`,
/// decodes UTF-8 JSON, and optionally emits isolated warning diagnostics on any failure.
pub(crate) fn read_bounded_local_json(
    path: &Path,
    spec: BoundedLocalReadSpec<'_>,
    mut diagnostics: Option<&mut Vec<ExtensionDiscoveryDiagnostic>>,
) -> Option<Value> {
    let code_prefix = spec.code_prefix;
    let domain = spec.domain;
    let display_path = spec.display_path.clone();
    let source_label = spec.source_label;
    let raw = read_bounded_local_text(path, spec, diagnostics.as_deref_mut())?;
    parse_local_json(
        raw,
        domain,
        code_prefix,
        display_path,
        source_label,
        diagnostics,
    )
}

/// Reads and parses JSON from an already-canonicalized local regular file without re-canonicalizing.
pub(crate) fn read_canonical_local_json(
    resolved: &Path,
    spec: BoundedLocalReadSpec<'_>,
    mut diagnostics: Option<&mut Vec<ExtensionDiscoveryDiagnostic>>,
) -> Option<Value> {
    let code_prefix = spec.code_prefix;
    let domain = spec.domain;
    let display_path = spec.display_path.clone();
    let source_label = spec.source_label;
    let raw = read_canonical_local_text(resolved, spec, diagnostics.as_deref_mut())?;
    parse_local_json(
        raw,
        domain,
        code_prefix,
        display_path,
        source_label,
        diagnostics,
    )
}

/// Parses bounded JSON text and optionally pushes a typed parse-failure diagnostic.
fn parse_local_json(
    raw: String,
    domain: ExtensionDiagnosticDomain,
    code_prefix: &str,
    display_path: Option<String>,
    source_label: &str,
    diagnostics: Option<&mut Vec<ExtensionDiscoveryDiagnostic>>,
) -> Option<Value> {
    match serde_json::from_str(&raw) {
        Ok(value) => Some(value),
        Err(err) => {
            if let Some(out) = diagnostics {
                out.push(extension_diagnostic(
                    domain,
                    &format!("{code_prefix}_parse_failed"),
                    ExtensionDiagnosticSeverity::Warning,
                    display_path,
                    format!("Failed to parse {source_label}: {err}"),
                ));
            }
            None
        }
    }
}

/// Builds a typed `ExtensionDiscoveryDiagnostic` for the given extension domain.
pub(crate) fn extension_diagnostic(
    domain: ExtensionDiagnosticDomain,
    code: &str,
    severity: ExtensionDiagnosticSeverity,
    path: Option<String>,
    message: impl Into<String>,
) -> ExtensionDiscoveryDiagnostic {
    ExtensionDiscoveryDiagnostic {
        domain,
        code: code.into(),
        severity,
        path,
        message: message.into(),
    }
}

/// Maps a `LocalPathError` into the domain's standard `symlink_escape` or unreadable diagnostic.
pub(crate) fn local_path_error_diagnostic(
    domain: ExtensionDiagnosticDomain,
    path: Option<String>,
    error: &LocalPathError,
    unreadable_code: &str,
    unreadable_severity: ExtensionDiagnosticSeverity,
    subject: &str,
) -> ExtensionDiscoveryDiagnostic {
    match error {
        LocalPathError::NetworkPath => extension_diagnostic(
            domain,
            "symlink_escape",
            ExtensionDiagnosticSeverity::Warning,
            path,
            format!("Blocked {subject} targeting a network/UNC path"),
        ),
        LocalPathError::TooManyHops => extension_diagnostic(
            domain,
            unreadable_code,
            unreadable_severity,
            path,
            format!("Cyclic symlink or junction detected in {subject}"),
        ),
        LocalPathError::AboveRoot => extension_diagnostic(
            domain,
            unreadable_code,
            unreadable_severity,
            path,
            format!("Path traverses above filesystem root in {subject}"),
        ),
        LocalPathError::Io(io_err) => {
            let reason = match io_err.kind() {
                std::io::ErrorKind::PermissionDenied => "permission denied (EACCES)",
                std::io::ErrorKind::NotFound => "file or symlink target not found",
                _ => "filesystem read error",
            };
            extension_diagnostic(
                domain,
                unreadable_code,
                unreadable_severity,
                path,
                format!("Cannot access {subject}: {reason}"),
            )
        }
    }
}
