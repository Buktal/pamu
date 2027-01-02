//! Physically isolated Internal Loopback Listener A hard-locked to `127.0.0.1:0`.
//! Lazy-started on demand, completely decoupled from external Listener B's toggle/port/token
//! lifecycle, authenticates per-thread 32-byte random Bearer tokens via `InternalTokenRegistry`,
//! and injects each token's `McpInvocationScope` into `McpCore` sessions.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use hyper::{Request, body::Incoming};
use pamu_agent_runtime::mcp::{McpCore, McpInvocationScope, McpServerSession};
use pamu_provider_api::PermissionMode;
use rmcp::{
    ErrorData as McpError, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, InitializeRequestParams, InitializeResult,
        ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::{RequestContext, RoleServer},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use tokio::net::TcpListener;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tower_service::Service;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::mcp_host::{
    auth_policy::{CredentialVerifier, HostAllowlistPolicy},
    body_stream::{BoundedHttpListenerConfig, serve_bounded_http_listener},
    http_external::{EXTERNAL_MCP_PATH, ExternalHttpError},
    internal_tokens::{InternalTokenClock, InternalTokenRegistry},
    oauth::{
        OUTBOUND_OAUTH_GATEWAY_PREFIX, OutboundOAuthGateway, format_outbound_oauth_gateway_url,
    },
    session_guard::{SessionAuthGuard, SessionAuthGuardConfig},
};

/// Exclusive internal MCP endpoint path mounted on Listener A.
pub const INTERNAL_MCP_PATH: &str = EXTERNAL_MCP_PATH;

/// Maximum concurrent raw TCP connections admitted on internal Listener A.
const MAX_INTERNAL_TCP_CONNECTIONS: usize = 128;

/// Maximum duration waiting for HTTP/1.1 request headers on Listener A.
const INTERNAL_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum per-connection HTTP/1.1 parser buffer size (64 KiB).
const INTERNAL_HTTP_MAX_BUF_BYTES: usize = 64 * 1024;

/// Default periodic sweep cadence for idle sessions and expired 24-hour internal tokens.
const INTERNAL_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Bounded drain window waiting for graceful HTTP connection shutdown after cancellation.
const INTERNAL_GRACEFUL_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Formats Listener A's canonical internal MCP URL using explicit IPv4 loopback (`127.0.0.1`).
pub fn format_internal_mcp_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}{INTERNAL_MCP_PATH}")
}

/// Live status snapshot of Internal Loopback Listener A.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InternalHttpStatus {
    pub port: u16,
    pub url: String,
}

/// Per-connection `rmcp::ServerHandler` adapter reading the authenticated `McpInvocationScope`
/// from `http::request::Parts` extensions and delegating to a scoped `McpServerSession`.
pub struct InternalMcpHttpSession {
    core: Arc<McpCore>,
    session: StdMutex<Option<(McpInvocationScope, Arc<McpServerSession>)>>,
}

impl InternalMcpHttpSession {
    /// Creates an unbound internal HTTP session handler backed by shared `Arc<McpCore>`.
    fn new(core: Arc<McpCore>) -> Self {
        Self {
            core,
            session: StdMutex::new(None),
        }
    }

    /// Extracts the `McpInvocationScope` injected by `SessionAuthGuard` into `http::request::Parts`.
    fn extract_scope(ctx: &RequestContext<RoleServer>) -> Option<McpInvocationScope> {
        ctx.extensions
            .get::<http::request::Parts>()
            .and_then(|parts| parts.extensions.get::<McpInvocationScope>())
            .cloned()
    }

    /// Resolves (or lazily binds) the scoped `McpServerSession` matching the request's scope.
    fn resolve_session(
        &self,
        ctx: &RequestContext<RoleServer>,
    ) -> Result<Arc<McpServerSession>, McpError> {
        let request_scope = Self::extract_scope(ctx);
        let mut guard = self.session.lock().expect("lock poisoned");
        match (&*guard, request_scope) {
            (Some((bound_scope, session)), Some(req_scope)) if *bound_scope == req_scope => {
                Ok(Arc::clone(session))
            }
            (_, Some(req_scope)) => {
                let created = Arc::new(self.core.session_for_scope(req_scope.clone()));
                *guard = Some((req_scope, Arc::clone(&created)));
                Ok(created)
            }
            (Some((_, session)), None) => Ok(Arc::clone(session)),
            (None, None) => Err(McpError::invalid_request(
                "Missing authenticated internal MCP invocation scope",
                None,
            )),
        }
    }
}

