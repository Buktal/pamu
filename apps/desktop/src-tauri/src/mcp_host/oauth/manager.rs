//! Outbound MCP OAuth 2.1 coordinator (`OutboundOAuthManager`) built on official `rmcp` `auth`.
//! Wires `VaultOAuthCredentialStore` (`InstanceSecretStore`), `SharedPoolOAuthHttpClient`
//! (`SharedHttpPool`), per-server single-flight refresh locks, IdP quirk tolerances (missing
//! metadata `issuer` and missing cross-origin callback `iss`), loopback PKCE interactive login,
//! instant sign-out / `reset_vault` revocation, and passive `McpOAuthStatus` reporting.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::extensions::mcp_probe::env_expand::expand_user_remote_url;
use pamu_platform::http::is_loopback_url;
use pamu_provider_api::{ExternalMcpAuthConfig, ExternalMcpTransportConfig, McpOAuthStatus};
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, CredentialStore, OAuthAddressPolicy, OAuthClientConfig,
};
use tokio::{net::TcpListener, sync::Mutex as TokioMutex};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::host_store::{secrets::InstanceSecretStore, settings::SettingsStore};

use super::{
    callback::await_loopback_oauth_callback,
    credential_store::{RevocationEpochGuard, VaultOAuthCredentialStore, oauth_credentials_ref},
    http_client::SharedPoolOAuthHttpClient,
};

/// Maximum duration waiting for the user to complete OAuth browser sign-in on the loopback callback.
pub(super) const OAUTH_INTERACTIVE_LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Proactive refresh buffer before cached access-token expiry (60 s).
const OAUTH_PROACTIVE_REFRESH_BUFFER_SECS: u64 = 60;

/// Placeholder redirect URI used when configuring a confidential client strictly for token refresh.
const REFRESH_ONLY_REDIRECT_URI: &str = "http://127.0.0.1/callback";

/// Controlled errors returned by interactive OAuth login/sign-out flows.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OAuthManagerError {
    #[error("External MCP server '{0}' was not found")]
    NotFound(String),
    #[error("External MCP server '{0}' is not configured for OAuth sign-in")]
    NotOAuthServer(String),
    #[error("OAuth sign-in cancelled")]
    Cancelled,
    #[error("OAuth sign-in timed out waiting for browser callback")]
    TimedOut,
    #[error("OAuth discovery or authorization failed: {0}")]
    AuthFailed(String),
    #[error("Failed to open browser for OAuth sign-in: {0}")]
    BrowserOpenFailed(String),
}

/// Typed outcome when acquiring or refreshing an upstream OAuth Bearer token for `/mcp/up/<id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OAuthAccessError {
    NotFound,
    NotOAuth,
    ReauthRequired(String),
    Transient(String),
}

/// Secret-free snapshot of one OAuth-enabled `UserPamu` external MCP server.
#[derive(Clone, Debug)]
struct OAuthServerSnapshot {
    url: String,
    client_id: Option<String>,
    client_secret_ref: Option<String>,
    scopes: Vec<String>,
}

/// Callback invoked synchronously when one server (`Some(id)`) or the entire vault (`None`) is revoked.
type StreamRevoker = Arc<dyn Fn(Option<&str>) + Send + Sync>;

/// Per-server single-flight refresh mutex paired with a per-server monotonic revocation epoch
/// so sign-out, config edits, or login cancellation on one server never abort sibling servers.
#[derive(Clone)]
struct ServerOAuthSyncState {
    refresh_lock: Arc<TokioMutex<()>>,
    revocation_epoch: Arc<AtomicU64>,
}

/// Coordinates OAuth 2.1 interactive sign-in, single-flight token refresh, passive status lookup,
/// and synchronous stream-revocation callbacks across all `UserPamu` external MCP servers.
pub struct OutboundOAuthManager {
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    server_states: StdMutex<HashMap<String, ServerOAuthSyncState>>,
    login_seq: AtomicU64,
    active_logins: StdMutex<HashMap<String, (u64, CancellationToken)>>,
    expired_servers: StdMutex<HashSet<String>>,
    revokers: StdMutex<Vec<StreamRevoker>>,
    vault_reset_epoch: Arc<AtomicU64>,
}

