//! Physically isolated external optional Streamable HTTP Listener B (`127.0.0.1:<port>` or
//! `0.0.0.0:<port>`). Mounts strictly `/mcp`, emits explicit `http://127.0.0.1:<port>/mcp` URLs,
//! enforces `Origin` validation, `Host` allowlist, `Semaphore(64)`, `4 MiB` body cap, header/body
//! timeouts, and graceful shutdown via `hyper` + `hyper-util` + `tower-service` + `rmcp`.

use std::{net::SocketAddr, sync::Arc, time::Duration};

use hyper::{Request, body::Incoming};
use pamu_agent_runtime::{
    host_contracts::{LOCAL_MCP_MAX_HTTP_PORT, LOCAL_MCP_MIN_HTTP_PORT, LocalMcpHttpBindMode},
    mcp::{McpCore, McpInvocationScope, McpServerSession},
};
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
};
use tokio::net::TcpListener;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tower_service::Service;

use crate::mcp_host::{
    auth_policy::{CredentialVerifier, HostAllowlistPolicy},
    body_stream::{BoundedHttpListenerConfig, serve_bounded_http_listener},
    session_guard::{SessionAuthGuard, SessionAuthGuardConfig},
};

/// Exclusive HTTP path mounted on external Listener B (no `/mcp/up/<id>` internal routes).
pub const EXTERNAL_MCP_PATH: &str = "/mcp";

/// Global concurrent request cap enforced by `SessionAuthGuard`'s `Semaphore`.
pub const MAX_EXTERNAL_HTTP_CONCURRENCY: usize = 64;

/// Maximum concurrent raw TCP connections admitted on external Listener B.
const MAX_EXTERNAL_TCP_CONNECTIONS: usize = 128;

/// Maximum duration waiting for complete HTTP/1.1 request headers on Listener B.
const HTTP_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum per-connection HTTP/1.1 parser buffer size (64 KiB).
const HTTP_MAX_BUF_BYTES: usize = 64 * 1024;

/// Default periodic sweep cadence for 30-minute idle session eviction.
const DEFAULT_IDLE_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Bounded drain window waiting for graceful HTTP connection shutdown after cancellation.
const GRACEFUL_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Formats the canonical external MCP HTTP endpoint URL using explicit IPv4 loopback (`127.0.0.1`).
pub fn format_external_mcp_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}{EXTERNAL_MCP_PATH}")
}

/// Typed failures returned when validating or binding external HTTP Listener B.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ExternalHttpError {
    #[error("Local MCP HTTP port {port} must be between 1024 and 65535")]
    InvalidPort { port: u16 },
    #[error("Local MCP HTTP port {port} is already in use")]
    PortInUse { port: u16 },
    #[error("LAN exposure (0.0.0.0) requires a high-entropy access token in secrets.enc")]
    AuthTokenRequiredForLan,
    #[error("Local MCP HTTP access token does not meet minimum entropy requirements")]
    AuthTokenLowEntropy,
    #[error("Configured Local MCP HTTP access token could not be loaded from secrets.enc")]
    AuthTokenUnavailable,
    #[error("Failed to bind external Local MCP HTTP listener: {0}")]
    BindFailed(String),
}

/// Runtime status snapshot of a live external HTTP Listener B instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalHttpStatus {
    pub port: u16,
    pub bind_mode: LocalMcpHttpBindMode,
    pub url: String,
}

/// Live external optional Streamable HTTP Listener B backed by `hyper` and `SessionAuthGuard`.
pub struct ExternalHttpServer {
    status: ExternalHttpStatus,
    guard: Arc<SessionAuthGuard<McpServerSession>>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

impl ExternalHttpServer {
    /// Binds external Listener B on `bind_mode` + `requested_port` (or an OS-assigned non-privileged
    /// port when `None`) and serves `core` through `SessionAuthGuard` and `rmcp`.
    pub async fn start_with_verifier(
        core: Arc<McpCore>,
        bind_mode: LocalMcpHttpBindMode,
        requested_port: Option<u16>,
        verifier: Arc<dyn CredentialVerifier>,
        custom_guard_config: Option<SessionAuthGuardConfig>,
        parent_shutdown: CancellationToken,
    ) -> Result<Self, ExternalHttpError> {
        let listener = bind_external_listener(bind_mode, requested_port).await?;
        let actual_port = listener
            .local_addr()
            .map_err(|err| ExternalHttpError::BindFailed(err.to_string()))?
            .port();
        let host_policy = match bind_mode {
            LocalMcpHttpBindMode::Loopback => HostAllowlistPolicy::Loopback { port: actual_port },
            LocalMcpHttpBindMode::Lan => HostAllowlistPolicy::Lan { port: actual_port },
        };
        let mut guard_config = custom_guard_config
            .unwrap_or_else(|| SessionAuthGuardConfig::for_host_policy(host_policy));
        guard_config.host_policy = host_policy;

        let shutdown = parent_shutdown.child_token();
        let http_config = build_rmcp_http_config(
            bind_mode,
            actual_port,
            guard_config.max_request_body_bytes,
            shutdown.clone(),
        );
        let session_manager = Arc::new(LocalSessionManager::default());
        let service_core = Arc::clone(&core);
        let rmcp_service = StreamableHttpService::new(
            move || Ok(service_core.session_for_scope(McpInvocationScope::external(None))),
            Arc::clone(&session_manager),
            http_config,
        );
        let guard = Arc::new(SessionAuthGuard::new(
            rmcp_service,
            session_manager,
            verifier,
            guard_config.clone(),
            shutdown.clone(),
        ));

        let tasks = TaskTracker::new();
        spawn_idle_sweep_task(
            &tasks,
            Arc::clone(&guard),
            guard_config.idle_timeout,
            shutdown.clone(),
        );
        let accept_guard = Arc::clone(&guard);
        let accept_shutdown = shutdown.clone();
        tasks.spawn(async move {
            run_http_accept_loop(listener, accept_guard, accept_shutdown).await;
        });

        let status = ExternalHttpStatus {
            port: actual_port,
            bind_mode,
            url: format_external_mcp_url(actual_port),
        };
        Ok(Self {
            status,
            guard,
            shutdown,
            tasks,
        })
    }

