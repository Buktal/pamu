//! Shared bounded NDJSON line framing, incremental UTF-8-safe SSE event parsing, and bounded
//! HTTP response helpers reused across `bridge`, `http_stdio_bridge`, `compat_shim`,
//! `compat_shim_sse`, `local_pipe`, and `oauth::gateway_http`.

use std::{
    future::Future,
    io,
    pin::Pin,
    sync::{Arc, RwLock},
    time::Duration,
};

use futures_util::StreamExt;
use pamu_agent_runtime::extensions::is_same_origin;
use pamu_platform::http::read_bounded_response;
use pamu_provider_api::redaction::redact_secrets;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Mutex as TokioMutex, OwnedSemaphorePermit, Semaphore, mpsc},
};

use crate::mcp_host::bridge::JSONRPC_DISCONNECTED_CODE;

/// Maximum NDJSON line or SSE event payload accepted by local MCP stdio bridges and shims (8 MiB).
pub const MAX_BRIDGE_LINE_BYTES: usize = 8 * 1024 * 1024;

/// Maximum concurrent in-flight HTTP forwards permitted inside stdio-to-HTTP bridges and shims.
pub const MAX_INFLIGHT_PROXY_REQUESTS: usize = 32;

/// Bounded outbound frame channel depth between concurrent HTTP forwarders and stdout writer.
pub(crate) const PROXY_OUTBOUND_CHANNEL_CAPACITY: usize = 64;

/// Maximum wait for upstream HTTP GET/SSE response headers on MCP proxy/shim forwards (30 s).
pub const BRIDGE_UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum wait for upstream JSON-RPC POST response headers on MCP proxy/shim forwards (180 s),
/// exceeding the 150 s bounded wait budget (`MCP_WAIT_MAX_MS`) for synchronous tool calls.
pub const BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT: Duration = Duration::from_secs(180);

/// Returns the bounded upstream header timeout appropriate for `method` (`180 s` for POST, `30 s` otherwise).
pub(crate) fn upstream_header_timeout_for_method(method: &reqwest::Method) -> Duration {
    if *method == reqwest::Method::POST {
        BRIDGE_UPSTREAM_POST_HEADER_TIMEOUT
    } else {
        BRIDGE_UPSTREAM_HEADER_TIMEOUT
    }
}

/// Maximum UTF-8 bytes echoed from an upstream HTTP error body into JSON-RPC error messages.
pub const MAX_HTTP_ERROR_SNIPPET_BYTES: usize = 512;

/// One completed Server-Sent Event parsed incrementally by [`BoundedSseEventParser`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SseEvent {
    pub event: String,
    pub data: String,
}

/// Reads one newline-delimited UTF-8 line up to `max_bytes`, preserving partial bytes in `scratch`
/// so cancellation inside `tokio::select!` never loses buffered input.
pub(crate) async fn read_bounded_ndjson_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    scratch: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<Option<String>> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if scratch.is_empty() {
                return Ok(None);
            }
            let raw = std::mem::take(scratch);
            let text = String::from_utf8(raw)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            return Ok(Some(text));
        }
        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let take = newline_pos + 1;
            if scratch.len().saturating_add(take) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "NDJSON frame exceeded maximum line length",
                ));
            }
            scratch.extend_from_slice(&available[..take]);
            reader.consume(take);
            let raw = std::mem::take(scratch);
            let text = String::from_utf8(raw)
                .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
            return Ok(Some(text));
        }
        let chunk_len = available.len();
        if scratch.len().saturating_add(chunk_len) > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "NDJSON frame exceeded maximum line length",
            ));
        }
        scratch.extend_from_slice(available);
        reader.consume(chunk_len);
    }
}

/// Writes one NDJSON line terminated by `\n` and flushes immediately.
pub(crate) async fn write_ndjson_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    line: &str,
) -> io::Result<()> {
    writer.write_all(line.as_bytes()).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await
}

