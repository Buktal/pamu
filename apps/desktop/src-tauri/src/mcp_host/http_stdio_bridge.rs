//! Windowless NDJSON Stdio-to-Streamable-HTTP bridge (`pamu mcp --http-proxy <url>`) enabling
//! Stdio-only ACP and Antigravity runtimes to access Pamu's internal loopback Listener A (`/mcp`)
//! and outbound gateway (`/mcp/up/<id>`) without HTTP/SSE transport capabilities.
//!
//! Streams SSE `data:` frames incrementally to stdout as chunks arrive (preserving 15 s
//! `notifications/progress` heartbeats) and executes concurrent bounded forwards so
//! `notifications/cancelled` propagates while long calls are in flight.

use std::{io, sync::Arc};

use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader},
    sync::{Semaphore, mpsc},
};

use crate::mcp_host::{
    bridge::JSONRPC_DISCONNECTED_CODE,
    framing::{
        BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT, BoundedSseEventParser, HttpSessionRecoveryState,
        MAX_BRIDGE_LINE_BYTES, MAX_INFLIGHT_PROXY_REQUESTS, PROXY_OUTBOUND_CHANNEL_CAPACITY,
        acquire_permit_draining, format_scrubbed_http_error, is_read_only_mcp_method,
        read_bounded_http_text, read_bounded_ndjson_line, write_ndjson_line,
    },
};

pub use pamu_provider_api::{PAMU_MCP_HTTP_PROXY_FLAG, PAMU_MCP_PROXY_TOKEN_ENV};

/// Validates that `raw_url` strictly targets IPv4 loopback `http://127.0.0.1:<port>/mcp...`
/// without userinfo so the stdio proxy can never act as an SSRF relay.
pub fn validate_loopback_proxy_url(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|err| format!("Invalid loopback MCP proxy URL: {err}"))?;
    if parsed.scheme() != "http" {
        return Err("Loopback MCP proxy URL must use http:// scheme".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Loopback MCP proxy URL must not contain userinfo".into());
    }
    if parsed.host_str() != Some("127.0.0.1") || parsed.port().is_none() {
        return Err("Loopback MCP proxy URL must target 127.0.0.1:<port>".into());
    }
    let path = parsed.path();
    if path != "/mcp" && !path.starts_with("/mcp/") {
        return Err("Loopback MCP proxy URL path must target /mcp or /mcp/...".into());
    }
    Ok(parsed.to_string())
}

/// Entrypoint invoked by `pamu mcp --http-proxy <url>` prior to Tauri GUI setup.
pub fn run_http_stdio_bridge(raw_url: &str) -> i32 {
    let target_url = match validate_loopback_proxy_url(raw_url) {
        Ok(url) => url,
        Err(err) => {
            eprintln!("pamu mcp --http-proxy: {err}");
            return 1;
        }
    };
    let bearer_token = std::env::var(PAMU_MCP_PROXY_TOKEN_ENV)
        .ok()
        .map(|val| val.trim().to_string())
        .filter(|val| !val.is_empty());
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("pamu mcp --http-proxy: failed to initialize async runtime: {err}");
            return 1;
        }
    };
    runtime.block_on(async move {
        let (reader, writer) = rmcp::transport::io::stdio_pipes();
        match run_http_ndjson_bridge(reader, writer, target_url, bearer_token).await {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("pamu mcp --http-proxy: terminated with error: {err}");
                1
            }
        }
    })
}

