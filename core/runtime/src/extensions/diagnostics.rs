//! Shared mapping from local path boundary errors to typed extension discovery diagnostics.

use pamu_platform::paths::LocalPathError;

use super::{ExtensionDiagnosticDomain, ExtensionDiagnosticSeverity, ExtensionDiscoveryDiagnostic};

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
