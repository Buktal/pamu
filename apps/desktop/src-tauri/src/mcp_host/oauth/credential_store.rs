//! `rmcp::transport::auth::CredentialStore` implementation backed by `InstanceSecretStore`
//! (`secrets.enc`) and `SettingsStore` (`settings.json`) with strict 1:1 `sec_*` ownership
//! and a per-server single-flight `tokio::sync::Mutex` refresh guard.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use pamu_provider_api::{ExternalMcpAuthConfig, ExternalMcpTransportConfig};
use rmcp::transport::auth::{
    AuthError, AuthorizationMetadata, CredentialRefreshGuard, CredentialStore, OAuthTokenResponse,
    StoredCredentials,
};
use tokio::sync::Mutex as TokioMutex;
use zeroize::Zeroizing;

/// Upper bound on the proactive refresh buffer before cached access-token expiry (30 s, matching SDK).
pub(super) const OAUTH_PROACTIVE_REFRESH_BUFFER_SECS: u64 = 30;

/// Maximum lifetime of cached per-server OAuth discovery metadata before re-discovery (15 min).
const OAUTH_DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(15 * 60);

use crate::host_store::{
    secrets::{InstanceSecretStore, SecretBatchPatch, SecretStoreError},
    settings::{SettingsError, SettingsStore},
    transaction::{execute_locked_settings_mutation, execute_two_store_mutation},
};

/// Internal error union mapping `SettingsStore` / `InstanceSecretStore` errors to `AuthError`.
enum VaultCredentialError {
    Settings(SettingsError),
    Secret(SecretStoreError),
    NotOAuthServer,
    Revoked,
}

impl From<SettingsError> for VaultCredentialError {
    /// Wraps a settings persistence error.
    fn from(err: SettingsError) -> Self {
        Self::Settings(err)
    }
}

impl From<SecretStoreError> for VaultCredentialError {
    /// Wraps an encrypted vault error.
    fn from(err: SecretStoreError) -> Self {
        Self::Secret(err)
    }
}

impl VaultCredentialError {
    /// Converts into `rmcp::transport::auth::AuthError` without leaking secret values.
    fn into_auth_error(self) -> AuthError {
        match self {
            Self::Settings(err) => AuthError::CredentialStoreError(err.summary().to_string()),
            Self::Secret(err) => AuthError::CredentialStoreError(err.summary().to_string()),
            Self::NotOAuthServer => AuthError::CredentialStoreError(
                "Target external MCP server is not configured for OAuth".to_string(),
            ),
            Self::Revoked => AuthError::CredentialStoreError(
                "OAuth session was revoked before credentials could be saved".to_string(),
            ),
        }
    }
}

/// Dual monotonic epoch guard checking both global vault resets and per-server revocations.
#[derive(Clone)]
pub(crate) struct RevocationEpochGuard {
    vault_reset_epoch: Arc<AtomicU64>,
    expected_vault_epoch: u64,
    server_revocation_epoch: Arc<AtomicU64>,
    expected_server_epoch: u64,
}

impl RevocationEpochGuard {
    /// Captures the current global vault-reset epoch and per-server revocation epoch.
    pub(crate) fn capture(
        vault_reset_epoch: Arc<AtomicU64>,
        server_revocation_epoch: Arc<AtomicU64>,
    ) -> Self {
        let expected_vault_epoch = vault_reset_epoch.load(Ordering::Acquire);
        let expected_server_epoch = server_revocation_epoch.load(Ordering::Acquire);
        Self {
            vault_reset_epoch,
            expected_vault_epoch,
            server_revocation_epoch,
            expected_server_epoch,
        }
    }

    /// Returns whether either the global vault or this server's epoch has advanced since capture.
    fn is_revoked(&self) -> bool {
        self.vault_reset_epoch.load(Ordering::Acquire) != self.expected_vault_epoch
            || self.server_revocation_epoch.load(Ordering::Acquire) != self.expected_server_epoch
    }

    /// Advances only this server's revocation epoch (never affecting sibling servers).
    fn bump_server(&self) {
        self.server_revocation_epoch.fetch_add(1, Ordering::AcqRel);
    }
}

/// Encrypted credential store for one user-managed OAuth 2.1 external MCP server.
#[derive(Clone)]
pub struct VaultOAuthCredentialStore {
    server_id: String,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    refresh_lock: Option<Arc<TokioMutex<()>>>,
    epochs: RevocationEpochGuard,
}

