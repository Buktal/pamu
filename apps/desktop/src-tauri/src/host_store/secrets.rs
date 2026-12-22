//! Envelope-encrypted single-file secret vault at `<data_dir>/secrets.enc` (ADR 0003).
//!
//! Stores a single 32-byte master key inside the OS credential store (`keyring`) and
//! encrypts all instance/MCP secrets atomically with `XChaCha20Poly1305` (192-bit random nonce).
//! Fails closed whenever the OS keyring is unavailable or the master key is missing for an
//! existing vault file.

use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use chacha20poly1305::{
    Key, XChaCha20Poly1305, XNonce,
    aead::{Aead, AeadCore, KeyInit, OsRng, Payload},
};
use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::{self, stage},
};
use pamu_platform::fs_atomic::rename_with_retry;
use pamu_provider_api::{SECRET_REF_PREFIX, is_valid_secret_ref};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

/// Filename of the encrypted secret vault inside Pamu's user data directory.
pub const SECRETS_FILE_NAME: &str = "secrets.enc";

/// Maximum UTF-8 byte size for a single secret value stored by the user (16 KiB).
pub const MAX_SECRET_VALUE_BYTES: usize = 16 * 1024;

/// Maximum accepted byte size for `secrets.enc` (4 MiB) to guard memory against corrupt files.
const MAX_SECRETS_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Magic header and version tag authenticating `secrets.enc` via AEAD associated data.
const VAULT_HEADER: &[u8; 6] = b"PMSEC\x01";

/// Nonce byte length for `XChaCha20Poly1305`.
const NONCE_BYTES: usize = 24;

/// Minimum valid vault byte size (`header + 192-bit nonce + 128-bit Poly1305 tag`).
const MIN_VAULT_BYTES: usize = VAULT_HEADER.len() + NONCE_BYTES + 16;

/// OS keyring service name owning the Pamu secret vault master key.
const KEYRING_SERVICE: &str = crate::APP_IDENTIFIER;

/// OS keyring account label for the 32-byte v1 vault master key.
const KEYRING_USER: &str = "master-key-v1";

/// Serialized plaintext vault payload encrypted inside `secrets.enc`.
/// Appends a non-empty unique secret value to `values` using zeroizing deduplication tracking.
pub(crate) fn push_unique_secret(
    seen: &mut Vec<Zeroizing<String>>,
    values: &mut Vec<String>,
    candidate: Zeroizing<String>,
) {
    if !candidate.is_empty() && !seen.contains(&candidate) {
        values.push(candidate.to_string());
        seen.push(candidate);
    }
}

#[derive(Default, Deserialize, Serialize)]
struct SecretVaultPayload {
    v: u32,
    secrets: BTreeMap<String, String>,
}

impl Drop for SecretVaultPayload {
    /// Zeroizes decrypted secret values in memory before dropping the payload map.
    fn drop(&mut self) {
        use zeroize::Zeroize;
        for value in self.secrets.values_mut() {
            value.zeroize();
        }
    }
}

/// Controlled error type returned by `InstanceSecretStore` without leaking secret values or host paths.
#[derive(Debug, PartialEq, Eq)]
pub enum SecretStoreError {
    InvalidRef,
    ValueTooLarge,
    KeyringUnavailable,
    MissingMasterKey,
    DecryptionFailed,
    PermissionDenied,
    Io,
}

impl SecretStoreError {
    /// Maps this secret store failure exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::MissingMasterKey | Self::DecryptionFailed => {
                CommandFailureCode::CredentialVaultUnreadable
            }
            Self::InvalidRef | Self::ValueTooLarge => CommandFailureCode::InvalidSettings,
            Self::KeyringUnavailable | Self::PermissionDenied | Self::Io => {
                CommandFailureCode::IoError
            }
        }
    }

    /// Returns a controlled user-facing summary safe for IPC errors and diagnostics logs.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::InvalidRef => "无效的实例凭据引用",
            Self::ValueTooLarge => "凭据内容超过 16 KiB 上限",
            Self::KeyringUnavailable => "系统凭据库不可用，无法安全保护本地实例凭据",
            Self::MissingMasterKey => {
                "系统凭据库中缺少主密钥，无法解密 secrets.enc；可前往「设置 → 数据与存储 → 重置凭据库」安全重置后重新配置凭据"
            }
            Self::DecryptionFailed => {
                "本地凭据文件 secrets.enc 损坏或解密校验失败；可前往「设置 → 数据与存储 → 重置凭据库」安全重置后重新配置凭据"
            }
            Self::PermissionDenied => "无法设置本地凭据文件的受限访问权限",
            Self::Io => "无法读写本地凭据存储",
        }
    }
}