impl OutboundOAuthManager {
    /// Creates a new outbound OAuth 2.1 manager backed by `settings` and `secrets`.
    pub fn new(settings: Arc<SettingsStore>, secrets: Arc<InstanceSecretStore>) -> Arc<Self> {
        Arc::new(Self {
            settings,
            secrets,
            server_states: StdMutex::new(HashMap::new()),
            login_seq: AtomicU64::new(1),
            active_logins: StdMutex::new(HashMap::new()),
            expired_servers: StdMutex::new(HashSet::new()),
            revokers: StdMutex::new(Vec::new()),
            vault_reset_epoch: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Registers a synchronous revocation callback invoked with `Some(server_id)` on sign-out or
    /// `None` on vault reset so live Listener A `/mcp/up/<id>` streams sever instantaneously.
    pub fn register_stream_revoker(&self, revoker: StreamRevoker) {
        self.revokers.lock().expect("lock poisoned").push(revoker);
    }

    /// Returns passive OAuth 2.1 status without decrypting `secrets.enc` or issuing network calls.
    /// Returns `None` for non-OAuth servers or unknown server IDs.
    pub fn oauth_status(&self, server_id: &str) -> Option<McpOAuthStatus> {
        let has_creds_ref = self.settings.with_current(|cfg| {
            let server = cfg.external_mcp_servers.get(server_id)?;
            if !server.uses_oauth() {
                return None;
            }
            Some(oauth_credentials_ref(&server.transport).is_some())
        })?;
        if self
            .active_logins
            .lock()
            .expect("lock poisoned")
            .contains_key(server_id)
        {
            return Some(McpOAuthStatus::SigningIn);
        }
        if !has_creds_ref {
            return Some(McpOAuthStatus::SignedOut);
        }
        if self
            .expired_servers
            .lock()
            .expect("lock poisoned")
            .contains(server_id)
        {
            return Some(McpOAuthStatus::Expired);
        }
        Some(McpOAuthStatus::SignedIn)
    }

    /// Runs the full interactive OAuth 2.1 PKCE authorization flow (RFC 9728 / RFC 8414 discovery,
    /// Dynamic Client Registration or pre-registered client, loopback `/callback`, token exchange,
    /// and encrypted persistence into `secrets.enc`).
    pub async fn start_interactive_login<F>(
        &self,
        server_id: &str,
        open_browser: F,
    ) -> Result<McpOAuthStatus, OAuthManagerError>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        let snapshot = self.load_oauth_snapshot(server_id)?;
        let (login_id, login_cancel) = self.begin_login_slot(server_id);
        let result = self
            .run_interactive_login_inner(server_id, &snapshot, open_browser, login_cancel)
            .await;
        self.clear_login_slot(server_id, login_id);
        if result.is_ok() {
            self.expired_servers
                .lock()
                .expect("lock poisoned")
                .remove(server_id);
        }
        result
    }

    /// Cancels an active interactive OAuth login flow for `server_id`, returning `true` if active.
    pub fn cancel_login(&self, server_id: &str) -> bool {
        if let Some((_, ct)) = self
            .active_logins
            .lock()
            .expect("lock poisoned")
            .remove(server_id)
        {
            self.bump_server_epoch(server_id, false);
            ct.cancel();
            return true;
        }
        false
    }

    /// Signs out `server_id`: cancels any active login, wipes stored OAuth credentials from
    /// `settings.json` + `secrets.enc`, and immediately severs all live `/mcp/up/<id>` streams.
    pub fn sign_out(&self, server_id: &str) -> Result<(), OAuthManagerError> {
        let _ = self.load_oauth_snapshot(server_id)?;
        let _ = self.cancel_login(server_id);
        self.expired_servers
            .lock()
            .expect("lock poisoned")
            .remove(server_id);
        let store = self.credential_store(server_id);
        store
            .clear_sync()
            .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
        self.bump_server_epoch(server_id, true);
        self.fire_revokers(Some(server_id));
        Ok(())
    }

    /// Marks `server_id` as requiring re-authentication (e.g. after gateway `-32001` auth failure).
    pub fn mark_expired(&self, server_id: &str) {
        self.expired_servers
            .lock()
            .expect("lock poisoned")
            .insert(server_id.to_string());
    }

    /// Synchronously clears in-memory login/expired state and severs live gateway streams for `server_id`.
    pub fn notify_server_changed(&self, server_id: &str) {
        self.bump_server_epoch(server_id, true);
        let _ = self.cancel_login(server_id);
        self.expired_servers
            .lock()
            .expect("lock poisoned")
            .remove(server_id);
        self.fire_revokers(Some(server_id));
    }

    /// Cancels all in-flight interactive logins and severs live gateway streams on host shutdown
    /// without clearing persisted OAuth credentials from `secrets.enc`.
    pub fn shutdown(&self) {
        {
            let mut active = self.active_logins.lock().expect("lock poisoned");
            for (_, (_, ct)) in active.drain() {
                ct.cancel();
            }
        }
        self.fire_revokers(None);
    }

    /// Synchronously cancels all active logins, clears expired state, and aborts all live OAuth
    /// gateway streams when `reset_credentials_vault_with_hook` wipes `secrets.enc`.
    pub fn on_vault_reset(&self) {
        self.vault_reset_epoch.fetch_add(1, Ordering::AcqRel);
        {
            let mut active = self.active_logins.lock().expect("lock poisoned");
            for (_, (_, ct)) in active.drain() {
                ct.cancel();
            }
        }
        self.expired_servers.lock().expect("lock poisoned").clear();
        let drained: Vec<ServerOAuthSyncState> = self
            .server_states
            .lock()
            .expect("lock poisoned")
            .drain()
            .map(|(_, state)| state)
            .collect();
        for state in drained {
            state.revocation_epoch.fetch_add(1, Ordering::AcqRel);
        }
        self.fire_revokers(None);
    }

    /// Obtains a valid access token for `server_id`, fast-pathing fresh cached credentials without
    /// remote OAuth metadata discovery and proactively refreshing under lock only when near expiry.
    pub async fn get_access_token(
        &self,
        server_id: &str,
    ) -> Result<Zeroizing<String>, OAuthAccessError> {
        let snapshot = self
            .load_oauth_snapshot(server_id)
            .map_err(|err| match err {
                OAuthManagerError::NotFound(_) => OAuthAccessError::NotFound,
                OAuthManagerError::NotOAuthServer(_) => OAuthAccessError::NotOAuth,
                other => OAuthAccessError::ReauthRequired(other.to_string()),
            })?;
        let store = self.credential_store(server_id);
        let stored = store
            .load()
            .await
            .map_err(|err| classify_auth_error(server_id, self, err))?;
        let Some(stored) = stored else {
            return Err(OAuthAccessError::ReauthRequired(
                "OAuth sign-in required".to_string(),
            ));
        };
        if let Some(fresh) = extract_fresh_cached_access_token(&stored) {
            self.expired_servers
                .lock()
                .expect("lock poisoned")
                .remove(server_id);
            return Ok(fresh);
        }

        let mut manager = self.build_auth_manager(server_id, &snapshot).await?;
        let has_stored = manager
            .initialize_from_store()
            .await
            .map_err(|err| classify_auth_error(server_id, self, err))?;
        if !has_stored {
            return Err(OAuthAccessError::ReauthRequired(
                "OAuth sign-in required".to_string(),
            ));
        }
        self.apply_optional_client_secret(&mut manager, &snapshot)
            .await?;
        match manager.get_access_token().await {
            Ok(token) => {
                self.expired_servers
                    .lock()
                    .expect("lock poisoned")
                    .remove(server_id);
                Ok(Zeroizing::new(token))
            }
            Err(err) => Err(classify_auth_error(server_id, self, err)),
        }
    }

    /// Performs at most one single-flight silent refresh after upstream returned HTTP `401`.
    /// If a concurrent request already refreshed the token (`current != failed_token`), reuses the
    /// fresh token immediately without issuing a second token refresh request.
    pub async fn refresh_after_unauthorized(
        &self,
        server_id: &str,
        failed_token: &str,
        www_authenticate: Option<&str>,
    ) -> Result<Zeroizing<String>, OAuthAccessError> {
        let snapshot = self
            .load_oauth_snapshot(server_id)
            .map_err(|err| match err {
                OAuthManagerError::NotFound(_) => OAuthAccessError::NotFound,
                OAuthManagerError::NotOAuthServer(_) => OAuthAccessError::NotOAuth,
                other => OAuthAccessError::ReauthRequired(other.to_string()),
            })?;
        let lock = self.refresh_lock_for(server_id);
        let _single_flight_guard = lock.lock().await;

        // Check whether a sibling request already rotated the stored token while we waited.
        let store = self.credential_store(server_id);
        if let Ok(Some(stored)) = store.load().await
            && let Some(resp) = stored.token_response.as_ref()
            && let Some(latest) = extract_access_token(resp)
            && !latest.is_empty()
            && latest != failed_token
        {
            self.expired_servers
                .lock()
                .expect("lock poisoned")
                .remove(server_id);
            return Ok(Zeroizing::new(latest));
        }

        // Keep `_single_flight_guard` held across the entire refresh exchange; pass a caller-locked
        // credential store so `AuthorizationManager::refresh_token()` does not re-acquire the mutex.
        let mut manager = self
            .build_auth_manager_with_store(
                &snapshot,
                self.caller_locked_credential_store(server_id),
            )
            .await?;
        let resolution = manager
            .resolve_metadata_from_challenge(www_authenticate)
            .await
            .map_err(|err| classify_auth_error(server_id, self, err))?;
        manager.set_metadata(resolution.metadata);
        let has_stored = manager
            .initialize_from_store()
            .await
            .map_err(|err| classify_auth_error(server_id, self, err))?;
        if !has_stored {
            self.mark_expired(server_id);
            return Err(OAuthAccessError::ReauthRequired(
                "OAuth credentials missing; sign in again".to_string(),
            ));
        }
        self.apply_optional_client_secret(&mut manager, &snapshot)
            .await?;

        match manager.refresh_token().await {
            Ok(resp) => {
                let Some(token) = extract_access_token(&resp).filter(|value| !value.is_empty())
                else {
                    self.mark_expired(server_id);
                    return Err(OAuthAccessError::ReauthRequired(
                        "OAuth token refresh returned an empty access token".to_string(),
                    ));
                };
                self.expired_servers
                    .lock()
                    .expect("lock poisoned")
                    .remove(server_id);
                Ok(Zeroizing::new(token))
            }
            Err(err) => Err(classify_auth_error(server_id, self, err)),
        }
    }

    /// Executes the interactive PKCE authorization flow against a single-shot loopback callback listener.
    async fn run_interactive_login_inner<F>(
        &self,
        server_id: &str,
        snapshot: &OAuthServerSnapshot,
        open_browser: F,
        cancel: CancellationToken,
    ) -> Result<McpOAuthStatus, OAuthManagerError>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        let callback_listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|err| OAuthManagerError::AuthFailed(format!("Loopback bind failed: {err}")))?;
        let callback_port = callback_listener
            .local_addr()
            .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{callback_port}/callback");

        let mut manager = self
            .build_auth_manager(server_id, snapshot)
            .await
            .map_err(|err| OAuthManagerError::AuthFailed(format!("{err:?}")))?;
        let resolution = manager
            .resolve_metadata()
            .await
            .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
        manager.set_metadata(resolution.metadata);

        let scope_refs: Vec<&str> = snapshot.scopes.iter().map(String::as_str).collect();
        if let Some(client_id) = snapshot.client_id.as_deref() {
            let mut client_cfg = OAuthClientConfig::new(client_id, &redirect_uri)
                .with_scopes(snapshot.scopes.clone());
            if let Some(secret) = self.hydrate_client_secret(snapshot).await? {
                client_cfg = client_cfg.with_client_secret((*secret).clone());
            }
            manager
                .configure_client(client_cfg)
                .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
        } else {
            let registered = manager
                .register_client("Pamu", &redirect_uri, &scope_refs)
                .await
                .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
            manager
                .configure_client(registered)
                .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
        }

        let base_url = reqwest::Url::parse(&snapshot.url)
            .map_err(|err| OAuthManagerError::AuthFailed(format!("Invalid MCP URL: {err}")))?;
        let auth_url = manager
            .get_authorization_url(&scope_refs)
            .await
            .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;
        let auth_url = validate_oauth_authorization_url(&auth_url, &base_url)?;
        open_browser(&auth_url).map_err(OAuthManagerError::BrowserOpenFailed)?;

        let callback = await_loopback_oauth_callback(callback_listener, cancel).await?;
        manager
            .exchange_code_for_token_with_issuer(
                &callback.code,
                &callback.state,
                callback.iss.as_deref(),
            )
            .await
            .map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?;

        Ok(McpOAuthStatus::SignedIn)
    }

