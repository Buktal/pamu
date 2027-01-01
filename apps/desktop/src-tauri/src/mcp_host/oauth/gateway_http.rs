//! Upstream HTTP/SSE forwarding, manual same-origin redirect enforcement, Antigravity
//! `tools/list` in-flight schema normalization, and JSON-RPC error helpers for
//! `OutboundOAuthGateway`.

use std::convert::Infallible;

use bytes::Bytes;
use futures_util::StreamExt;
use http::{HeaderMap, Method, Response, StatusCode, header};
use http_body::Frame;
use http_body_util::{BodyExt, Full, StreamBody, combinators::BoxBody};
use pamu_agent_runtime::{extensions::is_same_origin, mcp::normalize_tools_list_jsonrpc_value};
use pamu_platform::http::{
    is_loopback_url, read_bounded_response, shared_loopback_http_client,
    shared_no_redirect_http_client,
};
use pamu_provider_api::redaction::redact_secrets;
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, mpsc};
use tokio_util::sync::CancellationToken;

use crate::mcp_host::{
    auth_policy::{GuardResponse, text_response},
    body_stream::wrap_response_body,
    framing::{BRIDGE_UPSTREAM_HEADER_TIMEOUT, BoundedSseEventParser, SseEvent},
};

use super::gateway::{
    JSONRPC_OAUTH_AUTH_REQUIRED_CODE, MAX_GATEWAY_SAME_ORIGIN_REDIRECTS,
    MAX_TOOLS_LIST_NORMALIZE_BYTES,
};

/// Resolved upstream OAuth MCP server coordinates and non-Authorization custom headers.
pub(super) struct UpstreamOAuthTarget {
    pub(super) name: String,
    pub(super) url: String,
    pub(super) custom_headers: Vec<(String, String)>,
}

/// Internal error union separating auth failures (`-32001`), cross-origin redirects, and network errors.
pub(super) enum ForwardError {
    AuthRequired(String),
    RedirectBlocked(String),
    UpstreamFailed(String),
}

/// Sends one HTTP request to `target.url` injecting `Authorization: Bearer <access_token>` and
/// manually following at most `MAX_GATEWAY_SAME_ORIGIN_REDIRECTS` strictly same-origin hops.
pub(super) async fn send_upstream_same_origin(
    target: &UpstreamOAuthTarget,
    method: &Method,
    inbound_headers: &[(String, String)],
    body: &Bytes,
    access_token: &str,
) -> Result<reqwest::Response, ForwardError> {
    let initial_url = reqwest::Url::parse(&target.url)
        .map_err(|err| ForwardError::UpstreamFailed(format!("Invalid upstream URL: {err}")))?;
    let client = if is_loopback_url(&initial_url) {
        shared_loopback_http_client()
    } else {
        shared_no_redirect_http_client()
    };
    let mut current_url = initial_url.clone();

    for hop in 0..=MAX_GATEWAY_SAME_ORIGIN_REDIRECTS {
        let mut req = client
            .request(method.clone(), current_url.clone())
            .bearer_auth(access_token);
        for (name, value) in &target.custom_headers {
            req = req.header(name.as_str(), value.as_str());
        }
        for (name, value) in inbound_headers {
            req = req.header(name.as_str(), value.as_str());
        }
        if !body.is_empty() {
            req = req.body(body.clone());
        }
        let resp = tokio::time::timeout(BRIDGE_UPSTREAM_HEADER_TIMEOUT, req.send())
            .await
            .map_err(|_| {
                ForwardError::UpstreamFailed(
                    "Timed out waiting for upstream OAuth MCP headers".to_string(),
                )
            })?
            .map_err(|err| {
                ForwardError::UpstreamFailed(format!("Upstream request failed: {err}"))
            })?;

        if !resp.status().is_redirection() {
            return Ok(resp);
        }
        if hop == MAX_GATEWAY_SAME_ORIGIN_REDIRECTS {
            return Err(ForwardError::RedirectBlocked(format!(
                "Upstream exceeded {MAX_GATEWAY_SAME_ORIGIN_REDIRECTS} same-origin redirects"
            )));
        }
        let Some(location) = resp
            .headers()
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            return Err(ForwardError::RedirectBlocked(
                "Upstream redirect missing Location header".to_string(),
            ));
        };
        let next_url = current_url
            .join(location)
            .map_err(|err| ForwardError::RedirectBlocked(format!("Invalid redirect URL: {err}")))?;
        if !is_same_origin(initial_url.as_str(), next_url.as_str()) {
            return Err(ForwardError::RedirectBlocked(
                "Blocked cross-origin redirect from OAuth MCP server to prevent token leakage"
                    .to_string(),
            ));
        }
        if *method == Method::POST
            && !matches!(
                resp.status(),
                StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
            )
        {
            return Err(ForwardError::RedirectBlocked(format!(
                "Blocked HTTP {} redirect on JSON-RPC POST",
                resp.status().as_u16()
            )));
        }
        current_url = next_url;
    }

    Err(ForwardError::RedirectBlocked(
        "Upstream redirect limit reached".to_string(),
    ))
}

