//! Loopback `127.0.0.1` ephemeral Streamable HTTP MCP router endpoint and thin stdio bridge.
//!
//! Protects every request with per-session random ephemeral Bearer tokens (constant-time comparison),
//! serves JSON-RPC 2.0 `POST /mcp` (`initialize`, `ping`, `tools/list`, `tools/call`) plus `GET /mcp`
//! SSE `notifications/tools/list_changed`, and NEVER exposes upstream credentials to providers.

use std::{
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    sync::{Arc, OnceLock},
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{broadcast, watch},
};
use uuid::Uuid;

/// Maximum incoming HTTP request size accepted by the loopback router (2 MiB).
const MAX_HTTP_REQUEST_BYTES: usize = 2 * 1024 * 1024;

/// Embedded ultra-thin Node.js stdio-to-HTTP MCP forwarding bridge for stdio-only ACP agents.
/// Reads newline-delimited JSON-RPC from stdin and forwards to `PAMU_MCP_ROUTER_URL` using ONLY
/// the ephemeral session Bearer token in `PAMU_MCP_ROUTER_TOKEN`.
const STDIO_BRIDGE_JS: &str = r#"import { createInterface } from "node:readline";
const url = process.env.PAMU_MCP_ROUTER_URL || "";
const token = process.env.PAMU_MCP_ROUTER_TOKEN || "";
if (!url || !token) process.exit(1);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { continue; }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: trimmed,
    });
    if (res.status === 202 || parsed.id === undefined) continue;
    const text = await res.text();
    if (text.trim()) process.stdout.write(`${text.trim()}\n`);
  } catch (err) {
    if (parsed.id !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: String(err) } })}\n`);
    }
  }
}
"#;

/// Async dispatcher implemented by `ExternalMcpRouter` to handle authenticated downstream RPC calls.
pub trait DownstreamRpcHandler: Send + Sync + 'static {
    /// Validates whether `bearer_token` identifies an active non-revoked session.
    fn is_valid_token(&self, bearer_token: &str) -> bool;

    /// Handles one authenticated JSON-RPC 2.0 request frame and returns an optional response payload.
    fn handle_rpc(
        &self,
        bearer_token: String,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + '_>>;
}

/// Running loopback HTTP server exposing `http://127.0.0.1:<port>/mcp`.
pub struct LoopbackMcpServer {
    addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
}

impl LoopbackMcpServer {
    /// Binds `127.0.0.1:0` and spawns the async HTTP accept loop.
    pub async fn start(
        handler: Arc<dyn DownstreamRpcHandler>,
        list_changed: broadcast::Sender<String>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|err| format!("Failed to bind loopback MCP router: {err}"))?;
        let addr = listener
            .local_addr()
            .map_err(|err| format!("Failed to inspect loopback MCP address: {err}"))?;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let handler = Arc::clone(&handler);
                        let events_rx = list_changed.subscribe();
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(handle_connection(stream, handler, events_rx, conn_shutdown));
                    }
                }
            }
        });

        Ok(Self { addr, shutdown_tx })
    }

    /// Returns the loopback Streamable HTTP endpoint URL (`http://127.0.0.1:<port>/mcp`).
    pub fn mcp_url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.addr.port())
    }

    /// Signals the accept loop and any open SSE streams to terminate cleanly.
    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

/// Materializes the thin Node.js stdio-to-HTTP forwarding bridge once per process into temp dir.
pub fn materialize_stdio_bridge_script() -> Result<PathBuf, String> {
    static SCRIPT: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    SCRIPT
        .get_or_init(|| {
            let path = std::env::temp_dir().join("pamu-mcp-stdio-bridge-v1.mjs");
            if std::fs::read_to_string(&path).is_ok_and(|existing| existing == STDIO_BRIDGE_JS) {
                return Ok(path);
            }
            let staging = std::env::temp_dir().join(format!(
                "pamu-mcp-stdio-bridge-{}.tmp",
                Uuid::new_v4().simple()
            ));
            std::fs::write(&staging, STDIO_BRIDGE_JS)
                .map_err(|err| format!("Failed to write MCP stdio bridge script: {err}"))?;
            if let Err(err) = std::fs::rename(&staging, &path) {
                let _ = std::fs::remove_file(&staging);
                if !std::fs::read_to_string(&path).is_ok_and(|existing| existing == STDIO_BRIDGE_JS)
                {
                    return Err(format!("Failed to install MCP stdio bridge script: {err}"));
                }
            }
            Ok(path)
        })
        .clone()
}

