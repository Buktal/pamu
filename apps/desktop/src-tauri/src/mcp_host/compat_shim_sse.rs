//! Legacy HTTP+SSE transport loop (`pamu mcp-compat-shim --sse <url>`) performing `GET` +
//! same-origin `event: endpoint` discovery, forwarding client JSON-RPC requests over `POST`,
//! and normalizing `tools/list` responses arriving via SSE `event: message` or inline POST bodies.

use std::{io, sync::Arc, time::Duration};

use futures_util::StreamExt;
use pamu_agent_runtime::extensions::is_same_origin;
use pamu_platform::http::{
    is_loopback_url, shared_loopback_http_client, shared_no_redirect_http_client,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
};

use crate::mcp_host::{
    bridge::JSONRPC_DISCONNECTED_CODE,
    compat_shim::{
        MAX_SHIM_SAME_ORIGIN_REDIRECTS, normalize_json_string_for_antigravity, post_shim_http_frame,
    },
    framing::{
        BRIDGE_UPSTREAM_HEADER_TIMEOUT, BoundedSseEventParser, MAX_BRIDGE_LINE_BYTES,
        MAX_INFLIGHT_PROXY_REQUESTS, PROXY_OUTBOUND_CHANNEL_CAPACITY, SameOriginRequestError,
        SseEvent, read_bounded_ndjson_line, send_same_origin_request, write_ndjson_line,
    },
};

/// Bounded wait for legacy SSE `event: endpoint` discovery after `GET <sse_url>`.
const SSE_ENDPOINT_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);

/// Event emitted by the legacy SSE GET stream reader task.
enum SseStreamEvent {
    Endpoint(reqwest::Url),
    Message(String),
    Closed(Option<String>),
}

/// Opens a legacy SSE `GET` stream following strictly same-origin redirects.
async fn open_sse_stream_same_origin(
    client: &reqwest::Client,
    initial_url: &reqwest::Url,
    headers: &[(String, String)],
) -> Result<(reqwest::Url, reqwest::Response), String> {
    let (effective_url, resp) = send_same_origin_request(
        client,
        reqwest::Method::GET,
        initial_url,
        MAX_SHIM_SAME_ORIGIN_REDIRECTS,
        BRIDGE_UPSTREAM_HEADER_TIMEOUT,
        |mut req| {
            req = req.header("Accept", "text/event-stream");
            for (name, value) in headers {
                req = req.header(name.as_str(), value.as_str());
            }
            req
        },
    )
    .await
    .map_err(|err| match err {
        SameOriginRequestError::RedirectBlocked(msg) | SameOriginRequestError::Transport(msg) => {
            msg
        }
    })?;
    if !resp.status().is_success() {
        return Err(format!("Legacy SSE GET failed with HTTP {}", resp.status()));
    }
    Ok((effective_url, resp))
}

/// Pumps a legacy SSE HTTP response byte stream into bounded `(endpoint | message)` events.
async fn pump_legacy_sse_events(
    initial_url: reqwest::Url,
    effective_url: reqwest::Url,
    resp: reqwest::Response,
    tx: mpsc::Sender<SseStreamEvent>,
) {
    let mut stream = resp.bytes_stream();
    let mut parser = BoundedSseEventParser::new(MAX_BRIDGE_LINE_BYTES);

    while let Some(chunk) = stream.next().await {
        let bytes = match chunk {
            Ok(bytes) => bytes,
            Err(err) => {
                let _ = tx.send(SseStreamEvent::Closed(Some(err.to_string()))).await;
                return;
            }
        };
        let events = match parser.push_chunk(&bytes) {
            Ok(events) => events,
            Err(err_msg) => {
                let _ = tx
                    .send(SseStreamEvent::Closed(Some(err_msg.to_string())))
                    .await;
                return;
            }
        };
        for ev in events {
            if !dispatch_legacy_sse_event(ev, &initial_url, &effective_url, &tx).await {
                return;
            }
        }
    }
    if let Ok(Some(ev)) = parser.finish() {
        let _ = dispatch_legacy_sse_event(ev, &initial_url, &effective_url, &tx).await;
    }
    let _ = tx.send(SseStreamEvent::Closed(None)).await;
}