/// Pumps NDJSON JSON-RPC lines from `reader` over Streamable HTTP POSTs to `target_url` and
/// streams JSON/SSE response frames incrementally onto `writer`, preserving `Mcp-Session-Id`.
pub async fn run_http_ndjson_bridge<R, W>(
    reader: R,
    mut writer: W,
    target_url: String,
    bearer_token: Option<String>,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let validated_url = validate_loopback_proxy_url(&target_url)
        .map_err(|msg| io::Error::new(io::ErrorKind::InvalidInput, msg))?;
    let client = pamu_platform::http::shared_loopback_same_origin_redirect_http_client();
    let mut buf_reader = BufReader::new(reader);
    let mut scratch = Vec::new();
    let session = Arc::new(HttpSessionRecoveryState::new());
    let permits = Arc::new(Semaphore::new(MAX_INFLIGHT_PROXY_REQUESTS));
    let (out_tx, mut out_rx) = mpsc::channel::<String>(PROXY_OUTBOUND_CHANNEL_CAPACITY);

    loop {
        tokio::select! {
            biased;
            maybe_out = out_rx.recv() => {
                if let Some(frame) = maybe_out {
                    write_ndjson_line(&mut writer, &frame).await?;
                }
            }
            inbound = read_bounded_ndjson_line(&mut buf_reader, &mut scratch, MAX_BRIDGE_LINE_BYTES) => {
                let Some(raw_line) = inbound? else {
                    break;
                };
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let parsed: Value = match serde_json::from_str(trimmed) {
                    Ok(val) => val,
                    Err(err) => {
                        eprintln!("pamu mcp --http-proxy: ignoring invalid JSON frame: {err}");
                        continue;
                    }
                };
                let method = parsed.get("method").and_then(Value::as_str).map(str::to_string);
                let is_handshake_barrier = matches!(
                    method.as_deref(),
                    Some("initialize" | "notifications/initialized")
                );
                if let Some(ref m) = method
                    && is_handshake_barrier
                {
                    session.record_client_handshake(m, trimmed);
                }
                let request_id = parsed
                    .as_object()
                    .and_then(|map| map.get("id"))
                    .filter(|id| !id.is_null())
                    .cloned();
                let ctx = ProxyForwardContext {
                    client: client.clone(),
                    target_url: validated_url.clone(),
                    bearer_token: bearer_token.clone(),
                    session: Arc::clone(&session),
                    out_tx: out_tx.clone(),
                };
                if is_handshake_barrier {
                    // Run `initialize` and `notifications/initialized` inline so session creation
                    // and handshake completion finish strictly before subsequent calls dispatch.
                    let _permit =
                        acquire_permit_draining(&permits, &mut out_rx, &mut writer).await?;
                    let barrier_fut =
                        forward_single_frame(ctx, trimmed.to_string(), method, request_id);
                    tokio::pin!(barrier_fut);
                    loop {
                        tokio::select! {
                            biased;
                            maybe_out = out_rx.recv() => {
                                if let Some(frame) = maybe_out {
                                    write_ndjson_line(&mut writer, &frame).await?;
                                }
                            }
                            () = &mut barrier_fut => break,
                        }
                    }
                    while let Ok(frame) = out_rx.try_recv() {
                        write_ndjson_line(&mut writer, &frame).await?;
                    }
                } else {
                    let permit =
                        acquire_permit_draining(&permits, &mut out_rx, &mut writer).await?;
                    let body = trimmed.to_string();
                    tokio::spawn(async move {
                        let _permit = permit;
                        forward_single_frame(ctx, body, method, request_id).await;
                    });
                }
            }
        }
    }

    drop(out_tx);
    while let Some(frame) = out_rx.recv().await {
        write_ndjson_line(&mut writer, &frame).await?;
    }
    Ok(())
}

/// Shared state passed into each bounded concurrent HTTP proxy forward task.
struct ProxyForwardContext {
    client: reqwest::Client,
    target_url: String,
    bearer_token: Option<String>,
    session: Arc<HttpSessionRecoveryState>,
    out_tx: mpsc::Sender<String>,
}

/// Dispatches one JSON-RPC POST and streams JSON or SSE frames to `ctx.out_tx` immediately.
async fn forward_single_frame(
    ctx: ProxyForwardContext,
    body: String,
    method: Option<String>,
    request_id: Option<Value>,
) {
    if let Err(err) = stream_jsonrpc_http_post(&ctx, &body, method.as_deref()).await
        && let Some(id) = request_id
    {
        let error_frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": JSONRPC_DISCONNECTED_CODE,
                "message": format!("Pamu loopback MCP HTTP bridge error: {err}")
            }
        });
        if let Ok(encoded) = serde_json::to_string(&error_frame) {
            let _ = ctx.out_tx.send(encoded).await;
        }
    }
}