    /// Builds an `rmcp::transport::auth::AuthorizationManager` wired to `SharedPoolOAuthHttpClient`,
    /// `VaultOAuthCredentialStore`, and common IdP quirk tolerances.
    async fn build_auth_manager(
        &self,
        server_id: &str,
        snapshot: &OAuthServerSnapshot,
    ) -> Result<AuthorizationManager, OAuthAccessError> {
        self.build_auth_manager_with_store(snapshot, self.credential_store(server_id))
            .await
    }

    /// Builds an `AuthorizationManager` using an explicit `VaultOAuthCredentialStore` locking mode.
    async fn build_auth_manager_with_store(
        &self,
        snapshot: &OAuthServerSnapshot,
        store: VaultOAuthCredentialStore,
    ) -> Result<AuthorizationManager, OAuthAccessError> {
        let base_url = reqwest::Url::parse(&snapshot.url)
            .map_err(|err| OAuthAccessError::ReauthRequired(format!("Invalid MCP URL: {err}")))?;
        let http_client = Arc::new(SharedPoolOAuthHttpClient::for_base_url(&base_url));
        let mut manager = AuthorizationManager::new_with_oauth_http_client(base_url, http_client)
            .await
            .map_err(|err| OAuthAccessError::Transient(err.to_string()))?;
        // Tolerate IdPs that omit `issuer` in metadata or RFC 9207 `iss` in cross-origin callbacks.
        manager.set_allow_missing_issuer(true);
        manager.set_allow_missing_response_issuer(true);
        manager.set_credential_store(store);
        Ok(manager)
    }

