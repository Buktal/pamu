//! Physically isolated Listener A `/mcp/up/<id>` outbound OAuth 2.1 credential-injection gateway.
//!
//! Security & protocol invariants:
//! - Mounted strictly on Internal Loopback Listener A (`http_internal.rs`), never Listener B.
//! - Routes ONLY user-managed (`UserPamu`) OAuth 2.1 servers; non-OAuth servers stay direct.
//! - Authenticates inbound callers via constant-time SHA-256-verified `pamu_gw_*` tokens scoped
//!   to `(server_id, antigravity_compat)` (reused per scope until revoked; never persisted to disk).
//! - Injects the real OAuth Bearer token strictly on the last hop to the upstream MCP server.
//! - Enforces a manual same-origin redirect cap (max 3 hops; cross-origin redirects blocked).
//! - Retries HTTP `401` once via single-flight silent refresh; on auth failure returns JSON-RPC
//!   `-32001` with ZERO `WWW-Authenticate` header so underlying agents never race OAuth flows.
//! - Wraps live HTTP/SSE streams in `TrackedCancelableBody` for instant abort on sign-out, delete,
//!   or `reset_vault`.
//! - Performs in-flight Antigravity `tools/list` schema normalization (missing array `items` +
//!   non-RE2 regex stripping) on both JSON and SSE responses when `antigravity_compat` is active.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex, RwLock},
};

use bytes::Bytes;
use chacha20poly1305::{Key, aead::Generate};
use http::{Method, Request, StatusCode, header};
use hyper::body::Incoming;
use pamu_agent_runtime::extensions::mcp_probe::env_expand::{
    EnvExpandError, expand_user_remote_url_and_headers,
};
use pamu_provider_api::{ExternalMcpAuthConfig, ExternalMcpTransportConfig};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::{
    host_store::{secrets::InstanceSecretStore, settings::SettingsStore},
    mcp_host::{
        auth_policy::{
            GuardResponse, HostAllowlistPolicy, constant_time_digest_eq, extract_bearer_token,
            hash_token, text_response, unauthorized_response, validate_host_header,
            validate_origin_rejected,
        },
        body_stream::read_bounded_body,
        http_external::MAX_EXTERNAL_HTTP_CONCURRENCY,
        session_guard::{HTTP_BODY_READ_TIMEOUT, MAX_EXTERNAL_HTTP_BODY_BYTES},
    },
};

use super::{
    gateway_http::{
        ForwardError, UpstreamOAuthTarget, build_downstream_response, extract_jsonrpc_id,
        filter_forwarded_request_headers, gateway_jsonrpc_error_response, is_tools_list_request,
        oauth_required_jsonrpc_response, send_upstream_same_origin,
    },
    manager::{OAuthAccessError, OutboundOAuthManager},
};

pub use pamu_provider_api::{OUTBOUND_GATEWAY_TOKEN_PREFIX, OUTBOUND_OAUTH_GATEWAY_PREFIX};

/// JSON-RPC application error code returned when OAuth sign-in or re-authentication is required.
pub const JSONRPC_OAUTH_AUTH_REQUIRED_CODE: i64 = -32001;

/// Maximum same-origin HTTP redirect hops manually followed by `/mcp/up/<id>`.
pub(super) const MAX_GATEWAY_SAME_ORIGIN_REDIRECTS: usize = 3;

/// Maximum buffered `tools/list` JSON response size inspected for Antigravity normalization (8 MiB).
pub(super) const MAX_TOOLS_LIST_NORMALIZE_BYTES: usize = 8 * 1024 * 1024;

/// Maximum number of concurrently registered `pamu_gw_*` token digests.
const MAX_GATEWAY_TOKENS: usize = 512;

/// Maximum concurrent long-lived GET SSE streams allowed across `/mcp/up/<id>`, isolated from
/// POST request concurrency so long-lived SSE listeners never starve tool calls.
pub const MAX_GATEWAY_SSE_STREAMS: usize = MAX_EXTERNAL_HTTP_CONCURRENCY;

/// Formats Listener A's canonical `/mcp/up/<server_id>` gateway URL using explicit IPv4 loopback.
pub fn format_outbound_oauth_gateway_url(port: u16, server_id: &str) -> String {
    format!("http://127.0.0.1:{port}{OUTBOUND_OAUTH_GATEWAY_PREFIX}{server_id}")
}