/// Executes one loopback MCP HTTP POST with an explicit optional `Mcp-Session-Id`.
async fn send_proxy_http_post(
    ctx: &ProxyForwardContext,
    session_id: Option<&str>,
    body: &str,
) -> Result<reqwest::Response, String> {
    let mut req = ctx
        .client
        .post(&ctx.target_url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .body(body.to_string());
    if let Some(token) = ctx.bearer_token.as_deref() {
        req = req.bearer_auth(token);
    }
    if let Some(sid) = session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    tokio::time::timeout(BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT, req.send())
        .await
        .map_err(|_| "Timed out waiting for loopback MCP HTTP headers".to_string())?
        .map_err(|err| err.to_string())
}

/// Replays one cached handshake frame during 404 session recovery, discarding its response body.
async fn replay_proxy_handshake_frame(
    ctx: &ProxyForwardContext,
    session_id: Option<String>,
    body: String,
) -> Result<Option<String>, String> {
    let resp = send_proxy_http_post(ctx, session_id.as_deref(), &body).await?;
    let status = resp.status();
    let next_sid = extract_session_id(&resp);
    let body_text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES)
        .await
        .unwrap_or_default();
    if !status.is_success() {
        return Err(format_scrubbed_http_error(status, &body_text));
    }
    Ok(next_sid)
}

/// Extracts a non-empty `Mcp-Session-Id` response header if present.
fn extract_session_id(resp: &reqwest::Response) -> Option<String> {
    resp.headers()
        .get("mcp-session-id")
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_string)
}

/// Sends one JSON-RPC payload to `ctx.target_url`, recovering expired HTTP 404 sessions via
/// single-flight re-handshake without silently replaying side-effecting tool calls.
async fn stream_jsonrpc_http_post(
    ctx: &ProxyForwardContext,
    body: &str,
    method: Option<&str>,
) -> Result<(), String> {
    let mut retried_readonly = false;
    loop {
        let (current_sid, current_gen) = ctx.session.current_session();
        let send_sid = if method == Some("initialize") {
            None
        } else {
            current_sid.as_deref()
        };
        let resp = send_proxy_http_post(ctx, send_sid, body).await?;
        let status = resp.status();
        let next_sid = extract_session_id(&resp);

        if status == reqwest::StatusCode::NOT_FOUND
            && send_sid.is_some()
            && method != Some("initialize")
            && !retried_readonly
        {
            drop(resp);
            ctx.session
                .reinitialize_on_404(current_gen, |sid, frame| {
                    replay_proxy_handshake_frame(ctx, sid, frame)
                })
                .await
                .map_err(|err| format!("HTTP 404 session re-handshake failed: {err}"))?;
            if is_read_only_mcp_method(method) {
                retried_readonly = true;
                continue;
            }
            return Err(
                "HTTP 404: MCP session expired and was re-initialized; verify side effects before retrying"
                    .to_string(),
            );
        }

        ctx.session.adopt_session_id(next_sid, current_gen);
        return stream_proxy_response_body(ctx, resp).await;
    }
}

/// Streams a non-404 JSON or SSE HTTP response body onto `ctx.out_tx`.
async fn stream_proxy_response_body(
    ctx: &ProxyForwardContext,
    resp: reqwest::Response,
) -> Result<(), String> {
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|val| val.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !status.is_success() {
        let err_body = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES)
            .await
            .unwrap_or_default();
        return Err(format_scrubbed_http_error(status, &err_body));
    }

    if content_type.contains("text/event-stream") {
        let mut parser = BoundedSseEventParser::new(MAX_BRIDGE_LINE_BYTES);
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|err| err.to_string())?;
            let events = parser.push_chunk(&bytes).map_err(str::to_string)?;
            for ev in events {
                if ctx.out_tx.send(ev.data).await.is_err() {
                    return Ok(());
                }
            }
        }
        if let Some(ev) = parser.finish().map_err(str::to_string)? {
            let _ = ctx.out_tx.send(ev.data).await;
        }
        return Ok(());
    }

    let text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES).await?;
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        let _ = ctx.out_tx.send(trimmed.to_string()).await;
    }
    Ok(())
}