impl fmt::Display for SecretStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.summary())
    }
}

impl std::error::Error for SecretStoreError {}

/// Abstraction over OS credential storage for loading and storing the 32-byte master key.
pub trait MasterKeyProvider: Send + Sync {
    /// Loads the persisted 32-byte master key, returning `Ok(None)` when no entry exists.
    fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError>;

    /// Persists the 32-byte master key into the credential backend.
    fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError>;

    /// Removes any persisted master key from the credential backend, succeeding when absent.
    fn delete_key(&self) -> Result<(), SecretStoreError>;
}

/// Production master key provider backed by the OS credential store via `keyring`.
struct OsKeyringMasterKeyProvider;

impl OsKeyringMasterKeyProvider {
    /// Logs a controlled diagnostic summary for an OS keyring failure without exposing secret material.
    fn log_keyring_error(
        operation: &'static str,
        summary: &'static str,
        err: &keyring::Error,
    ) -> SecretStoreError {
        let kind = match err {
            keyring::Error::NoStorageAccess(_) => "no_storage_access",
            keyring::Error::PlatformFailure(_) => "platform_failure",
            keyring::Error::BadEncoding(_) => "bad_encoding",
            keyring::Error::TooLong(_, _) => "too_long",
            keyring::Error::Invalid(_, _) => "invalid",
            keyring::Error::Ambiguous(_) => "ambiguous",
            keyring::Error::NoEntry => "no_entry",
            _ => "other",
        };
        let error_id = diagnostics::failure(stage::STORAGE, summary);
        let error_id_text = error_id.to_string();
        log::warn!(
            target: diagnostics::LOG_TARGET,
            stage = stage::STORAGE,
            error_id = error_id_text.as_str(),
            keyring_op = operation,
            keyring_kind = kind;
            "{summary}"
        );
        SecretStoreError::KeyringUnavailable
    }

    /// Opens the OS keyring entry bound to Pamu's vault service and account.
    fn entry() -> Result<keyring::Entry, SecretStoreError> {
        keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
            .map_err(|err| Self::log_keyring_error("open", "打开系统凭据库失败", &err))
    }
}

impl MasterKeyProvider for OsKeyringMasterKeyProvider {
    fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
        let entry = Self::entry()?;
        let raw = match entry.get_password() {
            Ok(secret) => Zeroizing::new(secret),
            Err(keyring::Error::NoEntry) => return Ok(None),
            Err(err) => {
                return Err(Self::log_keyring_error(
                    "load",
                    "读取系统凭据库主密钥失败",
                    &err,
                ));
            }
        };
        let key = decode_hex_key(raw.trim())?;
        Ok(Some(*key))
    }

    fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
        let entry = Self::entry()?;
        let encoded = encode_hex_key(key);
        entry
            .set_password(&encoded)
            .map_err(|err| Self::log_keyring_error("store", "写入系统凭据库主密钥失败", &err))
    }

    fn delete_key(&self) -> Result<(), SecretStoreError> {
        let entry = Self::entry()?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(Self::log_keyring_error(
                "delete",
                "删除系统凭据库主密钥失败",
                &err,
            )),
        }
    }
}

/// Envelope-encrypted vault storing sensitive provider and external MCP credentials in `<data_dir>/secrets.enc`.
pub struct InstanceSecretStore {
    vault_path: PathBuf,
    key_provider: Arc<dyn MasterKeyProvider>,
    lock: Mutex<()>,
}

impl fmt::Debug for InstanceSecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InstanceSecretStore")
            .field("vault", &"<redacted>")
            .finish()
    }
}

impl InstanceSecretStore {
    /// Initializes a vault handle targeting `<data_dir>/secrets.enc` backed by the OS keyring.
    pub fn new(data_dir: &Path) -> Self {
        Self::with_key_provider(data_dir, Arc::new(OsKeyringMasterKeyProvider))
    }

