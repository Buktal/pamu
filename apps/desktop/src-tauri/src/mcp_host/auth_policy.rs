//! Authentication, constant-time Bearer token verification, Host allowlist, Origin rejection,
//! and HTTP header/response helpers for Pamu's external MCP HTTP security boundary.

use std::{
    convert::Infallible,
    net::IpAddr,
    sync::{Arc, RwLock},
};

use bytes::Bytes;
use chacha20poly1305::{Key, aead::Generate};
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use pamu_agent_runtime::mcp::McpInvocationScope;
use rmcp::transport::streamable_http_server::session::SessionId;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub use pamu_provider_api::INTERNAL_MCP_TOKEN_PREFIX;

/// Minimum accepted character length for a high-entropy external HTTP access token.
pub const MIN_HTTP_AUTH_TOKEN_CHARS: usize = 32;

/// Minimum distinct ASCII byte values required to consider an access token high-entropy.
const MIN_TOKEN_DISTINCT_BYTES: usize = 12;

pub(crate) const HEADER_SESSION_ID: &str = "mcp-session-id";
const TOKEN_HASH_DOMAIN: &[u8] = b"pamu-mcp-token-eq-v1\0";
const CREDENTIAL_ID_DOMAIN: &[u8] = b"pamu-mcp-cred-v1\0";

/// Boxed infallible HTTP response type returned across `SessionAuthGuard` and `rmcp`.
pub type GuardResponse = Response<BoxBody<Bytes, Infallible>>;

/// Generates a fresh 256-bit random external MCP HTTP Bearer access token inside a zeroizing buffer.
pub fn generate_high_entropy_token() -> Zeroizing<String> {
    let key = Key::generate();
    let encoded = hex::encode(key.as_slice());
    Zeroizing::new(format!("pamu_mcp_{encoded}"))
}

/// Generates a fresh 32-byte (256-bit) random per-thread internal MCP Bearer token inside a
/// zeroizing buffer, prefixed so external Listener B unconditionally rejects it.
pub fn generate_internal_thread_token() -> Zeroizing<String> {
    let key = Key::generate();
    let encoded = hex::encode(key.as_slice());
    Zeroizing::new(format!("{INTERNAL_MCP_TOKEN_PREFIX}{encoded}"))
}

/// Validates that `raw` meets Pamu's high-entropy Bearer token baseline (length, printable ASCII, diversity).
pub fn is_high_entropy_token(raw: &str) -> bool {
    if raw.len() < MIN_HTTP_AUTH_TOKEN_CHARS || !raw.bytes().all(|byte| byte.is_ascii_graphic()) {
        return false;
    }
    let mut seen = [false; 128];
    let mut distinct = 0usize;
    for byte in raw.bytes() {
        let idx = usize::from(byte);
        if !seen[idx] {
            seen[idx] = true;
            distinct += 1;
        }
    }
    distinct >= MIN_TOKEN_DISTINCT_BYTES
}

/// Computes a domain-separated SHA-256 digest of `token` for constant-time verification.
pub(crate) fn hash_token(token: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(TOKEN_HASH_DOMAIN);
    hasher.update(token.as_bytes());
    hasher.finalize().into()
}

/// Derives an opaque, non-reversible credential identifier for `token`.
pub fn credential_id_for_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CREDENTIAL_ID_DOMAIN);
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

/// Compares two 32-byte digests in constant time without early exit.
pub(crate) fn constant_time_digest_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Verifies inbound HTTP Bearer credentials and maps valid credentials to opaque `credential_id`s.
pub trait CredentialVerifier: Send + Sync {
    /// Returns `Some(credential_id)` if `bearer_token` is authorized, or `None` to reject with `401`.
    fn verify(&self, bearer_token: Option<&str>) -> Option<String>;

    /// Optionally resolves a per-credential `McpInvocationScope` injected into HTTP request extensions
    /// for Listener A internal thread sessions (`None` for external Listener B verifiers).
    fn resolve_invocation_scope(&self, _credential_id: &str) -> Option<McpInvocationScope> {
        None
    }
}

/// Active authentication state for Listener B's single external access token.
#[derive(Clone)]
enum ExternalAuthState {
    Required {
        expected_hash: [u8; 32],
        credential_id: String,
    },
    LoopbackOpen {
        credential_id: String,
    },
    Disabled,
}

/// Verifier storing only a SHA-256 digest of Listener B's single active external access token.
pub struct SingleExternalTokenVerifier {
    state: RwLock<ExternalAuthState>,
}

impl SingleExternalTokenVerifier {
    /// Creates a verifier requiring `token` via `Authorization: Bearer <token>`.
    pub fn require_token(token: &str) -> Self {
        Self {
            state: RwLock::new(ExternalAuthState::Required {
                expected_hash: hash_token(token),
                credential_id: credential_id_for_token(token),
            }),
        }
    }

    /// Creates a verifier allowing unauthenticated loopback access bound to an opaque generation ID.
    pub fn loopback_open() -> Self {
        Self {
            state: RwLock::new(ExternalAuthState::LoopbackOpen {
                credential_id: format!("loopback:{}", uuid::Uuid::new_v4().simple()),
            }),
        }
    }

