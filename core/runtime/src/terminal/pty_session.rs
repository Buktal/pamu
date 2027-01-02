//! Single-session PTY lifecycle coordinator owning session metadata, bounded scrollback,
//! subscriber backpressure fan-out, and independent reader/coalescer/waiter threads.

use std::{
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use pamu_platform::process::ManagedProcessGuard;
use portable_pty::Child;
use uuid::Uuid;

use crate::{RuntimeError, support::now_epoch_millis};

use super::{
    backpressure::{SubscriberHub, TerminalSubscription},
    live_pty::{LivePty, PtyLaunchCommand, open_and_spawn_pty_process, spawn_reader_thread},
    model::{
        TERMINAL_MICRO_BATCH_MAX_BYTES, TerminalPolicy, TerminalSessionInfo, TerminalSnapshot,
        TerminalStatus, TerminalStreamEvent,
    },
    scrollback::{IncrementalUtf8Decoder, ScrollbackBuffer},
    shell::interactive_shell_args,
};

/// Maximum wait for the reader/coalescer pipeline to flush trailing bytes after child exit.
const READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Maximum wait after force-killing a stubborn PTY tree before settling state defensively.
const FORCE_KILL_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

/// Bounded raw-chunk channel depth between the blocking reader thread and the micro-batch coalescer.
const RAW_CHUNK_CHANNEL_DEPTH: usize = 64;

/// Initial configuration bundle used to construct a `SessionHandle` in `Starting` state.
pub(crate) struct SessionSpawnSpec {
    pub(crate) terminal_id: Uuid,
    pub(crate) workspace_id: Uuid,
    pub(crate) worktree_path: Option<String>,
    pub(crate) execution_root_key: String,
    pub(crate) cwd: String,
    pub(crate) relative_cwd: Option<String>,
    pub(crate) shell: String,
    pub(crate) explicit_shell: Option<String>,
    pub(crate) label: String,
    pub(crate) cols: u16,
    pub(crate) rows: u16,
    pub(crate) policy: TerminalPolicy,
}

/// Mutable metadata, retained natural-exit guards, and bounded scrollback protected by `SessionHandle::state`.
struct SessionState {
    info: TerminalSessionInfo,
    relative_cwd: Option<String>,
    explicit_shell: Option<String>,
    seq: u64,
    scrollback: ScrollbackBuffer,
    generation: u64,
    closed: bool,
    stopped_by_request: bool,
    retained_guards: Vec<ManagedProcessGuard>,
}

/// Thread-safe handle representing one managed terminal session across its create/restart/stop/close lifecycle.
pub(crate) struct SessionHandle {
    terminal_id: Uuid,
    workspace_id: Uuid,
    worktree_path: Option<String>,
    execution_root_key: String,
    policy: TerminalPolicy,
    state: Mutex<SessionState>,
    live: Mutex<Option<Arc<LivePty>>>,
    restart_lock: tokio::sync::Mutex<()>,
    subscribers: SubscriberHub,
    settled_notify: tokio::sync::Notify,
    reclaimed: AtomicBool,
    reclaimed_notify: tokio::sync::Notify,
    next_generation: AtomicU64,
}

impl SessionHandle {
    /// Creates a new session record in `Starting` state prior to spawning its OS PTY process.
    pub(crate) fn new(spec: SessionSpawnSpec) -> Arc<Self> {
        let now_ms = now_epoch_millis();
        let info = TerminalSessionInfo {
            terminal_id: spec.terminal_id,
            workspace_id: spec.workspace_id,
            worktree_path: spec.worktree_path.clone(),
            execution_root_key: spec.execution_root_key.clone(),
            cwd: spec.cwd,
            shell: spec.shell,
            label: spec.label,
            status: TerminalStatus::Starting,
            pid: None,
            exit_code: None,
            exit_signal: None,
            cols: spec.cols,
            rows: spec.rows,
            error: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        Arc::new(Self {
            terminal_id: spec.terminal_id,
            workspace_id: spec.workspace_id,
            worktree_path: spec.worktree_path,
            execution_root_key: spec.execution_root_key,
            policy: spec.policy,
            state: Mutex::new(SessionState {
                info,
                relative_cwd: spec.relative_cwd,
                explicit_shell: spec.explicit_shell,
                seq: 0,
                scrollback: ScrollbackBuffer::new(
                    spec.policy.scrollback_max_lines,
                    spec.policy.scrollback_max_bytes,
                ),
                generation: 0,
                closed: false,
                stopped_by_request: false,
                retained_guards: Vec::new(),
            }),
            live: Mutex::new(None),
            restart_lock: tokio::sync::Mutex::new(()),
            subscribers: SubscriberHub::new(
                spec.policy.subscriber_max_pending_bytes,
                spec.policy.backpressure_high_water_bytes,
                spec.policy.backpressure_low_water_bytes,
                spec.policy.backpressure_pause_max,
            ),
            settled_notify: tokio::sync::Notify::new(),
            reclaimed: AtomicBool::new(false),
            reclaimed_notify: tokio::sync::Notify::new(),
            next_generation: AtomicU64::new(1),
        })
    }

    /// Serializes concurrent restart attempts targeting the same terminal session.
    pub(crate) async fn lock_restart(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.restart_lock.lock().await
    }

    /// Returns the workspace identifier owning this terminal session.
    pub(crate) fn workspace_id(&self) -> Uuid {
        self.workspace_id
    }

    /// Returns the optional validated worktree path owning this terminal session.
    pub(crate) fn worktree_path(&self) -> Option<String> {
        self.worktree_path.clone()
    }

    /// Returns the normalized execution root key isolating this terminal's tab cap and deletion gate.
    pub(crate) fn execution_root_key(&self) -> &str {
        &self.execution_root_key
    }

    /// Returns the stored workspace-relative working directory specification used on restarts.
    pub(crate) fn relative_cwd(&self) -> Option<String> {
        self.state
            .lock()
            .expect("lock poisoned")
            .relative_cwd
            .clone()
    }

    /// Returns any explicit per-session shell override passed at creation time.
    pub(crate) fn explicit_shell(&self) -> Option<String> {
        self.state
            .lock()
            .expect("lock poisoned")
            .explicit_shell
            .clone()
    }

    /// Returns a cloned snapshot of the session's current metadata.
    pub(crate) fn info(&self) -> TerminalSessionInfo {
        self.state.lock().expect("lock poisoned").info.clone()
    }

    /// Returns whether this session currently occupies an active PTY slot (`starting` or `running`).
    pub(crate) fn is_active_pty(&self) -> bool {
        self.state
            .lock()
            .expect("lock poisoned")
            .info
            .status
            .is_active_pty()
    }

    /// Atomically transitions a stopped/exited/errored session into `Starting` to reserve a global PTY slot.
    pub(crate) fn reserve_restart_slot(&self) -> Result<(), RuntimeError> {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ));
        }
        if state.info.status.is_active_pty() {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::SpawnFailed("终端会话已在启动或运行中".into()),
            ));
        }
        state.info.status = TerminalStatus::Starting;
        state.info.pid = None;
        state.info.exit_code = None;
        state.info.exit_signal = None;
        state.info.error = None;
        state.info.updated_at = now_epoch_millis();
        Ok(())
    }

    /// Atomically captures a sequenced snapshot and registers a live subscriber without missing deltas.
    pub(crate) fn attach(&self) -> Result<TerminalSubscription, RuntimeError> {
        let state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ));
        }
        let (scrollback, truncated) = state
            .scrollback
            .tail_snapshot(self.policy.reconnect_snapshot_max_bytes);
        let snapshot = TerminalSnapshot {
            session: state.info.clone(),
            seq: state.seq,
            scrollback,
            truncated,
        };
        Ok(self.subscribers.subscribe(snapshot))
    }

    /// Detaches one subscriber by identifier without disturbing the running PTY.
    pub(crate) fn detach(&self, subscription_id: Uuid) {
        self.subscribers.detach(subscription_id);
    }

    /// Spawns a fresh OS PTY process for an interactive shell, delegating to `spawn_pty_with_launch`.
    pub(crate) fn spawn_pty(
        self: &Arc<Self>,
        canonical_cwd: &Path,
        shell: &str,
        emit_state_event: bool,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.spawn_pty_with_launch(
            canonical_cwd,
            PtyLaunchCommand {
                program: shell.to_string(),
                args: interactive_shell_args(shell, cfg!(windows)),
                extra_env: Vec::new(),
                temp_script: None,
            },
            emit_state_event,
        )
    }

    /// Spawns a fresh OS PTY process using `launch`, attaching process-tree reclamation and I/O threads.
    pub(crate) fn spawn_pty_with_launch(
        self: &Arc<Self>,
        canonical_cwd: &Path,
        launch: PtyLaunchCommand,
        emit_state_event: bool,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let (cols, rows) = self.read_dimensions_for_spawn()?;
        let shell_label = launch.program.clone();
        let spawned = open_and_spawn_pty_process(cols, rows, canonical_cwd, launch)?;

        let generation = self.next_generation.fetch_add(1, Ordering::AcqRel);
        let live = Arc::new(LivePty::new(
            generation,
            spawned.master,
            spawned.writer,
            spawned.killer,
            spawned.process_guard,
            spawned.temp_script,
        ));

        let (info, previous_live) = match self.commit_running_state_and_publish(
            generation,
            canonical_cwd,
            &shell_label,
            spawned.pid,
            Arc::clone(&live),
            emit_state_event,
        ) {
            Ok(committed) => committed,
            Err(error) => {
                live.force_terminate_tree();
                live.cleanup_temp_script();
                return Err(error);
            }
        };

        if let Some(previous) = previous_live {
            previous.force_terminate_tree();
            previous.cleanup_temp_script();
        }

        self.spawn_io_threads(Arc::clone(&live), spawned.reader, spawned.child);
        Ok(info)
    }

    /// Waits asynchronously until this session exits, errors, or is closed, returning `(info, cancelled)`.
    pub(crate) async fn wait_settled(&self) -> (TerminalSessionInfo, bool) {
        loop {
            let notified = self.settled_notify.notified();
            tokio::pin!(notified);
            // Register before inspecting state so a concurrent transition cannot drop the wakeup.
            notified.as_mut().enable();
            {
                let state = self.state.lock().expect("lock poisoned");
                if state.closed || !state.info.status.is_active_pty() {
                    return (state.info.clone(), state.stopped_by_request);
                }
            }
            notified.await;
        }
    }

    /// Transitions the session into `Error` state unless the session has already been closed.
    pub(crate) fn mark_error(&self, message: String) -> TerminalSessionInfo {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return state.info.clone();
        }
        state.info.status = TerminalStatus::Error;
        state.info.pid = None;
        state.info.error = Some(message);
        state.info.updated_at = now_epoch_millis();
        state.seq = state.seq.saturating_add(1);
        let session = state.info.clone();
        self.subscribers.publish(TerminalStreamEvent::StateChanged {
            session: session.clone(),
            seq: state.seq,
        });
        drop(state);
        self.settled_notify.notify_waiters();
        session
    }

    /// Writes validated UTF-8 bytes into the active PTY stdin without holding session metadata locks.
    pub(crate) fn write_bytes(&self, data: &[u8]) -> Result<(), RuntimeError> {
        let live = {
            let state = self.state.lock().expect("lock poisoned");
            if state.closed {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            if !state.info.status.is_active_pty() {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotRunning,
                ));
            }
            self.live.lock().expect("lock poisoned").clone()
        };
        let Some(live) = live else {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotRunning,
            ));
        };
        if !live.write_all(data)? {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotRunning,
            ));
        }
        Ok(())
    }

    /// Resizes the session's PTY dimensions and records the updated `{cols, rows}`.
    pub(crate) fn resize(&self, cols: u16, rows: u16) -> Result<TerminalSessionInfo, RuntimeError> {
        let (info, live) = {
            let mut state = self.state.lock().expect("lock poisoned");
            if state.closed {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            state.info.cols = cols;
            state.info.rows = rows;
            state.info.updated_at = now_epoch_millis();
            let live = self.live.lock().expect("lock poisoned").clone();
            (state.info.clone(), live)
        };

        if let Some(live) = live {
            live.resize(cols, rows);
        }
        Ok(info)
    }

    /// Clears the in-memory scrollback buffer and broadcasts `Cleared` to attached views under `state`.
    pub(crate) fn clear(&self) -> Result<(), RuntimeError> {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ));
        }
        state.scrollback.clear();
        state.seq = state.seq.saturating_add(1);
        self.subscribers.publish(TerminalStreamEvent::Cleared {
            terminal_id: self.terminal_id,
            seq: state.seq,
        });
        Ok(())
    }

    /// Gracefully stops the active PTY process and force-reclaims its OS process tree after `stop_grace_timeout`.
    /// Also reclaims any process-tree guards retained from prior natural shell exits.
    pub(crate) async fn stop(&self) -> Result<TerminalSessionInfo, RuntimeError> {
        let live = {
            let state = self.state.lock().expect("lock poisoned");
            if state.closed {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            self.live.lock().expect("lock poisoned").clone()
        };

        if let Some(live) = live {
            self.terminate_live_pty(&live).await;
        }
        self.reclaim_retained_guards().await;
        Ok(self.info())
    }

    /// Marks the session closed, terminates and reclaims any active or retained PTY process trees, and closes subscribers.
    pub(crate) async fn close(&self) {
        let live = {
            let mut state = self.state.lock().expect("lock poisoned");
            if state.closed {
                return;
            }
            state.closed = true;
            let live = self.live.lock().expect("lock poisoned").take();
            if live.is_some() {
                state.stopped_by_request = true;
            }
            state.seq = state.seq.saturating_add(1);
            self.subscribers.close_all(self.terminal_id, state.seq);
            live
        };
        self.settled_notify.notify_waiters();

        if let Some(live) = live {
            self.terminate_live_pty(&live).await;
        }
        self.reclaim_retained_guards().await;
        self.reclaimed.store(true, Ordering::Release);
        self.reclaimed_notify.notify_waiters();
    }

    /// Waits until an in-flight `close()` has finished reclaiming this session's OS process tree.
    pub(crate) async fn wait_reclaimed(&self) {
        loop {
            let notified = self.reclaimed_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.reclaimed.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    /// Reads the configured `{cols, rows}` for a new spawn, failing if the session was already closed.
    fn read_dimensions_for_spawn(&self) -> Result<(u16, u16), RuntimeError> {
        let state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ));
        }
        Ok((state.info.cols, state.info.rows))
    }

    /// Commits a newly spawned PTY generation into `Running` state, installs `live`, and publishes `StateChanged` under `state`.
    fn commit_running_state_and_publish(
        &self,
        generation: u64,
        canonical_cwd: &Path,
        shell: &str,
        pid: Option<u32>,
        live: Arc<LivePty>,
        emit_state_event: bool,
    ) -> Result<(TerminalSessionInfo, Option<Arc<LivePty>>), RuntimeError> {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ));
        }
        state.generation = generation;
        state.stopped_by_request = false;
        state.info.cwd = canonical_cwd.to_string_lossy().into_owned();
        state.info.shell = shell.to_string();
        state.info.status = TerminalStatus::Running;
        state.info.pid = pid;
        state.info.exit_code = None;
        state.info.exit_signal = None;
        state.info.error = None;
        state.info.updated_at = now_epoch_millis();
        state.seq = state.seq.saturating_add(1);
        let previous = self.live.lock().expect("lock poisoned").replace(live);
        let session = state.info.clone();
        if emit_state_event {
            self.subscribers.publish(TerminalStreamEvent::StateChanged {
                session: session.clone(),
                seq: state.seq,
            });
        }
        Ok((session, previous))
    }

    /// Retains a natural-exit `ManagedProcessGuard` until stop/restart/close/shutdown, or reclaims immediately if closed.
    fn retain_exited_guard(&self, guard: ManagedProcessGuard) {
        let reclaim_now = {
            let mut state = self.state.lock().expect("lock poisoned");
            if state.closed {
                true
            } else {
                state.retained_guards.push(guard);
                return;
            }
        };
        if reclaim_now {
            let _ = guard.terminate_tree();
            guard.mark_reaped();
        }
    }

    /// Terminates and reaps all process-tree guards retained from prior natural shell exits.
    async fn reclaim_retained_guards(&self) {
        let guards: Vec<ManagedProcessGuard> = {
            let mut state = self.state.lock().expect("lock poisoned");
            std::mem::take(&mut state.retained_guards)
        };
        if guards.is_empty() {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || {
            for guard in guards {
                let _ = guard.terminate_tree();
                guard.mark_reaped();
            }
        })
        .await;
    }

    /// Runs the bounded graceful-then-force-kill sequence for one `LivePty` generation.
    async fn terminate_live_pty(&self, live: &Arc<LivePty>) {
        if !live.is_exited() {
            let live_for_stop = Arc::clone(live);
            let backpressure = self.subscribers.reader_backpressure();
            let _ = tokio::task::spawn_blocking(move || {
                live_for_stop.initiate_graceful_stop();
                backpressure.wake_waiters();
            })
            .await;

            let exited_gracefully =
                tokio::time::timeout(self.policy.stop_grace_timeout, live.wait_exited())
                    .await
                    .is_ok();

            if !exited_gracefully {
                let live_for_kill = Arc::clone(live);
                let backpressure = self.subscribers.reader_backpressure();
                let _ = tokio::task::spawn_blocking(move || {
                    live_for_kill.force_terminate_tree();
                    backpressure.wake_waiters();
                })
                .await;
                let _ = tokio::time::timeout(FORCE_KILL_SETTLE_TIMEOUT, live.wait_exited()).await;
            }
        }

        // Guarantee any lingering grandchild inside the Job Object / PGID is reclaimed before returning.
        let live_for_cleanup = Arc::clone(live);
        let _ = tokio::task::spawn_blocking(move || {
            live_for_cleanup.force_terminate_tree();
        })
        .await;

        if !live.is_exited() {
            self.finish_generation(live.generation, None, Some("SIGKILL".into()), true);
            live.mark_exited();
        }
        live.cleanup_temp_script();
    }

    /// Launches the blocking reader, micro-batch coalescer, and child-waiter threads for one PTY generation.
    fn spawn_io_threads(
        self: &Arc<Self>,
        live: Arc<LivePty>,
        reader: Box<dyn Read + Send>,
        child: Box<dyn Child + Send + Sync>,
    ) {
        let short_id = self.terminal_id.simple().to_string()[..8].to_string();
        let (raw_tx, raw_rx) = mpsc::sync_channel::<Vec<u8>>(RAW_CHUNK_CHANNEL_DEPTH);
        spawn_reader_thread(
            &short_id,
            Arc::clone(&live),
            reader,
            raw_tx,
            self.subscribers.reader_backpressure(),
        );
        self.spawn_coalescer_thread(&short_id, Arc::clone(&live), raw_rx);
        self.spawn_waiter_thread(&short_id, live, child);
    }

    /// Launches the micro-batch UTF-8 coalescer thread converting raw PTY chunks into subscriber events.
    fn spawn_coalescer_thread(
        self: &Arc<Self>,
        short_id: &str,
        live: Arc<LivePty>,
        raw_rx: mpsc::Receiver<Vec<u8>>,
    ) {
        let session = Arc::clone(self);
        let batch_window = self.policy.micro_batch_window;
        let _ = std::thread::Builder::new()
            .name(format!("pamu-pty-batch-{short_id}"))
            .spawn(move || {
                let mut decoder = IncrementalUtf8Decoder::default();
                while let Ok(first) = raw_rx.recv() {
                    let mut batch = decoder.decode(&first);
                    let deadline = Instant::now() + batch_window;
                    while batch.len() < TERMINAL_MICRO_BATCH_MAX_BYTES {
                        let Some(remaining) = deadline.checked_duration_since(Instant::now())
                        else {
                            break;
                        };
                        match raw_rx.recv_timeout(remaining) {
                            Ok(next) => batch.push_str(&decoder.decode(&next)),
                            Err(mpsc::RecvTimeoutError::Timeout)
                            | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    if !batch.is_empty() {
                        session.push_output(live.generation, batch);
                    }
                }
                let trailing = decoder.finish();
                if !trailing.is_empty() {
                    session.push_output(live.generation, trailing);
                }
                live.mark_reader_done();
            });
    }

    /// Launches the child-waiter thread that drains final output and transitions the session to `Exited`.
    fn spawn_waiter_thread(
        self: &Arc<Self>,
        short_id: &str,
        live: Arc<LivePty>,
        mut child: Box<dyn Child + Send + Sync>,
    ) {
        let session = Arc::clone(self);
        let _ = std::thread::Builder::new()
            .name(format!("pamu-pty-wait-{short_id}"))
            .spawn(move || {
                let (exit_code, exit_signal) = match child.wait() {
                    Ok(status) => (
                        Some(status.exit_code() as i32),
                        status.signal().map(str::to_string),
                    ),
                    Err(_) => (None, None),
                };
                live.cleanup_temp_script();
                if let Some(retained_guard) = live.release_guard_after_exit() {
                    session.retain_exited_guard(retained_guard);
                }
                // Closing master triggers ConPTY final flush + EOF; release reader backpressure so trailing bytes drain cleanly.
                live.close_pty_handles();
                session.subscribers.wake_reader_for_drain();
                live.wait_reader_drained(READER_DRAIN_TIMEOUT);
                session.finish_generation(
                    live.generation,
                    exit_code,
                    exit_signal,
                    live.is_stop_requested(),
                );
                live.mark_exited();
            });
    }

    /// Appends one coalesced UTF-8 output batch to scrollback and fans it out atomically under `state`.
    fn push_output(&self, generation: u64, data: String) {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed || state.generation != generation {
            return;
        }
        state.scrollback.push(&data);
        state.seq = state.seq.saturating_add(1);
        self.subscribers.publish(TerminalStreamEvent::Output {
            terminal_id: self.terminal_id,
            seq: state.seq,
            data,
        });
    }

    /// Transitions the active generation to `Exited` and emits `StateChanged` atomically under `state`.
    fn finish_generation(
        &self,
        generation: u64,
        exit_code: Option<i32>,
        exit_signal: Option<String>,
        stopped_by_request: bool,
    ) {
        let mut state = self.state.lock().expect("lock poisoned");
        if state.closed || state.generation != generation {
            return;
        }
        if state.info.status == TerminalStatus::Exited {
            return;
        }
        state.info.status = TerminalStatus::Exited;
        state.info.pid = None;
        state.info.exit_code = exit_code;
        state.info.exit_signal = exit_signal;
        state.info.updated_at = now_epoch_millis();
        state.stopped_by_request = stopped_by_request;
        state.seq = state.seq.saturating_add(1);
        {
            let mut live_slot = self.live.lock().expect("lock poisoned");
            if live_slot
                .as_ref()
                .is_some_and(|current| current.generation == generation)
            {
                *live_slot = None;
            }
        }
        let session = state.info.clone();
        self.subscribers.publish(TerminalStreamEvent::StateChanged {
            session,
            seq: state.seq,
        });
        drop(state);
        self.settled_notify.notify_waiters();
    }
}