    /// Initializes a vault handle using a caller-supplied `MasterKeyProvider` seam.
    pub fn with_key_provider(data_dir: &Path, key_provider: Arc<dyn MasterKeyProvider>) -> Self {
        Self {
            vault_path: data_dir.join(SECRETS_FILE_NAME),
            key_provider,
            lock: Mutex::new(()),
        }
    }

    /// Allocates a fresh unique `sec_*` reference and writes `value` into `secrets.enc`.
    pub fn put_new(&self, value: &str) -> Result<String, SecretStoreError> {
        let secret_ref = format!("{SECRET_REF_PREFIX}{}", Uuid::new_v4().simple());
        self.put_ref(&secret_ref, value)?;
        Ok(secret_ref)
    }

    /// Encrypts and persists `value` for an existing validated `secret_ref` atomically.
    pub fn put_ref(&self, secret_ref: &str, value: &str) -> Result<(), SecretStoreError> {
        if !is_valid_secret_ref(secret_ref) {
            return Err(SecretStoreError::InvalidRef);
        }
        if value.len() > MAX_SECRET_VALUE_BYTES {
            return Err(SecretStoreError::ValueTooLarge);
        }
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        let (key, mut vault) = self.load_or_init_for_write()?;
        vault
            .secrets
            .insert(secret_ref.to_string(), value.to_string());
        self.write_vault(&key, &vault)
    }

    /// Decrypts and returns the secret for `secret_ref`, or `Ok(None)` when absent.
    pub fn get(&self, secret_ref: &str) -> Result<Option<String>, SecretStoreError> {
        if !is_valid_secret_ref(secret_ref) {
            return Err(SecretStoreError::InvalidRef);
        }
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        let Some(vault) = self.read_existing_vault()? else {
            return Ok(None);
        };
        Ok(vault.secrets.get(secret_ref).cloned())
    }

    /// Decrypts and returns all found secrets for `refs` using a single keyring read and vault decrypt.
    pub fn get_many(
        &self,
        refs: &[String],
    ) -> Result<HashMap<String, Zeroizing<String>>, SecretStoreError> {
        for secret_ref in refs {
            if !is_valid_secret_ref(secret_ref) {
                return Err(SecretStoreError::InvalidRef);
            }
        }
        if refs.is_empty() {
            return Ok(HashMap::new());
        }
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        let Some(vault) = self.read_existing_vault()? else {
            return Ok(HashMap::new());
        };
        let mut out = HashMap::with_capacity(refs.len());
        for secret_ref in refs {
            if let Some(val) = vault.secrets.get(secret_ref) {
                out.insert(secret_ref.clone(), Zeroizing::new(val.clone()));
            }
        }
        Ok(out)
    }

    /// Deletes every secret referenced by `refs`, continuing on absent entries.
    pub fn delete_many(&self, refs: &[String]) -> Result<(), SecretStoreError> {
        for secret_ref in refs {
            if !is_valid_secret_ref(secret_ref) {
                return Err(SecretStoreError::InvalidRef);
            }
        }
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        if refs.is_empty() || !self.vault_path.is_file() {
            return Ok(());
        }
        let key = self.require_existing_master_key()?;
        let mut vault = self.decrypt_vault(&key)?;
        let mut removed = false;
        for secret_ref in refs {
            if vault.secrets.remove(secret_ref).is_some() {
                removed = true;
            }
        }
        if removed {
            self.write_vault(&key, &vault)?;
        }
        Ok(())
    }