impl VaultOAuthCredentialStore {
    /// Creates a credential store bound to `server_id`, its shared single-flight `refresh_lock`,
    /// and its captured `RevocationEpochGuard`.
    pub(crate) fn new(
        server_id: String,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        refresh_lock: Arc<TokioMutex<()>>,
        epochs: RevocationEpochGuard,
    ) -> Self {
        Self {
            server_id,
            settings,
            secrets,
            refresh_lock: Some(refresh_lock),
            epochs,
        }
    }

    /// Creates a credential store for callers that already hold the per-server single-flight
    /// refresh mutex so `acquire_refresh_guard` does not deadlock by re-locking it.
    pub(crate) fn new_caller_locked(
        server_id: String,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        epochs: RevocationEpochGuard,
    ) -> Self {
        Self {
            server_id,
            settings,
            secrets,
            refresh_lock: None,
            epochs,
        }
    }

    /// Reads the current `credentials_secret_ref` from `settings.json` strictly for this `UserPamu` server.
    pub(crate) fn load_sync(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let secret_ref = self.settings.with_current(|cfg| {
            let server = cfg.external_mcp_servers.get(&self.server_id)?;
            oauth_credentials_ref(&server.transport).map(str::to_string)
        });
        let Some(secret_ref) = secret_ref else {
            return Ok(None);
        };
        let map = self
            .secrets
            .get_many(std::slice::from_ref(&secret_ref))
            .map_err(|err| AuthError::CredentialStoreError(err.summary().to_string()))?;
        let Some(raw_json) = map.get(&secret_ref) else {
            return Ok(None);
        };
        let parsed: StoredCredentials = serde_json::from_str(raw_json).map_err(|err| {
            AuthError::CredentialStoreError(format!("Stored OAuth credentials corrupted: {err}"))
        })?;
        Ok(Some(parsed))
    }

    /// Atomically encrypts `credentials` into `secrets.enc` and updates `credentials_secret_ref`
    /// in `settings.json`, deleting any replaced `sec_*` entry only after settings commit.
    pub(crate) fn save_sync(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        let encoded = serde_json::to_string(&credentials).map_err(|err| {
            AuthError::CredentialStoreError(format!("Failed to serialize OAuth credentials: {err}"))
        })?;
        let server_id = self.server_id.clone();
        let epochs = self.epochs.clone();
        execute_two_store_mutation::<_, (), VaultCredentialError>(
            &self.settings,
            &self.secrets,
            |snapshot| {
                if epochs.is_revoked() {
                    return Err(VaultCredentialError::Revoked);
                }
                let server = snapshot
                    .external_mcp_servers
                    .get(&server_id)
                    .ok_or(VaultCredentialError::NotOAuthServer)?;
                if !server.uses_oauth() {
                    return Err(VaultCredentialError::NotOAuthServer);
                }
                let prev_ref = oauth_credentials_ref(&server.transport).map(str::to_string);
                let mut batch = SecretBatchPatch::default();
                let next_ref = batch.stage_put(&encoded)?;
                let obsolete = prev_ref.into_iter().collect();
                Ok((batch, obsolete, next_ref))
            },
            |current, _commit, next_ref| {
                let server = current
                    .external_mcp_servers
                    .get_mut(&server_id)
                    .ok_or(VaultCredentialError::NotOAuthServer)?;
                let slot = oauth_credentials_ref_mut(&mut server.transport)
                    .ok_or(VaultCredentialError::NotOAuthServer)?;
                *slot = Some(next_ref);
                Ok(())
            },
        )
        .map(|_| ())
        .map_err(VaultCredentialError::into_auth_error)
    }

    /// Clears `credentials_secret_ref` on this server in `settings.json`, advances this server's
    /// revocation epoch under the settings mutation lock so stale `save_sync` writes for this
    /// server fail closed without impacting sibling servers, and deletes the old `sec_*` entry.
    pub(crate) fn clear_sync(&self) -> Result<(), AuthError> {
        self.clear_sync_inner(false)
    }

    /// Clears `credentials_secret_ref` only when neither the global vault nor this server's epoch
    /// has advanced since capture, preventing stale `invalid_grant` callbacks from wiping freshly
    /// re-authenticated credentials.
    pub(crate) fn clear_if_not_revoked_sync(&self) -> Result<(), AuthError> {
        self.clear_sync_inner(true)
    }