/// Appends `chunk` to byte buffer `pending`, enforcing `max_line_bytes` on any unterminated line
/// and returning completed `\n`-delimited lines decoded cleanly as UTF-8.
pub(crate) fn push_bounded_sse_chunk(
    pending: &mut Vec<u8>,
    chunk: &[u8],
    max_line_bytes: usize,
) -> Result<Vec<String>, ()> {
    let mut lines = Vec::new();
    let mut cursor = 0;
    while cursor < chunk.len() {
        if let Some(rel_nl) = chunk[cursor..].iter().position(|&b| b == b'\n') {
            let take = rel_nl + 1;
            if pending.len().saturating_add(take) > max_line_bytes {
                return Err(());
            }
            pending.extend_from_slice(&chunk[cursor..cursor + take]);
            let line_bytes = std::mem::take(pending);
            lines.push(String::from_utf8_lossy(&line_bytes).into_owned());
            cursor += take;
        } else {
            let rest = &chunk[cursor..];
            if pending.len().saturating_add(rest.len()) > max_line_bytes {
                return Err(());
            }
            pending.extend_from_slice(rest);
            break;
        }
    }
    Ok(lines)
}

/// Incremental byte-bounded SSE parser capping both line length and cumulative `data:` event bytes.
pub(crate) struct BoundedSseEventParser {
    max_bytes: usize,
    pending_line: Vec<u8>,
    event_name: String,
    data_lines: Vec<String>,
    data_bytes: usize,
}

impl BoundedSseEventParser {
    /// Creates a new bounded SSE event parser enforcing `max_bytes` per line and per event.
    pub(crate) fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            pending_line: Vec::new(),
            event_name: String::new(),
            data_lines: Vec::new(),
            data_bytes: 0,
        }
    }

    /// Feeds one raw byte chunk and returns any complete SSE events terminated by a blank line.
    pub(crate) fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<SseEvent>, &'static str> {
        let lines = push_bounded_sse_chunk(&mut self.pending_line, chunk, self.max_bytes)
            .map_err(|()| "SSE line exceeded maximum length")?;
        let mut events = Vec::new();
        for raw_line in lines {
            if let Some(ev) = self.process_line(&raw_line)? {
                events.push(ev);
            }
        }
        Ok(events)
    }

    /// Flushes any trailing partial line and buffered event upon upstream EOF.
    pub(crate) fn finish(&mut self) -> Result<Option<SseEvent>, &'static str> {
        if !self.pending_line.is_empty() {
            let tail_bytes = std::mem::take(&mut self.pending_line);
            let tail = String::from_utf8_lossy(&tail_bytes).into_owned();
            if let Some(ev) = self.process_line(&tail)? {
                return Ok(Some(ev));
            }
        }
        Ok(self.flush_event())
    }

    /// Processes one complete SSE line, buffering `event:` / `data:` or flushing on blank line.
    fn process_line(&mut self, raw_line: &str) -> Result<Option<SseEvent>, &'static str> {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return Ok(self.flush_event());
        }
        if let Some(ev) = line.strip_prefix("event:") {
            self.event_name = ev.trim().to_string();
        } else if let Some(data) = line.strip_prefix("data:") {
            let payload = data.trim_start();
            let next_bytes = self.data_bytes.saturating_add(payload.len() + 1);
            if next_bytes > self.max_bytes {
                return Err("SSE event data exceeded maximum size");
            }
            self.data_bytes = next_bytes;
            self.data_lines.push(payload.to_string());
        }
        Ok(None)
    }

    /// Finalizes the currently buffered event if non-empty.
    fn flush_event(&mut self) -> Option<SseEvent> {
        if self.data_lines.is_empty() {
            self.event_name.clear();
            self.data_bytes = 0;
            return None;
        }
        let joined = self.data_lines.join("\n");
        let name = std::mem::take(&mut self.event_name);
        self.data_lines.clear();
        self.data_bytes = 0;
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            return None;
        }
        Some(SseEvent {
            event: name,
            data: trimmed.to_string(),
        })
    }
}

