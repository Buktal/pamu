//! Desktop host coordinator (`LocalMcpHost`) owning the shared `Arc<McpCore>`, same-user
//! `LocalPipeServer`, physically isolated optional external HTTP Listener B, live settings policy
//! projection, `VaultResetTeardownHook` implementation, and `ExitCoordinator` shutdown drain.

use std::{
    future::Future,
    io,
    path::Path,
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    RuntimeServices,
    host_contracts::{LocalMcpHttpBindMode, LocalMcpSettings},
    mcp::{
        HostToolkitProvider, INTERNAL_PAMU_MCP_SERVER_ID, INTERNAL_PAMU_MCP_SERVER_NAME,
        InternalMcpBridge, LocalMcpPolicyProvider, McpCore, McpInvocationScope, McpServerSession,
        NoopHostToolkitProvider,
    },
};
use pamu_platform::local_ipc::{LocalIpcEndpoint, derive_local_ipc_endpoint};
use pamu_provider_api::{
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, PermissionMode,
    ResolvedExternalMcpServer,
};
use tokio::sync::Mutex as TokioMutex;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    host_store::{
        data_reset::VaultResetTeardownHook, secrets::InstanceSecretStore, settings::SettingsStore,
    },
    lifecycle::startup::LocalIpcConnectionTracker,
    mcp_host::{
        auth_policy::{
            CredentialVerifier, SingleExternalTokenVerifier, credential_id_for_token,
            is_high_entropy_token,
        },
        http_external::{ExternalHttpError, ExternalHttpServer, ExternalHttpStatus},
        http_internal::{InternalHttpServer, InternalHttpStatus},
        local_pipe::LocalPipeServer,
        oauth::{OutboundOAuthGateway, OutboundOAuthManager},
        session_guard::SessionAuthGuard,
    },
};

/// Live `LocalMcpPolicyProvider` reading `DesktopSettings.local_mcp` wait-free from `SettingsStore`.
pub struct SettingsLocalMcpPolicyProvider {
    settings: Arc<SettingsStore>,
}

impl SettingsLocalMcpPolicyProvider {
    /// Wraps `settings` as a live policy provider for `McpCore`.
    pub fn new(settings: Arc<SettingsStore>) -> Self {
        Self { settings }
    }
}

impl LocalMcpPolicyProvider for SettingsLocalMcpPolicyProvider {
    /// Returns the latest `LocalMcpSettings` snapshot without blocking on disk I/O.
    fn local_mcp_settings(&self) -> LocalMcpSettings {
        self.settings.with_current(|cfg| cfg.local_mcp.clone())
    }
}

/// Derives the deterministic local IPC endpoint for `(app_identifier, data_dir)`.
pub fn resolve_local_ipc_endpoint(
    app_identifier: &str,
    data_dir: &Path,
) -> io::Result<LocalIpcEndpoint> {
    derive_local_ipc_endpoint(app_identifier, data_dir)
}

/// Live external Listener B paired with its mutable single-token verifier.
struct RunningExternalHttp {
    server: ExternalHttpServer,
    verifier: Arc<SingleExternalTokenVerifier>,
}

/// Synchronous teardown handle allowing `VaultResetTeardownHook::on_vault_reset` to sever all
/// external HTTP sessions and stateless calls immediately under `settings.lock_mutation()`.
struct ExternalHttpTeardownHandle {
    shutdown: CancellationToken,
    guard: Arc<SessionAuthGuard<McpServerSession>>,
    verifier: Arc<SingleExternalTokenVerifier>,
}

