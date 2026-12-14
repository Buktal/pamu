//! Bounded Server-Sent Events (SSE) frame decoder for the OpenCode 2.x `/api/event` stream.

use std::{fmt, pin::Pin, sync::Mutex};

use futures_util::{Stream, StreamExt};
use reqwest::Response;
use serde_json::Value;
use sse_stream::SseStream;

use crate::http::describe_transport_error;

/// Bounded maximum size in bytes for a single SSE event payload (4 MiB).
const MAX_SSE_EVENT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug)]
struct BoundedSseStreamError(String);

impl fmt::Display for BoundedSseStreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BoundedSseStreamError {}

type BoxedSseStream =
    Pin<Box<dyn Stream<Item = Result<sse_stream::Sse, sse_stream::Error>> + Send>>;

/// Incremental SSE frame decoder backed by `sse-stream` with a strict 4 MiB per-event memory bound.
pub(crate) struct Sse {
    stream: Mutex<BoxedSseStream>,
}

impl Sse {
    /// Wraps an open `text/event-stream` HTTP response in a bounded `sse_stream::SseStream`.
    pub(crate) fn new(response: Response) -> Self {
        let mut event_bytes = 0usize;
        let mut line_non_cr_len = 0usize;
        let bounded = response.bytes_stream().map(move |chunk_res| {
            let chunk =
                chunk_res.map_err(|err| BoundedSseStreamError(describe_transport_error(&err)))?;
            for &byte in chunk.as_ref() {
                event_bytes = event_bytes.saturating_add(1);
                if byte == b'\n' {
                    if line_non_cr_len == 0 {
                        event_bytes = 0;
                    } else {
                        line_non_cr_len = 0;
                    }
                } else if byte != b'\r' {
                    line_non_cr_len += 1;
                }
                if event_bytes > MAX_SSE_EVENT_BYTES {
                    return Err(BoundedSseStreamError("OpenCode 事件超过大小限制".into()));
                }
            }
            Ok(chunk)
        });
        Self {
            stream: Mutex::new(Box::pin(SseStream::from_bytes_stream(bounded))),
        }
    }

    /// Reads the next JSON-encoded SSE `data:` frame, or returns `Ok(None)` on clean EOF.
    pub(crate) async fn next(&mut self) -> Result<Option<Value>, String> {
        let stream = self
            .stream
            .get_mut()
            .expect("SSE stream mutex should never be poisoned");
        loop {
            match stream.next().await {
                None => return Ok(None),
                Some(Err(sse_stream::Error::Body(err))) => return Err(err.to_string()),
                Some(Err(err)) => return Err(format!("OpenCode SSE 流解析失败：{err}")),
                Some(Ok(frame)) => {
                    let Some(data) = frame.data.as_deref() else {
                        continue;
                    };
                    if data.len() > MAX_SSE_EVENT_BYTES {
                        return Err("OpenCode 事件超过大小限制".into());
                    }
                    if let Ok(value) = serde_json::from_slice::<Value>(data.as_bytes()) {
                        return Ok(Some(value));
                    }
                }
            }
        }
    }
}
