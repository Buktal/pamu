//! Legacy HTTP+SSE transport loop (`pamu mcp-compat-shim --sse <url>`) performing `GET` +
//! same-origin `event: endpoint` discovery, forwarding client JSON-RPC requests over `POST`,
//! and normalizing `tools/list` responses arriving via SSE `event: message` or inline POST bodies.

use std::{collections::HashSet, io, time::Duration};

use futures_util::StreamExt;
use pamu_agent_runtime::extensions::is_same_origin;
use pamu_platform::http::{
    is_loopback_url, shared_loopback_http_client, shared_no_redirect_http_client,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader},
    sync::mpsc,
};

use crate::mcp_host::{
    bridge::JSONRPC_DISCONNECTED_CODE,
    compat_shim::{
        MAX_SHIM_SAME_ORIGIN_REDIRECTS, MAX_TRACKED_TOOLS_LIST_IDS, extract_tools_list_request_id,
        normalize_ndjson_response_line, post_shim_http_frame,
    },
    framing::{
        BRIDGE_UPSTREAM_HEADER_TIMEOUT, BoundedSseEventParser, MAX_BRIDGE_LINE_BYTES, SseEvent,
        read_bounded_ndjson_line, write_ndjson_line,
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
    let mut current_url = initial_url.clone();
    for hop in 0..=MAX_SHIM_SAME_ORIGIN_REDIRECTS {
        let mut req = client
            .get(current_url.clone())
            .header("Accept", "text/event-stream");
        for (name, value) in headers {
            req = req.header(name.as_str(), value.as_str());
        }
        let resp = tokio::time::timeout(BRIDGE_UPSTREAM_HEADER_TIMEOUT, req.send())
            .await
            .map_err(|_| "Timed out waiting for legacy SSE GET headers".to_string())?
            .map_err(|err| err.to_string())?;
        if resp.status().is_redirection() {
            if hop == MAX_SHIM_SAME_ORIGIN_REDIRECTS {
                return Err("Too many same-origin redirects".into());
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Redirect missing Location header".to_string())?;
            let next = current_url.join(loc).map_err(|err| err.to_string())?;
            if !is_same_origin(initial_url.as_str(), next.as_str()) {
                return Err("Cross-origin redirect blocked".into());
            }
            current_url = next;
            continue;
        }
        if !resp.status().is_success() {
            return Err(format!("Legacy SSE GET failed with HTTP {}", resp.status()));
        }
        return Ok((current_url, resp));
    }
    Err("Redirect limit exceeded".into())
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

/// Dispatches one client NDJSON line over POST to the discovered legacy SSE message endpoint.
async fn handle_sse_inbound_line<W: AsyncWrite + Unpin>(
    trimmed: &str,
    client: &reqwest::Client,
    post_url: &reqwest::Url,
    headers: &[(String, String)],
    pending_tools_list_ids: &mut HashSet<String>,
    writer: &mut W,
) -> io::Result<()> {
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return Ok(());
    };
    if let Some(id_key) = extract_tools_list_request_id(&parsed) {
        if pending_tools_list_ids.len() >= MAX_TRACKED_TOOLS_LIST_IDS {
            pending_tools_list_ids.clear();
        }
        pending_tools_list_ids.insert(id_key);
    }
    let request_id = parsed
        .as_object()
        .and_then(|map| map.get("id"))
        .filter(|id| !id.is_null())
        .cloned();
    match post_shim_http_frame(client, post_url, headers, None, trimmed).await {
        Ok((_, frames)) => {
            for frame in frames {
                let out = normalize_ndjson_response_line(&frame, pending_tools_list_ids);
                write_ndjson_line(writer, &out).await?;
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
                    write_ndjson_line(writer, &encoded).await?;
                }
            }
        }
    }
    Ok(())
}

/// Pumps NDJSON stdin/stdout over legacy MCP HTTP+SSE (`GET` + `event: endpoint` + `POST`),
/// normalizing `tools/list` responses arriving via SSE or inline POST bodies.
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

    let post_url = match tokio::time::timeout(SSE_ENDPOINT_DISCOVERY_TIMEOUT, rx.recv()).await {
        Ok(Some(SseStreamEvent::Endpoint(url))) => url,
        Ok(Some(SseStreamEvent::Closed(Some(err)))) => {
            pump_task.abort();
            return Err(io::Error::other(err));
        }
        Ok(_) => {
            pump_task.abort();
            return Err(io::Error::other("SSE stream ended before endpoint event"));
        }
        Err(_) => {
            pump_task.abort();
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Timed out waiting for legacy SSE endpoint event",
            ));
        }
    };

    let mut buf_reader = BufReader::new(reader);
    let mut scratch = Vec::new();
    let mut pending_tools_list_ids: HashSet<String> = HashSet::new();

    let result = loop {
        tokio::select! {
            inbound = read_bounded_ndjson_line(&mut buf_reader, &mut scratch, MAX_BRIDGE_LINE_BYTES) => {
                let Some(raw_line) = (match inbound { Ok(v) => v, Err(err) => break Err(err) }) else {
                    break Ok(());
                };
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Err(err) = handle_sse_inbound_line(
                    trimmed,
                    &client,
                    &post_url,
                    headers,
                    &mut pending_tools_list_ids,
                    &mut writer,
                )
                .await
                {
                    break Err(err);
                }
            }
            sse_event = rx.recv() => match sse_event {
                Some(SseStreamEvent::Message(frame)) => {
                    let out = normalize_ndjson_response_line(&frame, &mut pending_tools_list_ids);
                    if let Err(err) = write_ndjson_line(&mut writer, &out).await {
                        break Err(err);
                    }
                }
                Some(SseStreamEvent::Endpoint(_)) => {}
                Some(SseStreamEvent::Closed(Some(err))) => break Err(io::Error::other(err)),
                Some(SseStreamEvent::Closed(None)) | None => break Ok(()),
            }
        }
    };
    pump_task.abort();
    result
}