/// Streams a non-SSE HTTP response body into UTF-8 text capped strictly at `max_bytes`.
pub(crate) async fn read_bounded_http_text(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    let bytes = read_bounded_response(resp, max_bytes)
        .await
        .map_err(|err| format!("HTTP response read failed: {err}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Classification for failures returned by [`send_same_origin_request`].
pub(crate) enum SameOriginRequestError {
    RedirectBlocked(String),
    Transport(String),
}

/// Sends one HTTP request following at most `max_redirects` strictly same-origin hops
/// (restricting `POST` redirects to HTTP 307/308) with an explicit `header_timeout`.
pub(crate) async fn send_same_origin_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    initial_url: &reqwest::Url,
    max_redirects: usize,
    header_timeout: Duration,
    mut configure: impl FnMut(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
) -> Result<(reqwest::Url, reqwest::Response), SameOriginRequestError> {
    let mut current_url = initial_url.clone();
    for hop in 0..=max_redirects {
        let req = configure(client.request(method.clone(), current_url.clone()));
        let resp = tokio::time::timeout(header_timeout, req.send())
            .await
            .map_err(|_| {
                SameOriginRequestError::Transport(
                    "Timed out waiting for upstream MCP HTTP headers".to_string(),
                )
            })?
            .map_err(|err| SameOriginRequestError::Transport(err.to_string()))?;

        if !resp.status().is_redirection() {
            return Ok((current_url, resp));
        }
        if hop == max_redirects {
            return Err(SameOriginRequestError::RedirectBlocked(format!(
                "Upstream exceeded {max_redirects} same-origin redirects"
            )));
        }
        if method == reqwest::Method::POST
            && !matches!(
                resp.status(),
                reqwest::StatusCode::TEMPORARY_REDIRECT | reqwest::StatusCode::PERMANENT_REDIRECT
            )
        {
            return Err(SameOriginRequestError::RedirectBlocked(format!(
                "Blocked HTTP {} redirect on JSON-RPC POST",
                resp.status().as_u16()
            )));
        }
        let Some(location) = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            return Err(SameOriginRequestError::RedirectBlocked(
                "Redirect missing Location header".to_string(),
            ));
        };
        let next = current_url
            .join(location)
            .map_err(|err| SameOriginRequestError::RedirectBlocked(err.to_string()))?;
        if !is_same_origin(initial_url.as_str(), next.as_str()) {
            return Err(SameOriginRequestError::RedirectBlocked(
                "Blocked cross-origin redirect from upstream MCP server".to_string(),
            ));
        }
        current_url = next;
    }
    Err(SameOriginRequestError::RedirectBlocked(
        "Redirect limit exceeded".to_string(),
    ))
}

/// Formats a scrubbed, UTF-8-safely truncated upstream HTTP error string for JSON-RPC errors.
pub(crate) fn format_scrubbed_http_error(status: reqwest::StatusCode, raw_body: &str) -> String {
    let scrubbed = redact_secrets(raw_body.trim());
    let mut end = scrubbed.len().min(MAX_HTTP_ERROR_SNIPPET_BYTES);
    while end > 0 && !scrubbed.is_char_boundary(end) {
        end -= 1;
    }
    let snippet = &scrubbed[..end];
    if snippet.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {snippet}")
    }
}

/// Acquires one concurrency permit while continuing to drain outbound frames onto `writer`,
/// preventing circular wait when active tasks block on a full `out_tx` channel.
pub(crate) async fn acquire_permit_draining<W: AsyncWrite + Unpin>(
    permits: &Arc<Semaphore>,
    out_rx: &mut mpsc::Receiver<String>,
    writer: &mut W,
) -> io::Result<OwnedSemaphorePermit> {
    let acquire = Arc::clone(permits).acquire_owned();
    tokio::pin!(acquire);
    loop {
        tokio::select! {
            biased;
            maybe_out = out_rx.recv() => {
                if let Some(frame) = maybe_out {
                    write_ndjson_line(writer, &frame).await?;
                }
            }
            permit = &mut acquire => {
                return permit.map_err(|_| io::Error::other("proxy semaphore closed"));
            }
        }
    }
}

/// Returns whether an MCP JSON-RPC method is strictly read-only and safe to replay once after a
/// single-flight HTTP 404 session re-handshake (never true for `tools/call` or unknown methods).
pub(crate) fn is_read_only_mcp_method(method: Option<&str>) -> bool {
    matches!(
        method,
        Some(
            "ping" | "tools/list" | "resources/list" | "prompts/list" | "resources/templates/list"
        )
    )
}

/// Snapshot of active Streamable HTTP session ID, monotonic generation, and cached handshake frames.
#[derive(Default)]
struct HttpSessionSnapshot {
    session_id: Option<String>,
    generation: u64,
    cached_initialize: Option<String>,
    cached_initialized: Option<String>,
}

/// Single-flight Streamable HTTP session recovery state shared across concurrent bridge/shim tasks.
/// Caches `initialize` and `notifications/initialized` frames so HTTP 404 triggers exactly one
/// re-handshake per generation without dropping subsequent requests into an uninitialized session.
pub(crate) struct HttpSessionRecoveryState {
    snapshot: RwLock<HttpSessionSnapshot>,
    reinit_lock: TokioMutex<()>,
}

impl HttpSessionRecoveryState {
    /// Initializes an empty session recovery state at generation `0`.
    pub(crate) fn new() -> Self {
        Self {
            snapshot: RwLock::new(HttpSessionSnapshot::default()),
            reinit_lock: TokioMutex::new(()),
        }
    }

    /// Returns the currently active `(session_id, generation)` pair.
    pub(crate) fn current_session(&self) -> (Option<String>, u64) {
        let guard = self.snapshot.read().expect("lock poisoned");
        (guard.session_id.clone(), guard.generation)
    }

    /// Caches client `initialize` or `notifications/initialized` handshake frames for 404 replay.
    pub(crate) fn record_client_handshake(&self, method: &str, body: &str) {
        let mut guard = self.snapshot.write().expect("lock poisoned");
        match method {
            "initialize" => {
                guard.cached_initialize = Some(body.to_string());
                guard.cached_initialized = None;
                guard.session_id = None;
                guard.generation = guard.generation.wrapping_add(1);
            }
            "notifications/initialized" => {
                guard.cached_initialized = Some(body.to_string());
            }
            _ => {}
        }
    }

    /// Adopts a newly issued `Mcp-Session-Id` header if the session generation has not moved on.
    pub(crate) fn adopt_session_id(&self, next_sid: Option<String>, expected_gen: u64) {
        let Some(sid) = next_sid else {
            return;
        };
        let mut guard = self.snapshot.write().expect("lock poisoned");
        if guard.generation == expected_gen {
            guard.session_id = Some(sid);
        }
    }

    /// Re-handshakes the Streamable HTTP session under single-flight `reinit_lock` when a request
    /// observed HTTP 404 at `failed_gen`, replaying cached `initialize` + `notifications/initialized`.
    pub(crate) async fn reinitialize_on_404<F, Fut>(
        &self,
        failed_gen: u64,
        send_frame: F,
    ) -> Result<(), String>
    where
        F: Fn(Option<String>, String) -> Fut,
        Fut: Future<Output = Result<Option<String>, String>>,
    {
        let _guard = self.reinit_lock.lock().await;
        let (cached_init, cached_inited) = {
            let snap = self.snapshot.read().expect("lock poisoned");
            if snap.generation != failed_gen {
                return Ok(());
            }
            (
                snap.cached_initialize.clone(),
                snap.cached_initialized.clone(),
            )
        };
        let Some(init_body) = cached_init else {
            let mut snap = self.snapshot.write().expect("lock poisoned");
            snap.session_id = None;
            snap.generation = snap.generation.wrapping_add(1);
            return Err("HTTP 404 session expired without cached initialize frame".to_string());
        };
        let next_sid = match send_frame(None, init_body).await {
            Ok(sid) => sid,
            Err(err) => {
                let mut snap = self.snapshot.write().expect("lock poisoned");
                snap.session_id = None;
                snap.generation = snap.generation.wrapping_add(1);
                return Err(err);
            }
        };
        if let Some(inited_body) = cached_inited
            && let Err(err) = send_frame(next_sid.clone(), inited_body).await
        {
            let mut snap = self.snapshot.write().expect("lock poisoned");
            snap.session_id = None;
            snap.generation = snap.generation.wrapping_add(1);
            return Err(err);
        }
        let mut snap = self.snapshot.write().expect("lock poisoned");
        snap.session_id = next_sid;
        snap.generation = snap.generation.wrapping_add(1);
        Ok(())
    }
}

/// Pluggable Streamable HTTP POST transport and optional outbound frame transform driving
/// [`run_streamable_http_ndjson_pump`] for both the loopback bridge and Antigravity compat shim.
pub(crate) trait StreamableHttpPumpTransport: Send + Sync + 'static {
    /// Human-readable error prefix inserted into JSON-RPC `-32000` error frames.
    fn error_prefix(&self) -> &'static str;

    /// Dispatches one JSON-RPC HTTP POST with an explicit optional `Mcp-Session-Id` header.
    fn send_post(
        &self,
        session_id: Option<String>,
        body: String,
    ) -> Pin<Box<dyn Future<Output = Result<reqwest::Response, String>> + Send + '_>>;

    /// Optional outbound frame transform applied to every emitted JSON or SSE `data:` frame.
    fn transform_outbound_frame(&self, frame: String) -> String {
        frame
    }

    /// Optional diagnostic hook invoked when an inbound NDJSON line is not valid JSON.
    fn on_invalid_inbound_json(&self, _err: &serde_json::Error) {}
}