    /// Re-applies confidential `client_secret` on `manager` after `initialize_from_store` when configured.
    async fn apply_optional_client_secret(
        &self,
        manager: &mut AuthorizationManager,
        snapshot: &OAuthServerSnapshot,
    ) -> Result<(), OAuthAccessError> {
        let Some(client_id) = snapshot.client_id.as_deref() else {
            return Ok(());
        };
        let Some(secret) = self
            .load_client_secret_blocking(snapshot.client_secret_ref.as_deref())
            .await?
        else {
            return Ok(());
        };
        let cfg = OAuthClientConfig::new(client_id, REFRESH_ONLY_REDIRECT_URI)
            .with_client_secret((*secret).clone())
            .with_scopes(snapshot.scopes.clone());
        manager
            .configure_client(cfg)
            .map_err(|err| OAuthAccessError::ReauthRequired(err.to_string()))
    }

    /// Hydrates an optional pre-registered OAuth `client_secret` from `secrets.enc` off the async worker.
    async fn hydrate_client_secret(
        &self,
        snapshot: &OAuthServerSnapshot,
    ) -> Result<Option<Zeroizing<String>>, OAuthManagerError> {
        self.load_client_secret_blocking(snapshot.client_secret_ref.as_deref())
            .await
            .map_err(|err| match err {
                OAuthAccessError::ReauthRequired(msg) | OAuthAccessError::Transient(msg) => {
                    OAuthManagerError::AuthFailed(msg)
                }
                OAuthAccessError::NotFound | OAuthAccessError::NotOAuth => {
                    OAuthManagerError::AuthFailed("OAuth client secret unavailable".to_string())
                }
            })
    }

