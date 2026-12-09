//! Bounded Server-Sent Events (SSE) frame decoder for the OpenCode 2.x `/api/event` stream.

use reqwest::Response;
use serde_json::Value;

use crate::http::describe_transport_error;

/// Bounded maximum size in bytes for a single SSE event payload (4 MiB).
const MAX_SSE_EVENT_BYTES: usize = 4 * 1024 * 1024;

/// Incremental SSE frame decoder with a strict 4 MiB per-event memory bound.
pub(crate) struct Sse {
    response: Response,
    buffer: Vec<u8>,
    data: Vec<u8>,
}

impl Sse {
    /// Wraps an open `text/event-stream` HTTP response in a bounded SSE decoder.
    pub(crate) fn new(response: Response) -> Self {
        Self {
            response,
            buffer: Vec::new(),
            data: Vec::new(),
        }
    }

    /// Reads the next JSON-encoded SSE `data:` frame, or returns `Ok(None)` on clean EOF.
    pub(crate) async fn next(&mut self) -> Result<Option<Value>, String> {
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = self.buffer.drain(..=end).collect();
                let line = line[..end].strip_suffix(b"\r").unwrap_or(&line[..end]);
                if line.is_empty() && !self.data.is_empty() {
                    let data = std::mem::take(&mut self.data);
                    match serde_json::from_slice::<Value>(&data) {
                        Ok(value) => return Ok(Some(value)),
                        Err(_) => continue,
                    }
                }
                if let Some(value) = line.strip_prefix(b"data:") {
                    self.data.extend(value.strip_prefix(b" ").unwrap_or(value));
                    self.data.push(b'\n');
                    if self.data.len() > MAX_SSE_EVENT_BYTES {
                        return Err("OpenCode 事件超过大小限制".into());
                    }
                }
            }
            if self.buffer.len() > MAX_SSE_EVENT_BYTES {
                return Err("OpenCode 事件超过大小限制".into());
            }
            let Some(chunk) = self
                .response
                .chunk()
                .await
                .map_err(|error| describe_transport_error(&error))?
            else {
                return Ok(None);
            };
            self.buffer.extend(chunk);
        }
    }
}