/// Converts the upstream `reqwest::Response` into a cancelable downstream `GuardResponse`,
/// unconditionally stripping `WWW-Authenticate`, holding `concurrency_permit` until stream end,
/// and optionally normalizing Antigravity `tools/list`.
pub(super) async fn build_downstream_response(
    resp: reqwest::Response,
    stream_ct: CancellationToken,
    normalize_tools_list: bool,
    concurrency_permit: OwnedSemaphorePermit,
) -> GuardResponse {
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_sse = content_type.contains("text/event-stream");

    let mut builder = Response::builder().status(status);
    for (name, value) in resp.headers() {
        if should_strip_response_header(name) {
            continue;
        }
        if normalize_tools_list && name == header::CONTENT_LENGTH {
            continue;
        }
        builder = builder.header(name, value);
    }

    if normalize_tools_list && status.is_success() && !is_sse {
        let bytes = match tokio::select! {
            biased;
            _ = stream_ct.cancelled() => return text_response(StatusCode::SERVICE_UNAVAILABLE, "Revoked"),
            res = read_bounded_response(resp, MAX_TOOLS_LIST_NORMALIZE_BYTES) => res,
        } {
            Ok(bytes) => bytes,
            Err(_) => {
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    "Failed reading upstream tools/list response",
                );
            }
        };
        let output = normalize_json_bytes_if_possible(bytes);
        let built = builder
            .body(Full::new(Bytes::from(output)).boxed())
            .expect("valid normalized JSON response");
        return wrap_response_body(built, stream_ct, vec![Box::new(concurrency_permit)]);
    }

    let body = if normalize_tools_list && status.is_success() && is_sse {
        stream_normalized_sse_body(resp, stream_ct.clone())
    } else {
        stream_raw_body(resp, stream_ct.clone())
    };
    let built = builder.body(body).expect("valid streamed response");
    wrap_response_body(built, stream_ct, vec![Box::new(concurrency_permit)])
}

