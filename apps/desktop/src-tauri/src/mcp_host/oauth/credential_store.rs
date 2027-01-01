//! `rmcp::transport::auth::CredentialStore` implementation backed by `InstanceSecretStore`
//! (`secrets.enc`) and `SettingsStore` (`settings.json`) with strict 1:1 `sec_*` ownership
//! and a per-server single-flight `tokio::sync::Mutex` refresh guard.

use std::{future::Future, pin::Pin, sync::Arc};

use pamu_provider_api::{ExternalMcpAuthConfig, ExternalMcpTransportConfig};
use rmcp::transport::auth::{
    AuthError, CredentialRefreshGuard, CredentialStore, StoredCredentials,
};
use tokio::sync::Mutex as TokioMutex;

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
        }
    }
}

/// Encrypted credential store for one user-managed OAuth 2.1 external MCP server.
#[derive(Clone)]
pub struct VaultOAuthCredentialStore {
    server_id: String,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    refresh_lock: Option<Arc<TokioMutex<()>>>,
}

impl VaultOAuthCredentialStore {
    /// Creates a credential store bound to `server_id` and its shared single-flight `refresh_lock`.
    pub fn new(
        server_id: String,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        refresh_lock: Arc<TokioMutex<()>>,
    ) -> Self {
        Self {
            server_id,
            settings,
            secrets,
            refresh_lock: Some(refresh_lock),
        }
    }

    /// Creates a credential store for callers that already hold the per-server single-flight
    /// refresh mutex so `acquire_refresh_guard` does not deadlock by re-locking it.
    pub(crate) fn new_caller_locked(
        server_id: String,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self {
            server_id,
            settings,
            secrets,
            refresh_lock: None,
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
        execute_two_store_mutation::<_, (), VaultCredentialError>(
            &self.settings,
            &self.secrets,
            |snapshot| {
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

    /// Clears `credentials_secret_ref` on this server in `settings.json` and deletes the old `sec_*` entry.
    pub(crate) fn clear_sync(&self) -> Result<(), AuthError> {
        let server_id = self.server_id.clone();
        let removed_ref = execute_locked_settings_mutation::<Option<String>, SettingsError>(
            &self.settings,
            || {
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
            tokio::task::spawn_blocking(move || this.clear_sync())
                .await
                .map_err(|err| AuthError::CredentialStoreError(err.to_string()))?
        })
    }

    /// Removes definitively rejected (`invalid_grant`) refresh credentials without reacquiring the refresh lock.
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
            tokio::task::spawn_blocking(move || this.clear_sync())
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