/// Dispatches one parsed legacy SSE event into `(endpoint | message)` with same-origin checks.
async fn dispatch_legacy_sse_event(
    ev: SseEvent,
    initial_url: &reqwest::Url,
    effective_url: &reqwest::Url,
    tx: &mpsc::Sender<SseStreamEvent>,
) -> bool {
    if ev.event == "endpoint" {
        return match effective_url.join(ev.data.trim()) {
            Ok(resolved) if is_same_origin(initial_url.as_str(), resolved.as_str()) => {
                tx.send(SseStreamEvent::Endpoint(resolved)).await.is_ok()
            }
            Ok(_) => {
                let _ = tx
                    .send(SseStreamEvent::Closed(Some(
                        "Cross-origin SSE endpoint blocked".into(),
                    )))
                    .await;
                false
            }
            Err(err) => {
                let _ = tx
                    .send(SseStreamEvent::Closed(Some(format!(
                        "Invalid SSE endpoint URL: {err}"
                    ))))
                    .await;
                false
            }
        };
    }
    if ev.event.is_empty() || ev.event == "message" {
        return tx.send(SseStreamEvent::Message(ev.data)).await.is_ok();
    }
    true
}

/// Dispatches one client NDJSON line over POST to the discovered legacy SSE message endpoint,
/// sending inline response frames or JSON-RPC `-32000` errors over `out_tx`.
async fn forward_sse_inbound_line(
    trimmed: String,
    client: reqwest::Client,
    post_url: reqwest::Url,
    headers: Arc<[(String, String)]>,
    out_tx: mpsc::Sender<String>,
) {
    let Ok(parsed) = serde_json::from_str::<Value>(&trimmed) else {
        return;
    };
    let request_id = parsed
        .as_object()
        .and_then(|map| map.get("id"))
        .filter(|id| !id.is_null())
        .cloned();
    match post_shim_http_frame(&client, &post_url, &headers, None, &trimmed).await {
        Ok((_, frames)) => {
            for frame in frames {
                let out = normalize_json_string_for_antigravity(&frame);
                if out_tx.send(out).await.is_err() {
                    return;
                }
            }
        }
        Err(err) => {
            if let Some(id) = request_id {
                let frame = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": JSONRPC_DISCONNECTED_CODE,
                        "message": format!("Pamu MCP SSE compat shim error: {err}")
                    }
                });
                if let Ok(encoded) = serde_json::to_string(&frame) {
                    let _ = out_tx.send(encoded).await;
                }
            }
        }
    }
}

/// Acquires one POST concurrency permit while continuing to drain both outbound POST responses
/// and inbound legacy SSE events onto `writer` so server-to-client requests never deadlock.
async fn acquire_sse_permit_draining<W: AsyncWrite + Unpin>(
    permits: &Arc<Semaphore>,
    out_rx: &mut mpsc::Receiver<String>,
    sse_rx: &mut mpsc::Receiver<SseStreamEvent>,
    writer: &mut W,
) -> io::Result<Option<OwnedSemaphorePermit>> {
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
            sse_event = sse_rx.recv() => match sse_event {
                Some(SseStreamEvent::Message(frame)) => {
                    let out = normalize_json_string_for_antigravity(&frame);
                    write_ndjson_line(writer, &out).await?;
                }
                Some(SseStreamEvent::Endpoint(_)) => {}
                Some(SseStreamEvent::Closed(Some(err))) => return Err(io::Error::other(err)),
                Some(SseStreamEvent::Closed(None)) | None => return Ok(None),
            },
            permit = &mut acquire => {
                return permit
                    .map(Some)
                    .map_err(|_| io::Error::other("sse shim semaphore closed"));
            }
        }
    }
}