/// Metadata stored per active in-memory gateway token (never persisted to disk).
#[derive(Clone)]
struct GatewayTokenRecord {
    token: Zeroizing<String>,
    token_hash: [u8; 32],
    server_id: String,
    antigravity_compat: bool,
}

/// SHA-256-verified registry authenticating `pamu_gw_*` Bearer tokens strictly for their bound `server_id`.
/// Reuses one stable active token per `(server_id, antigravity_compat)` across turns until revoked
/// so provider `external_mcp_fingerprint` stays warm without cold-restarting subprocesses.
#[derive(Default)]
pub struct GatewayTokenRegistry {
    records: RwLock<Vec<GatewayTokenRecord>>,
}

impl GatewayTokenRegistry {
    /// Returns the active `pamu_gw_*` token for `(server_id, antigravity_compat)` or mints a new one.
    pub fn get_or_issue(&self, server_id: &str, antigravity_compat: bool) -> Zeroizing<String> {
        {
            let guard = self.records.read().expect("lock poisoned");
            if let Some(existing) = guard.iter().find(|rec| {
                rec.server_id == server_id && rec.antigravity_compat == antigravity_compat
            }) {
                return existing.token.clone();
            }
        }
        let mut guard = self.records.write().expect("lock poisoned");
        if let Some(existing) = guard
            .iter()
            .find(|rec| rec.server_id == server_id && rec.antigravity_compat == antigravity_compat)
        {
            return existing.token.clone();
        }
        let key = Key::generate();
        let token = Zeroizing::new(format!(
            "{OUTBOUND_GATEWAY_TOKEN_PREFIX}{}",
            hex::encode(key.as_slice())
        ));
        let token_hash = hash_token(&token);
        while guard.len() >= MAX_GATEWAY_TOKENS {
            guard.remove(0);
        }
        guard.push(GatewayTokenRecord {
            token: token.clone(),
            token_hash,
            server_id: server_id.to_string(),
            antigravity_compat,
        });
        token
    }

    /// Verifies `bearer` in constant time against tokens bound strictly to `expected_server_id`.
    /// Returns `Some(antigravity_compat)` when authorized.
    pub fn verify(&self, bearer: Option<&str>, expected_server_id: &str) -> Option<bool> {
        let presented = bearer?;
        if !presented.starts_with(OUTBOUND_GATEWAY_TOKEN_PREFIX) {
            return None;
        }
        let presented_hash = hash_token(presented);
        let guard = self.records.read().expect("lock poisoned");
        let mut matched: Option<bool> = None;
        for rec in guard.iter() {
            if constant_time_digest_eq(&presented_hash, &rec.token_hash)
                && rec.server_id == expected_server_id
            {
                matched = Some(rec.antigravity_compat);
            }
        }
        matched
    }

    /// Revokes every gateway token bound to `server_id`.
    pub fn revoke_server(&self, server_id: &str) {
        self.records
            .write()
            .expect("lock poisoned")
            .retain(|rec| rec.server_id != server_id);
    }

    /// Revokes every issued gateway token.
    pub fn revoke_all(&self) {
        self.records.write().expect("lock poisoned").clear();
    }
}

/// Listener A outbound OAuth 2.1 proxy mounted strictly at `/mcp/up/<id>`.
pub struct OutboundOAuthGateway {
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    oauth: Arc<OutboundOAuthManager>,
    tokens: Arc<GatewayTokenRegistry>,
    /// Bounds concurrent POST requests and GET handshakes (released once a GET transitions to SSE).
    request_concurrency: Arc<Semaphore>,
    /// Independent slot cap held for the lifetime of long-lived GET SSE stream bodies.
    sse_stream_slots: Arc<Semaphore>,
    server_cancels: StdMutex<HashMap<String, CancellationToken>>,
    /// Per-server expanded env/header secrets registered for exact-value redaction (bounded by user server cap).
    expanded_secrets: StdMutex<HashMap<String, Vec<String>>>,
    shutdown: CancellationToken,
}

