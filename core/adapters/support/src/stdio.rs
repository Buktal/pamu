//! Bounded line-delimited stdio transport helpers and redacted stderr ring-tail capture
//! shared across all CLI subprocess adapters (`JsonProcess`, ACP, Claude, Codex, Pi).

use std::{
    collections::VecDeque,
    fmt, io,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::StreamExt;
use pamu_platform::process::ManagedChild;
use pamu_provider_api::redaction::redact_secrets_with_values;
use serde::{Serialize, de::DeserializeOwned};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{ChildStderr, ChildStdin, ChildStdout, Command},
    sync::watch,
    time::timeout,
};
use tokio_util::{
    bytes::BytesMut,
    codec::{Decoder, FramedRead, LinesCodec, LinesCodecError},
};

/// Spawns a line-protocol subprocess under verified process-tree ownership and splits out its
/// piped stdio handles along with a 4 KiB redacted stderr ring collector.
pub fn spawn_piped(
    mut command: Command,
) -> Result<(ManagedChild, ChildStdin, ChildStdout, StderrCapture), String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = ManagedChild::spawn(command)?;
    let stdin = child.take_stdin().ok_or("Provider 缺少 stdin")?;
    let stdout = child.take_stdout().ok_or("Provider 缺少 stdout")?;
    let stderr = child.take_stderr().ok_or("Provider 缺少 stderr")?;
    let stderr_capture = StderrCapture::spawn(stderr);
    Ok((child, stdin, stdout, stderr_capture))
}

/// Hard single-line byte cap (4 MiB) enforced on all adapter stdout/stdin NDJSON streams.
pub const MAX_NDJSON_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum raw bytes retained in a managed subprocess stderr ring buffer (4 KiB).
pub const MAX_STDERR_RING_BYTES: usize = 4 * 1024;

/// Maximum Unicode character length rendered for compact single-line stderr error snippets.
pub const MAX_STDERR_SNIPPET_CHARS: usize = 240;

/// Maximum chunk size read per pass from child stderr into the bounded ring buffer.
const STDERR_READ_CHUNK_BYTES: usize = 1024;

/// Bounded wait allowed for an exiting subprocess stderr drain task to reach pipe EOF.
const STDERR_SETTLE_TIMEOUT: Duration = Duration::from_millis(100);

/// Error returned by [`BoundedLineReader`] on underlying I/O failure or single-line overflow.
#[derive(Debug)]
pub enum BoundedLineError {
    Io(io::Error),
    LineTooLong { limit_bytes: usize },
}

impl fmt::Display for BoundedLineError {
    /// Renders a user-safe diagnostic describing either the I/O error or line-length overflow.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "{error}"),
            Self::LineTooLong { limit_bytes } => {
                write!(f, "单行输出超过 {limit_bytes} 字节上限")
            }
        }
    }
}

impl std::error::Error for BoundedLineError {
    /// Returns the underlying `io::Error` when present.
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            Self::LineTooLong { .. } => None,
        }
    }
}

/// Cancel-safe bounded UTF-8 line reader backed by `tokio_util::codec::{FramedRead, LinesCodec}`.
///
/// Configures `LinesCodec` with `max_bytes + 1` so exact-cap `\r\n` frames pass before verifying
/// that the decoded payload without trailing `\r` stays within `max_bytes`.
pub struct BoundedLineReader<R> {
    framed: FramedRead<R, LinesCodec>,
    max_bytes: usize,
}

impl<R: AsyncRead + Unpin> BoundedLineReader<R> {
    /// Wraps `reader` in a cancel-safe `FramedRead<R, LinesCodec>` capped at `max_bytes` payload bytes.
    pub fn new(reader: R, max_bytes: usize) -> Self {
        let codec = LinesCodec::new_with_max_length(max_bytes.saturating_add(1));
        Self {
            framed: FramedRead::new(reader, codec),
            max_bytes,
        }
    }

