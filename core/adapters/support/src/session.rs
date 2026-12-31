//! Shared session utilities reused by protocol adapters: standard bounded channel wiring,
//! event emission, interaction option construction, and NDJSON request-response correlation
//! with bounded FIFO buffering of interleaved notifications.

use std::{collections::VecDeque, future::Future, time::Duration};

use serde::Serialize;
use serde_json::Value;
use tokio::{sync::mpsc, time::timeout};

use pamu_provider_api::{InteractionOption, ProviderCommand, ProviderEvent, ProviderSession};

use crate::stdio::JsonProcess;

/// Default bounded capacity for runtime-to-adapter `ProviderCommand` channels.
pub const DEFAULT_COMMAND_CHANNEL_CAPACITY: usize = 64;

/// Default bounded capacity for adapter-to-runtime `ProviderEvent` channels.
pub const DEFAULT_EVENT_CHANNEL_CAPACITY: usize = 128;

/// Upper bound on interleaved NDJSON notification frames buffered while awaiting a correlated
/// synchronous RPC response; when full, the oldest buffered frame is evicted FIFO.
pub const MAX_BUFFERED_NOTIFICATIONS: usize = 256;

/// Allocates a standard `(ProviderSession, command_rx, event_tx)` channel bundle for an adapter.
pub fn session_channels() -> (
    ProviderSession,
    mpsc::Receiver<ProviderCommand>,
    mpsc::Sender<ProviderEvent>,
) {
    let (commands, input) = mpsc::channel(DEFAULT_COMMAND_CHANNEL_CAPACITY);
    let (output, events) = mpsc::channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    (ProviderSession { commands, events }, input, output)
}

/// Sends one `ProviderEvent` to the runtime channel, formatting a consistent closed-session error.
pub async fn emit(
    events: &mpsc::Sender<ProviderEvent>,
    provider: &str,
    event: ProviderEvent,
) -> Result<(), String> {
    events
        .send(event)
        .await
        .map_err(|_| format!("Pamu closed the {provider} session"))
}

/// Constructs an `InteractionOption` from string slices without an explicit semantic kind.
pub fn option(id: &str, label: &str, description: Option<&str>) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: description.map(str::to_string),
        kind: None,
    }
}

/// Constructs an `InteractionOption` tagged with its typed `InteractionOptionKind`.
pub fn option_with_kind(
    id: &str,
    label: &str,
    description: Option<&str>,
    kind: pamu_provider_api::InteractionOptionKind,
) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: description.map(str::to_string),
        kind: Some(kind),
    }
}

/// Async line-delimited JSON frame transport used by `NdjsonChannel` so both live `JsonProcess`
/// subprocesses and in-memory test transports share identical request-response correlation logic.
pub trait JsonFrameTransport {
    /// Serializes and writes one JSON frame to the transport.
    fn send_json(&mut self, value: &Value) -> impl Future<Output = Result<(), String>> + Send;

    /// Reads the next JSON frame from the transport, returning `Ok(None)` on clean EOF.
    fn receive_json(&mut self) -> impl Future<Output = Result<Option<Value>, String>> + Send;

    /// Appends transport diagnostics (such as redacted child stderr tail) to an unexpected EOF error.
    fn format_eof_error(&self, message: &str) -> impl Future<Output = String> + Send {
        let message = message.to_string();
        async move { message }
    }
}

impl JsonFrameTransport for JsonProcess {
    /// Writes one newline-delimited JSON frame onto subprocess stdin.
    async fn send_json(&mut self, value: &Value) -> Result<(), String> {
        self.send(value).await
    }

    /// Reads and parses one newline-delimited JSON frame from subprocess stdout without awaiting stderr
    /// so `NdjsonChannel::next_frame` remains strictly cancel-safe inside `tokio::select!`.
    async fn receive_json(&mut self) -> Result<Option<Value>, String> {
        self.receive_raw::<Value>().await
    }

    /// Attaches redacted subprocess stderr tail to an unexpected EOF diagnostic.
    async fn format_eof_error(&self, message: &str) -> String {
        self.format_error(message).await
    }
}

/// Action returned by an adapter's classifier for each frame read during `NdjsonChannel::request_within`.
pub enum CorrelationAction<T> {
    /// Frame matches the pending RPC request and resolves it with `T`.
    Matched(T),
    /// Frame is an unexpected or out-of-turn server reverse request that should be answered
    /// immediately with `Value` and discarded rather than buffered.
    ReplyAndDiscard(Value),
    /// Frame is an interleaved notification or unrelated event that must be buffered in FIFO
    /// order for delivery on subsequent `next_frame` calls.
    Buffer,
}

