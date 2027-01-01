//! Bounded HTTP request body reading (`4 MiB` cap + read timeout) and cancelable streaming
//! response body wrapper (`TrackedCancelableBody`) for immediate SSE and stateless teardown.

use std::{
    any::Any,
    convert::Infallible,
    future::Future,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use bytes::{Buf, Bytes};
use http::{HeaderMap, Request, Response, StatusCode, header};
use http_body::{Body, Frame, SizeHint};
use http_body_util::{BodyExt, combinators::BoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    server::graceful::GracefulShutdown,
};
use serde::Deserialize;
use tokio::{net::TcpListener, sync::Semaphore};
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};

use crate::mcp_host::auth_policy::{GuardResponse, text_response};

/// Response body wrapper that immediately terminates and drops the inner SSE/HTTP stream on
/// cancellation while holding RAII activity and concurrency permits until completion.
struct TrackedCancelableBody {
    inner: Option<BoxBody<Bytes, Infallible>>,
    cancel_fut: Pin<Box<WaitForCancellationFutureOwned>>,
    guards: Vec<Box<dyn Any + Send + Sync>>,
}

impl TrackedCancelableBody {
    /// Wraps `inner` so cancelling `cancel` immediately ends the stream and drops all `guards`.
    fn new(
        inner: BoxBody<Bytes, Infallible>,
        cancel: CancellationToken,
        guards: Vec<Box<dyn Any + Send + Sync>>,
    ) -> Self {
        Self {
            inner: Some(inner),
            cancel_fut: Box::pin(cancel.cancelled_owned()),
            guards,
        }
    }
}

impl Body for TrackedCancelableBody {
    type Data = Bytes;
    type Error = Infallible;

    /// Polls cancellation first so revoked SSE/stateless streams sever instantaneously.
    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        if self.cancel_fut.as_mut().poll(cx).is_ready() {
            self.inner = None;
            self.guards.clear();
            return Poll::Ready(None);
        }
        let Some(inner) = self.inner.as_mut() else {
            return Poll::Ready(None);
        };
        match Pin::new(inner).poll_frame(cx) {
            Poll::Ready(None) => {
                self.inner = None;
                self.guards.clear();
                Poll::Ready(None)
            }
            other => other,
        }
    }

    /// Reports end-of-stream once cancelled or inner body exhausted.
    fn is_end_stream(&self) -> bool {
        self.inner.as_ref().is_none_or(Body::is_end_stream)
    }

    /// Delegates size hint to the inner body when still open.
    fn size_hint(&self) -> SizeHint {
        self.inner
            .as_ref()
            .map_or_else(SizeHint::default, Body::size_hint)
    }
}

/// Minimal JSON-RPC header peek used to distinguish `initialize` from stateless `2026-07-28` POSTs.
#[derive(Deserialize)]
struct JsonRpcMethodPeek {
    method: Option<String>,
}

/// Reads an inbound POST body up to `max_bytes` within `timeout`, returning `413` or `408` on limit breach.
pub(crate) async fn read_bounded_body<B>(
    body: B,
    headers: &HeaderMap,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Bytes, GuardResponse>
where
    B: Body + Send + 'static,
    B::Error: std::fmt::Display,
{
    if let Some(len) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        && len > max_bytes as u64
    {
        return Err(text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Payload Too Large",
        ));
    }
    let read_future = async {
        let mut collected = Vec::new();
        let mut pinned = std::pin::pin!(body);
        while let Some(frame_res) = pinned.frame().await {
            let frame = frame_res.map_err(|_| {
                text_response(StatusCode::BAD_REQUEST, "Failed to read request body")
            })?;
            if let Ok(mut data) = frame.into_data() {
                if collected.len().saturating_add(data.remaining()) > max_bytes {
                    return Err(text_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Payload Too Large",
                    ));
                }
                while data.has_remaining() {
                    let chunk = data.chunk();
                    collected.extend_from_slice(chunk);
                    let len = chunk.len();
                    data.advance(len);
                }
            }
        }
        Ok(Bytes::from(collected))
    };
    tokio::time::timeout(timeout, read_future)
        .await
        .map_err(|_| text_response(StatusCode::REQUEST_TIMEOUT, "Request Body Timeout"))?
}

/// Reports whether a JSON-RPC payload carries `"method": "initialize"`.
pub(crate) fn is_initialize_body(bytes: &[u8]) -> bool {
    serde_json::from_slice::<JsonRpcMethodPeek>(bytes)
        .ok()
        .and_then(|peek| peek.method)
        .is_some_and(|method| method == "initialize")
}

/// Wraps a `GuardResponse` body in `TrackedCancelableBody` preserving all response headers and status.
pub(crate) fn wrap_response_body(
    response: GuardResponse,
    cancel: CancellationToken,
    guards: Vec<Box<dyn Any + Send + Sync>>,
) -> GuardResponse {
    let (parts, body) = response.into_parts();
    let wrapped = TrackedCancelableBody::new(body, cancel, guards).boxed();
    Response::from_parts(parts, wrapped)
}

/// Shared connection and timeout limits for bounded HTTP/1.1 local MCP listeners.
#[derive(Clone, Copy)]
pub(crate) struct BoundedHttpListenerConfig {
    pub max_connections: usize,
    pub header_read_timeout: Duration,
    pub max_buf_bytes: usize,
    pub graceful_drain_timeout: Duration,
}

/// Accepts TCP connections on `listener` under a hard concurrency semaphore, serves HTTP/1.1 via
/// `hyper`, invokes `on_shutdown` on cancellation, and drains open connections within timeout.
pub(crate) async fn serve_bounded_http_listener<H, Fut, S>(
    listener: TcpListener,
    config: BoundedHttpListenerConfig,
    shutdown: CancellationToken,
    on_shutdown: S,
    handler: H,
) where
    H: Fn(Request<Incoming>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = GuardResponse> + Send + 'static,
    S: FnOnce(),
{
    let graceful = GracefulShutdown::new();
    let conn_permits = Arc::new(Semaphore::new(config.max_connections));
    let handler = Arc::new(handler);
    let mut http_builder = http1::Builder::new();
    http_builder
        .timer(TokioTimer::new())
        .header_read_timeout(config.header_read_timeout)
        .max_buf_size(config.max_buf_bytes)
        .keep_alive(true);

    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, _peer)) => {
                    let Ok(permit) = Arc::clone(&conn_permits).try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let io = TokioIo::new(stream);
                    let req_handler = Arc::clone(&handler);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let req_handler = Arc::clone(&req_handler);
                        async move { Ok::<_, Infallible>(req_handler(req).await) }
                    });
                    let conn = http_builder.serve_connection(io, svc);
                    let fut = graceful.watch(conn);
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = fut.await;
                    });
                }
                Err(_) => {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        }
    }

    drop(listener);
    on_shutdown();
    let _ = tokio::time::timeout(config.graceful_drain_timeout, graceful.shutdown()).await;
}
