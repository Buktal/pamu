//! Desktop host transport layer for Pamu's local bidirectional MCP platform:
//! - Windowless `pamu mcp` NDJSON line-aware reconnect bridge (`bridge`)
//! - Same-user `LocalIpcListener` server feeding shared `Arc<McpCore>` via `rmcp` (`local_pipe`)
//! - Physically isolated internal loopback Listener A (`http_internal`, `internal_tokens`)
//! - Physically isolated external Streamable HTTP Listener B (`http_external`)
//! - `SessionAuthGuard` enforcing credential-session binding, 64-session bounds, 30m idle eviction,
//!   immediate revocation of stateful SSE and stateless calls, Origin/Host checks, and 4 MiB cap (`session_guard`)
//! - Host lifecycle manager integrating with `DesktopHost`, `ExitCoordinator`, and `VaultResetTeardownHook` (`host_manager`).

pub mod auth_policy;
mod body_stream;
pub mod bridge;
pub mod client_config;
pub mod compat_shim;
mod compat_shim_sse;
pub mod framing;
pub mod host_manager;
pub mod http_external;
pub mod http_internal;
pub mod http_stdio_bridge;
pub mod internal_tokens;
pub mod local_pipe;
pub mod oauth;
pub mod session_guard;

#[cfg(test)]
mod tests;

pub use self::auth_policy::{
    CredentialVerifier, HostAllowlistPolicy, INTERNAL_MCP_TOKEN_PREFIX, MIN_HTTP_AUTH_TOKEN_CHARS,
    SingleExternalTokenVerifier, credential_id_for_token, generate_high_entropy_token,
    generate_internal_thread_token, is_high_entropy_token,
};
pub use self::bridge::{
    BRIDGE_BACKOFF_INITIAL, BRIDGE_BACKOFF_MAX, BRIDGE_CONNECT_TIMEOUT, BridgeConnectConfig,
    JSONRPC_DISCONNECTED_CODE, resolve_default_bridge_endpoint_for, run_ndjson_bridge,
    run_stdio_bridge, spawn_background_desktop_host,
};
pub use self::compat_shim::{
    CompatShimMode, parse_compat_shim_args, run_compat_shim_subcommand, run_http_compat_shim,
    run_stdio_stream_compat_shim,
};
pub use self::compat_shim_sse::run_sse_compat_shim;
pub use self::framing::{
    BRIDGE_UPSTREAM_HEADER_TIMEOUT, MAX_BRIDGE_LINE_BYTES, MAX_INFLIGHT_PROXY_REQUESTS,
};
pub use self::host_manager::{
    LocalMcpHost, SettingsLocalMcpPolicyProvider, resolve_local_ipc_endpoint,
};
pub use self::http_external::{
    EXTERNAL_MCP_PATH, ExternalHttpError, ExternalHttpServer, ExternalHttpStatus,
    MAX_EXTERNAL_HTTP_CONCURRENCY, format_external_mcp_url,
};
pub use self::http_internal::{
    INTERNAL_MCP_PATH, InternalHttpServer, InternalHttpStatus, InternalMcpHttpSession,
    format_internal_mcp_url,
};
pub use self::http_stdio_bridge::{
    PAMU_MCP_HTTP_PROXY_FLAG, PAMU_MCP_PROXY_TOKEN_ENV, run_http_ndjson_bridge,
    run_http_stdio_bridge, validate_loopback_proxy_url,
};
pub use self::internal_tokens::{
    INTERNAL_TOKEN_IDLE_TTL, InternalTokenClock, InternalTokenRegistry, IssuedInternalToken,
    MAX_INTERNAL_MCP_TOKENS, SystemInternalTokenClock,
};
pub use self::local_pipe::{DegradedLocalPipeServer, LocalPipeServer, MAX_LOCAL_IPC_CONNECTIONS};
pub use self::oauth::{
    GatewayTokenRegistry, JSONRPC_OAUTH_AUTH_REQUIRED_CODE, OAuthAccessError, OAuthManagerError,
    OUTBOUND_GATEWAY_TOKEN_PREFIX, OUTBOUND_OAUTH_GATEWAY_PREFIX, OutboundOAuthGateway,
    OutboundOAuthManager, format_outbound_oauth_gateway_url,
};
pub use self::session_guard::{
    HTTP_BODY_READ_TIMEOUT, LOCAL_MCP_SESSION_IDLE_TIMEOUT, MAX_EXTERNAL_HTTP_BODY_BYTES,
    SessionAuthGuard, SessionAuthGuardConfig,
};
