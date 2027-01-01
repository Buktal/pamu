//! Outbound MCP OAuth 2.1 subsystem backed by official `rmcp` `auth`:
//! - `SharedPoolOAuthHttpClient` routing OAuth HTTP calls through `SharedHttpPool` (`http_client`)
//! - `VaultOAuthCredentialStore` persisting tokens in `secrets.enc` with single-flight refresh lock (`credential_store`)
//! - `OutboundOAuthManager` coordinating interactive PKCE login, silent 401 refresh, and sign-out (`manager`)
//! - `OutboundOAuthGateway` serving Listener A `/mcp/up/<id>` with last-hop token injection,
//!   manual same-origin redirect caps, `-32001` without `WWW-Authenticate`, instant stream abort,
//!   and in-flight Antigravity `tools/list` schema normalization (`gateway`).

mod callback;
pub mod credential_store;
pub mod gateway;
mod gateway_http;
pub mod http_client;
pub mod manager;

#[cfg(test)]
mod tests;

pub use self::gateway::{
    GatewayTokenRegistry, JSONRPC_OAUTH_AUTH_REQUIRED_CODE, OUTBOUND_GATEWAY_TOKEN_PREFIX,
    OUTBOUND_OAUTH_GATEWAY_PREFIX, OutboundOAuthGateway, format_outbound_oauth_gateway_url,
};
pub use self::manager::{OAuthAccessError, OAuthManagerError, OutboundOAuthManager};