    /// Returns the currently active credential identifier, if authentication is enabled.
    pub fn active_credential_id(&self) -> Option<String> {
        match &*self.state.read().expect("lock poisoned") {
            ExternalAuthState::Required { credential_id, .. }
            | ExternalAuthState::LoopbackOpen { credential_id } => Some(credential_id.clone()),
            ExternalAuthState::Disabled => None,
        }
    }

    /// Rotates the active Bearer token and returns the previous credential ID for immediate revocation.
    pub fn rotate_token(&self, next_token: &str) -> Option<String> {
        let mut guard = self.state.write().expect("lock poisoned");
        let previous = match &*guard {
            ExternalAuthState::Required { credential_id, .. }
            | ExternalAuthState::LoopbackOpen { credential_id } => Some(credential_id.clone()),
            ExternalAuthState::Disabled => None,
        };
        *guard = ExternalAuthState::Required {
            expected_hash: hash_token(next_token),
            credential_id: credential_id_for_token(next_token),
        };
        previous
    }

    /// Switches to loopback-open mode and returns the previous credential ID if changed.
    pub fn set_loopback_open(&self) -> Option<String> {
        let mut guard = self.state.write().expect("lock poisoned");
        let previous = match &*guard {
            ExternalAuthState::Required { credential_id, .. } => Some(credential_id.clone()),
            ExternalAuthState::LoopbackOpen { .. } | ExternalAuthState::Disabled => None,
        };
        if !matches!(*guard, ExternalAuthState::LoopbackOpen { .. }) {
            *guard = ExternalAuthState::LoopbackOpen {
                credential_id: format!("loopback:{}", uuid::Uuid::new_v4().simple()),
            };
        }
        previous
    }

    /// Immediately disables all authentication (used on stop or credential vault reset).
    pub fn disable(&self) -> Option<String> {
        let mut guard = self.state.write().expect("lock poisoned");
        let previous = match &*guard {
            ExternalAuthState::Required { credential_id, .. }
            | ExternalAuthState::LoopbackOpen { credential_id } => Some(credential_id.clone()),
            ExternalAuthState::Disabled => None,
        };
        *guard = ExternalAuthState::Disabled;
        previous
    }
}

impl CredentialVerifier for SingleExternalTokenVerifier {
    /// Checks `bearer_token` in constant time against the active digest (or loopback-open policy),
    /// unconditionally rejecting internal thread Bearer tokens on external Listener B.
    fn verify(&self, bearer_token: Option<&str>) -> Option<String> {
        if bearer_token.is_some_and(|tok| {
            tok.starts_with(INTERNAL_MCP_TOKEN_PREFIX)
                || tok.starts_with(crate::mcp_host::oauth::OUTBOUND_GATEWAY_TOKEN_PREFIX)
        }) {
            return None;
        }
        let guard = self.state.read().expect("lock poisoned");
        match &*guard {
            ExternalAuthState::Required {
                expected_hash,
                credential_id,
            } => {
                let presented = bearer_token?;
                let presented_hash = hash_token(presented);
                constant_time_digest_eq(&presented_hash, expected_hash)
                    .then(|| credential_id.clone())
            }
            ExternalAuthState::LoopbackOpen { credential_id } => Some(credential_id.clone()),
            ExternalAuthState::Disabled => None,
        }
    }
}

/// Host header allowlist policy preventing DNS rebinding across loopback and LAN listeners.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostAllowlistPolicy {
    Loopback { port: u16 },
    Lan { port: u16 },
}

impl HostAllowlistPolicy {
    /// Returns the expected TCP port encoded in this host policy.
    pub const fn port(self) -> u16 {
        match self {
            Self::Loopback { port } | Self::Lan { port } => port,
        }
    }
}

/// Validates the HTTP `Host` header (or HTTP/2 `:authority`) against `policy`.
pub(crate) fn validate_host_header(
    policy: HostAllowlistPolicy,
    headers: &HeaderMap,
    uri: &http::Uri,
) -> Result<(), GuardResponse> {
    let authority = if let Some(host_val) = headers.get(header::HOST) {
        let raw = host_val
            .to_str()
            .map_err(|_| text_response(StatusCode::BAD_REQUEST, "Invalid Host header encoding"))?;
        http::uri::Authority::try_from(raw)
            .map_err(|_| text_response(StatusCode::BAD_REQUEST, "Malformed Host header"))?
    } else {
        uri.authority()
            .cloned()
            .ok_or_else(|| text_response(StatusCode::BAD_REQUEST, "Missing Host header"))?
    };

    if authority.port_u16() != Some(policy.port()) {
        return Err(text_response(
            StatusCode::FORBIDDEN,
            "Forbidden: Host port is not allowed",
        ));
    }
    let normalized = authority
        .host()
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    let allowed = match policy {
        HostAllowlistPolicy::Loopback { .. } => {
            matches!(normalized.as_str(), "127.0.0.1" | "localhost" | "::1")
        }
        HostAllowlistPolicy::Lan { .. } => is_lan_allowed_host(&normalized),
    };
    if !allowed {
        return Err(text_response(
            StatusCode::FORBIDDEN,
            "Forbidden: Host header is not allowed",
        ));
    }
    Ok(())
}