impl OutboundOAuthGateway {
    /// Creates an outbound OAuth gateway wired to `oauth`, `settings`, `secrets`, and `shutdown`.
    pub fn new(
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
        oauth: Arc<OutboundOAuthManager>,
        shutdown: CancellationToken,
    ) -> Arc<Self> {
        let gateway = Arc::new(Self {
            settings,
            secrets,
            oauth: Arc::clone(&oauth),
            tokens: Arc::new(GatewayTokenRegistry::default()),
            request_concurrency: Arc::new(Semaphore::new(MAX_EXTERNAL_HTTP_CONCURRENCY)),
            sse_stream_slots: Arc::new(Semaphore::new(MAX_GATEWAY_SSE_STREAMS)),
            server_cancels: StdMutex::new(HashMap::new()),
            expanded_secrets: StdMutex::new(HashMap::new()),
            shutdown,
        });
        let weak_gw = Arc::downgrade(&gateway);
        oauth.register_stream_revoker(Arc::new(move |server_id| {
            if let Some(gw) = weak_gw.upgrade() {
                match server_id {
                    Some(id) => gw.revoke_server_sync(id),
                    None => gw.revoke_all_sync(),
                }
            }
        }));
        gateway
    }

    /// Returns the active scoped `pamu_gw_*` Bearer token for `(server_id, antigravity_compat)`,
    /// minting one if absent.
    pub fn issue_gateway_token(
        &self,
        server_id: &str,
        antigravity_compat: bool,
    ) -> Zeroizing<String> {
        self.tokens.get_or_issue(server_id, antigravity_compat)
    }

    /// Synchronously revokes all gateway tokens and instantaneously cancels all live HTTP/SSE
    /// streams for `server_id`.
    pub fn revoke_server_sync(&self, server_id: &str) {
        self.tokens.revoke_server(server_id);
        self.expanded_secrets
            .lock()
            .expect("lock poisoned")
            .remove(server_id);
        if let Some(ct) = self
            .server_cancels
            .lock()
            .expect("lock poisoned")
            .remove(server_id)
        {
            ct.cancel();
        }
    }

    /// Synchronously revokes all gateway tokens and cancels every live outbound OAuth stream.
    pub fn revoke_all_sync(&self) {
        self.tokens.revoke_all();
        self.expanded_secrets.lock().expect("lock poisoned").clear();
        let mut guard = self.server_cancels.lock().expect("lock poisoned");
        for (_, ct) in guard.drain() {
            ct.cancel();
        }
    }

    /// Returns all active expanded env/header secret values registered by this gateway for redaction.
    pub fn collect_expanded_secret_values(&self) -> Vec<String> {
        let guard = self.expanded_secrets.lock().expect("lock poisoned");
        let mut out = Vec::new();
        for values in guard.values() {
            for val in values {
                push_unique_secret_value(&mut out, val);
            }
        }
        out
    }

    /// Validates Host/Origin headers, `/mcp/up/<id>` path, and `pamu_gw_*` Bearer token.
    fn authenticate_gateway_request(
        &self,
        request: &Request<Incoming>,
        host_policy: HostAllowlistPolicy,
    ) -> Result<(String, bool), GuardResponse> {
        validate_host_header(host_policy, request.headers(), request.uri())?;
        validate_origin_rejected(request.headers())?;
        let Some(server_id) = parse_gateway_server_id(request.uri().path()) else {
            return Err(text_response(StatusCode::NOT_FOUND, "Not Found"));
        };
        let bearer = extract_bearer_token(request.headers())?;
        let Some(token_ag_compat) = self.tokens.verify(bearer, &server_id) else {
            return Err(unauthorized_response());
        };
        Ok((server_id, token_ag_compat))
    }

