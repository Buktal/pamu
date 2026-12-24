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

use agent_client_protocol::{Client, ConnectTo, Lines};
use futures_util::{Sink, stream};
use pamu_adapter_support::stdio::{BoundedLineError, BoundedLineReader, MAX_NDJSON_LINE_BYTES};
use tokio::{
    io::AsyncWriteExt,
    process::{ChildStdin, ChildStdout},
    sync::mpsc,
};
use tokio_util::sync::PollSender;

/// Bounded capacity for inbound and outbound ACP stdio message channels before applying backpressure.
pub const ACP_TRANSPORT_CHANNEL_CAPACITY: usize = 128;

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
    let (incoming_tx, incoming_rx) =
        mpsc::channel::<io::Result<String>>(ACP_TRANSPORT_CHANNEL_CAPACITY);
    tokio::spawn(async move {
        let mut reader = BoundedLineReader::new(stdout, MAX_NDJSON_LINE_BYTES);
        let clean_eof = loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    if incoming_tx.send(Ok(line)).await.is_err() {
                        break false;
                    }
                }
                Ok(None) => break true,
                Err(BoundedLineError::LineTooLong { limit_bytes }) => {
                    log::warn!("ACP stdout single-line exceeded {limit_bytes} bytes");
                    let err = io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("ACP output line exceeded {limit_bytes}-byte limit"),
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
        while let Some(line) = outgoing_rx.recv().await {
            let mut frame = line.into_bytes();
            frame.push(b'\n');
            let wrote = stdin.write_all(&frame).await.is_ok() && stdin.flush().await.is_ok();
            if !wrote {
                break;
            }
        }
    });

    let incoming_stream = stream::unfold(incoming_rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    Lines::new(
        Box::pin(LineSink::new(outgoing_tx)),
        Box::pin(incoming_stream),
    )
}

/// Bounded outbound line sink enforcing async channel backpressure for ACP request/reply lines.
pub(crate) struct LineSink {
    tx: PollSender<String>,
}

impl LineSink {
    /// Wraps a bounded outbound channel sender for ACP request/reply lines.
    pub(crate) fn new(tx: mpsc::Sender<String>) -> Self {
        Self {
            tx: PollSender::new(tx),
        }
    }
}

impl Sink<String> for LineSink {
    type Error = io::Error;

    /// Waits for capacity in the bounded outbound channel before accepting the next line.
    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.tx
            .poll_reserve(cx)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    /// Enqueues valid outbound lines into the bounded channel.
    fn start_send(mut self: Pin<&mut Self>, item: String) -> io::Result<()> {
        self.tx
            .send_item(item)
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    /// Flushes buffered messages through the bounded sender channel.
    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    /// Closes the bounded sender channel so the stdin writer task terminates cleanly.
    fn poll_close(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.tx.close();
        Poll::Ready(Ok(()))
    }
}
