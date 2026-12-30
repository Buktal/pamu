//! Materialization and symlink-safe directory verification for Pamu's embedded Pi approval extension.

use std::{
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

use pamu_platform::{fs_atomic, paths as platform_paths};
use pamu_provider_api::util::sha256_hex;

/// Embedded approval extension materialized into a private directory and injected via `--extension`.
pub(crate) const EXTENSION_SOURCE: &str = include_str!("extension.js");

/// Backing directory holding Pamu's materialized Pi approval extension.
enum ExtensionDir {
    Persistent(PathBuf),
    FallbackTemp(tempfile::TempDir),
}

impl ExtensionDir {
    /// Returns the directory path storing the materialized extension script.
    fn path(&self) -> &Path {
        match self {
            Self::Persistent(path) => path.as_path(),
            Self::FallbackTemp(dir) => dir.path(),
        }
    }
}

/// Checks whether `path` is a non-symlink regular file with owner-only `0600` permissions (on Unix)
/// whose contents match `expected` byte-for-byte.
fn is_valid_materialized_extension(path: &Path, expected: &[u8]) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if platform_paths::is_symlink_or_name_surrogate(path, &meta).unwrap_or(true)
        || !meta.file_type().is_file()
        || meta.len() != expected.len() as u64
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o777) != 0o600 {
            return false;
        }
    }
    std::fs::read(path).is_ok_and(|bytes| bytes == expected)
}

/// Checks whether `dir` exists as a non-symlink directory with `0700` permissions on Unix.
fn is_valid_private_dir(dir: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    let is_regular_dir = !platform_paths::is_symlink_or_name_surrogate(dir, &meta).unwrap_or(true)
        && meta.file_type().is_dir();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        is_regular_dir && (meta.permissions().mode() & 0o777) == 0o700
    }
    #[cfg(not(unix))]
    {
        is_regular_dir
    }
}

/// Creates or verifies a non-symlink private directory (`0700` on Unix) without following reparse points.
fn ensure_private_extension_dir(dir: &Path) -> std::io::Result<()> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if platform_paths::is_symlink_or_name_surrogate(dir, &meta).unwrap_or(true)
                || !meta.file_type().is_dir()
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "extension directory is not a regular directory",
                ));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(dir)?;
        }
        Err(err) => return Err(err),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Returns the preferred deterministic user-private directory under local app data.
pub(crate) fn resolve_private_extension_dir() -> Option<PathBuf> {
    let base = platform_paths::local_app_data_dir()?;
    Some(base.join("Pamu").join("runtime").join("pi-ext"))
}

/// Materializes `extension.js` inside `dir`, verifying directory/file safety and full bytes on every call.
pub(crate) fn materialize_extension_in(dir: &Path) -> Result<PathBuf, String> {
    let expected = EXTENSION_SOURCE.as_bytes();
    if let Some(base) = dir.parent().filter(|p| !p.as_os_str().is_empty())
        && let Some(leaf) = dir.file_name()
        && fs_atomic::has_symlink_or_reparse_ancestor(base, Path::new(leaf))
    {
        return Err("Pi approval extension directory contains a symlink or reparse point".into());
    }
    ensure_private_extension_dir(dir)
        .map_err(|error| format!("Failed to prepare private Pi extension directory: {error}"))?;
    if !is_valid_private_dir(dir) {
        return Err("Pi approval extension directory permission verification failed".into());
    }
    let digest = &sha256_hex(expected)[..16];
    let target = dir.join(format!("pamu-pi-approval-extension-{digest}.js"));
    if is_valid_materialized_extension(&target, expected) {
        return Ok(target);
    }
    fs_atomic::write_bytes_atomic_private(&target, expected)
        .map_err(|error| format!("Failed to write Pi approval extension: {error}"))?;
    Ok(target)
}

/// Creates a process-scoped fallback private temp directory when app-data storage is unavailable.
fn create_fallback_extension_dir() -> Result<tempfile::TempDir, String> {
    let dir = tempfile::Builder::new()
        .prefix("pamu-pi-ext-")
        .tempdir()
        .map_err(|error| format!("Failed to create fallback Pi extension directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).map_err(
            |error| format!("Failed to secure fallback Pi extension directory: {error}"),
        )?;
    }
    Ok(dir)
}

/// Materializes `extension.js` inside Pamu's user-private app-data directory (`0700`/`0600` on Unix),
/// falling back to a private temp directory only if app-data cannot be resolved or secured.
pub(crate) fn materialize_extension() -> Result<PathBuf, String> {
    static MATERIALIZED_DIR: LazyLock<Mutex<Option<ExtensionDir>>> =
        LazyLock::new(|| Mutex::new(None));
    let mut cache = MATERIALIZED_DIR
        .lock()
        .expect("pi extension cache mutex poisoned");

    if let Some(ref entry) = *cache
        && let Ok(path) = materialize_extension_in(entry.path())
    {
        return Ok(path);
    }

    if let Some(persistent) = resolve_private_extension_dir()
        && let Ok(path) = materialize_extension_in(&persistent)
    {
        *cache = Some(ExtensionDir::Persistent(persistent));
        return Ok(path);
    }

    let fallback = create_fallback_extension_dir()?;
    let path = materialize_extension_in(fallback.path())?;
    *cache = Some(ExtensionDir::FallbackTemp(fallback));
    Ok(path)
}