    /// Acquires request concurrency and (for `GET` SSE streams) dedicated SSE slot permits.
    fn acquire_gateway_permits(
        &self,
        method: &Method,
    ) -> Result<
        (
            tokio::sync::OwnedSemaphorePermit,
            Option<tokio::sync::OwnedSemaphorePermit>,
        ),
        GuardResponse,
    > {
        let Ok(request_permit) = Arc::clone(&self.request_concurrency).try_acquire_owned() else {
            return Err(text_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Outbound OAuth gateway concurrency limit reached",
            ));
        };
        if self.shutdown.is_cancelled() {
            return Err(text_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Gateway shutting down",
            ));
        }
        let sse_slot_permit = if method == Method::GET {
            match Arc::clone(&self.sse_stream_slots).try_acquire_owned() {
                Ok(slot) => Some(slot),
                Err(_) => {
                    return Err(text_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "Outbound OAuth gateway SSE stream limit reached",
                    ));
                }
            }
        } else {
            None
        };
        Ok((request_permit, sse_slot_permit))
    }

    /// Handles one Listener A request targeting `/mcp/up/<server_id>`.
    pub async fn handle_request(
        &self,
        request: Request<Incoming>,
        host_policy: HostAllowlistPolicy,
    ) -> GuardResponse {
        let (server_id, antigravity_compat) =
            match self.authenticate_gateway_request(&request, host_policy) {
                Ok(auth) => auth,
                Err(resp) => return resp,
            };
        let method = request.method().clone();
        let (request_permit, sse_slot_permit) = match self.acquire_gateway_permits(&method) {
            Ok(permits) => permits,
            Err(resp) => return resp,
        };
        let (parts, body) = request.into_parts();
        let buffered_body = if method == Method::POST {
            match read_bounded_body(
                body,
                &parts.headers,
                MAX_EXTERNAL_HTTP_BODY_BYTES,
                HTTP_BODY_READ_TIMEOUT,
            )
            .await
            {
                Ok(bytes) => bytes,
                Err(resp) => return resp,
            }
        } else {
            Bytes::new()
        };

        let request_id = extract_jsonrpc_id(&buffered_body);
        let is_tools_list = is_tools_list_request(&buffered_body);
        let target = match self.resolve_upstream_target(&server_id).await {
            Ok(Some(target)) => target,
            Ok(None) => return text_response(StatusCode::NOT_FOUND, "OAuth MCP server not found"),
            Err(err) => {
                let known_secrets = self.collect_expanded_secret_values();
                return gateway_jsonrpc_error_response(
                    &method,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    request_id,
                    -32002,
                    &err,
                    &known_secrets,
                );
            }
        };
        let stream_ct = self.stream_cancel_token(&server_id);
        let inbound_headers = filter_forwarded_request_headers(&parts.headers);

        let token = match self
            .acquire_token_or_response(&server_id, &target, &method, request_id.clone(), &stream_ct)
            .await
        {
            Ok(tok) => tok,
            Err(resp) => return resp,
        };

        let upstream_resp = match self
            .forward_with_single_401_refresh(
                &server_id,
                &target,
                &method,
                &inbound_headers,
                &buffered_body,
                &token,
                &stream_ct,
            )
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return map_forward_error_response(
                    err, &method, request_id, &server_id, &target, &token,
                );
            }
        };

        // For GET streams, release `request_permit` immediately after handshake so long-lived SSE
        // listeners hold only their dedicated `sse_stream_slots` permit and never starve POST calls.
        let body_permit = match sse_slot_permit {
            Some(sse_permit) => {
                drop(request_permit);
                sse_permit
            }
            None => request_permit,
        };
        build_downstream_response(
            upstream_resp,
            stream_ct,
            antigravity_compat && is_tools_list,
            body_permit,
        )
        .await
    }

    /// Acquires an OAuth Bearer token under cancellation or maps the failure to a `-32001`/`404` response.
    async fn acquire_token_or_response(
        &self,
        server_id: &str,
        target: &UpstreamOAuthTarget,
        method: &Method,
        request_id: Option<serde_json::Value>,
        stream_ct: &CancellationToken,
    ) -> Result<Zeroizing<String>, GuardResponse> {
        tokio::select! {
            biased;
            _ = stream_ct.cancelled() => Err(oauth_required_jsonrpc_response(
                method,
                request_id,
                server_id,
                &target.name,
                "OAuth session was revoked",
                &target.secret_values,
            )),
            res = self.oauth.get_access_token(server_id) => match res {
                Ok(tok) => Ok(tok),
                Err(OAuthAccessError::NotFound | OAuthAccessError::NotOAuth) => {
                    Err(text_response(StatusCode::NOT_FOUND, "OAuth MCP server not found"))
                }
                Err(OAuthAccessError::ReauthRequired(msg)) => {
                    Err(oauth_required_jsonrpc_response(
                        method,
                        request_id,
                        server_id,
                        &target.name,
                        &msg,
                        &target.secret_values,
                    ))
                }
                Err(OAuthAccessError::Transient(msg)) => {
                    Err(gateway_jsonrpc_error_response(
                        method,
                        StatusCode::BAD_GATEWAY,
                        request_id,
                        -32002,
                        &msg,
                        &target.secret_values,
                    ))
                }
            },
        }
    }

    /// Sends the upstream request with manual same-origin redirect enforcement and retries ONCE
    /// via single-flight silent refresh on HTTP `401`.
    #[expect(
        clippy::too_many_arguments,
        reason = "last-hop upstream forwarder takes explicit server, method, headers, body, token, and cancel token"
    )]
    async fn forward_with_single_401_refresh(
        &self,
        server_id: &str,
        target: &UpstreamOAuthTarget,
        method: &Method,
        inbound_headers: &[(String, String)],
        body: &Bytes,
        initial_token: &str,
        stream_ct: &CancellationToken,
    ) -> Result<reqwest::Response, ForwardError> {
        let first = tokio::select! {
            biased;
            _ = stream_ct.cancelled() => {
                return Err(ForwardError::AuthRequired("OAuth session revoked".to_string()));
            }
            res = send_upstream_same_origin(target, method, inbound_headers, body, initial_token) => res?,
        };
        if first.status() != StatusCode::UNAUTHORIZED {
            return Ok(first);
        }
        let www_auth = first
            .headers()
            .get(header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        drop(first);

        // Single silent refresh retry on HTTP 401.
        let refreshed = tokio::select! {
            biased;
            _ = stream_ct.cancelled() => {
                return Err(ForwardError::AuthRequired("OAuth session revoked".to_string()));
            }
            res = self.oauth.refresh_after_unauthorized(server_id, initial_token, www_auth.as_deref()) => {
                match res {
                    Ok(tok) => tok,
                    Err(OAuthAccessError::ReauthRequired(msg)) => {
                        return Err(ForwardError::AuthRequired(msg));
                    }
                    Err(OAuthAccessError::Transient(msg)) => {
                        return Err(ForwardError::UpstreamFailed(msg));
                    }
                    Err(OAuthAccessError::NotFound | OAuthAccessError::NotOAuth) => {
                        return Err(ForwardError::AuthRequired("OAuth server unavailable".to_string()));
                    }
                }
            }
        };

        let second = tokio::select! {
            biased;
            _ = stream_ct.cancelled() => {
                return Err(ForwardError::AuthRequired("OAuth session revoked".to_string()));
            }
            res = send_upstream_same_origin(target, method, inbound_headers, body, &refreshed) => res?,
        };
        if second.status() == StatusCode::UNAUTHORIZED {
            self.oauth.mark_expired(server_id);
            return Err(ForwardError::AuthRequired(
                "Upstream rejected refreshed OAuth token; sign in again".to_string(),
            ));
        }
        Ok(second)
    }

    /// Resolves the upstream URL and custom non-Authorization headers (expanding `${env:VAR}`
    /// across both URL and custom headers and registering expanded/sensitive values for redaction)
    /// fail-closed for a Streamable HTTP OAuth `UserPamu` server without blocking the async runtime.
    async fn resolve_upstream_target(
        &self,
        server_id: &str,
    ) -> Result<Option<UpstreamOAuthTarget>, String> {
        let Some(cfg) = self
            .settings
            .with_current(|s| s.external_mcp_servers.get(server_id).cloned())
        else {
            return Ok(None);
        };
        if !cfg.enabled {
            return Ok(None);
        }
        let ExternalMcpTransportConfig::StreamableHttp(remote) = &cfg.transport else {
            return Ok(None);
        };
        if !matches!(remote.auth, ExternalMcpAuthConfig::OAuth { .. }) {
            return Ok(None);
        }
        let refs: Vec<String> = remote
            .headers
            .iter()
            .filter_map(|h| h.secret_ref.clone())
            .collect();
        let secret_map = if refs.is_empty() {
            HashMap::new()
        } else {
            let secrets = Arc::clone(&self.secrets);
            tokio::task::spawn_blocking(move || secrets.get_many(&refs))
                .await
                .map_err(|err| format!("Vault read task aborted: {err}"))?
                .map_err(|err| format!("Failed to decrypt custom MCP headers: {}", err.summary()))?
        };
        let RawCustomHeaders {
            headers: raw_headers,
            mut secret_values,
        } = collect_raw_custom_headers(&remote.headers, &secret_map)?;
        let expanded = expand_user_remote_url_and_headers(&remote.url, &raw_headers).map_err(
            |err| match err {
                EnvExpandError::MissingVars(vars) => format!(
                    "Missing required environment variable(s) for OAuth MCP server: {}",
                    vars.join(", ")
                ),
                EnvExpandError::InvalidUrl(msg) => {
                    format!("Failed to expand OAuth MCP endpoint URL: {msg}")
                }
            },
        )?;
        for resolved in &expanded.expanded_secrets {
            push_unique_secret_value(&mut secret_values, resolved);
        }
        self.register_server_expanded_secrets(server_id, &expanded.expanded_secrets);
        validate_expanded_header_values(&expanded.headers)?;
        Ok(Some(UpstreamOAuthTarget {
            name: cfg.name,
            url: expanded.url,
            custom_headers: expanded.headers,
            secret_values,
        }))
    }

    /// Records the latest expanded env/header secret values for `server_id` so redaction covers them.
    fn register_server_expanded_secrets(&self, server_id: &str, values: &[String]) {
        let mut guard = self.expanded_secrets.lock().expect("lock poisoned");
        if values.is_empty() {
            guard.remove(server_id);
        } else {
            guard.insert(server_id.to_string(), values.to_vec());
        }
    }

    /// Returns (or lazily creates) the per-server child `CancellationToken` for live stream abort.
    fn stream_cancel_token(&self, server_id: &str) -> CancellationToken {
        let mut guard = self.server_cancels.lock().expect("lock poisoned");
        guard
            .entry(server_id.to_string())
            .or_insert_with(|| self.shutdown.child_token())
            .clone()
    }
}

