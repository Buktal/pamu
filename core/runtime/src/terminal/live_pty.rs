//! Low-level OS PTY handle ownership (`MasterPty`, stdin writer, killer, and `ManagedProcessGuard`)
//! plus graceful-stop, force-reclaim, reader-drain synchronization, and Windows ConPTY DSR detection.

use std::{
    io::{Read, Write},
    path::Path,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use pamu_platform::process::ManagedProcessGuard;
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::Notify;
use vte::{Parser, Perform};

use crate::RuntimeError;

use super::{backpressure::ReaderBackpressure, shell::apply_clean_terminal_env};

/// Read chunk buffer size for blocking PTY reads.
const PTY_READ_CHUNK_BYTES: usize = 4096;

/// Short startup arming window after which `ConptyInitialDsrFilter` permanently disarms
/// even if ConPTY emitted no initial `\x1b[6n]` probe or printable output.
pub(super) const CONPTY_INITIAL_DSR_TIMEOUT: Duration = Duration::from_secs(1);

/// Command specification used to spawn a PTY process directly (interactive shell or temp script).
pub(crate) struct PtyLaunchCommand {
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
    pub(crate) extra_env: Vec<(String, String)>,
    pub(crate) temp_script: Option<tempfile::TempPath>,
}

/// Low-level OS handles produced by `open_and_spawn_pty_process` before wiring I/O threads.
pub(super) struct SpawnedPtyProcess {
    pub(super) master: Box<dyn MasterPty + Send>,
    pub(super) reader: Box<dyn Read + Send>,
    pub(super) writer: Box<dyn Write + Send>,
    pub(super) child: Box<dyn Child + Send + Sync>,
    pub(super) killer: Box<dyn ChildKiller + Send + Sync>,
    pub(super) pid: Option<u32>,
    pub(super) process_guard: Option<ManagedProcessGuard>,
    pub(super) temp_script: Option<tempfile::TempPath>,
}

/// Active OS PTY handles and process-tree ownership for one spawned generation of a session.
pub(super) struct LivePty {
    pub(super) generation: u64,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    process_guard: Mutex<Option<ManagedProcessGuard>>,
    temp_script: Mutex<Option<tempfile::TempPath>>,
    stop_requested: AtomicBool,
    exited: AtomicBool,
    exited_notify: Notify,
    reader_done: Mutex<bool>,
    reader_done_cv: Condvar,
}

impl LivePty {
    /// Constructs a new live PTY handle bundle for `generation`.
    pub(super) fn new(
        generation: u64,
        master: Box<dyn MasterPty + Send>,
        writer: Box<dyn Write + Send>,
        killer: Box<dyn ChildKiller + Send + Sync>,
        process_guard: Option<ManagedProcessGuard>,
        temp_script: Option<tempfile::TempPath>,
    ) -> Self {
        Self {
            generation,
            master: Mutex::new(Some(master)),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(killer),
            process_guard: Mutex::new(process_guard),
            temp_script: Mutex::new(temp_script),
            stop_requested: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            exited_notify: Notify::new(),
            reader_done: Mutex::new(false),
            reader_done_cv: Condvar::new(),
        }
    }

    /// Deletes any ephemeral script backing this PTY generation once its child process has exited.
    pub(super) fn cleanup_temp_script(&self) {
        let _ = self.temp_script.lock().expect("lock poisoned").take();
    }

    /// Writes `data` directly to the PTY stdin writer if still open.
    pub(super) fn write_all(&self, data: &[u8]) -> std::io::Result<bool> {
        let mut writer_guard = self.writer.lock().expect("lock poisoned");
        let Some(writer) = writer_guard.as_mut() else {
            return Ok(false);
        };
        writer.write_all(data)?;
        writer.flush()?;
        Ok(true)
    }

    /// Resizes the underlying `MasterPty` grid if still open.
    pub(super) fn resize(&self, cols: u16, rows: u16) {
        let master_guard = self.master.lock().expect("lock poisoned");
        if let Some(master) = master_guard.as_ref() {
            let _ = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
    }

    /// Reports whether an explicit stop or force termination has been requested for this generation.
    pub(super) fn is_stop_requested(&self) -> bool {
        self.stop_requested.load(Ordering::Acquire)
    }

    /// Reports whether this PTY generation has already exited and settled its final state.
    pub(super) fn is_exited(&self) -> bool {
        self.exited.load(Ordering::Acquire)
    }

    /// Signals the reader/coalescer completion condition variable once EOF has been fully flushed.
    pub(super) fn mark_reader_done(&self) {
        let mut done = self.reader_done.lock().expect("lock poisoned");
        *done = true;
        self.reader_done_cv.notify_all();
    }

    /// Waits up to `timeout` for the reader/coalescer pipeline to finish draining output after exit.
    pub(super) fn wait_reader_drained(&self, timeout: Duration) {
        let mut done = self.reader_done.lock().expect("lock poisoned");
        let deadline = Instant::now() + timeout;
        while !*done {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (guard, result) = self
                .reader_done_cv
                .wait_timeout(done, remaining)
                .expect("lock poisoned");
            done = guard;
            if result.timed_out() {
                break;
            }
        }
    }

    /// Drops the PTY writer and master handles, triggering `ClosePseudoConsole` on Windows and EOF on Unix.
    pub(super) fn close_pty_handles(&self) {
        let _ = self.writer.lock().expect("lock poisoned").take();
        let _ = self.master.lock().expect("lock poisoned").take();
    }

    /// Sends a graceful interrupt (`Ctrl+C` byte, PTY close, and Unix process-group `SIGHUP`/`SIGTERM`).
    pub(super) fn initiate_graceful_stop(&self) {
        self.stop_requested.store(true, Ordering::Release);
        let _ = self.write_all(b"\x03");
        self.close_pty_handles();
        let guard = self.process_guard.lock().expect("lock poisoned");
        if let Some(process_guard) = guard.as_ref() {
            let _ = process_guard.terminate_graceful();
        }
    }

    /// Force-terminates the verified OS process tree and underlying child handle, then drops the guard.
    pub(super) fn force_terminate_tree(&self) {
        self.stop_requested.store(true, Ordering::Release);
        self.close_pty_handles();
        {
            let mut guard = self.process_guard.lock().expect("lock poisoned");
            if let Some(process_guard) = guard.take() {
                let _ = process_guard.terminate_tree();
                process_guard.mark_reaped();
            }
        }
        if !self.is_exited()
            && let Ok(mut killer) = self.killer.lock()
        {
            let _ = killer.kill();
        }
    }

    /// Releases OS process-tree tracking after child exit when stop was explicitly requested.
    /// On Windows natural shell exit (`stop_requested == false`), returns the Job Object guard so
    /// the owning session can reclaim grandchildren without PID reuse risk. On Unix, always marks
    /// the numeric PGID reaped after `child.wait()` so a recycled PGID is never signalled later.
    pub(super) fn release_guard_after_exit(&self) -> Option<ManagedProcessGuard> {
        let mut guard = self.process_guard.lock().expect("lock poisoned");
        let process_guard = guard.take()?;
        if self.stop_requested.load(Ordering::Acquire) {
            let _ = process_guard.terminate_tree();
            process_guard.mark_reaped();
            None
        } else if cfg!(windows) {
            Some(process_guard)
        } else {
            process_guard.mark_reaped();
            None
        }
    }

    /// Waits asynchronously until this PTY generation has exited and flushed its final state.
    pub(super) async fn wait_exited(&self) {
        loop {
            let notified = self.exited_notify.notified();
            tokio::pin!(notified);
            // Register before reading `exited` so `mark_exited()` cannot race ahead of `.await`.
            notified.as_mut().enable();
            if self.exited.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    /// Marks this PTY generation settled and wakes any callers waiting in `stop()` or `close()`.
    pub(super) fn mark_exited(&self) {
        self.exited.store(true, Ordering::Release);
        self.exited_notify.notify_waiters();
    }
}

/// Opens a native OS PTY pair, spawns `launch` with clean environment variables, and binds a process guard.
pub(super) fn open_and_spawn_pty_process(
    cols: u16,
    rows: u16,
    canonical_cwd: &Path,
    launch: PtyLaunchCommand,
) -> Result<SpawnedPtyProcess, RuntimeError> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| {
            RuntimeError::Terminal(crate::error::TerminalError::SpawnFailed(error.to_string()))
        })?;

    let PtyLaunchCommand {
        program,
        args,
        extra_env,
        temp_script,
    } = launch;
    let mut cmd = CommandBuilder::new(&program);
    for arg in args {
        cmd.arg(arg);
    }
    cmd.cwd(canonical_cwd);
    apply_clean_terminal_env(&mut cmd);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|error| {
        RuntimeError::Terminal(crate::error::TerminalError::SpawnFailed(error.to_string()))
    })?;
    // Drop slave immediately so EOF propagates cleanly on Unix when the shell exits.
    drop(pair.slave);

    let pid = child.process_id();
    let process_guard = match pid {
        Some(pid) => match ManagedProcessGuard::attach_pid(pid) {
            Ok(guard) => Some(guard),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::SpawnFailed(error),
                ));
            }
        },
        None => None,
    };

    let killer = child.clone_killer();
    let reader = pair.master.try_clone_reader().map_err(|error| {
        RuntimeError::Terminal(crate::error::TerminalError::SpawnFailed(error.to_string()))
    })?;
    let writer = pair.master.take_writer().map_err(|error| {
        RuntimeError::Terminal(crate::error::TerminalError::SpawnFailed(error.to_string()))
    })?;

    Ok(SpawnedPtyProcess {
        master: pair.master,
        reader,
        writer,
        child,
        killer,
        pid,
        process_guard,
        temp_script,
    })
}