    /// Shared locked credential clearing helper optionally guarding against stale revocation epochs.
    fn clear_sync_inner(&self, skip_if_revoked: bool) -> Result<(), AuthError> {
        let server_id = self.server_id.clone();
        let epochs = self.epochs.clone();
        let removed_ref = execute_locked_settings_mutation::<Option<String>, SettingsError>(
            &self.settings,
            || {
                if skip_if_revoked && epochs.is_revoked() {
                    return Ok(None);
                }
                epochs.bump_server();
                let (_, prev) =
                    self.settings
                        .try_update::<Option<String>, SettingsError>(|current| {
                            let Some(server) = current.external_mcp_servers.get_mut(&server_id)
                            else {
                                return Ok(None);
                            };
                            Ok(oauth_credentials_ref_mut(&mut server.transport)
                                .and_then(Option::take))
                        })?;
                Ok(prev)
            },
        )
        .map_err(|err| AuthError::CredentialStoreError(err.summary().to_string()))?;

        if let Some(old_ref) = removed_ref {
            let _ = self.secrets.delete_many(&[old_ref]);
        }
        Ok(())
    }
}

impl CredentialStore for VaultOAuthCredentialStore {
    /// Loads encrypted OAuth credentials from `InstanceSecretStore` on a blocking thread.
    fn load<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<StoredCredentials>, AuthError>> + Send + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        let this = self.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || this.load_sync())
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
        })
    }

    /// Persists rotated or newly exchanged OAuth credentials atomically into `secrets.enc`.
    fn save<'life0, 'async_trait>(
        &'life0 self,
        credentials: StoredCredentials,
    ) -> Pin<Box<dyn Future<Output = Result<(), AuthError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        let this = self.clone();
        Box::pin(async move {
            let _async_guard = this.settings.async_mutation_lock().lock_owned().await;
            tokio::task::spawn_blocking(move || this.save_sync(credentials))
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
        })
    }

    /// Clears persisted OAuth credentials from `settings.json` and `secrets.enc`.
    fn clear<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<Box<dyn Future<Output = Result<(), AuthError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        let this = self.clone();
        Box::pin(async move {
            let _async_guard = this.settings.async_mutation_lock().lock_owned().await;
            tokio::task::spawn_blocking(move || this.clear_sync())
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
        })
    }

    /// Removes definitively rejected (`invalid_grant`) refresh credentials without reacquiring the
    /// refresh lock, skipping the clear if a newer revocation/re-login superseded this store.
    fn on_refresh_token_rejected<'life0, 'life1, 'async_trait>(
        &'life0 self,
        _credentials: &'life1 StoredCredentials,
    ) -> Pin<Box<dyn Future<Output = Result<(), AuthError>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        let this = self.clone();
        Box::pin(async move {
            let _async_guard = this.settings.async_mutation_lock().lock_owned().await;
            tokio::task::spawn_blocking(move || this.clear_if_not_revoked_sync())
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
        })
    }

    /// Acquires the per-server single-flight refresh mutex when not already held by the caller.
    fn acquire_refresh_guard<'life0, 'async_trait>(
        &'life0 self,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Option<CredentialRefreshGuard>, AuthError>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async move {
            let Some(lock) = &self.refresh_lock else {
                return Ok(None);
            };
            let guard = Arc::clone(lock).lock_owned().await;
            Ok(Some(CredentialRefreshGuard::new(guard)))
        })
    }
}

/// Returns the persisted OAuth `credentials_secret_ref` on a remote OAuth transport, if present.
pub(crate) fn oauth_credentials_ref(transport: &ExternalMcpTransportConfig) -> Option<&str> {
    match transport {
        ExternalMcpTransportConfig::StreamableHttp(remote)
        | ExternalMcpTransportConfig::Sse(remote) => match &remote.auth {
            ExternalMcpAuthConfig::OAuth {
                credentials_secret_ref,
                ..
            } => credentials_secret_ref.as_deref(),
            _ => None,
        },
        ExternalMcpTransportConfig::Stdio { .. } => None,
    }
}

/// Returns a mutable handle to the OAuth `credentials_secret_ref` slot on a remote OAuth transport.
fn oauth_credentials_ref_mut(
    transport: &mut ExternalMcpTransportConfig,
) -> Option<&mut Option<String>> {
    match transport {
        ExternalMcpTransportConfig::StreamableHttp(remote)
        | ExternalMcpTransportConfig::Sse(remote) => match &mut remote.auth {
            ExternalMcpAuthConfig::OAuth {
                credentials_secret_ref,
                ..
            } => Some(credentials_secret_ref),
            _ => None,
        },
        ExternalMcpTransportConfig::Stdio { .. } => None,
    }
}

/// Cached OAuth discovery metadata bound to one server's expanded endpoint URL.
#[derive(Clone)]
struct CachedDiscoveryMetadata {
    endpoint_url: String,
    metadata: AuthorizationMetadata,
    cached_at: Instant,
}