/// NDJSON session channel pairing synchronous request-response correlation with a bounded FIFO
/// buffer (`MAX_BUFFERED_NOTIFICATIONS`) so interleaved notifications arriving during control RPCs
/// are replayed in order instead of being dropped.
pub struct NdjsonChannel<T = JsonProcess> {
    transport: T,
    buffered: VecDeque<Value>,
    max_buffered: usize,
    dropped_buffered: u64,
}

impl<T> NdjsonChannel<T> {
    /// Wraps `transport` with the default `MAX_BUFFERED_NOTIFICATIONS` FIFO buffer cap.
    pub fn new(transport: T) -> Self {
        Self::with_max_buffered(transport, MAX_BUFFERED_NOTIFICATIONS)
    }

    /// Wraps `transport` with a caller-specified bounded FIFO buffer capacity.
    pub fn with_max_buffered(transport: T, max_buffered: usize) -> Self {
        Self {
            transport,
            buffered: VecDeque::new(),
            max_buffered,
            dropped_buffered: 0,
        }
    }

    /// Returns the number of interleaved frames currently queued for replay.
    pub fn buffered_len(&self) -> usize {
        self.buffered.len()
    }

    /// Returns the cumulative count of oldest buffered frames evicted because the buffer reached capacity.
    pub fn dropped_buffered_count(&self) -> u64 {
        self.dropped_buffered
    }

    /// Consumes this wrapper and returns the underlying transport.
    pub fn into_inner(self) -> T {
        self.transport
    }

    /// Appends an interleaved frame to the FIFO queue, evicting the oldest frame when at `max_buffered`.
    fn push_buffered(&mut self, frame: Value) {
        if self.max_buffered == 0 {
            self.dropped_buffered = self.dropped_buffered.saturating_add(1);
            return;
        }
        if self.buffered.len() >= self.max_buffered {
            self.buffered.pop_front();
            self.dropped_buffered = self.dropped_buffered.saturating_add(1);
        }
        self.buffered.push_back(frame);
    }
}

impl<T: JsonFrameTransport> NdjsonChannel<T> {
    /// Writes one JSON value frame to the underlying transport.
    pub async fn send_json(&mut self, value: &Value) -> Result<(), String> {
        self.transport.send_json(value).await
    }

    /// Returns the next buffered interleaved frame in FIFO order, or reads the next live frame
    /// from the transport when the buffer is empty. Cancel-safe for use in `tokio::select!`.
    pub async fn next_frame(&mut self) -> Result<Option<Value>, String> {
        if let Some(frame) = self.buffered.pop_front() {
            return Ok(Some(frame));
        }
        self.transport.receive_json().await
    }

    /// Appends transport diagnostics (such as redacted child stderr tail) to an EOF/exit message.
    pub async fn format_error(&self, message: &str) -> String {
        self.transport.format_eof_error(message).await
    }

    /// Sends `request` and reads live transport frames until `classify` returns `Matched`,
    /// bounded by `deadline`. Frames classified as `ReplyAndDiscard` are answered immediately,
    /// while frames classified as `Buffer` are preserved in bounded FIFO order for `next_frame`.
    pub async fn request_within<R, F>(
        &mut self,
        request: &Value,
        deadline: Duration,
        eof_message: &str,
        timeout_message: &str,
        mut classify: F,
    ) -> Result<R, String>
    where
        F: FnMut(&Value) -> CorrelationAction<Result<R, String>>,
    {
        self.transport.send_json(request).await?;
        // Read directly from the live transport rather than `self.buffered`: anything already
        // queued arrived before `request` was sent and must retain its earlier FIFO position.
        let outcome = timeout(deadline, async {
            loop {
                let frame = match self.transport.receive_json().await {
                    Ok(Some(frame)) => frame,
                    Ok(None) => return Err(self.transport.format_eof_error(eof_message).await),
                    Err(err) => return Err(self.transport.format_eof_error(&err).await),
                };
                match classify(&frame) {
                    CorrelationAction::Matched(result) => return result,
                    CorrelationAction::ReplyAndDiscard(reply) => {
                        self.transport.send_json(&reply).await?;
                    }
                    CorrelationAction::Buffer => self.push_buffered(frame),
                }
            }
        })
        .await;
        match outcome {
            Ok(inner) => inner,
            Err(_) => Err(timeout_message.to_string()),
        }
    }
}

impl NdjsonChannel<JsonProcess> {
    /// Serializes and sends any `Serialize` message to the underlying `JsonProcess`.
    pub async fn send<M: Serialize>(&mut self, message: &M) -> Result<(), String> {
        self.transport.send(message).await
    }

    /// Gracefully closes stdin and terminates the underlying managed subprocess tree if needed.
    pub async fn close(self) {
        self.transport.close().await;
    }
}