    /// Reads an optional `client_secret` from `secrets.enc` via `spawn_blocking`.
    async fn load_client_secret_blocking(
        &self,
        secret_ref: Option<&str>,
    ) -> Result<Option<Zeroizing<String>>, OAuthAccessError> {
        let Some(secret_ref) = secret_ref.map(str::to_string) else {
            return Ok(None);
        };
        let secrets = Arc::clone(&self.secrets);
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

    /// Loads an OAuth server's non-secret snapshot strictly from Streamable HTTP `UserPamu` settings
    /// and expands `${env:VAR}` templates in its endpoint URL.
    fn load_oauth_snapshot(
        &self,
        server_id: &str,
    ) -> Result<OAuthServerSnapshot, OAuthManagerError> {
        self.settings.with_current(|cfg| {
            let server = cfg
                .external_mcp_servers
                .get(server_id)
                .ok_or_else(|| OAuthManagerError::NotFound(server_id.to_string()))?;
            match &server.transport {
                ExternalMcpTransportConfig::StreamableHttp(remote) => match &remote.auth {
                    ExternalMcpAuthConfig::OAuth {
                        client_id,
                        client_secret_ref,
                        scopes,
                        ..
                    } => {
                        let expanded_url = expand_user_remote_url(&remote.url).map_err(|err| {
                            OAuthManagerError::AuthFailed(format!(
                                "Failed to expand OAuth MCP endpoint URL: {err:?}"
                            ))
                        })?;
                        Ok(OAuthServerSnapshot {
                            url: expanded_url,
                            client_id: client_id.clone(),
                            client_secret_ref: client_secret_ref.clone(),
                            scopes: scopes.clone(),
                        })
                    }
                    _ => Err(OAuthManagerError::NotOAuthServer(server_id.to_string())),
                },
                ExternalMcpTransportConfig::Stdio { .. } | ExternalMcpTransportConfig::Sse(_) => {
                    Err(OAuthManagerError::NotOAuthServer(server_id.to_string()))
                }
            }
        })
    }

    /// Returns a `VaultOAuthCredentialStore` bound to `server_id`, its single-flight refresh mutex,
    /// and both global vault-reset and per-server revocation epoch snapshots.
    fn credential_store(&self, server_id: &str) -> VaultOAuthCredentialStore {
        let state = self.server_sync_state(server_id);
        let epochs = RevocationEpochGuard::capture(
            Arc::clone(&self.vault_reset_epoch),
            state.revocation_epoch,
        );
        VaultOAuthCredentialStore::new(
            server_id.to_string(),
            Arc::clone(&self.settings),
            Arc::clone(&self.secrets),
            state.refresh_lock,
            epochs,
        )
    }

    /// Returns a `VaultOAuthCredentialStore` for callers already holding `refresh_lock_for(server_id)`.
    fn caller_locked_credential_store(&self, server_id: &str) -> VaultOAuthCredentialStore {
        let state = self.server_sync_state(server_id);
        let epochs = RevocationEpochGuard::capture(
            Arc::clone(&self.vault_reset_epoch),
            state.revocation_epoch,
        );
        VaultOAuthCredentialStore::new_caller_locked(
            server_id.to_string(),
            Arc::clone(&self.settings),
            Arc::clone(&self.secrets),
            epochs,
        )
    }

    /// Returns (or creates) the per-server refresh lock + revocation epoch state.
    fn server_sync_state(&self, server_id: &str) -> ServerOAuthSyncState {
        let mut states = self.server_states.lock().expect("lock poisoned");
        states
            .entry(server_id.to_string())
            .or_insert_with(|| ServerOAuthSyncState {
                refresh_lock: Arc::new(TokioMutex::new(())),
                revocation_epoch: Arc::new(AtomicU64::new(0)),
            })
            .clone()
    }

    /// Returns (or creates) the per-server single-flight refresh `tokio::sync::Mutex`.
    fn refresh_lock_for(&self, server_id: &str) -> Arc<TokioMutex<()>> {
        self.server_sync_state(server_id).refresh_lock
    }

    /// Advances `server_id`'s revocation epoch (optionally removing its map entry after bumping)
    /// so in-flight credential saves for `server_id` fail closed without affecting other servers.
    fn bump_server_epoch(&self, server_id: &str, remove_entry: bool) {
        let state = {
            let mut states = self.server_states.lock().expect("lock poisoned");
            if remove_entry {
                states.remove(server_id)
            } else {
                states.get(server_id).cloned()
            }
        };
        if let Some(state) = state {
            state.revocation_epoch.fetch_add(1, Ordering::AcqRel);
        }
    }

    /// Installs a fresh login `(login_id, CancellationToken)` for `server_id`, cancelling any prior attempt.
    fn begin_login_slot(&self, server_id: &str) -> (u64, CancellationToken) {
        let login_id = self.login_seq.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        let prev = {
            let mut active = self.active_logins.lock().expect("lock poisoned");
            active.insert(server_id.to_string(), (login_id, token.clone()))
        };
        if let Some((_, prev_ct)) = prev {
            self.bump_server_epoch(server_id, false);
            prev_ct.cancel();
        }
        (login_id, token)
    }

    /// Removes `login_id` from `active_logins` strictly if it is still the registered login slot.
    fn clear_login_slot(&self, server_id: &str, login_id: u64) {
        let mut active = self.active_logins.lock().expect("lock poisoned");
        if active
            .get(server_id)
            .is_some_and(|(existing_id, _)| *existing_id == login_id)
        {
            active.remove(server_id);
        }
    }

    /// Invokes all registered synchronous gateway stream revokers.
    fn fire_revokers(&self, server_id: Option<&str>) {
        let revokers = self.revokers.lock().expect("lock poisoned").clone();
        for revoker in revokers {
            revoker(server_id);
        }
    }
}

/// Returns a cached access token directly when non-empty and not within the 60 s refresh buffer.
fn extract_fresh_cached_access_token(
    stored: &rmcp::transport::auth::StoredCredentials,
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
        if received_at.saturating_add(expires_in)
            <= now_secs.saturating_add(OAUTH_PROACTIVE_REFRESH_BUFFER_SECS)
        {
            return None;
        }
    }
    Some(Zeroizing::new(token.to_string()))
}