    /// Removes `<data_dir>/secrets.enc` (if present) and clears any stale OS keyring master key
    /// so the user can recover from a lost master key or corrupted vault without deleting history.
    /// Returns `true` if `secrets.enc` existed and was removed.
    pub fn reset_vault(&self) -> Result<bool, SecretStoreError> {
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        let removed = match fs::remove_file(&self.vault_path) {
            Ok(()) => true,
            Err(err) if err.kind() == io::ErrorKind::NotFound => false,
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                return Err(SecretStoreError::PermissionDenied);
            }
            Err(_) => return Err(SecretStoreError::Io),
        };
        // Best-effort clear of any stale/corrupt keyring entry; an unavailable keyring must not
        // prevent unblocking the local vault reset once `secrets.enc` has been removed.
        let _ = self.key_provider.delete_key();
        Ok(removed)
    }

    /// Transiently collects all non-empty stored secret values exclusively for diagnostic scrubbing.
    pub fn collect_all_secret_values(&self) -> Vec<String> {
        let _guard = self.lock.lock().expect("secret store lock poisoned");
        let Ok(Some(mut vault)) = self.read_existing_vault() else {
            return Vec::new();
        };
        let mut seen: Vec<Zeroizing<String>> = Vec::new();
        let mut values = Vec::new();
        for value in std::mem::take(&mut vault.secrets).into_values() {
            push_unique_secret(&mut seen, &mut values, Zeroizing::new(value));
        }
        values
    }

    /// Loads an existing vault (failing closed if the master key is missing) or creates a new master key.
    fn load_or_init_for_write(
        &self,
    ) -> Result<(Zeroizing<[u8; 32]>, SecretVaultPayload), SecretStoreError> {
        if self.vault_path.exists() {
            let key = self.require_existing_master_key()?;
            let vault = self.decrypt_vault(&key)?;
            return Ok((key, vault));
        }
        let key = match self.key_provider.load_key()? {
            Some(existing) => Zeroizing::new(existing),
            None => {
                let generated = XChaCha20Poly1305::generate_key(&mut OsRng);
                let mut raw = Zeroizing::new([0u8; 32]);
                raw.copy_from_slice(generated.as_slice());
                self.key_provider.store_key(&raw)?;
                raw
            }
        };
        Ok((
            key,
            SecretVaultPayload {
                v: 1,
                secrets: BTreeMap::new(),
            },
        ))
    }

    /// Reads and decrypts `secrets.enc` when present on disk, returning `Ok(None)` if absent.
    fn read_existing_vault(&self) -> Result<Option<SecretVaultPayload>, SecretStoreError> {
        if !self.vault_path.exists() {
            return Ok(None);
        }
        let key = self.require_existing_master_key()?;
        let vault = self.decrypt_vault(&key)?;
        Ok(Some(vault))
    }

    /// Loads the master key for an existing `secrets.enc`, failing closed when absent.
    fn require_existing_master_key(&self) -> Result<Zeroizing<[u8; 32]>, SecretStoreError> {
        match self.key_provider.load_key()? {
            Some(key) => Ok(Zeroizing::new(key)),
            None => Err(SecretStoreError::MissingMasterKey),
        }
    }

    /// Reads and AEAD-decrypts `<data_dir>/secrets.enc` under strict header and size validation.
    fn decrypt_vault(&self, key: &[u8; 32]) -> Result<SecretVaultPayload, SecretStoreError> {
        let file = File::open(&self.vault_path).map_err(|_| SecretStoreError::Io)?;
        let mut bytes = Vec::new();
        file.take(MAX_SECRETS_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| SecretStoreError::Io)?;
        if bytes.len() as u64 > MAX_SECRETS_FILE_BYTES {
            return Err(SecretStoreError::DecryptionFailed);
        }
        if bytes.len() < MIN_VAULT_BYTES || &bytes[..VAULT_HEADER.len()] != VAULT_HEADER {
            return Err(SecretStoreError::DecryptionFailed);
        }
        let nonce_start = VAULT_HEADER.len();
        let ciphertext_start = nonce_start + NONCE_BYTES;
        let nonce = XNonce::from_slice(&bytes[nonce_start..ciphertext_start]);
        let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    nonce,
                    Payload {
                        msg: &bytes[ciphertext_start..],
                        aad: VAULT_HEADER,
                    },
                )
                .map_err(|_| SecretStoreError::DecryptionFailed)?,
        );
        let payload: SecretVaultPayload =
            serde_json::from_slice(&plaintext).map_err(|_| SecretStoreError::DecryptionFailed)?;
        if payload.v != 1 {
            return Err(SecretStoreError::DecryptionFailed);
        }
        Ok(payload)
    }

    /// Encrypts `vault` with a fresh 192-bit random nonce and atomically writes `secrets.enc`.
    fn write_vault(
        &self,
        key: &[u8; 32],
        vault: &SecretVaultPayload,
    ) -> Result<(), SecretStoreError> {
        let parent = self
            .vault_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or(SecretStoreError::Io)?;
        fs::create_dir_all(parent).map_err(|_| SecretStoreError::Io)?;

        let payload = Zeroizing::new(serde_json::to_vec(vault).map_err(|_| SecretStoreError::Io)?);
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &payload,
                    aad: VAULT_HEADER,
                },
            )
            .map_err(|_| SecretStoreError::Io)?;

        let mut frame = Vec::with_capacity(VAULT_HEADER.len() + NONCE_BYTES + ciphertext.len());
        frame.extend_from_slice(VAULT_HEADER);
        frame.extend_from_slice(nonce.as_slice());
        frame.extend_from_slice(&ciphertext);
        if frame.len() as u64 > MAX_SECRETS_FILE_BYTES {
            return Err(SecretStoreError::ValueTooLarge);
        }

        let mut tmp = tempfile::Builder::new()
            .prefix(&format!(".{SECRETS_FILE_NAME}."))
            .suffix(".tmp")
            .tempfile_in(parent)
            .map_err(|_| SecretStoreError::Io)?;
        harden_file_permissions(tmp.path())?;
        tmp.write_all(&frame).map_err(|_| SecretStoreError::Io)?;
        tmp.as_file().sync_all().map_err(|_| SecretStoreError::Io)?;
        let temp_path = tmp.into_temp_path();
        if let Err(err) = rename_with_retry(&temp_path, &self.vault_path) {
            return Err(match err.kind() {
                io::ErrorKind::PermissionDenied => SecretStoreError::PermissionDenied,
                _ => SecretStoreError::Io,
            });
        }
        let _ = temp_path.keep();
        Ok(())
    }
}