impl ServerHandler for InternalMcpHttpSession {
    /// Delegates `get_info` to the bound scoped session if initialized, or returns baseline server info.
    fn get_info(&self) -> ServerConfig {
        if let Some((_, session)) = self.session.lock().expect("lock poisoned").as_ref() {
            return session.get_info();
        }
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    /// Binds the session to the authenticated internal thread scope and negotiates initialization.
    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, McpError> {
        let session = self.resolve_session(&context)?;
        session.initialize(request, context).await
    }

    /// Lists core + curated workbench tools enabled for the authenticated internal thread scope.
    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let session = self.resolve_session(&context)?;
        session.list_tools(request, context).await
    }

    /// Returns one registered tool definition from the bound scoped session if initialized.
    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.session
            .lock()
            .expect("lock poisoned")
            .as_ref()
            .and_then(|(_, session)| session.get_tool(name))
    }

    /// Dispatches `tools/call` against the authenticated internal thread's `McpServerSession`.
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let session = self.resolve_session(&context)?;
        session.call_tool(request, context).await
    }
}

/// Physically isolated Internal Loopback Listener A bound strictly to `127.0.0.1:0`.
pub struct InternalHttpServer {
    status: InternalHttpStatus,
    tokens: Arc<InternalTokenRegistry>,
    guard: Arc<SessionAuthGuard<InternalMcpHttpSession>>,
    oauth_gateway: Option<Arc<OutboundOAuthGateway>>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

impl InternalHttpServer {
    /// Binds Listener A strictly on `127.0.0.1:0` with production 24-hour `max(wall, mono)` tokens.
    pub async fn start(
        core: Arc<McpCore>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        Self::start_with_gateway(
            core,
            Arc::new(InternalTokenRegistry::new()),
            None,
            None,
            parent_shutdown,
        )
        .await
    }

    /// Binds Listener A on `127.0.0.1:0` with an attached `/mcp/up/<id>` outbound OAuth 2.1 gateway.
    pub async fn start_with_oauth_gateway(
        core: Arc<McpCore>,
        oauth_gateway: Arc<OutboundOAuthGateway>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        Self::start_with_gateway(
            core,
            Arc::new(InternalTokenRegistry::new()),
            None,
            Some(oauth_gateway),
            parent_shutdown,
        )
        .await
    }

    /// Binds Listener A on `127.0.0.1:0` with an explicit clock and idle TTL (for black-box tests).
    pub async fn start_with_clock(
        core: Arc<McpCore>,
        clock: Arc<dyn InternalTokenClock>,
        idle_ttl: Duration,
        custom_guard_config: Option<SessionAuthGuardConfig>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        let registry = Arc::new(InternalTokenRegistry::with_config(
            clock,
            idle_ttl,
            crate::mcp_host::internal_tokens::MAX_INTERNAL_MCP_TOKENS,
        ));
        Self::start_with_gateway(core, registry, custom_guard_config, None, parent_shutdown).await
    }

    /// Binds Listener A strictly on `127.0.0.1:0` using `tokens`, optional guard overrides, and
    /// optional `/mcp/up/<id>` outbound OAuth 2.1 gateway.
    pub async fn start_with_registry(
        core: Arc<McpCore>,
        tokens: Arc<InternalTokenRegistry>,
        custom_guard_config: Option<SessionAuthGuardConfig>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        Self::start_with_gateway(core, tokens, custom_guard_config, None, parent_shutdown).await
    }