/// Per-server in-memory cache of discovered OAuth authorization server metadata with TTL expiry.
#[derive(Default)]
pub(super) struct DiscoveryMetadataCache {
    entries: StdMutex<HashMap<String, CachedDiscoveryMetadata>>,
}

impl DiscoveryMetadataCache {
    /// Returns cached discovery metadata for `(server_id, url)` if fresh within `OAUTH_DISCOVERY_CACHE_TTL`.
    pub(super) fn get(&self, server_id: &str, url: &str) -> Option<AuthorizationMetadata> {
        let mut cache = self.entries.lock().expect("lock poisoned");
        let entry = cache.get(server_id)?;
        if entry.endpoint_url == url && entry.cached_at.elapsed() < OAUTH_DISCOVERY_CACHE_TTL {
            return Some(entry.metadata.clone());
        }
        cache.remove(server_id);
        None
    }

    /// Stores discovered OAuth metadata for `(server_id, url)`.
    pub(super) fn put(&self, server_id: &str, url: &str, metadata: AuthorizationMetadata) {
        self.entries.lock().expect("lock poisoned").insert(
            server_id.to_string(),
            CachedDiscoveryMetadata {
                endpoint_url: url.to_string(),
                metadata,
                cached_at: Instant::now(),
            },
        );
    }

    /// Evicts any cached discovery metadata for `server_id`.
    pub(super) fn remove(&self, server_id: &str) {
        self.entries
            .lock()
            .expect("lock poisoned")
            .remove(server_id);
    }

    /// Clears all cached discovery metadata across every server.
    pub(super) fn clear(&self) {
        self.entries.lock().expect("lock poisoned").clear();
    }
}

/// Computes the proactive refresh buffer `min(30, expires_in / 2).max(1)` matching the OAuth SDK.
pub(super) const fn proactive_refresh_buffer_secs(expires_in: u64) -> u64 {
    let half = expires_in / 2;
    let clamped = if half < OAUTH_PROACTIVE_REFRESH_BUFFER_SECS {
        half
    } else {
        OAUTH_PROACTIVE_REFRESH_BUFFER_SECS
    };
    if clamped < 1 { 1 } else { clamped }
}

/// Returns a cached access token directly when non-empty and outside `min(30, expires_in/2).max(1)`.
pub(super) fn extract_fresh_cached_access_token(
    stored: &StoredCredentials,
) -> Option<Zeroizing<String>> {
    let resp = stored.token_response.as_ref()?;
    let val = serde_json::to_value(resp).ok()?;
    let obj = val.as_object()?;
    let token = obj.get("access_token")?.as_str()?.trim();
    if token.is_empty() {
        return None;
    }
    if let Some(expires_in) = obj.get("expires_in").and_then(serde_json::Value::as_u64) {
        let received_at = stored.token_received_at?;
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let elapsed = now_secs.saturating_sub(received_at);
        let remaining = expires_in.saturating_sub(elapsed);
        if remaining < proactive_refresh_buffer_secs(expires_in) {
            return None;
        }
    }
    Some(Zeroizing::new(token.to_string()))
}

/// Extracts the `access_token` string from an `rmcp` OAuth token response without a direct `oauth2` dep.
pub(super) fn extract_access_token(resp: &OAuthTokenResponse) -> Option<String> {
    serde_json::to_value(resp)
        .ok()
        .and_then(|val| val.get("access_token")?.as_str().map(str::to_string))
}

/// Loads an optional pre-registered OAuth `client_secret` from `secrets.enc` off the async worker.
pub(super) async fn load_oauth_client_secret_blocking(
    secrets: &Arc<InstanceSecretStore>,
    secret_ref: Option<&str>,
) -> Result<Option<Zeroizing<String>>, super::manager::OAuthAccessError> {
    use super::manager::OAuthAccessError;
    let Some(secret_ref) = secret_ref.map(str::to_string) else {
        return Ok(None);
    };
    let secrets = Arc::clone(secrets);
    let secret = tokio::task::spawn_blocking(move || {
        let map = secrets
            .get_many(std::slice::from_ref(&secret_ref))
            .map_err(|err| OAuthAccessError::Transient(err.summary().to_string()))?;
        let Some(value) = map.get(&secret_ref) else {
            return Err(OAuthAccessError::ReauthRequired(
                "OAuth client secret is missing from credential vault".to_string(),
            ));
        };
        Ok(value.clone())
    })
    .await
    .map_err(|err| OAuthAccessError::Transient(err.to_string()))??;
    Ok(Some(secret))
}
