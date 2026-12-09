//! Restricted per-instance secret store persisted under `<data_dir>/secrets/` (ADR 0003).
//! Enforces owner-only filesystem permissions (Unix `0700`/`0600`, Windows current-user ACL),
//! strict 1:1 `sec_*` reference validation (blocking path traversal), and atomic sibling writes.

use std::{
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use pamu_agent_runtime::model::{SECRET_REF_PREFIX, is_valid_secret_ref};
#[cfg(windows)]
use pamu_provider_api::util::WINDOWS_CREATE_NO_WINDOW;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use pamu_agent_runtime::fs_atomic::rename_with_retry;

/// Subdirectory inside Pamu's user data directory holding per-instance secret files.
pub const SECRETS_DIR_NAME: &str = "secrets";

/// Maximum accepted byte size for a single secret file (64 KiB) to guard memory against corrupt files.
const MAX_SECRET_FILE_BYTES: u64 = 64 * 1024;

/// Maximum UTF-8 byte size for a single secret value stored by the user (16 KiB).
pub const MAX_SECRET_VALUE_BYTES: usize = 16 * 1024;

/// Serialized envelope stored inside `<data_dir>/secrets/<secret_ref>.secret`.
#[derive(Deserialize, Serialize)]
struct SecretEnvelope {
    v: u32,
    value: String,
}

/// Controlled error type returned by `InstanceSecretStore` without leaking secret values or host paths.
#[derive(Debug, PartialEq, Eq)]
pub enum SecretStoreError {
    InvalidRef,
    ValueTooLarge,
    PermissionDenied,
    Io,
}

impl SecretStoreError {
    /// Returns a controlled user-facing summary safe for IPC errors and diagnostics logs.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::InvalidRef => "无效的实例凭据引用",
            Self::ValueTooLarge => "凭据内容超过 16 KiB 上限",
            Self::PermissionDenied => "无法设置实例凭据目录的受限访问权限",
            Self::Io => "无法读写实例凭据存储",
        }
    }
}

impl fmt::Display for SecretStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.summary())
    }
}

impl std::error::Error for SecretStoreError {}

/// Owner-restricted, atomically written file store for sensitive provider instance fields.
pub struct InstanceSecretStore {
    dir: PathBuf,
    write_lock: Mutex<()>,
}

impl fmt::Debug for InstanceSecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InstanceSecretStore")
            .field("dir", &"<redacted>")
            .finish()
    }
}

impl InstanceSecretStore {
    /// Initializes a store handle targeting `<data_dir>/secrets/` without touching disk until first write.
    pub fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join(SECRETS_DIR_NAME),
            write_lock: Mutex::new(()),
        }
    }

    /// Returns the root `<data_dir>/secrets/` directory path.
    #[allow(dead_code)]
    pub fn secrets_dir(&self) -> &Path {
        &self.dir
    }

    /// Allocates a fresh unique `sec_*` reference and writes `value` atomically under owner-only permissions.
    pub fn put_new(&self, value: &str) -> Result<String, SecretStoreError> {
        let secret_ref = format!("{SECRET_REF_PREFIX}{}", Uuid::new_v4().simple());
        self.put_ref(&secret_ref, value)?;
        Ok(secret_ref)
    }

    /// Writes `value` atomically to an existing validated `secret_ref` under owner-only permissions.
    pub fn put_ref(&self, secret_ref: &str, value: &str) -> Result<(), SecretStoreError> {
        if !is_valid_secret_ref(secret_ref) {
            return Err(SecretStoreError::InvalidRef);
        }
        if value.len() > MAX_SECRET_VALUE_BYTES {
            return Err(SecretStoreError::ValueTooLarge);
        }
        let _guard = self
            .write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ensure_restricted_dir(&self.dir)?;

        let target = self.file_path(secret_ref)?;
        let temp_path = self
            .dir
            .join(format!(".{secret_ref}.{}.tmp", Uuid::new_v4().simple()));
        let envelope = SecretEnvelope {
            v: 1,
            value: value.to_string(),
        };
        let payload = serde_json::to_vec(&envelope).map_err(|_| SecretStoreError::Io)?;

        let write_result = (|| -> Result<(), SecretStoreError> {
            let mut file = create_restricted_file(&temp_path)?;
            file.write_all(&payload).map_err(|_| SecretStoreError::Io)?;
            file.sync_all().map_err(|_| SecretStoreError::Io)?;
            drop(file);
            harden_file_permissions(&temp_path)?;
            Ok(())
        })();
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }

        if let Err(error) = rename_with_retry(&temp_path, &target) {
            let _ = fs::remove_file(&temp_path);
            return Err(match error.kind() {
                io::ErrorKind::PermissionDenied => SecretStoreError::PermissionDenied,
                _ => SecretStoreError::Io,
            });
        }
        // Re-verify file ACL on Windows after rename in case parent directory inheritance applied.
        #[cfg(windows)]
        harden_file_permissions(&target)?;
        Ok(())
    }

    /// Reads the stored plaintext secret for `secret_ref`, returning `Ok(None)` if no file exists.
    pub fn get(&self, secret_ref: &str) -> Result<Option<String>, SecretStoreError> {
        let target = self.file_path(secret_ref)?;
        let file = match File::open(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(SecretStoreError::Io),
        };
        let mut bytes = Vec::new();
        file.take(MAX_SECRET_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| SecretStoreError::Io)?;
        if bytes.len() as u64 > MAX_SECRET_FILE_BYTES {
            return Err(SecretStoreError::Io);
        }
        let envelope: SecretEnvelope =
            serde_json::from_slice(&bytes).map_err(|_| SecretStoreError::Io)?;
        if envelope.v != 1 {
            return Err(SecretStoreError::Io);
        }
        Ok(Some(envelope.value))
    }

    /// Returns whether a validated `secret_ref` currently has a persisted file on disk.
    #[allow(dead_code)]
    pub fn exists(&self, secret_ref: &str) -> bool {
        self.file_path(secret_ref).is_ok_and(|path| path.is_file())
    }

    /// Removes the persisted secret file for `secret_ref`, succeeding silently when already absent.
    pub fn delete(&self, secret_ref: &str) -> Result<(), SecretStoreError> {
        let _guard = self
            .write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let target = self.file_path(secret_ref)?;
        match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(SecretStoreError::Io),
        }
    }

    /// Deletes every secret file referenced by `refs`, continuing on individual missing files.
    pub fn delete_many(&self, refs: &[String]) -> Result<(), SecretStoreError> {
        let mut first_error = None;
        for secret_ref in refs {
            if let Err(error) = self.delete(secret_ref)
                && first_error.is_none()
            {
                first_error = Some(error);
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    /// Transiently collects all non-empty stored secret values (from `extra_refs` and `<data_dir>/secrets/*.secret`)
    /// exclusively for in-memory diagnostic bundle scrubbing. Callers must drop the returned vector immediately.
    pub fn collect_all_secret_values(&self, extra_refs: &[String]) -> Vec<String> {
        let mut seen_refs = std::collections::HashSet::new();
        for secret_ref in extra_refs {
            if is_valid_secret_ref(secret_ref) {
                seen_refs.insert(secret_ref.clone());
            }
        }

        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                    continue;
                }
                let file_name = entry.file_name();
                let name = file_name.to_string_lossy();
                if let Some(stem) = name.strip_suffix(".secret")
                    && is_valid_secret_ref(stem)
                {
                    seen_refs.insert(stem.to_string());
                }
            }
        }

        let mut values = Vec::new();
        let mut seen_values = std::collections::HashSet::new();
        for secret_ref in seen_refs {
            if let Ok(Some(value)) = self.get(&secret_ref)
                && !value.is_empty()
                && seen_values.insert(value.clone())
            {
                values.push(value);
            }
        }
        values
    }

    /// Resolves a validated `secret_ref` into its exact `<dir>/<secret_ref>.secret` file path.
    fn file_path(&self, secret_ref: &str) -> Result<PathBuf, SecretStoreError> {
        if !is_valid_secret_ref(secret_ref) {
            return Err(SecretStoreError::InvalidRef);
        }
        Ok(self.dir.join(format!("{secret_ref}.secret")))
    }
}