/// Handles one incoming loopback TCP HTTP/1.1 connection (`POST /mcp` or `GET /mcp` SSE).
async fn handle_connection(
    mut stream: TcpStream,
    handler: Arc<dyn DownstreamRpcHandler>,
    mut list_changed_rx: broadcast::Receiver<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let Some((method, path, auth_token, body)) = read_http_request(&mut stream).await else {
        return;
    };

    if path != "/mcp" {
        let _ = write_http_response(
            &mut stream,
            404,
            "application/json",
            r#"{"error":"not_found"}"#,
        )
        .await;
        return;
    }

    let Some(token) = auth_token.filter(|tok| handler.is_valid_token(tok)) else {
        let _ = write_http_response(
            &mut stream,
            401,
            "application/json",
            r#"{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized or revoked session token"}}"#,
        )
        .await;
        return;
    };

    if method == "GET" {
        let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
        if stream.write_all(header.as_bytes()).await.is_err() {
            return;
        }
        let _ = stream.flush().await;
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                msg = list_changed_rx.recv() => match msg {
                    Ok(target_token) if target_token == "*" || target_token == token => {
                        let event = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n";
                        if stream.write_all(event.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stream.flush().await;
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
        return;
    }

    if method != "POST" {
        let _ = write_http_response(
            &mut stream,
            405,
            "application/json",
            r#"{"error":"method_not_allowed"}"#,
        )
        .await;
        return;
    }

    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        let err = json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32700, "message": "Invalid JSON payload" }
        });
        let _ = write_http_response(&mut stream, 400, "application/json", &err.to_string()).await;
        return;
    };

    match handler.handle_rpc(token, payload).await {
        Some(response_json) => {
            let _ = write_http_response(
                &mut stream,
                200,
                "application/json",
                &response_json.to_string(),
            )
            .await;
        }
        None => {
            let _ = write_http_response(&mut stream, 202, "application/json", "").await;
        }
    }
}

/// Reads a single bounded HTTP/1.1 request and extracts `(method, path, bearer_token, body)`.
async fn read_http_request(
    stream: &mut TcpStream,
) -> Option<(String, String, Option<String>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = header_text.lines();
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let raw_target = parts.next()?;
    let path = raw_target
        .split('?')
        .next()
        .unwrap_or(raw_target)
        .to_string();

    let mut content_length: usize = 0;
    let mut bearer_token: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok()?;
                if content_length > MAX_HTTP_REQUEST_BYTES {
                    return None;
                }
            } else if k.eq_ignore_ascii_case("authorization") {
                let val = v.trim();
                if let Some(tok) = val
                    .strip_prefix("Bearer ")
                    .or_else(|| val.strip_prefix("bearer "))
                {
                    let trimmed = tok.trim();
                    if !trimmed.is_empty() {
                        bearer_token = Some(trimmed.to_string());
                    }
                }
            }
        }
    }

    let body_start = header_end + 4;
    while buf.len().saturating_sub(body_start) < content_length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > body_start + MAX_HTTP_REQUEST_BYTES {
            return None;
        }
    }
    let body_end = (body_start + content_length).min(buf.len());
    let body = buf[body_start..body_end].to_vec();
    Some((method, path, bearer_token, body))
}

/// Writes one HTTP/1.1 response with `Content-Length` and `Connection: close`.
async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await
}

/// Constant-time byte comparison for ephemeral Bearer tokens.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.as_bytes().iter().zip(b.as_bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Locates `needle` inside `haystack`.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