/// Classifies `rmcp::transport::auth::AuthError` into reauth-required vs transient failure.
fn classify_auth_error(
    server_id: &str,
    manager: &OutboundOAuthManager,
    err: AuthError,
) -> OAuthAccessError {
    match err {
        AuthError::AuthorizationRequired
        | AuthError::TokenRefreshRejected(_)
        | AuthError::TokenExpired
        | AuthError::InsufficientScope { .. }
        | AuthError::AuthorizationServerMismatch { .. }
        | AuthError::AuthorizationServerMissingIssuer { .. } => {
            manager.mark_expired(server_id);
            OAuthAccessError::ReauthRequired(err.to_string())
        }
        other => OAuthAccessError::Transient(other.to_string()),
    }
}

/// Extracts the `access_token` string from an `rmcp` OAuth token response without requiring a direct `oauth2` dependency.
fn extract_access_token(resp: &rmcp::transport::auth::OAuthTokenResponse) -> Option<String> {
    serde_json::to_value(resp)
        .ok()
        .and_then(|val| val.get("access_token")?.as_str().map(str::to_string))
}

/// Validates an OAuth authorization URL before invoking the OS browser opener.
pub(super) fn validate_oauth_authorization_url(
    raw: &str,
    base_url: &reqwest::Url,
) -> Result<String, OAuthManagerError> {
    let fail = |msg: &str| OAuthManagerError::AuthFailed(msg.to_string());
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.chars().any(char::is_control) {
        return Err(fail(
            "OAuth authorization URL is empty or has control chars",
        ));
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|err| fail(&format!("Invalid OAuth authorization URL: {err}")))?;
    if !parsed.has_host() {
        return Err(fail("OAuth authorization URL must include a valid host"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(fail("OAuth authorization URL must not contain userinfo"));
    }
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_url(&parsed) => {}
        scheme => return Err(fail(&format!("OAuth URL scheme '{scheme}' is not allowed"))),
    }
    if !OAuthAddressPolicy::new(base_url).allows_url(&parsed) {
        return Err(fail("OAuth authorization URL host is blocked by policy"));
    }
    Ok(parsed.into())
}
