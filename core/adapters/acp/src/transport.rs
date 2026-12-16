//! Framed stdio NDJSON transport bridging `tokio::process` child streams to the ACP protocol client
//! with bounded 4 MiB line limits and bounded async backpressure channels.

use std::{
    io,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
};

use agent_client_protocol::{Client, ConnectTo, Lines, v1::schema::SessionUpdate};
use futures::{Sink, SinkExt, StreamExt, channel::mpsc};
use pamu_adapter_support::stdio::{BoundedLineError, MAX_NDJSON_LINE_BYTES, read_bounded_line};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
};

/// Bounded capacity for inbound and outbound ACP stdio message channels before applying backpressure.
pub const ACP_TRANSPORT_CHANNEL_CAPACITY: usize = 128;

/// Checks whether an incoming JSON-RPC line is a `session/update` notification whose `update`
/// payload is an unknown vendor/future extension not recognized by ACP v1 `SessionUpdate`.
/// Silently dropping such lines prevents extension notifications from aborting active turns.
pub(crate) fn should_drop_unknown_session_update(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    if val.get("method").and_then(serde_json::Value::as_str) != Some("session/update") {
        return false;
    }
    let Some(update) = val.get("params").and_then(|p| p.get("update")) else {
        return false;
    };
    if serde_json::from_value::<SessionUpdate>(update.clone()).is_err() {
        let variant = update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("<unknown>");
        log::debug!("ignoring unknown ACP session/update extension variant: {variant}");
        return true;
    }
    false
}

/// Bridges `stdin`/`stdout` into the ACP line transport without EOF tracking.
pub fn bridge(stdin: ChildStdin, stdout: ChildStdout) -> impl ConnectTo<Client> {
    bridge_with_eof_flag(stdin, stdout, None)
}

/// Bridges `stdin`/`stdout` with 4 MiB bounded line reads, bounded backpressure channels, and
/// clean-EOF signaling so `AcpConversation` observes stdout EOF before `child.wait()` wakes up.
pub(crate) fn bridge_with_eof_flag(
    stdin: ChildStdin,
    stdout: ChildStdout,
    eof: Option<Arc<AtomicBool>>,
) -> impl ConnectTo<Client> {
    let (mut incoming_tx, incoming_rx) =
        mpsc::channel::<io::Result<String>>(ACP_TRANSPORT_CHANNEL_CAPACITY);
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let clean_eof = loop {
            match read_bounded_line(&mut reader, MAX_NDJSON_LINE_BYTES).await {
                Ok(Some(line)) => {
                    if should_drop_unknown_session_update(&line) {
                        continue;
                    }
                    if incoming_tx.send(Ok(line)).await.is_err() {
                        break false;
                    }
                }
                Ok(None) => break true,
                Err(BoundedLineError::LineTooLong { limit_bytes }) => {
                    log::warn!("ACP stdout single-line exceeded {limit_bytes} bytes");
                    let err = io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("ACP 输出单行超过 {limit_bytes} 字节上限"),
                    );
                    let _ = incoming_tx.send(Err(err)).await;
                    break false;
                }
                Err(BoundedLineError::Io(error)) => {
                    log::warn!("ACP stdout read failed: {error}");
                    let _ = incoming_tx.send(Err(error)).await;
                    break false;
                }
            }
        };
        if clean_eof && let Some(flag) = eof {
            flag.store(true, Ordering::Release);
        }
    });

    let (outgoing_tx, mut outgoing_rx) = mpsc::channel::<String>(ACP_TRANSPORT_CHANNEL_CAPACITY);
    tokio::spawn(async move {
        let mut stdin = stdin;
        // The Lines sink contract expects lines without trailing `\n`; frame each line on write.
        while let Some(line) = outgoing_rx.next().await {
            let mut frame = line.into_bytes();
            frame.push(b'\n');
            let wrote = stdin.write_all(&frame).await.is_ok() && stdin.flush().await.is_ok();
            if !wrote {
                break;
            }
        }
    });

    Lines::new(Box::pin(LineSink::new(outgoing_tx)), Box::pin(incoming_rx))
}

/// Bounded outbound line sink enforcing async channel backpressure for ACP request/reply lines.
pub(crate) struct LineSink {
    tx: mpsc::Sender<String>,
}

impl LineSink {
    /// Wraps a bounded outbound channel sender for ACP request/reply lines.
    pub(crate) fn new(tx: mpsc::Sender<String>) -> Self {
        Self { tx }
    }
}

impl Sink<String> for LineSink {
    type Error = io::Error;

    /// Waits for capacity in the bounded outbound channel before accepting the next line.
    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tx)
            .poll_ready(cx)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    /// Enqueues valid outbound lines into the bounded channel.
    fn start_send(mut self: Pin<&mut Self>, item: String) -> io::Result<()> {
        Pin::new(&mut self.tx).start_send(item).map_err(|err| {
            if err.is_full() {
                io::Error::new(io::ErrorKind::WouldBlock, err)
            } else {
                io::Error::from(io::ErrorKind::BrokenPipe)
            }
        })
    }

    /// Flushes buffered messages through the bounded sender channel.
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tx)
            .poll_flush(cx)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    /// Closes the bounded sender channel so the stdin writer task terminates cleanly.
    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tx)
            .poll_close(cx)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }
}
