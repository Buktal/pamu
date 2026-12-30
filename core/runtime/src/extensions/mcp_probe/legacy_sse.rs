//! Official `sse-stream`-backed dual-channel legacy HTTP+SSE transport (MCP 2024-11-05)
//! keeping the initial `GET` SSE stream open for server-to-client JSON-RPC messages while
//! posting client-to-server requests to the validated same-origin endpoint URL.

use std::{
    future::Future,
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use pamu_platform::http::{BoundedHttpError, read_bounded_response};
use reqwest::header::{HeaderMap, HeaderValue};
use rmcp::{
    RoleClient,
    service::{RxJsonRpcMessage, TxJsonRpcMessage},
    transport::Transport,
};
use sse_stream::{Sse, SseStream};
use tokio::{sync::mpsc, task::AbortHandle, time::timeout};

use crate::extensions::{McpFailureDiagnostic, McpFailureKind, McpFailureStage};

use super::probe::{ErrCtx, build_rmcp_custom_headers, is_same_origin};

/// Maximum SSE frames scanned prior to receiving `event: endpoint` during handshake.
const MAX_PRE_ENDPOINT_SSE_EVENTS: usize = 64;

/// Channel depth for inbound JSON-RPC responses streamed from the GET SSE connection.
const LEGACY_SSE_RX_CAPACITY: usize = 64;

/// Maximum response body size accepted for direct HTTP POST replies on legacy SSE endpoints (4 MiB).
const MAX_LEGACY_SSE_POST_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

/// Reads an HTTP response body into memory up to `max_bytes`, aborting immediately on overflow.
async fn read_bounded_response_bytes(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, LegacySseError> {
    read_bounded_response(resp, max_bytes)
        .await
        .map_err(|err| match err {
            BoundedHttpError::TooLarge { max_bytes, .. } => LegacySseError(format!(
                "HTTP POST response exceeded {max_bytes}-byte limit"
            )),
            BoundedHttpError::Stream(stream_err) => {
                LegacySseError(format!("Failed reading HTTP POST response: {stream_err}"))
            }
            other => LegacySseError(format!("Failed reading HTTP POST response: {other}")),
        })
}

/// Transport error emitted by the legacy HTTP+SSE transport layer.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct LegacySseError(String);

/// Active dual-channel MCP 2024-11-05 HTTP+SSE transport owning a background GET SSE reader.
pub(super) struct LegacySseTransport {
    client: reqwest::Client,
    post_url: String,
    custom_headers: HeaderMap,
    bearer_token: Option<String>,
    rx_tx: mpsc::WeakSender<RxJsonRpcMessage<RoleClient>>,
    rx: mpsc::Receiver<RxJsonRpcMessage<RoleClient>>,
    reader_abort: AbortHandle,
}

impl Drop for LegacySseTransport {
    /// Aborts the background GET SSE stream task cleanly if `Transport::close` was skipped.
    fn drop(&mut self) {
        self.reader_abort.abort();
    }
}

impl LegacySseTransport {
    /// Opens a persistent `GET` SSE stream, consumes `event: endpoint` within `budget`, validates
    /// strict same-origin matching, and spawns a background reader forwarding inbound JSON-RPC messages.
    pub(super) async fn connect(
        client: reqwest::Client,
        remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
        budget: Duration,
        ctx: ErrCtx<'_>,
    ) -> Result<Self, McpFailureDiagnostic> {
        let sse_url = remote.url.as_str();
        let started = Instant::now();
        let (resp, custom_headers, cleaned_bearer) =
            open_legacy_sse_response(&client, remote, budget, ctx).await?;

        let mut stream = SseStream::from_bytes_stream(resp.bytes_stream());
        let endpoint_raw =
            read_endpoint_event(&mut stream, budget.saturating_sub(started.elapsed()), ctx).await?;
        let base_parsed = reqwest::Url::parse(sse_url).map_err(|err| {
            ctx.simple(
                McpFailureKind::InvalidConfig,
                McpFailureStage::ConfigValidation,
                format!("Invalid legacy SSE MCP URL: {err}"),
            )
        })?;
        let post_url = base_parsed
            .join(endpoint_raw.trim())
            .map_err(|err| {
                ctx.simple(
                    McpFailureKind::ProtocolHandshakeFailed,
                    McpFailureStage::TransportConnect,
                    format!("Invalid legacy SSE 'endpoint' URL '{endpoint_raw}': {err}"),
                )
            })?
            .to_string();
        if !is_same_origin(sse_url, &post_url) {
            return Err(ctx.simple(
                McpFailureKind::InvalidConfig,
                McpFailureStage::TransportConnect,
                "Rejected cross-origin SSE endpoint redirect to prevent credential leakage",
            ));
        }

        let (rx_tx, rx) = mpsc::channel(LEGACY_SSE_RX_CAPACITY);
        let weak_rx_tx = rx_tx.downgrade();
        // Keep the sole strong sender inside the GET SSE reader so unexpected stream EOF wakes `receive()`.
        let reader_handle = tokio::spawn(async move {
            while let Some(item) = stream.next().await {
                let Ok(sse) = item else {
                    break;
                };
                if let Some(msg) = decode_sse_jsonrpc_message(&sse)
                    && rx_tx.send(msg).await.is_err()
                {
                    break;
                }
            }
        });

        Ok(Self {
            client,
            post_url,
            custom_headers,
            bearer_token: cleaned_bearer,
            rx_tx: weak_rx_tx,
            rx,
            reader_abort: reader_handle.abort_handle(),
        })
    }
}

/// Opens and validates the initial `GET` SSE response before streaming handshake events.
async fn open_legacy_sse_response(
    client: &reqwest::Client,
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
    budget: Duration,
    ctx: ErrCtx<'_>,
) -> Result<(reqwest::Response, HeaderMap, Option<String>), McpFailureDiagnostic> {
    let sse_url = remote.url.as_str();
    let rmcp_headers = build_rmcp_custom_headers(remote.effective_custom_headers(), ctx)?;
    let mut custom_headers = HeaderMap::with_capacity(rmcp_headers.len());
    for (name, val) in rmcp_headers {
        if let Ok(req_name) = reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes())
            && let Ok(req_val) = HeaderValue::from_bytes(val.as_bytes())
        {
            custom_headers.insert(req_name, req_val);
        }
    }
    let cleaned_bearer = remote.effective_bearer_token().map(str::to_string);

    let mut req = client
        .get(sse_url)
        .headers(custom_headers.clone())
        .header("Accept", "text/event-stream");
    if let Some(tok) = cleaned_bearer.as_deref() {
        req = req.bearer_auth(tok);
    }

    let resp = match timeout(budget, req.send()).await {
        Err(_) => {
            return Err(ctx.simple(
                McpFailureKind::Timeout,
                McpFailureStage::TransportConnect,
                "Legacy SSE MCP handshake timed out opening GET event stream",
            ));
        }
        Ok(Err(err)) => {
            if err.is_redirect() || err.to_string().to_ascii_lowercase().contains("redirect") {
                return Err(ctx.simple(
                    McpFailureKind::InvalidConfig,
                    McpFailureStage::TransportConnect,
                    format!(
                        "Rejected redirect from legacy SSE MCP endpoint to prevent credential leakage: {err}"
                    ),
                ));
            }
            return Err(ctx.simple(
                McpFailureKind::NetworkUnreachable,
                McpFailureStage::TransportConnect,
                format!("Failed to connect to legacy SSE MCP endpoint: {err}"),
            ));
        }
        Ok(Ok(resp)) => resp,
    };

    let status = resp.status().as_u16();
    if resp.status().is_redirection() {
        return Err(ctx.simple(
            McpFailureKind::InvalidConfig,
            McpFailureStage::TransportConnect,
            format!(
                "Rejected HTTP {status} redirect from legacy SSE MCP endpoint to prevent credential leakage"
            ),
        ));
    }
    if status == 401 || status == 403 {
        return Err(ctx.simple(
            McpFailureKind::HttpUnauthorized,
            McpFailureStage::TransportConnect,
            format!("Remote SSE MCP endpoint rejected authentication (HTTP {status})"),
        ));
    }
    if !resp.status().is_success() {
        return Err(ctx.simple(
            McpFailureKind::ProtocolHandshakeFailed,
            McpFailureStage::TransportConnect,
            format!("Remote SSE MCP endpoint returned unexpected HTTP {status}"),
        ));
    }
    Ok((resp, custom_headers, cleaned_bearer))
}

/// Reads SSE events from the active `GET` stream until `event: endpoint` arrives or fails closed.
async fn read_endpoint_event<S>(
    stream: &mut S,
    remaining: Duration,
    ctx: ErrCtx<'_>,
) -> Result<String, McpFailureDiagnostic>
where
    S: futures_util::Stream<Item = Result<Sse, sse_stream::Error>> + Unpin,
{
    let deadline = tokio::time::Instant::now() + remaining;
    for _ in 0..MAX_PRE_ENDPOINT_SSE_EVENTS {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            return Err(ctx.simple(
                McpFailureKind::Timeout,
                McpFailureStage::TransportConnect,
                "Timed out waiting for legacy SSE 'endpoint' event",
            ));
        }
        match timeout(rem, stream.next()).await {
            Err(_) => {
                return Err(ctx.simple(
                    McpFailureKind::Timeout,
                    McpFailureStage::TransportConnect,
                    "Timed out waiting for legacy SSE 'endpoint' event",
                ));
            }
            Ok(None) => {
                return Err(ctx.simple(
                    McpFailureKind::ProtocolHandshakeFailed,
                    McpFailureStage::TransportConnect,
                    "Legacy SSE stream closed before emitting 'endpoint' event",
                ));
            }
            Ok(Some(Err(err))) => {
                return Err(ctx.simple(
                    McpFailureKind::ProtocolHandshakeFailed,
                    McpFailureStage::TransportConnect,
                    format!("Malformed legacy SSE handshake stream: {err}"),
                ));
            }
            Ok(Some(Ok(sse))) => {
                if sse.event.as_deref() == Some("endpoint")
                    && let Some(data) = sse.data.as_deref().map(str::trim).filter(|d| !d.is_empty())
                {
                    return Ok(data.to_string());
                }
            }
        }
    }
    Err(ctx.simple(
        McpFailureKind::ProtocolHandshakeFailed,
        McpFailureStage::TransportConnect,
        "Legacy SSE server exceeded event limit before emitting 'endpoint'",
    ))
}