/// Encodes a 32-byte master key as a lowercase hexadecimal string inside a zeroizing buffer (`hex`).
pub(crate) fn encode_hex_key(key: &[u8; 32]) -> Zeroizing<String> {
    Zeroizing::new(hex::encode(key))
}

/// Accumulates hydrated plaintext secrets and missing field labels during fail-closed resolution.
pub(crate) struct SecretHydrator<'a> {
    secret_map: &'a HashMap<String, Zeroizing<String>>,
    secret_values: Vec<String>,
    missing_fields: Vec<String>,
}

impl<'a> SecretHydrator<'a> {
    /// Creates a new fail-closed hydrator over `secret_map`.
    pub(crate) fn new(secret_map: &'a HashMap<String, Zeroizing<String>>) -> Self {
        Self {
            secret_map,
            secret_values: Vec::new(),
            missing_fields: Vec::new(),
        }
    }

    /// Resolves `secret_ref`, recording `field_label` if the `sec_*` entry is missing.
    pub(crate) fn lookup(&mut self, secret_ref: Option<&str>, field_label: &str) -> Option<String> {
        let secret_ref = secret_ref?;
        let Some(val) = self.secret_map.get(secret_ref) else {
            self.missing_fields.push(field_label.to_string());
            return None;
        };
        if !val.is_empty() {
            self.secret_values.push((**val).clone());
        }
        Some((**val).clone())
    }

    /// Completes hydration with collected non-empty secrets or the list of missing field labels.
    pub(crate) fn finish(self) -> Result<Vec<String>, Vec<String>> {
        if self.missing_fields.is_empty() {
            Ok(self.secret_values)
        } else {
            Err(self.missing_fields)
        }
    }
}

/// Decodes a 64-character hex master key stored in the OS keyring (`hex`).
pub(crate) fn decode_hex_key(raw: &str) -> Result<Zeroizing<[u8; 32]>, SecretStoreError> {
    let mut key = Zeroizing::new([0u8; 32]);
    hex::decode_to_slice(raw.as_bytes(), key.as_mut())
        .map_err(|_| SecretStoreError::DecryptionFailed)?;
    Ok(key)
}

/// Applies strict `0600` permissions on Unix (`secrets.enc` relies on AEAD encryption on all platforms).
fn harden_file_permissions(path: &Path) -> Result<(), SecretStoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|_| SecretStoreError::PermissionDenied)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}