    /// Reads the next UTF-8 line without losing partial bytes if the future is dropped in `tokio::select!`.
    pub async fn next_line(&mut self) -> Result<Option<String>, BoundedLineError> {
        match self.framed.next().await {
            None => Ok(None),
            Some(Ok(line)) => {
                if line.len() > self.max_bytes {
                    return Err(BoundedLineError::LineTooLong {
                        limit_bytes: self.max_bytes,
                    });
                }
                Ok(Some(line))
            }
            Some(Err(LinesCodecError::MaxLineLengthExceeded)) => {
                Err(BoundedLineError::LineTooLong {
                    limit_bytes: self.max_bytes,
                })
            }
            Some(Err(LinesCodecError::Io(error))) => Err(BoundedLineError::Io(error)),
        }
    }
}

/// `LinesCodec` wrapper that discards lines exceeding `max_bytes` inside `Decoder::decode` so
/// `FramedRead` never transitions into its post-error paused state and continues draining the pipe.
struct SkippingLinesCodec {
    inner: LinesCodec,
    max_bytes: usize,
}

impl SkippingLinesCodec {
    /// Creates a skipping codec capped at `max_bytes` payload bytes (excluding `\r\n`).
    fn new(max_bytes: usize) -> Self {
        Self {
            inner: LinesCodec::new_with_max_length(max_bytes.saturating_add(1)),
            max_bytes,
        }
    }
}

impl Decoder for SkippingLinesCodec {
    type Item = String;
    type Error = io::Error;

    /// Decodes the next line within `max_bytes`, discarding oversized lines up to the next `\n`.
    fn decode(&mut self, src: &mut BytesMut) -> Result<Option<Self::Item>, Self::Error> {
        loop {
            match self.inner.decode(src) {
                Ok(Some(line)) if line.len() > self.max_bytes => continue,
                Ok(other) => return Ok(other),
                Err(LinesCodecError::MaxLineLengthExceeded) => continue,
                Err(LinesCodecError::Io(err)) => return Err(err),
            }
        }
    }

    /// Flushes any trailing non-oversized line on EOF, discarding an oversized trailing line cleanly.
    fn decode_eof(&mut self, src: &mut BytesMut) -> Result<Option<Self::Item>, Self::Error> {
        loop {
            match self.inner.decode_eof(src) {
                Ok(Some(line)) if line.len() > self.max_bytes => continue,
                Ok(other) => return Ok(other),
                Err(LinesCodecError::MaxLineLengthExceeded) => continue,
                Err(LinesCodecError::Io(err)) => return Err(err),
            }
        }
    }
}

/// Cancel-safe bounded UTF-8 line reader that skips oversized lines (> `max_bytes`) in place
/// without stalling or terminating pipe drainage.
pub struct SkippingLineReader<R> {
    framed: FramedRead<R, SkippingLinesCodec>,
}

impl<R: AsyncRead + Unpin> SkippingLineReader<R> {
    /// Wraps `reader` in a cancel-safe `FramedRead` that discards any single line over `max_bytes`.
    pub fn new(reader: R, max_bytes: usize) -> Self {
        Self {
            framed: FramedRead::new(reader, SkippingLinesCodec::new(max_bytes)),
        }
    }

    /// Reads the next non-oversized UTF-8 line, returning `Ok(None)` on clean EOF.
    pub async fn next_line(&mut self) -> io::Result<Option<String>> {
        self.framed.next().await.transpose()
    }
}

/// Bounded trailing ring buffer retaining at most `max_bytes` of raw child stderr output.
#[derive(Clone, Debug)]
pub struct StderrRingBuffer {
    bytes: VecDeque<u8>,
    max_bytes: usize,
    truncated: bool,
}

impl Default for StderrRingBuffer {
    /// Creates a ring buffer using [`MAX_STDERR_RING_BYTES`].
    fn default() -> Self {
        Self::new(MAX_STDERR_RING_BYTES)
    }
}

impl StderrRingBuffer {
    /// Creates an empty ring buffer capped at `max_bytes`.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            bytes: VecDeque::with_capacity(max_bytes.min(MAX_STDERR_RING_BYTES)),
            max_bytes,
            truncated: false,
        }
    }

    /// Appends raw stderr bytes, evicting the oldest prefix when capacity is exceeded.
    pub fn push_bytes(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if self.max_bytes == 0 {
            self.truncated = true;
            return;
        }
        if bytes.len() >= self.max_bytes {
            self.bytes.clear();
            let tail_start = bytes.len() - self.max_bytes;
            self.bytes.extend(bytes[tail_start..].iter().copied());
            self.truncated = true;
            return;
        }
        self.bytes.extend(bytes.iter().copied());
        while self.bytes.len() > self.max_bytes {
            self.bytes.pop_front();
            self.truncated = true;
        }
    }

    /// Returns a contiguous snapshot of the retained trailing bytes.
    pub fn snapshot_bytes(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
    }

    /// Returns whether older bytes were evicted due to reaching `max_bytes`.
    pub fn is_truncated(&self) -> bool {
        self.truncated
    }
}