/// Launches the blocking PTY reader thread forwarding raw bytes (and answering ConPTY's initial DSR probe on Windows),
/// throttling reads briefly via `backpressure` whenever an attached subscriber exceeds its high watermark.
pub(super) fn spawn_reader_thread(
    short_id: &str,
    live: Arc<LivePty>,
    mut reader: Box<dyn Read + Send>,
    raw_tx: mpsc::SyncSender<Vec<u8>>,
    backpressure: ReaderBackpressure,
) {
    let _ = std::thread::Builder::new()
        .name(format!("pamu-pty-read-{short_id}"))
        .spawn(move || {
            let mut buf = [0u8; PTY_READ_CHUNK_BYTES];
            let mut dsr_filter = ConptyInitialDsrFilter::default();
            loop {
                if !live.is_stop_requested() {
                    backpressure.wait_if_throttled();
                }
                match reader.read(&mut buf) {
                    Ok(0) => {
                        if cfg!(windows) {
                            let trailing = dsr_filter.flush();
                            if !trailing.is_empty() {
                                let _ = raw_tx.send(trailing);
                            }
                        }
                        break;
                    }
                    Ok(n) => {
                        let chunk = if cfg!(windows) {
                            let (bytes, matched_dsr) = dsr_filter.feed(&buf[..n]);
                            if matched_dsr {
                                let _ = live.write_all(b"\x1b[1;1R");
                            }
                            bytes
                        } else {
                            buf[..n].to_vec()
                        };
                        if !chunk.is_empty() && raw_tx.send(chunk).is_err() {
                            break;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
}

/// Minimal `vte::Perform` observer flagging the first normal non-whitespace printable output.
#[derive(Default)]
struct PrintableOutputDetector {
    saw_printable: bool,
}

impl Perform for PrintableOutputDetector {
    fn print(&mut self, c: char) {
        if !c.is_whitespace() {
            self.saw_printable = true;
        }
    }
}

/// Incremental byte filter answering ConPTY's initial `ESC[6n]` cursor-position probe at most once.
/// Permanently disarms after answering the probe, receiving the first normal non-whitespace
/// printable character (outside VT/CSI/OSC escape sequences), or elapsing `CONPTY_INITIAL_DSR_TIMEOUT`
/// so later interactive TUI cursor queries pass straight through to the frontend terminal.
pub(super) struct ConptyInitialDsrFilter {
    tail: Vec<u8>,
    parser: Parser,
    started_at: Instant,
    timeout: Duration,
    disarmed: bool,
}

impl Default for ConptyInitialDsrFilter {
    fn default() -> Self {
        Self::new_at(Instant::now(), CONPTY_INITIAL_DSR_TIMEOUT)
    }
}

impl ConptyInitialDsrFilter {
    const DSR_PROBE: &'static [u8] = b"\x1b[6n";

    /// Constructs a filter armed from `started_at` with an explicit disarmament `timeout`.
    pub(super) fn new_at(started_at: Instant, timeout: Duration) -> Self {
        Self {
            tail: Vec::new(),
            parser: Parser::new(),
            started_at,
            timeout,
            disarmed: false,
        }
    }

    /// Processes `slice` at the current wall-clock instant and returns `(forward_bytes, matched_initial_dsr)`.
    pub(super) fn feed(&mut self, slice: &[u8]) -> (Vec<u8>, bool) {
        self.feed_at(slice, Instant::now())
    }

    /// Processes `slice` at `now` and returns `(forward_bytes, matched_initial_dsr)`.
    pub(super) fn feed_at(&mut self, slice: &[u8], now: Instant) -> (Vec<u8>, bool) {
        if self.disarmed || (slice.is_empty() && self.tail.is_empty()) {
            return (slice.to_vec(), false);
        }
        let mut combined = Vec::with_capacity(self.tail.len() + slice.len());
        combined.extend_from_slice(&self.tail);
        combined.extend_from_slice(slice);
        self.tail.clear();

        if now.saturating_duration_since(self.started_at) >= self.timeout {
            self.disarmed = true;
            return (combined, false);
        }

        let mut detector = PrintableOutputDetector::default();
        for idx in 0..combined.len() {
            if combined[idx] == 0x1B {
                if combined[idx..].starts_with(Self::DSR_PROBE) {
                    self.disarmed = true;
                    let mut stripped = Vec::with_capacity(combined.len() - Self::DSR_PROBE.len());
                    stripped.extend_from_slice(&combined[..idx]);
                    stripped.extend_from_slice(&combined[idx + Self::DSR_PROBE.len()..]);
                    return (stripped, true);
                }
                let remaining = &combined[idx..];
                if remaining.len() < Self::DSR_PROBE.len() && Self::DSR_PROBE.starts_with(remaining)
                {
                    self.tail.extend_from_slice(remaining);
                    combined.truncate(idx);
                    return (combined, false);
                }
            }
            self.parser.advance(&mut detector, &combined[idx..=idx]);
            if detector.saw_printable {
                self.disarmed = true;
                return (combined, false);
            }
        }
        (combined, false)
    }

    /// Flushes any buffered partial `ESC[6n` prefix bytes on stream EOF.
    pub(super) fn flush(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.tail)
    }
}