/// Coordinates Pamu's inbound local MCP transports (`LocalPipeServer`, physically isolated
/// lazy internal loopback Listener A + `/mcp/up/<id>` outbound OAuth gateway, and optional
/// external HTTP Listener B) over one `Arc<McpCore>`.
pub struct LocalMcpHost {
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    oauth: Arc<OutboundOAuthManager>,
    core: Arc<McpCore>,
    startup_tracker: Option<LocalIpcConnectionTracker>,
    parent_shutdown: CancellationToken,
    local_pipe: StdMutex<Option<LocalPipeServer>>,
    internal_http: TokioMutex<Option<Arc<InternalHttpServer>>>,
    internal_http_sync: StdMutex<Option<Arc<InternalHttpServer>>>,
    external_http: TokioMutex<Option<RunningExternalHttp>>,
    external_http_teardown: StdMutex<Option<ExternalHttpTeardownHandle>>,
    external_bound_port: StdMutex<Option<u16>>,
    last_http_error: StdMutex<Option<ExternalHttpError>>,
    vault_reset_epoch: Arc<AtomicU64>,
}

impl LocalMcpHost {
    /// Constructs a new `LocalMcpHost` backed by a fresh shared `Arc<McpCore>` with headless toolkit.
    pub fn new(
        services: RuntimeServices,
        data_dir: std::path::PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        startup_tracker: Option<LocalIpcConnectionTracker>,
        parent_shutdown: CancellationToken,
    ) -> Arc<Self> {
        Self::new_with_toolkit(
            services,
            data_dir,
            settings,
            secrets,
            Arc::new(NoopHostToolkitProvider),
            startup_tracker,
            parent_shutdown,
        )
    }

    /// Constructs a new `LocalMcpHost` with a host-injected `HostToolkitProvider`.
    pub fn new_with_toolkit(
        services: RuntimeServices,
        data_dir: std::path::PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        host_toolkit: Arc<dyn HostToolkitProvider>,
        startup_tracker: Option<LocalIpcConnectionTracker>,
        parent_shutdown: CancellationToken,
    ) -> Arc<Self> {
        let policy: Arc<dyn LocalMcpPolicyProvider> =
            Arc::new(SettingsLocalMcpPolicyProvider::new(Arc::clone(&settings)));
        let core = McpCore::new_with_toolkit(services, data_dir, policy, host_toolkit);
        Self::with_core(core, settings, secrets, startup_tracker, parent_shutdown)
    }