    /// Inner Listener A builder mounting both `/mcp` and optional `/mcp/up/<id>`.
    async fn start_with_gateway(
        core: Arc<McpCore>,
        tokens: Arc<InternalTokenRegistry>,
        custom_guard_config: Option<SessionAuthGuardConfig>,
        oauth_gateway: Option<Arc<OutboundOAuthGateway>>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .map_err(|err| ExternalHttpError::BindFailed(err.to_string()))?;
        let actual_port = listener
            .local_addr()
            .map_err(|err| ExternalHttpError::BindFailed(err.to_string()))?
            .port();
        let host_policy = HostAllowlistPolicy::Loopback { port: actual_port };
        let mut guard_config = custom_guard_config.unwrap_or_else(|| {
            let mut cfg = SessionAuthGuardConfig::for_host_policy(host_policy);
            cfg.idle_timeout = tokens.idle_ttl();
            cfg
        });
        guard_config.host_policy = host_policy;

        let shutdown = parent_shutdown.child_token();
        let http_config = StreamableHttpServerConfig::default()
            .enforce_origin_validation()
            .with_max_request_body_bytes(guard_config.max_request_body_bytes)
            .with_allowed_hosts([
                format!("127.0.0.1:{actual_port}"),
                format!("localhost:{actual_port}"),
                format!("[::1]:{actual_port}"),
            ])
            .with_cancellation_token(shutdown.clone());
        let session_manager = Arc::new(LocalSessionManager::default());
        let service_core = Arc::clone(&core);
        let rmcp_service = StreamableHttpService::new(
            move || Ok(InternalMcpHttpSession::new(Arc::clone(&service_core))),
            Arc::clone(&session_manager),
            http_config,
        );
        let guard = Arc::new(SessionAuthGuard::new(
            rmcp_service,
            session_manager,
            Arc::clone(&tokens) as Arc<dyn CredentialVerifier>,
            guard_config.clone(),
            shutdown.clone(),
        ));

        let tasks = TaskTracker::new();
        spawn_internal_sweep_task(
            &tasks,
            Arc::clone(&tokens),
            Arc::clone(&guard),
            guard_config.idle_timeout.min(tokens.idle_ttl()),
            shutdown.clone(),
        );
        let accept_guard = Arc::clone(&guard);
        let accept_gateway = oauth_gateway.clone();
        let accept_shutdown = shutdown.clone();
        tasks.spawn(async move {
            run_internal_http_accept_loop(
                listener,
                accept_guard,
                accept_gateway,
                host_policy,
                accept_shutdown,
            )
            .await;
        });

        Ok(Self {
            status: InternalHttpStatus {
                port: actual_port,
                url: format_internal_mcp_url(actual_port),
            },
            tokens,
            guard,
            oauth_gateway,
            shutdown,
            tasks,
        })
    }

    /// Returns the explicit loopback `/mcp/up/<server_id>` gateway URL for Listener A.
    pub fn outbound_oauth_gateway_url(&self, server_id: &str) -> String {
        format_outbound_oauth_gateway_url(self.status.port, server_id)
    }

    /// Returns the attached `/mcp/up/<id>` outbound OAuth 2.1 gateway handle, if configured.
    pub fn oauth_gateway(&self) -> Option<&Arc<OutboundOAuthGateway>> {
        self.oauth_gateway.as_ref()
    }

    /// Returns the ephemeral loopback port and explicit `http://127.0.0.1:<port>/mcp` URL.
    pub fn status(&self) -> &InternalHttpStatus {
        &self.status
    }

    /// Returns the mounted `SessionAuthGuard` handle for inspection and session revocation.
    pub fn guard(&self) -> &Arc<SessionAuthGuard<InternalMcpHttpSession>> {
        &self.guard
    }

    /// Returns the SHA-256-only `InternalTokenRegistry` backing Listener A.
    pub fn token_registry(&self) -> &Arc<InternalTokenRegistry> {
        &self.tokens
    }

    /// Issues a fresh 32-byte random Bearer token for `scope` and immediately closes sessions
    /// belonging to any replaced or evicted credentials.
    pub fn issue_thread_token(&self, scope: McpInvocationScope) -> Zeroizing<String> {
        let issued = self.tokens.issue_for_scope(scope);
        for evicted_cred in issued.evicted_credentials {
            let _ = self.guard.revoke_credential_sync(&evicted_cred);
        }
        issued.token
    }

    /// Returns whether `thread_id` still holds a non-expired internal token matching `ceiling`.
    pub fn has_active_token(&self, thread_id: Uuid, ceiling: PermissionMode) -> bool {
        self.tokens.has_active_token(thread_id, ceiling)
    }

    /// Synchronously revokes `thread_id`'s token and closes all associated `SessionAuthGuard` sessions.
    pub fn revoke_thread_token_sync(&self, thread_id: Uuid) {
        if let Some(cred_id) = self.tokens.revoke_thread(thread_id) {
            let _ = self.guard.revoke_credential_sync(&cred_id);
        }
    }

