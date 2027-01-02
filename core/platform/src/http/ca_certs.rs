//! Enterprise custom `.pem` root CA validation, OS system root CA export via
//! `rustls-native-certs`, and atomic merged `<cache_dir>/ca-bundle.pem` management.
//!
//! Ensures host HTTP clients append custom root CAs on top of `native-tls` system trust
//! (`tls_certs_merge`) and child CLIs receive a merged `SSL_CERT_FILE` bundle containing BOTH
//! OS roots and the custom `.pem` so public HTTPS validation never breaks.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use base64::Engine as _;
use reqwest::Certificate;

use crate::{
    fs_atomic::{BoundedFileReadError, read_bounded_regular_file, write_bytes_atomic},
    paths::{LocalPathError, resolve_local_canonical_path},
};

/// Maximum character length permitted for a persisted custom CA certificate path.
pub const MAX_CUSTOM_CA_CERT_PATH_CHARS: usize = 1024;

/// Maximum byte size permitted for a user-configured custom `.pem` CA bundle (`2 MiB`).
pub const MAX_CUSTOM_CA_CERT_BYTES: u64 = 2 * 1024 * 1024;

/// Filename inside `<data_dir>/cache/` storing the merged OS + custom `.pem` CA bundle for child CLIs.
pub const MERGED_CA_BUNDLE_FILENAME: &str = "ca-bundle.pem";

/// Validated custom PEM root certificates paired with their normalized PEM bytes.
pub struct LoadedCustomCaCerts {
    pub certs: Vec<Certificate>,
    pub raw_pem_bytes: Vec<u8>,
}