/// Maps an upstream forwarding error to a scrubbed JSON-RPC `-32001` or `-32002` response.
fn map_forward_error_response(
    err: ForwardError,
    method: &Method,
    request_id: Option<serde_json::Value>,
    server_id: &str,
    target: &UpstreamOAuthTarget,
    token: &str,
) -> GuardResponse {
    let mut known_secrets = target.secret_values.clone();
    push_unique_secret_value(&mut known_secrets, token);
    match err {
        ForwardError::AuthRequired(msg) => oauth_required_jsonrpc_response(
            method,
            request_id,
            server_id,
            &target.name,
            &msg,
            &known_secrets,
        ),
        ForwardError::RedirectBlocked(msg) | ForwardError::UpstreamFailed(msg) => {
            gateway_jsonrpc_error_response(
                method,
                StatusCode::BAD_GATEWAY,
                request_id,
                -32002,
                &msg,
                &known_secrets,
            )
        }
    }
}

/// Raw non-Authorization custom headers paired with vaulted sensitive values prior to expansion.
struct RawCustomHeaders {
    headers: Vec<(String, String)>,
    secret_values: Vec<String>,
}

/// Appends a non-empty secret value to `target` without duplicating an existing entry.
fn push_unique_secret_value(target: &mut Vec<String>, candidate: &str) {
    if !candidate.is_empty() && !target.iter().any(|existing| existing == candidate) {
        target.push(candidate.to_string());
    }
}