/// Streams raw upstream HTTP/SSE chunks into a `BoxBody` that terminates promptly on `cancel`.
fn stream_raw_body(
    resp: reqwest::Response,
    cancel: CancellationToken,
) -> BoxBody<Bytes, Infallible> {
    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(16);
    tokio::spawn(async move {
        let mut upstream = resp.bytes_stream();
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                chunk = upstream.next() => match chunk {
                    Some(Ok(bytes)) if !bytes.is_empty() => {
                        if tx.send(Ok(Frame::data(bytes))).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    BodyExt::boxed(StreamBody::new(stream))
}

/// Streams an upstream SSE `tools/list` response while buffering multi-line SSE `data:` events
/// up to `MAX_TOOLS_LIST_NORMALIZE_BYTES` and normalizing JSON payloads for strict-schema clients.
fn stream_normalized_sse_body(
    resp: reqwest::Response,
    cancel: CancellationToken,
) -> BoxBody<Bytes, Infallible> {
    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(16);
    tokio::spawn(async move {
        let mut upstream = resp.bytes_stream();
        let mut parser = BoundedSseEventParser::new(MAX_TOOLS_LIST_NORMALIZE_BYTES);
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                chunk = upstream.next() => match chunk {
                    Some(Ok(bytes)) => {
                        let Ok(events) = parser.push_chunk(&bytes) else {
                            log::warn!(
                                target: "pamu::mcp",
                                "Aborting normalized SSE stream: event exceeded {MAX_TOOLS_LIST_NORMALIZE_BYTES} bytes"
                            );
                            break;
                        };
                        for ev in events {
                            let formatted = format_normalized_sse_event(ev);
                            if tx.send(Ok(Frame::data(Bytes::from(formatted)))).await.is_err() {
                                return;
                            }
                        }
                    }
                    Some(Err(_)) | None => {
                        if let Ok(Some(ev)) = parser.finish() {
                            let formatted = format_normalized_sse_event(ev);
                            let _ = tx.send(Ok(Frame::data(Bytes::from(formatted)))).await;
                        }
                        break;
                    }
                }
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    BodyExt::boxed(StreamBody::new(stream))
}

/// Normalizes a complete SSE event payload when it carries a `tools/list` response and re-encodes it.
fn format_normalized_sse_event(ev: SseEvent) -> String {
    let normalized_data = if let Ok(mut parsed) = serde_json::from_str::<Value>(&ev.data)
        && normalize_tools_list_jsonrpc_value(&mut parsed)
        && let Ok(encoded) = serde_json::to_string(&parsed)
    {
        encoded
    } else {
        ev.data
    };
    let mut out = String::new();
    if !ev.event.is_empty() {
        out.push_str("event: ");
        out.push_str(&ev.event);
        out.push('\n');
    }
    for line in normalized_data.lines() {
        out.push_str("data: ");
        out.push_str(line);
        out.push('\n');
    }
    out.push('\n');
    out
}

/// Normalizes JSON response bytes when they parse as a `tools/list` JSON-RPC response.
fn normalize_json_bytes_if_possible(bytes: Vec<u8>) -> Vec<u8> {
    if let Ok(mut parsed) = serde_json::from_slice::<Value>(&bytes)
        && normalize_tools_list_jsonrpc_value(&mut parsed)
        && let Ok(encoded) = serde_json::to_vec(&parsed)
    {
        return encoded;
    }
    bytes
}

/// Builds a JSON-RPC `-32001` auth-required response with ZERO `WWW-Authenticate` header.
pub(super) fn oauth_required_jsonrpc_response(
    method: &Method,
    request_id: Option<Value>,
    server_id: &str,
    server_name: &str,
    detail: &str,
) -> GuardResponse {
    let status = if *method == Method::POST {
        StatusCode::OK
    } else {
        StatusCode::FORBIDDEN
    };
    let scrubbed_detail = redact_secrets(detail);
    let payload = json!({
        "jsonrpc": "2.0",
        "id": request_id.unwrap_or(Value::Null),
        "error": {
            "code": JSONRPC_OAUTH_AUTH_REQUIRED_CODE,
            "message": format!(
                "OAuth sign-in required for external MCP server '{server_name}'. Sign in via Pamu Settings."
            ),
            "data": {
                "serverId": server_id,
                "reason": "oauth_reauth_required",
                "detail": scrubbed_detail,
            }
        }
    });
    let encoded = serde_json::to_vec(&payload).expect("serialize JSON-RPC -32001");
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(encoded)).boxed())
        .expect("valid -32001 response")
}

/// Builds a structured JSON-RPC error response without `WWW-Authenticate`.
pub(super) fn gateway_jsonrpc_error_response(
    method: &Method,
    http_status: StatusCode,
    request_id: Option<Value>,
    code: i64,
    message: &str,
) -> GuardResponse {
    let status = if *method == Method::POST {
        StatusCode::OK
    } else {
        http_status
    };
    let scrubbed_message = redact_secrets(message);
    let payload = json!({
        "jsonrpc": "2.0",
        "id": request_id.unwrap_or(Value::Null),
        "error": {
            "code": code,
            "message": scrubbed_message,
        }
    });
    let encoded = serde_json::to_vec(&payload).expect("serialize gateway JSON-RPC error");
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(encoded)).boxed())
        .expect("valid gateway JSON-RPC error response")
}

/// Selects safe MCP protocol headers from inbound requests to forward to upstream (never `Host`/`Authorization`).
pub(super) fn filter_forwarded_request_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    const ALLOWED: &[&str] = &[
        "accept",
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
    ];
    let mut out = Vec::new();
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if ALLOWED.contains(&lower.as_str())
            && let Ok(text) = value.to_str()
        {
            out.push((name.as_str().to_string(), text.to_string()));
        }
    }
    out
}

/// Strips hop-by-hop headers and `WWW-Authenticate` so underlying agents never launch competing OAuth flows.
fn should_strip_response_header(name: &header::HeaderName) -> bool {
    let lower = name.as_str().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "www-authenticate"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

/// Extracts the optional JSON-RPC `"id"` field from a POST request body.
pub(super) fn extract_jsonrpc_id(body: &[u8]) -> Option<Value> {
    let parsed: Value = serde_json::from_slice(body).ok()?;
    parsed.as_object()?.get("id").cloned()
}

/// Returns whether a JSON-RPC POST payload invokes `tools/list` (single or batch).
pub(super) fn is_tools_list_request(body: &[u8]) -> bool {
    let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    match parsed {
        Value::Object(map) => map.get("method").and_then(Value::as_str) == Some("tools/list"),
        Value::Array(items) => items.iter().any(|item| {
            item.as_object()
                .and_then(|map| map.get("method"))
                .and_then(Value::as_str)
                == Some("tools/list")
        }),
        _ => false,
    }
}