/// Restricted LAN/tailnet DNS suffixes permitted in strong-auth LAN mode (rejects public domains).
const ALLOWED_LAN_HOSTNAME_SUFFIXES: &[&str] =
    &[".local", ".lan", ".internal", ".home.arpa", ".ts.net"];

/// Returns whether `v4` is loopback, RFC 1918 private, link-local, or RFC 6598 CGNAT (`100.64/10`).
fn is_lan_allowed_v4(v4: std::net::Ipv4Addr) -> bool {
    let [a, b, ..] = v4.octets();
    let is_cgnat = a == 100 && (64..=127).contains(&b);
    v4.is_loopback() || v4.is_private() || v4.is_link_local() || is_cgnat
}

/// Validates a single RFC 1123 DNS hostname label (1..=63 ASCII alnum/hyphen, no leading/trailing `-`).
fn is_valid_dns_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// Returns whether `host` is a single-label local hostname or carries an allowed LAN/tailnet suffix.
fn is_restricted_lan_hostname(host: &str) -> bool {
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    if trimmed.is_empty() || trimmed.len() > 253 {
        return false;
    }
    if !trimmed.contains('.') {
        return is_valid_dns_label(trimmed) && !trimmed.bytes().all(|b| b.is_ascii_digit());
    }
    let Some(prefix) = ALLOWED_LAN_HOSTNAME_SUFFIXES
        .iter()
        .find_map(|suffix| trimmed.strip_suffix(suffix))
    else {
        return false;
    };
    !prefix.is_empty() && prefix.split('.').all(is_valid_dns_label)
}

/// Returns whether `host` is an allowed loopback, private/CGNAT/link-local IP, or restricted LAN hostname.
fn is_lan_allowed_host(host: &str) -> bool {
    if matches!(
        host,
        "127.0.0.1" | "localhost" | "::1" | "host.docker.internal" | "host.containers.internal"
    ) {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => is_lan_allowed_v4(v4),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                || v6.to_ipv4_mapped().is_some_and(is_lan_allowed_v4)
        }
        Err(_) => is_restricted_lan_hostname(host),
    }
}

/// Rejects any request carrying a browser `Origin` header (`403 Forbidden`).
pub(crate) fn validate_origin_rejected(headers: &HeaderMap) -> Result<(), GuardResponse> {
    if headers.contains_key(header::ORIGIN) {
        return Err(text_response(
            StatusCode::FORBIDDEN,
            "Forbidden: Origin header is not allowed",
        ));
    }
    Ok(())
}

/// Extracts a single optional Bearer token from `Authorization`, rejecting duplicates or malformed values.
pub(crate) fn extract_bearer_token(headers: &HeaderMap) -> Result<Option<&str>, GuardResponse> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(unauthorized_response());
    }
    let raw = first.to_str().map_err(|_| unauthorized_response())?.trim();
    let Some((scheme, token)) = raw.split_once(' ') else {
        return Err(unauthorized_response());
    };
    if !scheme.eq_ignore_ascii_case("bearer") || token.trim().is_empty() {
        return Err(unauthorized_response());
    }
    Ok(Some(token.trim()))
}

/// Extracts a singleton `Mcp-Session-Id` header, rejecting duplicate lines with `400 Bad Request`.
pub(crate) fn extract_singleton_session_id(
    headers: &HeaderMap,
) -> Result<Option<SessionId>, GuardResponse> {
    let mut values = headers.get_all(HEADER_SESSION_ID).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(text_response(
            StatusCode::BAD_REQUEST,
            "Duplicate Mcp-Session-Id header",
        ));
    }
    let text = first
        .to_str()
        .map_err(|_| text_response(StatusCode::BAD_REQUEST, "Invalid Mcp-Session-Id header"))?;
    Ok(Some(Arc::<str>::from(text.to_owned())))
}

/// Builds a `401 Unauthorized` response advertising Bearer authentication.
pub(crate) fn unauthorized_response() -> GuardResponse {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::WWW_AUTHENTICATE, r#"Bearer realm="pamu-local-mcp""#)
        .body(Full::new(Bytes::from_static(b"Unauthorized")).boxed())
        .expect("valid unauthorized response")
}

/// Builds a `503 Service Unavailable` response with `Retry-After: 5`.
pub(crate) fn service_unavailable_response(message: &'static str) -> GuardResponse {
    Response::builder()
        .status(StatusCode::SERVICE_UNAVAILABLE)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::RETRY_AFTER, HeaderValue::from_static("5"))
        .body(Full::new(Bytes::from_static(message.as_bytes())).boxed())
        .expect("valid 503 response")
}

/// Builds a plain-text error response with `no-store` caching headers.
pub(crate) fn text_response(status: StatusCode, message: &'static str) -> GuardResponse {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from_static(message.as_bytes())).boxed())
        .expect("valid text response")
}