/// Asynchronous handle draining a subprocess stderr pipe into a 4 KiB redacted ring buffer.
#[derive(Clone)]
pub struct StderrCapture {
    buffer: Arc<Mutex<StderrRingBuffer>>,
    eof_rx: watch::Receiver<bool>,
}

impl Default for StderrCapture {
    /// Creates an already-settled empty stderr capture handle.
    fn default() -> Self {
        Self::empty()
    }
}

impl StderrCapture {
    /// Returns an already-settled empty capture handle for synthetic or pipe-less paths.
    pub fn empty() -> Self {
        let (_tx, eof_rx) = watch::channel(true);
        Self {
            buffer: Arc::new(Mutex::new(StderrRingBuffer::new(MAX_STDERR_RING_BYTES))),
            eof_rx,
        }
    }

    /// Spawns a background task draining `stderr` into a bounded `MAX_STDERR_RING_BYTES` ring
    /// so the child process never blocks on full pipe buffers.
    pub fn spawn(mut stderr: ChildStderr) -> Self {
        let buffer = Arc::new(Mutex::new(StderrRingBuffer::new(MAX_STDERR_RING_BYTES)));
        let (eof_tx, eof_rx) = watch::channel(false);
        let ring = Arc::clone(&buffer);
        tokio::spawn(async move {
            let mut chunk = [0u8; STDERR_READ_CHUNK_BYTES];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => {
                        let mut guard = ring.lock().expect("stderr ring lock poisoned");
                        guard.push_bytes(&chunk[..n]);
                    }
                    Err(error) => {
                        log::debug!("child stderr reader stopped: {error}");
                        break;
                    }
                }
            }
            let _ = eof_tx.send(true);
        });
        Self { buffer, eof_rx }
    }

    /// Briefly waits for the background stderr task to finish flushing pipe EOF when possible.
    async fn wait_settled(&self) {
        if *self.eof_rx.borrow() {
            return;
        }
        let mut rx = self.eof_rx.clone();
        let _ = timeout(STDERR_SETTLE_TIMEOUT, rx.wait_for(|done| *done)).await;
    }

    /// Formats the retained trailing stderr after secret redaction as a compact single line.
    pub async fn redacted_snippet(&self, extra_secrets: &[String]) -> Option<String> {
        self.wait_settled().await;
        self.format_snapshot(extra_secrets, Some(MAX_STDERR_SNIPPET_CHARS))
    }

    /// Formats the full retained trailing 4 KiB stderr after secret redaction without char truncation.
    pub async fn redacted_tail(&self, extra_secrets: &[String]) -> Option<String> {
        self.wait_settled().await;
        self.format_snapshot(extra_secrets, None)
    }

    /// Appends a compact redacted stderr snippet to `base_message` when stderr output was captured.
    pub async fn format_error(
        &self,
        base_message: impl Into<String>,
        extra_secrets: &[String],
    ) -> String {
        let base = base_message.into();
        match self.redacted_snippet(extra_secrets).await {
            Some(snippet) => format!("{base}（stderr：{snippet}）"),
            None => base,
        }
    }

    /// Reads and formats the current ring snapshot synchronously.
    fn format_snapshot(
        &self,
        extra_secrets: &[String],
        max_chars: Option<usize>,
    ) -> Option<String> {
        let (raw, truncated) = {
            let guard = self.buffer.lock().expect("stderr ring lock poisoned");
            (guard.snapshot_bytes(), guard.is_truncated())
        };
        format_redacted_stderr_bytes(&raw, truncated, extra_secrets, max_chars)
    }
}

