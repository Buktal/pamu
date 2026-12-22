//! Bounded Server-Sent Events (SSE) frame decoder for the OpenCode 2.x `/api/event` stream.

use std::{fmt, pin::Pin, sync::Arc};

use futures_util::{Stream, StreamExt};
use pamu_adapter_support::sessions::compact_preview;
use pamu_provider_api::redaction::redact_secrets_with_values;
use reqwest::Response;
use serde_json::Value;
use sse_stream::SseStream;

use crate::http::describe_transport_error;

/// Bounded maximum size in bytes for a single SSE event payload (4 MiB).
const MAX_SSE_EVENT_BYTES: usize = 4 * 1024 * 1024;

/// Maximum Unicode character length retained for malformed SSE JSON diagnostic log previews.
const MAX_SSE_LOG_PREVIEW_CHARS: usize = 200;

/// Diagnostic summary returned by [`decode_sse_data`] when an SSE JSON payload fails parsing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SsePayloadError {
    pub(crate) message: String,
    pub(crate) redacted_preview: String,
}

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

/// Parses one raw SSE `data:` payload as JSON, returning a credential-redacted preview on corruption.
pub(crate) fn decode_sse_data(
    data: &str,
    secret_values: &[String],
) -> Result<Value, SsePayloadError> {
    serde_json::from_slice::<Value>(data.as_bytes()).map_err(|error| {
        let scrubbed = redact_secrets_with_values(data.trim(), secret_values);
        let redacted_preview =
            compact_preview(&scrubbed, MAX_SSE_LOG_PREVIEW_CHARS).unwrap_or_default();
        SsePayloadError {
            message: error.to_string(),
            redacted_preview,
        }
    })
}

/// Incremental SSE frame decoder backed by `sse-stream` with a strict 4 MiB per-event memory bound.
pub(crate) struct Sse {
    stream: BoxedSseStream,
    secret_values: Arc<Vec<String>>,
}

impl Sse {
    /// Wraps an open `text/event-stream` HTTP response in a bounded `sse_stream::SseStream`.
    pub(crate) fn new(response: Response, secret_values: Arc<Vec<String>>) -> Self {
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
            stream: Box::pin(SseStream::from_bytes_stream(bounded)),
            secret_values,
        }
    }

    /// Reads the next JSON-encoded SSE `data:` frame, or returns `Ok(None)` on clean EOF.
    /// Malformed JSON payloads emit diagnostic warnings instead of being silently dropped.
    pub(crate) async fn next(&mut self) -> Result<Option<Value>, String> {
        loop {
            match self.stream.next().await {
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
                    match decode_sse_data(data, &self.secret_values) {
                        Ok(value) => return Ok(Some(value)),
                        Err(err) => {
                            log::warn!(
                                "OpenCode SSE dropped malformed JSON payload ({}): {}",
                                err.message,
                                err.redacted_preview
                            );
                        }
                    }
                }
            }
        }
    }
}