    /// Constructs a `LocalMcpHost` around an existing `Arc<McpCore>` (useful for shared/test cores).
    pub fn with_core(
        core: Arc<McpCore>,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        startup_tracker: Option<LocalIpcConnectionTracker>,
        parent_shutdown: CancellationToken,
    ) -> Arc<Self> {
        let oauth = OutboundOAuthManager::new(Arc::clone(&settings), Arc::clone(&secrets));
        Arc::new(Self {
            settings,
            secrets,
            oauth,
            core,
            startup_tracker,
            parent_shutdown,
            local_pipe: StdMutex::new(None),
            internal_http: TokioMutex::new(None),
            internal_http_sync: StdMutex::new(None),
            external_http: TokioMutex::new(None),
            external_http_teardown: StdMutex::new(None),
            external_bound_port: StdMutex::new(None),
            last_http_error: StdMutex::new(None),
            vault_reset_epoch: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Returns the outbound OAuth 2.1 coordinator managing interactive sign-in, single-flight
    /// token refresh, and stream revocation for user-managed external MCP servers.
    pub fn oauth_manager(&self) -> &Arc<OutboundOAuthManager> {
        &self.oauth
    }

    /// Collects active expanded env/header secret values registered by Listener A's OAuth gateway.
    pub fn collect_active_oauth_gateway_secrets(&self) -> Vec<String> {
        let server = self
            .internal_http_sync
            .lock()
            .expect("lock poisoned")
            .clone();
        server
            .and_then(|srv| {
                srv.oauth_gateway()
                    .map(|gw| gw.collect_expanded_secret_values())
            })
            .unwrap_or_default()
    }

    /// Returns a cycle-free weak `InternalMcpBridge` handle for attachment to `AgentRuntime`.
    pub fn weak_internal_bridge(self: &Arc<Self>) -> Arc<dyn InternalMcpBridge> {
        Arc::new(WeakInternalMcpBridge {
            weak: Arc::downgrade(self),
        })
    }

    /// Lazily starts physically isolated Internal Loopback Listener A (`127.0.0.1:0`) on first
    /// demand and returns its shared handle. Never affected by Listener B toggles or port changes.
    pub async fn ensure_internal_http(&self) -> Result<Arc<InternalHttpServer>, ExternalHttpError> {
        if let Some(existing) = self
            .internal_http_sync
            .lock()
            .expect("lock poisoned")
            .clone()
        {
            return Ok(existing);
        }
        let mut slot = self.internal_http.lock().await;
        if let Some(existing) = slot.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let gateway = OutboundOAuthGateway::new(
            Arc::clone(&self.settings),
            Arc::clone(&self.secrets),
            Arc::clone(&self.oauth),
            self.parent_shutdown.clone(),
        );
        let server = Arc::new(
            InternalHttpServer::start_with_oauth_gateway(
                Arc::clone(&self.core),
                gateway,
                self.parent_shutdown.clone(),
            )
            .await?,
        );
        *self.internal_http_sync.lock().expect("lock poisoned") = Some(Arc::clone(&server));
        *slot = Some(Arc::clone(&server));
        Ok(server)
    }

    /// Returns Listener A's live loopback status if lazy-started, or `None` while dormant.
    pub fn internal_http_status(&self) -> Option<InternalHttpStatus> {
        self.internal_http_sync
            .lock()
            .expect("lock poisoned")
            .as_ref()
            .map(|server| server.status().clone())
    }

    /// Revokes all active internal thread tokens and sessions on Listener A (e.g. when disabling
    /// `internal_agent_bridge_enabled`), without interrupting Listener B.
    pub async fn revoke_all_internal_sessions(&self) {
        let server = self
            .internal_http_sync
            .lock()
            .expect("lock poisoned")
            .clone();
        if let Some(server) = server {
            server.revoke_all_tokens().await;
        }
    }

    /// Returns the shared inbound `Arc<McpCore>` protocol engine.
    pub fn core(&self) -> &Arc<McpCore> {
        &self.core
    }

    /// Starts the same-user `LocalPipeServer` at `endpoint` if not already running.
    pub fn start_local_pipe(&self, endpoint: LocalIpcEndpoint) -> io::Result<()> {
        let mut slot = self.local_pipe.lock().expect("lock poisoned");
        if slot.is_some() {
            return Ok(());
        }
        let server = LocalPipeServer::start(
            endpoint,
            Arc::clone(&self.core),
            self.startup_tracker.clone(),
            self.parent_shutdown.clone(),
        )?;
        *slot = Some(server);
        Ok(())
    }

    /// Returns the live status of external HTTP Listener B if currently bound and serving.
    pub async fn external_http_status(&self) -> Option<ExternalHttpStatus> {
        self.external_http
            .lock()
            .await
            .as_ref()
            .filter(|running| !running.server.shutdown_token().is_cancelled())
            .map(|running| running.server.status().clone())
    }

    /// Returns the currently recorded bound port for external HTTP Listener B, if active.
    pub fn external_bound_port(&self) -> Option<u16> {
        *self.external_bound_port.lock().expect("lock poisoned")
    }

    /// Returns the latest external HTTP bind/auth error recorded during `sync_external_http`, if any.
    pub fn last_external_http_error(&self) -> Option<ExternalHttpError> {
        self.last_http_error.lock().expect("lock poisoned").clone()
    }

    /// Reconciles external HTTP Listener B against live `DesktopSettings.local_mcp` and `secrets.enc`:
    /// stops when disabled, rotates token in-place when only credentials changed, persists random
    /// port on first enable, and fails closed on non-loopback without a high-entropy token.
    pub async fn sync_external_http(
        &self,
    ) -> Result<Option<ExternalHttpStatus>, ExternalHttpError> {
        let result = self.sync_external_http_inner().await;
        let mut err_slot = self.last_http_error.lock().expect("lock poisoned");
        *err_slot = result.as_ref().err().cloned();
        result
    }

    /// Inner reconciliation step whose `Result` feeds `last_http_error` tracking.
    async fn sync_external_http_inner(
        &self,
    ) -> Result<Option<ExternalHttpStatus>, ExternalHttpError> {
        let reset_epoch = self.vault_reset_epoch.load(Ordering::Acquire);
        let cfg = self
            .settings
            .with_current(|settings| settings.local_mcp.clone());
        if !cfg.enabled || !cfg.http_enabled {
            self.stop_external_http().await;
            return Ok(None);
        }

        let hydrated_token = match self.hydrate_external_token(&cfg).await {
            Ok(token) => token,
            Err(err) => {
                self.stop_external_http().await;
                return Err(err);
            }
        };
        let (status, port_to_persist) = {
            let mut running_slot = self.external_http.lock().await;

            // If already running on the exact same bind mode and port, rotate credentials in place.
            if let Some(running) = running_slot.as_ref() {
                let status = running.server.status().clone();
                let same_port = cfg.http_port.is_none_or(|port| port == status.port);
                if status.bind_mode == cfg.http_bind_mode
                    && same_port
                    && !running.server.shutdown_token().is_cancelled()
                {
                    apply_credential_rotation(
                        &running.verifier,
                        running.server.guard(),
                        hydrated_token.as_deref().map(String::as_str),
                    )
                    .await;
                    self.set_external_http_active(true);
                    return Ok(Some(status));
                }
            }

            if let Some(previous) = running_slot.take() {
                self.clear_teardown_handle();
                *self.external_bound_port.lock().expect("lock poisoned") = None;
                self.set_external_http_active(false);
                previous.verifier.disable();
                previous.server.shutdown(Duration::from_secs(2)).await;
            }

            let verifier = Arc::new(match hydrated_token.as_deref().map(String::as_str) {
                Some(token) => SingleExternalTokenVerifier::require_token(token),
                None => SingleExternalTokenVerifier::loopback_open(),
            });
            let server = match ExternalHttpServer::start_with_verifier(
                Arc::clone(&self.core),
                cfg.http_bind_mode,
                cfg.http_port,
                Arc::clone(&verifier) as Arc<dyn CredentialVerifier>,
                None,
                self.parent_shutdown.clone(),
            )
            .await
            {
                Ok(server) => server,
                Err(err) => {
                    *self.external_bound_port.lock().expect("lock poisoned") = None;
                    self.set_external_http_active(false);
                    return Err(err);
                }
            };
            let status = server.status().clone();

            self.install_teardown_handle(&server, &verifier);
            if self.vault_reset_epoch.load(Ordering::Acquire) != reset_epoch {
                self.clear_teardown_handle();
                verifier.disable();
                server.shutdown(Duration::from_secs(2)).await;
                *self.external_bound_port.lock().expect("lock poisoned") = None;
                self.set_external_http_active(false);
                return Ok(None);
            }
            *self.external_bound_port.lock().expect("lock poisoned") = Some(status.port);
            self.set_external_http_active(true);
            *running_slot = Some(RunningExternalHttp { server, verifier });
            let persist_port = (cfg.http_port != Some(status.port)).then_some(status.port);
            (status, persist_port)
        };

        if let Some(bound_port) = port_to_persist {
            self.persist_allocated_external_http_port(bound_port).await;
        }
        Ok(Some(status))
    }

    /// Persists an auto-allocated external MCP HTTP port into `settings.json` off the async worker.
    async fn persist_allocated_external_http_port(&self, bound_port: u16) {
        let _async_guard = self.settings.async_mutation_lock().lock_owned().await;
        let settings = Arc::clone(&self.settings);
        match tokio::task::spawn_blocking(move || {
            settings.update(|desktop| {
                desktop.local_mcp.http_port = Some(bound_port);
            })
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(err)) => {
                log::warn!(
                    "failed to persist auto-allocated local MCP HTTP port {bound_port}: {err:?}"
                );
            }
            Err(err) => {
                log::warn!(
                    "settings persistence task aborted while saving local MCP HTTP port {bound_port}: {err}"
                );
            }
        }
    }

    /// Rebinds external HTTP Listener B onto a freshly allocated free port and persists it.
    pub async fn rebind_free_external_http_port(
        &self,
    ) -> Result<ExternalHttpStatus, ExternalHttpError> {
        self.stop_external_http().await;
        let _async_guard = self.settings.async_mutation_lock().lock_owned().await;
        let settings = Arc::clone(&self.settings);
        match tokio::task::spawn_blocking(move || {
            settings.update(|desktop| {
                desktop.local_mcp.http_port = None;
            })
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(err)) => {
                log::warn!("failed to clear local MCP HTTP port before rebind: {err:?}");
            }
            Err(err) => {
                log::warn!("settings persistence task aborted before rebind: {err}");
            }
        }
        self.sync_external_http().await?.ok_or_else(|| {
            ExternalHttpError::BindFailed("external local MCP HTTP is disabled".to_string())
        })
    }

    /// Stops external HTTP Listener B immediately, revoking all sessions and releasing its port.
    /// Physically isolated internal Listener A is never interrupted.
    pub async fn stop_external_http(&self) {
        self.stop_external_http_within(Duration::from_secs(2)).await;
    }

    /// Stops external HTTP Listener B within `budget`, releasing its port and teardown handle.
    async fn stop_external_http_within(&self, budget: Duration) {
        self.clear_teardown_handle();
        *self.external_bound_port.lock().expect("lock poisoned") = None;
        *self.last_http_error.lock().expect("lock poisoned") = None;
        self.set_external_http_active(false);
        let running = self.external_http.lock().await.take();
        if let Some(running) = running {
            running.verifier.disable();
            running.server.shutdown(budget).await;
        }
    }

    /// Gracefully drains Listener A, Listener B, in-flight OAuth logins, and `LocalPipeServer`.
    pub async fn shutdown(&self, budget: Duration) {
        let slice = (budget / 3).max(Duration::from_millis(200));
        self.oauth.shutdown();
        self.stop_external_http_within(slice).await;
        *self.internal_http_sync.lock().expect("lock poisoned") = None;
        let internal = self.internal_http.lock().await.take();
        if let Some(internal) = internal {
            internal.shutdown(slice).await;
        }
        let pipe = self.local_pipe.lock().expect("lock poisoned").take();
        if let Some(pipe) = pipe {
            pipe.shutdown(slice).await;
        }
    }

    /// Hydrates and entropy-validates the configured `sec_*` access token off the async worker,
    /// failing closed on LAN.
    async fn hydrate_external_token(
        &self,
        cfg: &LocalMcpSettings,
    ) -> Result<Option<Zeroizing<String>>, ExternalHttpError> {
        match cfg.http_auth_token_secret_ref.as_deref() {
            Some(secret_ref) => {
                let secret_ref_owned = secret_ref.to_string();
                let secrets = Arc::clone(&self.secrets);
                let token = tokio::task::spawn_blocking(move || {
                    let map = secrets
                        .get_many(std::slice::from_ref(&secret_ref_owned))
                        .map_err(|_| ExternalHttpError::AuthTokenUnavailable)?;
                    map.get(&secret_ref_owned)
                        .cloned()
                        .ok_or(ExternalHttpError::AuthTokenUnavailable)
                })
                .await
                .map_err(|_| ExternalHttpError::AuthTokenUnavailable)??;
                if !is_high_entropy_token(&token) {
                    return Err(ExternalHttpError::AuthTokenLowEntropy);
                }
                Ok(Some(token))
            }
            None => {
                if cfg.http_bind_mode == LocalMcpHttpBindMode::Lan {
                    return Err(ExternalHttpError::AuthTokenRequiredForLan);
                }
                Ok(None)
            }
        }
    }

    /// Registers the synchronous teardown handle used by `VaultResetTeardownHook`.
    fn install_teardown_handle(
        &self,
        server: &ExternalHttpServer,
        verifier: &Arc<SingleExternalTokenVerifier>,
    ) {
        let mut slot = self.external_http_teardown.lock().expect("lock poisoned");
        *slot = Some(ExternalHttpTeardownHandle {
            shutdown: server.shutdown_token(),
            guard: Arc::clone(server.guard()),
            verifier: Arc::clone(verifier),
        });
    }

    /// Clears the synchronous teardown handle.
    fn clear_teardown_handle(&self) {
        *self.external_http_teardown.lock().expect("lock poisoned") = None;
    }

    /// Updates headless idle auto-exit tracking for external HTTP availability.
    fn set_external_http_active(&self, active: bool) {
        if let Some(tracker) = &self.startup_tracker {
            tracker.set_external_http_active(active);
        }
    }
}

impl VaultResetTeardownHook for LocalMcpHost {
    /// Synchronously disables authentication, revokes all active stateful SSE streams and stateless
    /// calls on Listener B, and instantaneously aborts all live outbound OAuth 2.1 gateway streams
    /// and login flows under the vault reset mutation lock.
    fn on_vault_reset(&self) {
        self.vault_reset_epoch.fetch_add(1, Ordering::AcqRel);
        self.oauth.on_vault_reset();
        if let Some(internal) = self
            .internal_http_sync
            .lock()
            .expect("lock poisoned")
            .as_ref()
            && let Some(gw) = internal.oauth_gateway()
        {
            gw.revoke_all_sync();
        }
        let handle = self
            .external_http_teardown
            .lock()
            .expect("lock poisoned")
            .take();
        if let Some(handle) = handle {
            handle.verifier.disable();
            handle.guard.revoke_all_sync();
            handle.shutdown.cancel();
        }
        *self.external_bound_port.lock().expect("lock poisoned") = None;
        self.set_external_http_active(false);
    }
}

/// Weak-backed `InternalMcpBridge` adapter preventing `Arc` cycles between `AgentRuntime` and `LocalMcpHost`.
struct WeakInternalMcpBridge {
    weak: Weak<LocalMcpHost>,
}

impl InternalMcpBridge for WeakInternalMcpBridge {
    /// Reads `local_mcp.internal_agent_bridge_enabled` wait-free from `SettingsStore`.
    fn is_internal_bridge_enabled(&self) -> bool {
        self.weak.upgrade().is_some_and(|host| {
            host.settings
                .with_current(|cfg| cfg.local_mcp.internal_agent_bridge_enabled)
        })
    }

    /// Returns whether `thread_id` still holds a non-expired internal token with matching `ceiling`.
    fn has_active_token(&self, thread_id: Uuid, ceiling: PermissionMode) -> bool {
        self.weak.upgrade().is_some_and(|host| {
            host.internal_http_sync
                .lock()
                .expect("lock poisoned")
                .as_ref()
                .is_some_and(|server| server.has_active_token(thread_id, ceiling))
        })
    }

    /// Lazily starts Listener A, mints a 32-byte random Bearer token for `scope`, and returns the
    /// hydrated Streamable HTTP server descriptor ready for `SessionMcpPolicy` injection.
    fn provision_for_thread<'a>(
        &'a self,
        scope: McpInvocationScope,
    ) -> Pin<Box<dyn Future<Output = Result<Option<ResolvedExternalMcpServer>, String>> + Send + 'a>>
    {
        Box::pin(async move {
            let Some(host) = self.weak.upgrade() else {
                return Ok(None);
            };
            if scope.is_external() || scope.is_subagent() {
                return Ok(None);
            }
            let enabled = host
                .settings
                .with_current(|cfg| cfg.local_mcp.internal_agent_bridge_enabled);
            if !enabled {
                return Ok(None);
            }
            let server = host
                .ensure_internal_http()
                .await
                .map_err(|err| err.to_string())?;
            let token = server.issue_thread_token(scope);
            let url = server.status().url.clone();
            let token_value = (*token).clone();
            Ok(Some(ResolvedExternalMcpServer {
                id: INTERNAL_PAMU_MCP_SERVER_ID.to_string(),
                name: INTERNAL_PAMU_MCP_SERVER_NAME.to_string(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url,
                        headers: Vec::new(),
                        bearer_token: Some(token_value.clone()),
                    },
                ),
                secret_values: vec![token_value],
            }))
        })
    }

    /// Synchronously revokes `thread_id`'s internal token and closes its Listener A sessions.
    fn revoke_for_thread(&self, thread_id: Uuid) {
        if let Some(host) = self.weak.upgrade()
            && let Some(server) = host
                .internal_http_sync
                .lock()
                .expect("lock poisoned")
                .clone()
        {
            server.revoke_thread_token_sync(thread_id);
        }
    }

    /// Returns whether `server` points to Pamu's live Listener A or Listener B inbound `/mcp`
    /// endpoint (explicitly excluding outbound `/mcp/up/<id>` OAuth gateway routes).
    fn matches_local_mcp_endpoint(&self, server: &ResolvedExternalMcpServer) -> bool {
        let Some(host) = self.weak.upgrade() else {
            return false;
        };
        let remote_url = match &server.transport {
            HydratedExternalMcpTransport::StreamableHttp(remote)
            | HydratedExternalMcpTransport::Sse(remote) => remote.url.as_str(),
            HydratedExternalMcpTransport::Stdio { .. } => return false,
        };
        let Ok(parsed) = reqwest::Url::parse(remote_url) else {
            return false;
        };
        if parsed.path() != crate::mcp_host::INTERNAL_MCP_PATH {
            return false;
        }
        let is_loopback_host = matches!(
            parsed.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        );
        if !is_loopback_host {
            return false;
        }
        let Some(port) = parsed.port() else {
            return false;
        };
        let internal_port = host
            .internal_http_sync
            .lock()
            .expect("lock poisoned")
            .as_ref()
            .map(|s| s.status().port);
        let external_port = *host.external_bound_port.lock().expect("lock poisoned");
        internal_port == Some(port) || external_port == Some(port)
    }

    /// Lazily starts Listener A and returns an outbound `/mcp/up/<server_id>` OAuth 2.1 gateway
    /// server descriptor carrying only a scoped `pamu_gw_*` token (never upstream OAuth tokens).
    fn provision_oauth_gateway_server<'a>(
        &'a self,
        server_id: &'a str,
        antigravity_compat: bool,
    ) -> Pin<Box<dyn Future<Output = Result<Option<ResolvedExternalMcpServer>, String>> + Send + 'a>>
    {
        Box::pin(async move {
            let Some(host) = self.weak.upgrade() else {
                return Ok(None);
            };
            let Some((name, enabled)) = host.settings.with_current(|cfg| {
                let srv = cfg.external_mcp_servers.get(server_id)?;
                srv.uses_oauth().then(|| (srv.name.clone(), srv.enabled))
            }) else {
                return Ok(None);
            };
            let server = host
                .ensure_internal_http()
                .await
                .map_err(|err| err.to_string())?;
            let Some(gateway) = server.oauth_gateway() else {
                return Ok(None);
            };
            let gw_token = gateway.issue_gateway_token(server_id, antigravity_compat);
            let gw_token_value = (*gw_token).clone();
            let url = server.outbound_oauth_gateway_url(server_id);
            Ok(Some(ResolvedExternalMcpServer {
                id: server_id.to_string(),
                name,
                enabled,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url,
                        headers: Vec::new(),
                        bearer_token: Some(gw_token_value.clone()),
                    },
                ),
                secret_values: vec![gw_token_value],
            }))
        })
    }
}

/// Applies an in-place credential rotation on a live Listener B without dropping its TCP port.
async fn apply_credential_rotation(
    verifier: &SingleExternalTokenVerifier,
    guard: &SessionAuthGuard<McpServerSession>,
    next_token: Option<&str>,
) {
    let previous_cred = match next_token {
        Some(token) => {
            let next_id = credential_id_for_token(token);
            if verifier.active_credential_id().as_deref() == Some(next_id.as_str()) {
                return;
            }
            verifier.rotate_token(token)
        }
        None => verifier.set_loopback_open(),
    };
    if let Some(old_cred_id) = previous_cred {
        guard.revoke_credential(&old_cred_id).await;
    }
}