/// Shared state passed into each bounded concurrent Streamable HTTP pump forward task.
struct PumpForwardContext<T> {
    transport: Arc<T>,
    session: Arc<HttpSessionRecoveryState>,
    out_tx: mpsc::Sender<String>,
}

/// Pumps NDJSON JSON-RPC lines from `reader` over bounded concurrent Streamable HTTP POSTs with
/// inline handshake barriers, single-flight HTTP 404 session recovery, and incremental SSE/JSON
/// output streaming onto `writer`.
pub(crate) async fn run_streamable_http_ndjson_pump<R, W, T>(
    reader: R,
    mut writer: W,
    transport: Arc<T>,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
    T: StreamableHttpPumpTransport,
{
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
                let parsed = match serde_json::from_str::<Value>(trimmed) {
                    Ok(val) => val,
                    Err(err) => {
                        transport.on_invalid_inbound_json(&err);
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
                let ctx = PumpForwardContext {
                    transport: Arc::clone(&transport),
                    session: Arc::clone(&session),
                    out_tx: out_tx.clone(),
                };
                if is_handshake_barrier {
                    let _permit =
                        acquire_permit_draining(&permits, &mut out_rx, &mut writer).await?;
                    run_handshake_barrier(ctx, trimmed.to_string(), method, request_id, &mut out_rx, &mut writer).await?;
                } else {
                    let permit =
                        acquire_permit_draining(&permits, &mut out_rx, &mut writer).await?;
                    let body = trimmed.to_string();
                    tokio::spawn(async move {
                        let _permit = permit;
                        forward_pump_frame(ctx, body, method, request_id).await;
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

/// Runs one `initialize` or `notifications/initialized` frame inline while continuing to drain
/// outbound frames so session creation finishes strictly before subsequent requests dispatch.
async fn run_handshake_barrier<W, T>(
    ctx: PumpForwardContext<T>,
    body: String,
    method: Option<String>,
    request_id: Option<Value>,
    out_rx: &mut mpsc::Receiver<String>,
    writer: &mut W,
) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
    T: StreamableHttpPumpTransport,
{
    let barrier_fut = forward_pump_frame(ctx, body, method, request_id);
    tokio::pin!(barrier_fut);
    loop {
        tokio::select! {
            biased;
            maybe_out = out_rx.recv() => {
                if let Some(frame) = maybe_out {
                    write_ndjson_line(writer, &frame).await?;
                }
            }
            () = &mut barrier_fut => break,
        }
    }
    while let Ok(frame) = out_rx.try_recv() {
        write_ndjson_line(writer, &frame).await?;
    }
    Ok(())
}

/// Forwards one JSON-RPC frame and emits a JSON-RPC `-32000` error frame on failure when `request_id` is present.
async fn forward_pump_frame<T: StreamableHttpPumpTransport>(
    ctx: PumpForwardContext<T>,
    body: String,
    method: Option<String>,
    request_id: Option<Value>,
) {
    if let Err(err) = stream_pump_http_post(&ctx, &body, method.as_deref()).await
        && let Some(id) = request_id
    {
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": JSONRPC_DISCONNECTED_CODE,
                "message": format!("{}: {err}", ctx.transport.error_prefix())
            }
        });
        if let Ok(encoded) = serde_json::to_string(&frame) {
            let _ = ctx.out_tx.send(encoded).await;
        }
    }
}

/// Extracts a non-empty `Mcp-Session-Id` response header if present.
pub(crate) fn extract_mcp_session_id(resp: &reqwest::Response) -> Option<String> {
    resp.headers()
        .get("mcp-session-id")
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_string)
}

/// Replays one cached handshake frame during single-flight HTTP 404 session recovery.
async fn replay_pump_handshake_frame<T: StreamableHttpPumpTransport>(
    ctx: &PumpForwardContext<T>,
    session_id: Option<String>,
    body: String,
) -> Result<Option<String>, String> {
    let resp = ctx.transport.send_post(session_id, body).await?;
    let status = resp.status();
    let next_sid = extract_mcp_session_id(&resp);
    let body_text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES)
        .await
        .unwrap_or_default();
    if !status.is_success() {
        return Err(format_scrubbed_http_error(status, &body_text));
    }
    Ok(next_sid)
}

/// Sends one JSON-RPC POST with single-flight HTTP 404 recovery (replaying strictly read-only
/// methods, never side-effecting tool calls) and streams transformed response frames to `ctx.out_tx`.
async fn stream_pump_http_post<T: StreamableHttpPumpTransport>(
    ctx: &PumpForwardContext<T>,
    body: &str,
    method: Option<&str>,
) -> Result<(), String> {
    let mut retried_readonly = false;
    loop {
        let (current_sid, current_gen) = ctx.session.current_session();
        let send_sid = if method == Some("initialize") {
            None
        } else {
            current_sid
        };
        let had_session = send_sid.is_some();
        let resp = ctx.transport.send_post(send_sid, body.to_string()).await?;
        let status = resp.status();
        let next_sid = extract_mcp_session_id(&resp);

        if status == reqwest::StatusCode::NOT_FOUND
            && had_session
            && method != Some("initialize")
            && !retried_readonly
        {
            drop(resp);
            ctx.session
                .reinitialize_on_404(current_gen, |sid, frame| {
                    replay_pump_handshake_frame(ctx, sid, frame)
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
        return stream_pump_response_body(ctx, resp).await;
    }
}

/// Streams a non-404 JSON or SSE HTTP response body onto `ctx.out_tx` after optional frame transforms.
async fn stream_pump_response_body<T: StreamableHttpPumpTransport>(
    ctx: &PumpForwardContext<T>,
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
                let out = ctx.transport.transform_outbound_frame(ev.data);
                if ctx.out_tx.send(out).await.is_err() {
                    return Ok(());
                }
            }
        }
        if let Some(ev) = parser.finish().map_err(str::to_string)? {
            let out = ctx.transport.transform_outbound_frame(ev.data);
            let _ = ctx.out_tx.send(out).await;
        }
        return Ok(());
    }
    let text = read_bounded_http_text(resp, MAX_BRIDGE_LINE_BYTES).await?;
    let trimmed = text.trim();
    if !trimmed.is_empty() {
        let out = ctx.transport.transform_outbound_frame(trimmed.to_string());
        let _ = ctx.out_tx.send(out).await;
    }
    Ok(())
}