    /// Returns the bound port, bind mode, and explicit `http://127.0.0.1:<port>/mcp` URL.
    pub fn status(&self) -> &ExternalHttpStatus {
        &self.status
    }

    /// Returns the mounted `SessionAuthGuard` handle for revocation and inspection.
    pub fn guard(&self) -> &Arc<SessionAuthGuard<McpServerSession>> {
        &self.guard
    }

    /// Returns this listener's cancellation token for synchronous teardown registration.
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    /// Immediately revokes all sessions/stateless calls and gracefully drains the listener within `budget`.
    pub async fn shutdown(&self, budget: Duration) {
        self.guard.revoke_all_sync();
        self.shutdown.cancel();
        self.guard.revoke_all().await;
        self.tasks.close();
        let _ = tokio::time::timeout(budget, self.tasks.wait()).await;
    }
}

/// Validates `requested_port` and binds the TCP socket on `127.0.0.1` or `0.0.0.0`.
async fn bind_external_listener(
    bind_mode: LocalMcpHttpBindMode,
    requested_port: Option<u16>,
) -> Result<TcpListener, ExternalHttpError> {
    if let Some(port) = requested_port
        && !(LOCAL_MCP_MIN_HTTP_PORT..=LOCAL_MCP_MAX_HTTP_PORT).contains(&port)
    {
        return Err(ExternalHttpError::InvalidPort { port });
    }
    let ip = match bind_mode {
        LocalMcpHttpBindMode::Loopback => [127, 0, 0, 1],
        LocalMcpHttpBindMode::Lan => [0, 0, 0, 0],
    };
    let port = requested_port.unwrap_or(0);
    let addr = SocketAddr::from((ip, port));
    TcpListener::bind(addr).await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::AddrInUse {
            ExternalHttpError::PortInUse { port }
        } else {
            ExternalHttpError::BindFailed(err.to_string())
        }
    })
}

/// Builds `rmcp::StreamableHttpServerConfig` with strict Origin validation, Host rules, and body cap.
fn build_rmcp_http_config(
    bind_mode: LocalMcpHttpBindMode,
    port: u16,
    max_body_bytes: usize,
    shutdown: CancellationToken,
) -> StreamableHttpServerConfig {
    let base = StreamableHttpServerConfig::default()
        .enforce_origin_validation()
        .with_max_request_body_bytes(max_body_bytes)
        .with_cancellation_token(shutdown);
    match bind_mode {
        LocalMcpHttpBindMode::Loopback => base.with_allowed_hosts([
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
        ]),
        // LAN mode enforces strict dynamic private/loopback IP allowlisting in SessionAuthGuard.
        LocalMcpHttpBindMode::Lan => base.disable_allowed_hosts(),
    }
}

/// Spawns the periodic background sweep reclaiming idle sessions past `idle_timeout`.
fn spawn_idle_sweep_task(
    tasks: &TaskTracker,
    guard: Arc<SessionAuthGuard<McpServerSession>>,
    idle_timeout: Duration,
    shutdown: CancellationToken,
) {
    let interval_dur = (idle_timeout / 2)
        .min(DEFAULT_IDLE_SWEEP_INTERVAL)
        .max(Duration::from_millis(50));
    tasks.spawn(async move {
        let mut ticker = tokio::time::interval(interval_dur);
        ticker.tick().await;
        loop {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => break,
                _ = ticker.tick() => {
                    let _ = guard.sweep_idle_sessions().await;
                }
            }
        }
    });
}

/// Accepts TCP connections on `listener`, serves HTTP/1.1 via `hyper` + `tower_service::Service`,
/// and drains gracefully upon `shutdown`.
async fn run_http_accept_loop(
    listener: TcpListener,
    guard: Arc<SessionAuthGuard<McpServerSession>>,
    shutdown: CancellationToken,
) {
    let revoke_guard = Arc::clone(&guard);
    serve_bounded_http_listener(
        listener,
        BoundedHttpListenerConfig {
            max_connections: MAX_EXTERNAL_TCP_CONNECTIONS,
            header_read_timeout: HTTP_HEADER_READ_TIMEOUT,
            max_buf_bytes: HTTP_MAX_BUF_BYTES,
            graceful_drain_timeout: GRACEFUL_DRAIN_TIMEOUT,
        },
        shutdown,
        move || {
            let _ = revoke_guard.revoke_all_sync();
        },
        move |req: Request<Incoming>| {
            let mut tower_svc = (*guard).clone();
            async move {
                tower_svc
                    .call(req)
                    .await
                    .expect("SessionAuthGuard service is infallible")
            }
        },
    )
    .await;
}