/// Extracts non-Authorization custom headers from config + vault secrets, recording vaulted values.
fn collect_raw_custom_headers(
    headers: &[pamu_provider_api::ExternalMcpHeaderEntry],
    secret_map: &HashMap<String, Zeroizing<String>>,
) -> Result<RawCustomHeaders, String> {
    let mut raw_headers = Vec::new();
    let mut secret_values = Vec::new();
    for entry in headers {
        if entry.name.eq_ignore_ascii_case("authorization") {
            continue;
        }
        if entry.sensitive {
            let Some(secret_ref) = &entry.secret_ref else {
                return Err(format!(
                    "Missing secret reference for sensitive MCP header '{}'",
                    entry.name
                ));
            };
            let Some(val) = secret_map.get(secret_ref) else {
                return Err(format!(
                    "Missing secret value in vault for MCP header '{}'",
                    entry.name
                ));
            };
            push_unique_secret_value(&mut secret_values, val.as_str());
            raw_headers.push((entry.name.clone(), (**val).clone()));
        } else if let Some(val) = &entry.value {
            raw_headers.push((entry.name.clone(), val.clone()));
        }
    }
    Ok(RawCustomHeaders {
        headers: raw_headers,
        secret_values,
    })
}

/// Rejects control characters (`\r`, `\n`, `\0`) in expanded HTTP header values without echoing them.
fn validate_expanded_header_values(headers: &[(String, String)]) -> Result<(), String> {
    for (name, value) in headers {
        if value.contains(['\r', '\n', '\0']) {
            return Err(format!(
                "Expanded MCP header '{name}' contains invalid control characters"
            ));
        }
    }
    Ok(())
}

/// Extracts and validates `<server_id>` from `/mcp/up/<server_id>`, rejecting subpaths or invalid IDs.
pub(crate) fn parse_gateway_server_id(path: &str) -> Option<String> {
    let rest = path.strip_prefix(OUTBOUND_OAUTH_GATEWAY_PREFIX)?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    pamu_provider_api::is_valid_external_mcp_id(rest).then(|| rest.to_string())
}