/// Awaits the initial legacy SSE `event: endpoint` URL within `SSE_ENDPOINT_DISCOVERY_TIMEOUT`.
async fn await_sse_endpoint_url(
    rx: &mut mpsc::Receiver<SseStreamEvent>,
) -> io::Result<reqwest::Url> {
    match tokio::time::timeout(SSE_ENDPOINT_DISCOVERY_TIMEOUT, rx.recv()).await {
        Ok(Some(SseStreamEvent::Endpoint(url))) => Ok(url),
        Ok(Some(SseStreamEvent::Closed(Some(err)))) => Err(io::Error::other(err)),
        Ok(_) => Err(io::Error::other("SSE stream ended before endpoint event")),
        Err(_) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Timed out waiting for legacy SSE endpoint event",
        )),
    }
}

/// Pumps NDJSON stdin/stdout over legacy MCP HTTP+SSE (`GET` + `event: endpoint` + bounded
/// concurrent `POST`), normalizing `tools/list` responses without deadlocking on server requests.
pub async fn run_sse_compat_shim<R, W>(
    reader: R,
    mut writer: W,
    sse_url: &str,
    headers: &[(String, String)],
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let initial_url = reqwest::Url::parse(sse_url.trim())
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err.to_string()))?;
    let client = if is_loopback_url(&initial_url) {
        shared_loopback_http_client()
    } else {
        shared_no_redirect_http_client()
    };
    let (effective_url, resp) = open_sse_stream_same_origin(&client, &initial_url, headers)
        .await
        .map_err(io::Error::other)?;
    let (tx, mut rx) = mpsc::channel::<SseStreamEvent>(32);
    let pump_task = tokio::spawn(pump_legacy_sse_events(
        initial_url.clone(),
        effective_url,
        resp,
        tx,
    ));

    let post_url = match await_sse_endpoint_url(&mut rx).await {
        Ok(url) => url,
        Err(err) => {
            pump_task.abort();
            return Err(err);
        }
    };

    let mut buf_reader = BufReader::new(reader);
    let mut scratch = Vec::new();
    let shared_headers: Arc<[(String, String)]> = Arc::from(headers.to_vec());
    let permits = Arc::new(Semaphore::new(MAX_INFLIGHT_PROXY_REQUESTS));
    let (out_tx, mut out_rx) = mpsc::channel::<String>(PROXY_OUTBOUND_CHANNEL_CAPACITY);

    let result = loop {
        tokio::select! {
            biased;
            maybe_out = out_rx.recv() => {
                if let Some(frame) = maybe_out
                    && let Err(err) = write_ndjson_line(&mut writer, &frame).await
                {
                    break Err(err);
                }
            }
            sse_event = rx.recv() => match sse_event {
                Some(SseStreamEvent::Message(frame)) => {
                    let out = normalize_json_string_for_antigravity(&frame);
                    if let Err(err) = write_ndjson_line(&mut writer, &out).await {
                        break Err(err);
                    }
                }
                Some(SseStreamEvent::Endpoint(_)) => {}
                Some(SseStreamEvent::Closed(Some(err))) => break Err(io::Error::other(err)),
                Some(SseStreamEvent::Closed(None)) | None => break Ok(()),
            },
            inbound = read_bounded_ndjson_line(&mut buf_reader, &mut scratch, MAX_BRIDGE_LINE_BYTES) => {
                let Some(raw_line) = (match inbound { Ok(v) => v, Err(err) => break Err(err) }) else {
                    break Ok(());
                };
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let permit = match acquire_sse_permit_draining(
                    &permits,
                    &mut out_rx,
                    &mut rx,
                    &mut writer,
                )
                .await
                {
                    Ok(Some(p)) => p,
                    Ok(None) => break Ok(()),
                    Err(err) => break Err(err),
                };
                let body = trimmed.to_string();
                let post_client = client.clone();
                let target_url = post_url.clone();
                let req_headers = Arc::clone(&shared_headers);
                let frame_tx = out_tx.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    forward_sse_inbound_line(body, post_client, target_url, req_headers, frame_tx)
                        .await;
                });
            }
        }
    };
    drop(out_tx);
    if result.is_ok() {
        while let Some(frame) = out_rx.recv().await {
            write_ndjson_line(&mut writer, &frame).await?;
        }
    }
    pump_task.abort();
    result
}