/// Normalizes an optional custom CA path by trimming whitespace and one matching pair of outer quotes.
pub fn normalize_custom_ca_cert_path(raw: Option<&str>) -> Option<String> {
    let trimmed = crate::process::strip_outer_quotes(raw?);
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Validates syntax bounds for a normalized custom CA certificate path without touching disk.
pub fn validate_custom_ca_cert_path_syntax(raw: &str) -> Result<(), String> {
    let trimmed = crate::process::strip_outer_quotes(raw);
    if trimmed.is_empty() {
        return Err("Custom CA certificate path must not be empty".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Custom CA certificate path must not contain control characters".to_string());
    }
    if trimmed.chars().count() > MAX_CUSTOM_CA_CERT_PATH_CHARS {
        return Err(format!(
            "Custom CA certificate path exceeds {MAX_CUSTOM_CA_CERT_PATH_CHARS} characters"
        ));
    }
    if !Path::new(trimmed).is_absolute() {
        return Err("Custom CA certificate path must be an absolute file path".to_string());
    }
    Ok(())
}

/// Strips optional UTF-8 BOM and normalizes CRLF line endings to LF with a single trailing newline.
fn normalize_pem_bytes(bytes: &[u8]) -> Vec<u8> {
    let without_bom = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let mut normalized = Vec::with_capacity(without_bom.len() + 1);
    let mut i = 0;
    while i < without_bom.len() {
        if without_bom[i] == b'\r' && without_bom.get(i + 1) == Some(&b'\n') {
            normalized.push(b'\n');
            i += 2;
        } else {
            normalized.push(without_bom[i]);
            i += 1;
        }
    }
    if !normalized.ends_with(b"\n") {
        normalized.push(b'\n');
    }
    normalized
}

/// Parses and validates PEM-encoded X.509 certificates, requiring at least one parseable certificate.
pub fn parse_custom_ca_pem_bytes(bytes: &[u8]) -> Result<LoadedCustomCaCerts, String> {
    let normalized = normalize_pem_bytes(bytes);
    let certs = Certificate::from_pem_bundle(&normalized).map_err(|_| {
        "Custom CA certificate file contains malformed PEM or X.509 data".to_string()
    })?;
    if certs.is_empty() {
        return Err(
            "Custom CA certificate file contains no valid PEM X.509 certificates".to_string(),
        );
    }
    Ok(LoadedCustomCaCerts {
        certs,
        raw_pem_bytes: normalized,
    })
}

/// Reads a bounded regular `.pem` file (`<= 2 MiB`), resolving legitimate local symlinks before
/// opening while keeping network-path, symlink-cycle, FIFO, and size bounds intact.
pub fn load_custom_ca_pem_file(path: &Path) -> Result<LoadedCustomCaCerts, String> {
    let (canonical, _) = resolve_local_canonical_path(path).map_err(|err| match err {
        LocalPathError::NetworkPath => {
            "Custom CA certificate path must point to a local file, not a network path".to_string()
        }
        LocalPathError::TooManyHops => {
            "Custom CA certificate path contains too many symlink levels".to_string()
        }
        LocalPathError::AboveRoot => {
            "Custom CA certificate path traverses above the filesystem root".to_string()
        }
        LocalPathError::Io(io_err) if io_err.kind() == std::io::ErrorKind::NotFound => {
            "Custom CA certificate file does not exist".to_string()
        }
        LocalPathError::Io(_) => "Could not read custom CA certificate file".to_string(),
    })?;
    let bytes =
        read_bounded_regular_file(&canonical, MAX_CUSTOM_CA_CERT_BYTES).map_err(
            |err| match err {
                BoundedFileReadError::TooLarge => {
                    "Custom CA certificate file exceeds the 2 MiB size limit".to_string()
                }
                BoundedFileReadError::NotRegularFile => {
                    "Custom CA certificate path must point to a regular file".to_string()
                }
                BoundedFileReadError::Io(io_err)
                    if io_err.kind() == std::io::ErrorKind::NotFound =>
                {
                    "Custom CA certificate file does not exist".to_string()
                }
                BoundedFileReadError::Io(_) => {
                    "Could not read custom CA certificate file".to_string()
                }
            },
        )?;
    parse_custom_ca_pem_bytes(&bytes)
}

/// Encodes one DER-encoded X.509 certificate into standard 64-column PEM text.
pub fn encode_der_as_pem(der: &[u8]) -> String {
    let encoded = base64::engine::general_purpose::STANDARD.encode(der);
    let mut pem = String::with_capacity(encoded.len() + encoded.len() / 64 + 64);
    pem.push_str("-----BEGIN CERTIFICATE-----\n");
    for chunk in encoded.as_bytes().chunks(64) {
        if let Ok(line) = std::str::from_utf8(chunk) {
            pem.push_str(line);
            pem.push('\n');
        }
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    pem
}

/// Exports the operating system's trusted root CA certificates (plus any hydrated login-shell
/// `SSL_CERT_FILE`/`SSL_CERT_DIR` entries not already in process env) as raw DER buffers.
pub fn load_system_root_certs_der() -> Vec<Vec<u8>> {
    let mut certs: Vec<Vec<u8>> = rustls_native_certs::load_native_certs()
        .certs
        .into_iter()
        .map(|cert| cert.as_ref().to_vec())
        .collect();

    let hydrated = crate::login_shell_env::current_login_shell_env();
    let extra_file = hydrated
        .ssl_cert_file
        .as_deref()
        .filter(|_| std::env::var_os("SSL_CERT_FILE").is_none_or(|v| v.is_empty()))
        .map(Path::new);
    let extra_dir = hydrated
        .ssl_cert_dir
        .as_deref()
        .filter(|_| std::env::var_os("SSL_CERT_DIR").is_none_or(|v| v.is_empty()))
        .map(Path::new);
    if extra_file.is_some() || extra_dir.is_some() {
        let extra = rustls_native_certs::load_certs_from_paths(extra_file, extra_dir);
        for cert in extra.certs {
            certs.push(cert.as_ref().to_vec());
        }
    }
    certs
}

/// Merges deduplicated OS root certificates (DER) with a validated custom `.pem` bundle into one
/// combined PEM document. Fails closed if `system_certs_der` is empty so public HTTPS trust is
/// never silently replaced by a custom-only bundle.
pub fn build_merged_ca_bundle_pem(
    system_certs_der: &[Vec<u8>],
    custom_pem: &[u8],
) -> Result<Vec<u8>, String> {
    if system_certs_der.is_empty() {
        return Err(
            "Could not load system root certificates to build merged CA bundle".to_string(),
        );
    }
    let validated = parse_custom_ca_pem_bytes(custom_pem)?;
    let mut seen: HashSet<&[u8]> = HashSet::with_capacity(system_certs_der.len());
    let mut merged =
        Vec::with_capacity(system_certs_der.len() * 1400 + validated.raw_pem_bytes.len());
    for der in system_certs_der {
        if der.is_empty() || !seen.insert(der.as_slice()) {
            continue;
        }
        merged.extend_from_slice(encode_der_as_pem(der).as_bytes());
    }
    if merged.is_empty() {
        return Err(
            "Could not load system root certificates to build merged CA bundle".to_string(),
        );
    }
    merged.extend_from_slice(&validated.raw_pem_bytes);
    Ok(merged)
}

/// Atomically builds and persists `<cache_dir>/ca-bundle.pem` containing OS root CAs + `custom_pem`.
pub fn write_merged_ca_bundle_atomic(
    cache_dir: &Path,
    custom_pem: &[u8],
) -> Result<PathBuf, String> {
    let system_der = load_system_root_certs_der();
    let merged = build_merged_ca_bundle_pem(&system_der, custom_pem)?;
    let target = cache_dir.join(MERGED_CA_BUNDLE_FILENAME);
    write_bytes_atomic(&target, &merged)
        .map_err(|_| "Failed to write merged CA bundle cache file".to_string())?;
    Ok(target)
}

/// Removes `<cache_dir>/ca-bundle.pem` if present when custom CA configuration is cleared.
pub fn remove_merged_ca_bundle(cache_dir: &Path) {
    let _ = fs::remove_file(cache_dir.join(MERGED_CA_BUNDLE_FILENAME));
}

/// Best-effort loads extra PEM certificates discovered by macOS/Linux login-shell env hydration
/// (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) for merging into host `reqwest` clients.
pub fn load_hydrated_login_shell_extra_certs() -> Vec<Certificate> {
    let hydrated = crate::login_shell_env::current_login_shell_env();
    let mut extra = Vec::new();
    for raw_path in [
        hydrated.ssl_cert_file.as_deref(),
        hydrated.node_extra_ca_certs.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let path = Path::new(raw_path);
        if path.is_absolute()
            && let Ok(loaded) = load_custom_ca_pem_file(path)
        {
            extra.extend(loaded.certs);
        }
    }
    extra
}