/// Decodes an incoming `message` (or untyped default) SSE event body as a JSON-RPC message.
fn decode_sse_jsonrpc_message(sse: &Sse) -> Option<RxJsonRpcMessage<RoleClient>> {
    if !matches!(sse.event.as_deref(), None | Some("message")) {
        return None;
    }
    let data = sse.data.as_deref()?.trim();
    if data.is_empty() {
        return None;
    }
    serde_json::from_str::<RxJsonRpcMessage<RoleClient>>(data).ok()
}

impl Transport<RoleClient> for LegacySseTransport {
    type Error = LegacySseError;

    /// Posts a client JSON-RPC frame to the discovered `post_url`, keeping responses routed via SSE
    /// while also handling optional direct HTTP `200` JSON responses from hybrid endpoints.
    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleClient>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let client = self.client.clone();
        let post_url = self.post_url.clone();
        let headers = self.custom_headers.clone();
        let bearer_token = self.bearer_token.clone();
        let rx_tx = self.rx_tx.clone();
        async move {
            let body = serde_json::to_vec(&item)
                .map_err(|err| LegacySseError(format!("Failed to serialize MCP request: {err}")))?;
            let mut req = client
                .post(&post_url)
                .headers(headers)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json, text/event-stream");
            if let Some(tok) = bearer_token.as_deref() {
                req = req.bearer_auth(tok);
            }
            let resp = req
                .body(body)
                .send()
                .await
                .map_err(|err| LegacySseError(format!("Legacy SSE POST error: {err}")))?;

            let status = resp.status().as_u16();
            if resp.status().is_redirection() {
                return Err(LegacySseError(format!(
                    "Rejected HTTP {status} redirect posting to legacy SSE endpoint to prevent credential leakage"
                )));
            }
            if status == 401 || status == 403 {
                return Err(LegacySseError(format!(
                    "HTTP {status} unauthorized posting to legacy SSE endpoint"
                )));
            }
            if !resp.status().is_success() {
                return Err(LegacySseError(format!(
                    "Legacy SSE endpoint POST failed with HTTP {status}"
                )));
            }

            let is_sse_reply = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| ct.contains("text/event-stream"));
            if is_sse_reply {
                let mut stream = SseStream::from_bytes_stream(resp.bytes_stream());
                while let Some(Ok(sse)) = stream.next().await {
                    if let Some(msg) = decode_sse_jsonrpc_message(&sse)
                        && let Some(tx) = rx_tx.upgrade()
                    {
                        let _ = tx.send(msg).await;
                    }
                }
                return Ok(());
            }

            let payload =
                read_bounded_response_bytes(resp, MAX_LEGACY_SSE_POST_RESPONSE_BYTES).await?;
            if !payload.is_empty()
                && let Ok(msg) = serde_json::from_slice::<RxJsonRpcMessage<RoleClient>>(&payload)
                && let Some(tx) = rx_tx.upgrade()
            {
                let _ = tx.send(msg).await;
            }
            Ok(())
        }
    }

    /// Awaits the next decoded JSON-RPC message emitted on the open SSE stream.
    fn receive(&mut self) -> impl Future<Output = Option<RxJsonRpcMessage<RoleClient>>> + Send {
        self.rx.recv()
    }

    /// Closes the background GET SSE stream reader task cleanly.
    fn close(&mut self) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.reader_abort.abort();
        self.rx.close();
        std::future::ready(Ok(()))
    }
}