    /// Revokes `thread_id`'s token and awaits session closure inside `LocalSessionManager`.
    pub async fn revoke_thread_token(&self, thread_id: Uuid) {
        if let Some(cred_id) = self.tokens.revoke_thread(thread_id) {
            self.guard.revoke_credential(&cred_id).await;
        }
    }

    /// Revokes all active internal tokens and awaits session closure on `SessionAuthGuard`.
    pub async fn revoke_all_tokens(&self) {
        let creds = self.tokens.revoke_all();
        for cred_id in creds {
            self.guard.revoke_credential(&cred_id).await;
        }
        self.guard.revoke_all().await;
    }

    /// Sweeps expired 24-hour idle tokens and closes their associated sessions.
    pub async fn sweep_expired_tokens(&self) -> usize {
        let expired = self.tokens.prune_expired();
        let count = expired.len();
        for cred_id in expired {
            self.guard.revoke_credential(&cred_id).await;
        }
        count
    }

    /// Immediately revokes all internal tokens/sessions, aborts live OAuth gateway streams,
    /// and drains Listener A within `budget`.
    pub async fn shutdown(&self, budget: Duration) {
        let _ = self.tokens.revoke_all();
        if let Some(gateway) = &self.oauth_gateway {
            gateway.revoke_all_sync();
        }
        self.shutdown.cancel();
        self.guard.revoke_all().await;
        self.tasks.close();
        let _ = tokio::time::timeout(budget, self.tasks.wait()).await;
    }
}

/// Spawns periodic cleanup reclaiming both idle HTTP sessions and expired 24h-idle tokens.
fn spawn_internal_sweep_task(
    tasks: &TaskTracker,
    tokens: Arc<InternalTokenRegistry>,
    guard: Arc<SessionAuthGuard<InternalMcpHttpSession>>,
    sweep_bound: Duration,
    shutdown: CancellationToken,
) {
    let interval_dur = (sweep_bound / 2)
        .min(INTERNAL_SWEEP_INTERVAL)
        .max(Duration::from_millis(50));
    tasks.spawn(async move {
        let mut ticker = tokio::time::interval(interval_dur);
        ticker.tick().await;
        loop {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => break,
                _ = ticker.tick() => {
                    for cred_id in tokens.prune_expired() {
                        guard.revoke_credential(&cred_id).await;
                    }
                    let _ = guard.sweep_idle_sessions().await;
                }
            }
        }
    });
}

/// Accepts IPv4 loopback TCP connections on Listener A and routes `/mcp/up/<id>` to the
/// outbound OAuth 2.1 gateway while routing `/mcp` to `SessionAuthGuard`.
async fn run_internal_http_accept_loop(
    listener: TcpListener,
    guard: Arc<SessionAuthGuard<InternalMcpHttpSession>>,
    oauth_gateway: Option<Arc<OutboundOAuthGateway>>,
    host_policy: HostAllowlistPolicy,
    shutdown: CancellationToken,
) {
    let shutdown_guard = Arc::clone(&guard);
    let shutdown_gw = oauth_gateway.clone();
    serve_bounded_http_listener(
        listener,
        BoundedHttpListenerConfig {
            max_connections: MAX_INTERNAL_TCP_CONNECTIONS,
            header_read_timeout: INTERNAL_HEADER_READ_TIMEOUT,
            max_buf_bytes: INTERNAL_HTTP_MAX_BUF_BYTES,
            graceful_drain_timeout: INTERNAL_GRACEFUL_DRAIN_TIMEOUT,
        },
        shutdown,
        move || {
            if let Some(gw) = shutdown_gw {
                gw.revoke_all_sync();
            }
            shutdown_guard.revoke_all_sync();
        },
        move |req: Request<Incoming>| {
            let mut tower_svc = (*guard).clone();
            let gateway = oauth_gateway.clone();
            async move {
                if req.uri().path().starts_with(OUTBOUND_OAUTH_GATEWAY_PREFIX)
                    && let Some(gw) = gateway
                {
                    return gw.handle_request(req, host_policy).await;
                }
                tower_svc
                    .call(req)
                    .await
                    .expect("SessionAuthGuard service is infallible")
            }
        },
    )
    .await;
}