/// Scrubs credentials, repairs split UTF-8 lead bytes on truncated ring prefixes, and formats
/// collapsed single-line diagnostics optionally capped to the trailing `max_chars` characters.
pub fn format_redacted_stderr_bytes(
    raw: &[u8],
    truncated: bool,
    extra_secrets: &[String],
    max_chars: Option<usize>,
) -> Option<String> {
    let mut start = 0usize;
    if truncated {
        while start < raw.len() && start < 3 && (raw[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
    }
    let decoded = String::from_utf8_lossy(&raw[start..]);
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        return None;
    }
    let scrubbed = redact_secrets_with_values(trimmed, extra_secrets);
    let collapsed = scrubbed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    match max_chars {
        Some(limit) if collapsed.chars().count() > limit => {
            let char_count = collapsed.chars().count();
            let tail: String = collapsed.chars().skip(char_count - limit).collect();
            Some(format!("...{tail}"))
        }
        _ => Some(collapsed),
    }
}

/// Managed line-delimited JSON subprocess enforcing bounded stdout lines and redacted stderr capture.
pub struct JsonProcess {
    child: ManagedChild,
    stdin: ChildStdin,
    stdout: BoundedLineReader<ChildStdout>,
    stderr: StderrCapture,
    extra_secrets: Vec<String>,
}

impl JsonProcess {
    /// Spawns a managed NDJSON subprocess with a 4 MiB line cap and 4 KiB redacted stderr capture.
    pub fn spawn(command: Command) -> Result<Self, String> {
        Self::spawn_with_secrets(command, Vec::new())
    }

    /// Spawns a managed NDJSON subprocess while registering instance `extra_secrets` for stderr redaction.
    pub fn spawn_with_secrets(
        command: Command,
        extra_secrets: Vec<String>,
    ) -> Result<Self, String> {
        let (child, stdin, stdout, stderr) = spawn_piped(command)?;
        Ok(Self {
            child,
            stdin,
            stdout: BoundedLineReader::new(stdout, MAX_NDJSON_LINE_BYTES),
            stderr,
            extra_secrets,
        })
    }

    /// Serializes and sends one JSON line frame over subprocess stdin.
    pub async fn send<T: Serialize>(&mut self, message: &T) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        match timeout(Duration::from_secs(5), self.stdin.write_all(&bytes)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(self
                .format_error(format!("无法写入 Provider 进程：{error}"))
                .await),
            Err(_) => Err("Provider 进程读取命令超时".to_string()),
        }
    }

    /// Reads and deserializes one cancel-safe bounded stdout JSON frame without awaiting stderr.
    ///
    /// Suitable for direct use inside `tokio::select!`; callers that want redacted stderr appended
    /// should invoke `format_error()` after winning the `select!` branch.
    pub async fn receive_raw<T: DeserializeOwned>(&mut self) -> Result<Option<T>, String> {
        let line = match self.stdout.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => return Ok(None),
            Err(BoundedLineError::LineTooLong { limit_bytes }) => {
                return Err(format!("Provider 单行输出超过 {limit_bytes} 字节上限"));
            }
            Err(BoundedLineError::Io(error)) => {
                return Err(format!("无法读取 Provider 进程：{error}"));
            }
        };
        serde_json::from_str(&line)
            .map(Some)
            .map_err(|error| format!("Provider 事件格式错误：{error}"))
    }

    /// Reads and deserializes one bounded stdout JSON frame, attaching redacted stderr on failure.
    pub async fn receive<T: DeserializeOwned>(&mut self) -> Result<Option<T>, String> {
        match self.receive_raw().await {
            Ok(frame) => Ok(frame),
            Err(error) => Err(self.format_error(error).await),
        }
    }

    /// Returns a compact redacted tail of the child process stderr stream when present.
    pub async fn stderr_snippet(&self) -> Option<String> {
        self.stderr.redacted_snippet(&self.extra_secrets).await
    }

    /// Appends any captured redacted stderr snippet to `message`.
    pub async fn format_error(&self, message: impl Into<String>) -> String {
        self.stderr.format_error(message, &self.extra_secrets).await
    }

    /// Closes stdin and reaps or terminates the managed subprocess tree.
    pub async fn close(self) {
        let Self {
            mut child, stdin, ..
        } = self;
        drop(stdin);
        if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
            let _ = child.kill_tree().await;
        }
    }
}
