//! Deterministic same-user local IPC endpoint derivation binding `(user_identity, app_identifier,
//! canonical_data_dir)` into a collision-free Windows Named Pipe name or Unix domain socket path.

#[cfg(unix)]
use std::path::PathBuf;
use std::{io, path::Path};

use sha2::{Digest, Sha256};

use crate::paths::canonicalize_future_path;

/// Domain separation prefix mixed into the SHA-256 endpoint digest.
const ENDPOINT_HASH_DOMAIN: &[u8] = b"pamu-local-ipc-v1\0";

/// Maximum UTF-8 byte length tolerated for a Unix domain socket path (safely below macOS's 104-byte `SUN_LEN`).
#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 98;

/// Platform-specific local IPC address derived from `(user_identity, app_identifier, canonical_data_dir)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalIpcEndpoint {
    #[cfg(windows)]
    pipe_name: String,
    #[cfg(unix)]
    socket_path: PathBuf,
    hash: String,
}

impl LocalIpcEndpoint {
    /// Returns the 32-hex-character SHA-256 prefix uniquely identifying this endpoint.
    pub fn hash(&self) -> &str {
        &self.hash
    }

    /// Returns the Windows Named Pipe path (`\\.\pipe\pamu-mcp-<hash>`).
    #[cfg(windows)]
    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    /// Returns the Unix domain socket filesystem path inside an owner-private `0700` directory.
    #[cfg(unix)]
    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }
}

/// Computes the 32-hex-character endpoint digest binding `user_identity`, `app_identifier`,
/// and `canonical_data_dir` with NUL-separated domain separation.
pub fn compute_endpoint_hash(
    user_identity: &str,
    app_identifier: &str,
    canonical_data_dir: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ENDPOINT_HASH_DOMAIN);
    hasher.update(user_identity.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(app_identifier.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(canonical_data_dir.as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..16])
}

/// Verifies that a connected Unix peer effective UID matches the expected local user UID.
pub fn verify_peer_uid(peer_uid: u32, expected_uid: u32) -> io::Result<()> {
    if peer_uid == expected_uid {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local IPC peer UID does not match current user",
        ))
    }
}

/// Returns the canonical current-user identity string (`sid:<SID>` on Windows, `uid:<euid>` on Unix).
pub fn current_user_identity() -> io::Result<String> {
    #[cfg(windows)]
    {
        let sid = super::windows::current_user_sid_string()?;
        Ok(format!("sid:{sid}"))
    }
    #[cfg(unix)]
    {
        Ok(format!("uid:{}", super::unix::current_euid()))
    }
}

/// Derives the deterministic local IPC endpoint for `(current_user, app_identifier, data_dir)`.
pub fn derive_local_ipc_endpoint(
    app_identifier: &str,
    data_dir: &Path,
) -> io::Result<LocalIpcEndpoint> {
    let trimmed_app_id = app_identifier.trim();
    if trimmed_app_id.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "app identifier must not be empty",
        ));
    }
    let canonical_dir = canonicalize_future_path(data_dir)?;
    let normalized_dir = normalize_canonical_dir_for_hash(&canonical_dir);
    let user_id = current_user_identity()?;
    let hash = compute_endpoint_hash(&user_id, trimmed_app_id, &normalized_dir);

    #[cfg(windows)]
    {
        let pipe_name = format!(r"\\.\pipe\pamu-mcp-{hash}");
        Ok(LocalIpcEndpoint { pipe_name, hash })
    }
    #[cfg(unix)]
    {
        let socket_path = select_unix_socket_path(&canonical_dir, &hash);
        Ok(LocalIpcEndpoint { socket_path, hash })
    }
}

/// Normalizes a canonical data directory path for deterministic cross-call hashing.
fn normalize_canonical_dir_for_hash(canonical_dir: &Path) -> String {
    let simplified = dunce::simplified(canonical_dir);
    let raw = simplified.to_string_lossy();
    #[cfg(windows)]
    {
        raw.replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        if raw == "/" {
            "/".to_string()
        } else {
            raw.trim_end_matches('/').to_string()
        }
    }
}

/// Selects a `0700` Unix socket path under `<data_dir>/ipc/` when it fits `SUN_LEN`,
/// falling back to a deterministic per-UID `/tmp` directory when `data_dir` itself is too long
/// (e.g. macOS tempdirs or GUI/CLI processes with differing `$TMPDIR`).
#[cfg(unix)]
fn select_unix_socket_path(canonical_data_dir: &Path, hash: &str) -> PathBuf {
    let primary = canonical_data_dir
        .join("ipc")
        .join(format!("{}.sock", &hash[..24]));
    if primary.as_os_str().len() <= MAX_UNIX_SOCKET_PATH_BYTES {
        return primary;
    }
    let uid = super::unix::current_euid();
    let fallback = PathBuf::from("/tmp")
        .join(format!("pamu-ipc-{uid}"))
        .join(format!("{}.sock", &hash[..24]));
    debug_assert!(fallback.as_os_str().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
    fallback
}