/// Creates `<data_dir>/secrets/` if absent and applies owner-only directory permissions.
fn ensure_restricted_dir(dir: &Path) -> Result<(), SecretStoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|_| SecretStoreError::Io)?;
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|_| SecretStoreError::PermissionDenied)?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let created = !dir.exists();
        if created {
            fs::create_dir_all(dir).map_err(|_| SecretStoreError::Io)?;
        }
        harden_windows_acl(dir, true)
    }
    #[cfg(not(any(unix, windows)))]
    {
        fs::create_dir_all(dir).map_err(|_| SecretStoreError::Io)
    }
}

/// Creates a new temp secret file with owner-only permissions from birth where supported by the OS.
fn create_restricted_file(path: &Path) -> Result<File, SecretStoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|_| SecretStoreError::Io)
    }
    #[cfg(not(unix))]
    {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| SecretStoreError::Io)
    }
}

/// Applies strict owner-only permissions (`0600` on Unix, current-user ACL on Windows) to one file.
fn harden_file_permissions(path: &Path) -> Result<(), SecretStoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|_| SecretStoreError::PermissionDenied)
    }
    #[cfg(windows)]
    {
        harden_windows_acl(path, false)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Ok(())
    }
}

/// Strips inherited broad ACEs on Windows and grants full control exclusively to the current user's SID.
#[cfg(windows)]
fn harden_windows_acl(path: &Path, is_dir: bool) -> Result<(), SecretStoreError> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let sid = current_windows_user_sid()?;
    let grant = if is_dir {
        format!("*{sid}:(OI)(CI)F")
    } else {
        format!("*{sid}:F")
    };
    let output = Command::new("icacls")
        .arg(path)
        .args(["/inheritance:r", "/grant:r", &grant])
        .creation_flags(WINDOWS_CREATE_NO_WINDOW)
        .output()
        .map_err(|_| SecretStoreError::PermissionDenied)?;
    if !output.status.success() {
        return Err(SecretStoreError::PermissionDenied);
    }
    Ok(())
}

/// Resolves and caches the current Windows account SID (`S-1-5-...`) in a locale-independent way.
#[cfg(windows)]
fn current_windows_user_sid() -> Result<&'static str, SecretStoreError> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::sync::OnceLock;

    static CACHED_SID: OnceLock<Result<String, SecretStoreError>> = OnceLock::new();
    let result = CACHED_SID.get_or_init(|| {
        let output = Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .creation_flags(WINDOWS_CREATE_NO_WINDOW)
            .output()
            .map_err(|_| SecretStoreError::PermissionDenied)?;
        if !output.status.success() {
            return Err(SecretStoreError::PermissionDenied);
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let sid = stdout
            .lines()
            .find_map(|line| {
                let last_col = line.trim().rsplit(',').next()?;
                let cleaned = last_col.trim().trim_matches('"').trim();
                cleaned.starts_with("S-1-").then(|| cleaned.to_string())
            })
            .ok_or(SecretStoreError::PermissionDenied)?;
        Ok(sid)
    });
    match result {
        Ok(sid) => Ok(sid.as_str()),
        Err(_) => Err(SecretStoreError::PermissionDenied),
    }
}
