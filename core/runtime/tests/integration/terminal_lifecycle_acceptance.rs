//! Four-class capacity and boundary acceptance regression matrix for integrated terminals.
//! Complements `terminal_pty_acceptance.rs` by covering:
//! 1. Concurrency caps (exact 4/workspace, exact 8/global, over-limit 5 & 9 without evicting
//!    existing sessions, exited-vs-active global slot semantics, and full slot/label recovery).
//! 2. Exact 10,000-line and exact 4 MiB scrollback limits + +1 line / +1 byte eviction landing
//!    inside 3-byte CJK UTF-8, CSI color/cursor sequences, and OSC BEL/ST sequences with zero
//!    garbled replay, plus exact 64 KiB vs 64 KiB + 1 byte real-PTY write enforcement.
//! 3. High-volume real-PTY flood triggering 256 KiB slow-subscriber `ResyncRequired` resync while
//!    proving concurrent Agent conversation timeline projection events remain completely unblocked.
//! 4. Host 15-second exit watchdog reclamation (`reclaim_all_managed_processes`) killing live PTY
//!    shells and grandchildren with zero orphans even if `services.runtime.shutdown()` is bypassed.
#![allow(clippy::disallowed_methods)]

use crate::common;

use std::{
    fs,
    path::Path,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use pamu_adapter_support::process::reclaim_all_managed_processes;
use pamu_agent_runtime::{
    CommandFailureCode, MAX_ACTIVE_TERMINALS_GLOBAL, MAX_TERMINALS_PER_EXECUTION_ROOT,
    RuntimeError, RuntimeServices, RuntimeServicesOptions, ScrollbackBuffer,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalPolicy,
    TerminalSubscription,
    model::{
        ProviderAuthStatus, ProviderCapabilities, ProviderDescription, ProviderSettings,
        ProviderStatus, ThreadChange, TurnStatus,
    },
    terminal::{CreateTerminalInput, TerminalStatus, TerminalStreamEvent},
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
use tokio::sync::{RwLock, mpsc};
use uuid::Uuid;

/// Coordinates process-wide reclamation in the watchdog test with concurrent real-PTY tests in this binary.
fn process_registry_lock() -> &'static RwLock<()> {
    static LOCK: OnceLock<RwLock<()>> = OnceLock::new();
    LOCK.get_or_init(|| RwLock::new(()))
}

/// Returns a deterministic fast shell available on the current test OS (`cmd.exe` on Windows, `/bin/sh` on Unix).
fn test_shell() -> String {
    if cfg!(windows) {
        "cmd.exe".to_string()
    } else {
        "/bin/sh".to_string()
    }
}

/// Returns the native line ending for sending commands to the test shell.
fn nl() -> &'static str {
    if cfg!(windows) { "\r\n" } else { "\n" }
}

/// Opens a fresh `RuntimeServices` bundle backed by a temporary SQLite database with the given providers and policy.
fn open_services(
    db_dir: &Path,
    providers: Vec<Arc<dyn ProviderAdapter>>,
    terminal: TerminalPolicy,
) -> RuntimeServices {
    RuntimeServices::open_with_options(
        &db_dir.join("agent.sqlite3"),
        providers,
        RuntimeServicesOptions {
            terminal,
            ..RuntimeServicesOptions::default()
        },
    )
    .expect("runtime services must open cleanly")
}

/// Builds a standard `CreateTerminalInput` targeting `workspace_id` using the deterministic test shell.
fn shell_input(workspace_id: Uuid) -> CreateTerminalInput {
    CreateTerminalInput {
        workspace_id,
        worktree_path: None,
        cwd: None,
        shell: Some(test_shell()),
        label: None,
        cols: Some(120),
        rows: Some(30),
    }
}

/// Drains stream events from `sub` until accumulated output contains `needle` or `timeout` expires.
async fn wait_for_output_contains(
    sub: &mut TerminalSubscription,
    needle: &str,
    timeout: Duration,
) -> String {
    let mut accumulated = sub.snapshot.scrollback.clone();
    if accumulated.contains(needle) {
        return accumulated;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, sub.recv()).await {
            Ok(Some(TerminalStreamEvent::Output { data, .. })) => {
                accumulated.push_str(&data);
                if accumulated.contains(needle) {
                    return accumulated;
                }
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break,
        }
    }
    accumulated
}

/// Waits until `sub` observes `TerminalStatus::Exited` and returns `(exit_code, exit_signal)`.
async fn wait_for_exited(
    sub: &mut TerminalSubscription,
    timeout: Duration,
) -> (Option<i32>, Option<String>) {
    if sub.snapshot.session.status == TerminalStatus::Exited {
        return (
            sub.snapshot.session.exit_code,
            sub.snapshot.session.exit_signal.clone(),
        );
    }
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, sub.recv()).await {
            Ok(Some(TerminalStreamEvent::StateChanged { session, .. }))
                if session.status == TerminalStatus::Exited =>
            {
                return (session.exit_code, session.exit_signal);
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break,
        }
    }
    panic!("timed out waiting for terminal session to exit");
}

/// Reports whether an OS process with `pid` is still alive.
fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let output = std::process::Command::new("tasklist")
            .args(["/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")])
            .output()
            .expect("tasklist must execute on Windows");
        let text = String::from_utf8_lossy(&output.stdout);
        text.contains(&format!("\"{pid}\""))
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success())
    }
}

/// Waits up to `timeout` for a grandchild PID file to appear and parse to a positive integer.
async fn wait_for_pid_file(path: &Path, timeout: Duration) -> u32 {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if let Ok(content) = fs::read_to_string(path)
            && let Ok(pid) = content.trim().parse::<u32>()
            && pid > 0
        {
            return pid;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for pid file at {}", path.display());
}

/// Waits up to `timeout` for `pid` to disappear from the OS process table.
async fn wait_until_pid_dead(pid: u32, timeout: Duration) {
    let deadline = tokio::time::Instant::now() + timeout;
    while is_pid_alive(pid) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        !is_pid_alive(pid),
        "expected process {pid} to be completely reclaimed"
    );
}

/// Streaming test provider emitting ordered text deltas so tests can verify Agent conversation
/// projection consumption remains unblocked during heavy real-PTY terminal output floods.
struct StreamingConversationProvider;

impl ProviderAdapter for StreamingConversationProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "terminal-flood-isolation",
            name: "Terminal Flood Isolation",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Isolation".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            for idx in 1..=12 {
                                let _ = evt_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: format!("对话片段-{idx} "),
                                    })
                                    .await;
                                tokio::time::sleep(Duration::from_millis(5)).await;
                            }
                            let _ = evt_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies four-class concurrency bounds (exact 4/workspace & 8/global, over-limit 5 & 9 without
/// evicting existing sessions, exited-session slot semantics, restart cap enforcement, and clean
/// slot & smallest-label recovery after closing tabs).
#[tokio::test]
async fn four_class_concurrency_caps_exited_semantics_and_recovery() {
    let _guard = process_registry_lock().read().await;
    let db_dir = tempfile::tempdir().unwrap();
    let ws_root = tempfile::tempdir().unwrap();
    let dir1 = ws_root.path().join("alpha");
    let dir2 = ws_root.path().join("beta");
    let dir3 = ws_root.path().join("gamma");
    fs::create_dir_all(&dir1).unwrap();
    fs::create_dir_all(&dir2).unwrap();
    fs::create_dir_all(&dir3).unwrap();

    let services = open_services(db_dir.path(), Vec::new(), TerminalPolicy::default());
    let ws1 = services.runtime.register_workspace(dir1).await.unwrap();
    let ws2 = services.runtime.register_workspace(dir2).await.unwrap();
    let ws3 = services.runtime.register_workspace(dir3).await.unwrap();

    // Fill ws1 to exact limit (4) and verify stable sequential labels.
    let mut ws1_sessions = Vec::new();
    for _ in 0..MAX_TERMINALS_PER_EXECUTION_ROOT {
        ws1_sessions.push(
            services
                .terminals
                .create(shell_input(ws1.id), None)
                .await
                .unwrap(),
        );
    }
    assert_eq!(
        ws1_sessions
            .iter()
            .map(|s| s.label.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha", "alpha 2", "alpha 3", "alpha 4"]
    );

    // Over workspace limit (5th tab) rejected without harming existing 4 running tabs.
    let ws_over = services
        .terminals
        .create(shell_input(ws1.id), None)
        .await
        .unwrap_err();
    assert!(matches!(
        ws_over,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::ExecutionRootLimitReached)
    ));
    assert_eq!(
        ws_over.code(),
        CommandFailureCode::TerminalExecutionRootLimitReached
    );

    // Fill ws2 to exact limit (4) -> global active reaches exact cap (8).
    let mut ws2_sessions = Vec::new();
    for _ in 0..MAX_TERMINALS_PER_EXECUTION_ROOT {
        ws2_sessions.push(
            services
                .terminals
                .create(shell_input(ws2.id), None)
                .await
                .unwrap(),
        );
    }
    assert_eq!(
        services.terminals.list(None).len(),
        MAX_ACTIVE_TERMINALS_GLOBAL
    );

    // Over global limit (9th active PTY) rejected cleanly without evicting existing 8.
    let global_over = services
        .terminals
        .create(shell_input(ws3.id), None)
        .await
        .unwrap_err();
    assert!(matches!(
        global_over,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::GlobalLimitReached)
    ));
    assert_eq!(
        global_over.code(),
        CommandFailureCode::TerminalGlobalLimitReached
    );

    // Exiting ws1[0] frees both 1 per-execution-root active PTY slot and 1 global active PTY slot.
    let mut exit_sub = services
        .terminals
        .attach(ws1_sessions[0].terminal_id)
        .unwrap();
    services
        .terminals
        .write(ws1_sessions[0].terminal_id, format!("exit 0{}", nl()))
        .await
        .unwrap();
    let (exit_code, _) = wait_for_exited(&mut exit_sub, Duration::from_secs(10)).await;
    assert_eq!(exit_code, Some(0));
    drop(exit_sub);

    // Exited tab does NOT count against ws1's 4-active-PTY execution-root cap, so ws1 can spawn a 4th active PTY.
    let ws1_fifth = services
        .terminals
        .create(shell_input(ws1.id), None)
        .await
        .unwrap();
    assert_eq!(ws1_fifth.status, TerminalStatus::Running);
    assert_eq!(ws1_fifth.label, "alpha 5");

    // Restarting exited ws1[0] while ws1 already has 4 active PTYs must fail with ExecutionRootLimitReached
    // without corrupting ws1[0]'s preserved Exited state.
    let restart_ws_over = services
        .terminals
        .restart(ws1_sessions[0].terminal_id, None)
        .await
        .unwrap_err();
    assert!(matches!(
        restart_ws_over,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::ExecutionRootLimitReached)
    ));
    let preserved = services
        .terminals
        .attach(ws1_sessions[0].terminal_id)
        .unwrap();
    assert_eq!(preserved.snapshot.session.status, TerminalStatus::Exited);
    assert_eq!(preserved.snapshot.session.exit_code, Some(0));
    drop(preserved);

    // Close ws1_fifth to free 1 slot in ws1 and 1 global slot, then fill global active to 8 via ws3.
    services
        .terminals
        .close(ws1_fifth.terminal_id)
        .await
        .unwrap();
    let ws3_session = services
        .terminals
        .create(shell_input(ws3.id), None)
        .await
        .unwrap();
    assert_eq!(ws3_session.status, TerminalStatus::Running);

    // Restarting exited ws1[0] while ws1 has 3 active PTYs but global active == 8 must hit GlobalLimitReached.
    let restart_over = services
        .terminals
        .restart(ws1_sessions[0].terminal_id, None)
        .await
        .unwrap_err();
    assert!(matches!(
        restart_over,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::GlobalLimitReached)
    ));
    let preserved_global = services
        .terminals
        .attach(ws1_sessions[0].terminal_id)
        .unwrap();
    assert_eq!(
        preserved_global.snapshot.session.status,
        TerminalStatus::Exited
    );
    assert_eq!(preserved_global.snapshot.session.exit_code, Some(0));
    drop(preserved_global);

    // Closing one ws2 session frees a global slot -> restarting exited ws1[0] now succeeds!
    services
        .terminals
        .close(ws2_sessions[0].terminal_id)
        .await
        .unwrap();
    let restarted = services
        .terminals
        .restart(ws1_sessions[0].terminal_id, None)
        .await
        .unwrap();
    assert_eq!(restarted.status, TerminalStatus::Running);
    assert_eq!(restarted.exit_code, None);

    // Closing ws1[1] ("alpha 2") frees a workspace slot -> creating a new tab in ws1 recovers & reuses "alpha 2".
    services
        .terminals
        .close(ws1_sessions[1].terminal_id)
        .await
        .unwrap();
    let recovered = services
        .terminals
        .create(shell_input(ws1.id), None)
        .await
        .unwrap();
    assert_eq!(recovered.label, "alpha 2");
    assert_eq!(recovered.status, TerminalStatus::Running);

    services.terminals.shutdown_all().await;
    assert!(services.terminals.list(None).is_empty());
}

/// Verifies exact 10,000-line and exact 4 MiB scrollback boundaries with +1 line / +1 byte eviction
/// landing inside 3-byte CJK UTF-8, CSI color/cursor sequences, and OSC BEL/ST sequences, plus exact
/// 64 KiB vs 64 KiB + 1 byte real-PTY write bounds and writes to exited sessions.
#[tokio::test]
async fn four_class_scrollback_and_write_limits_with_cjk_ansi_replay_integrity() {
    let _guard = process_registry_lock().read().await;
    assert_eq!(TERMINAL_SCROLLBACK_MAX_LINES, 10_000);
    assert_eq!(TERMINAL_SCROLLBACK_MAX_BYTES, 4 * 1024 * 1024);
    assert_eq!(TERMINAL_MAX_WRITE_BYTES, 64 * 1024);

    // 1. Exact 10,000 lines containing CJK + CSI color/cursor + OSC title -> zero truncation.
    let mut line_buf =
        ScrollbackBuffer::new(TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SCROLLBACK_MAX_BYTES);
    for idx in 1..=TERMINAL_SCROLLBACK_MAX_LINES {
        line_buf.push(&format!(
            "\x1b[38;5;45m行{idx:05}\x1b[0m\x1b[1;1H\x1b]0;标题{idx}\x07\n"
        ));
    }
    assert_eq!(line_buf.line_count(), TERMINAL_SCROLLBACK_MAX_LINES);
    assert!(!line_buf.truncated());
    let (exact_lines, exact_lines_trunc) = line_buf.snapshot();
    assert!(!exact_lines_trunc);
    assert!(exact_lines.contains("行00001"));
    assert!(exact_lines.contains("行10000"));
    assert!(!exact_lines.contains('\u{FFFD}'));

    // +1 line evicts line 1 cleanly while keeping lines 2..=10,001 intact with zero garbled UTF-8/ANSI.
    line_buf.push("\x1b[32m行10001-尾部中文\x1b[0m\n");
    assert_eq!(line_buf.line_count(), TERMINAL_SCROLLBACK_MAX_LINES);
    assert!(line_buf.truncated());
    let (over_lines, over_lines_trunc) = line_buf.snapshot();
    assert!(over_lines_trunc);
    assert!(!over_lines.contains("行00001"));
    assert!(over_lines.starts_with("\x1b[38;5;45m行00002"));
    assert!(over_lines.ends_with("\x1b[32m行10001-尾部中文\x1b[0m\n"));
    assert!(!over_lines.contains('\u{FFFD}'));

    // 2. Exact 4 MiB (4,194,304 bytes) containing CJK + CSI/OSC -> zero truncation.
    let tail_marker = "\x1b[38;2;255;128;0m中文色彩\x1b[12;34H\x1b]0;终端窗口\x07END";
    let mut exact_4m =
        ScrollbackBuffer::new(TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SCROLLBACK_MAX_BYTES);
    exact_4m.push(&"P".repeat(TERMINAL_SCROLLBACK_MAX_BYTES - tail_marker.len()));
    exact_4m.push(tail_marker);
    assert_eq!(exact_4m.len_bytes(), TERMINAL_SCROLLBACK_MAX_BYTES);
    assert!(!exact_4m.truncated());
    let (exact_4m_snap, exact_4m_trunc) = exact_4m.snapshot();
    assert!(!exact_4m_trunc);
    assert!(exact_4m_snap.ends_with(tail_marker));

    // 3. Over 4 MiB (+1 byte) with cut landing directly inside:
    //    (a) 3-byte CJK char ("中"), (b) CSI color, (c) CSI cursor move, (d) OSC BEL, (e) OSC ST.
    let boundary_cases: [(&str, &str, &str); 5] = [
        ("cjk_split", "中文保留", "文保留"),
        ("csi_color_split", "\x1b[38;5;196m色彩正文", "色彩正文"),
        ("csi_cursor_split", "\x1b[12;34H光标正文", "光标正文"),
        ("osc_bel_split", "\x1b]0;中文标题\x07BEL正文", "BEL正文"),
        ("osc_st_split", "\x1b]0;ST标题\x1b\\ST正文", "ST正文"),
    ];
    for (name, boundary_seq, expected_prefix) in boundary_cases {
        let mut buf =
            ScrollbackBuffer::new(TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SCROLLBACK_MAX_BYTES);
        // Place `boundary_seq` right at byte offset 0 so pushing +1 byte past 4 MiB cuts at byte index 1
        // (strictly inside the multi-byte char or escape sequence!).
        buf.push(boundary_seq);
        let filler_len = TERMINAL_SCROLLBACK_MAX_BYTES - boundary_seq.len();
        buf.push(&"Z".repeat(filler_len));
        assert_eq!(
            buf.len_bytes(),
            TERMINAL_SCROLLBACK_MAX_BYTES,
            "case {name}: expected exact 4 MiB before +1 byte overflow"
        );
        assert!(!buf.truncated());

        // Trigger +1 byte overflow -> min_drop = 1 lands right inside `boundary_seq`.
        buf.push("!");
        assert!(buf.truncated(), "case {name}: must mark truncated");
        assert!(buf.len_bytes() <= TERMINAL_SCROLLBACK_MAX_BYTES);
        let (snap, _) = buf.snapshot();
        assert!(
            !snap.contains('\u{FFFD}'),
            "case {name}: must never produce U+FFFD"
        );
        assert!(
            snap.starts_with(expected_prefix),
            "case {name}: expected clean replay start {expected_prefix:?}, got {:?}",
            &snap[..snap.len().min(32)]
        );
        assert!(snap.ends_with('!'));
    }

    // 4. Real PTY exact 64 KiB write accepted vs 64 KiB + 1 byte rejected, and exited write rejected.
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = open_services(db_dir.path(), Vec::new(), TerminalPolicy::default());
    let ws = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();
    let session = services
        .terminals
        .create(shell_input(ws.id), None)
        .await
        .unwrap();

    // 64 KiB + 1 byte rejected immediately at validation boundary.
    let over_write = services
        .terminals
        .write(
            session.terminal_id,
            "x".repeat(TERMINAL_MAX_WRITE_BYTES + 1),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        over_write,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::WriteTooLarge)
    ));
    assert_eq!(over_write.code(), CommandFailureCode::TerminalWriteTooLarge);

    // Exact 64 KiB valid UTF-8 write is accepted by the validation boundary (non-blocking comment/spaces).
    let exact_payload = " ".repeat(TERMINAL_MAX_WRITE_BYTES);
    services
        .terminals
        .write(session.terminal_id, exact_payload)
        .await
        .unwrap();

    // After stopping, writing to the exited session returns `TerminalNotRunning`.
    let stopped = services.terminals.stop(session.terminal_id).await.unwrap();
    assert_eq!(stopped.status, TerminalStatus::Exited);
    let after_stop_write = services
        .terminals
        .write(session.terminal_id, format!("echo nope{}", nl()))
        .await
        .unwrap_err();
    assert!(matches!(
        after_stop_write,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::NotRunning)
    ));

    services.terminals.shutdown_all().await;
}

/// Verifies that a sustained high-speed real-PTY flood triggering 256 KiB slow-subscriber backpressure
/// resync NEVER blocks or drops live Agent conversation timeline projection events on the same services.runtime.
#[tokio::test]
async fn real_pty_flood_256kib_backpressure_isolates_agent_conversation_projection() {
    let _guard = process_registry_lock().read().await;
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let provider: Arc<dyn ProviderAdapter> = Arc::new(StreamingConversationProvider);
    let services = open_services(db_dir.path(), vec![provider], TerminalPolicy::default());
    let ws = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    // Set up an Agent thread and subscribe to its live conversation projection stream.
    let thread_id =
        common::new_thread(&services.runtime, ws_dir.path(), "terminal-flood-isolation").await;
    let mut thread_sub = services.runtime.subscribe(thread_id).await.unwrap();

    // Prepare a real PTY flood script emitting > 400 KiB of unique CJK + ANSI lines.
    let flood_js = ws_dir.path().join("flood_isolation.cjs");
    fs::write(
        &flood_js,
        r#"
let i = 0;
function pump() {
  let chunk = "";
  for (let j = 0; j < 200 && i < 7000; j++, i++) {
    chunk += `\x1b[36mFLOOD_${String(i).padStart(5, "0")}_中文刷屏_${(i * 4999) % 100000}\x1b[0m\n`;
  }
  process.stdout.write(chunk);
  if (i < 7000) {
    setTimeout(pump, 1);
  } else {
    process.stdout.write("ISOLATION_FLOOD_DONE\n");
  }
}
pump();
"#,
    )
    .unwrap();

    let session = services
        .terminals
        .create(shell_input(ws.id), None)
        .await
        .unwrap();
    let mut slow_sub = services.terminals.attach(session.terminal_id).unwrap();
    let dropped_mid_flood = services.terminals.attach(session.terminal_id).unwrap();
    let mut fast_sub = services.terminals.attach(session.terminal_id).unwrap();

    // Start the terminal flood AND immediately drop one subscriber mid-stream (Interrupted category).
    services
        .terminals
        .write(
            session.terminal_id,
            format!("node flood_isolation.cjs{}", nl()),
        )
        .await
        .unwrap();
    drop(dropped_mid_flood);

    // Drain `fast_sub` concurrently while the Agent turn runs so the fast observer stays below
    // the 256 KiB backpressure bound instead of stalling behind the turn and entering `ResyncRequired`.
    let fast_watcher = tokio::spawn(async move {
        wait_for_output_contains(
            &mut fast_sub,
            "ISOLATION_FLOOD_DONE",
            Duration::from_secs(15),
        )
        .await
    });

    // WHILE the PTY is actively flooding output and overflowing `slow_sub`, run an Agent turn and
    // verify its contiguous timeline projection stream completes promptly without blocking!
    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(thread_id, turn_id, "verify conversation isolation".into())
        .await
        .unwrap();

    let saw_text_delta = AtomicBool::new(false);
    let finished_change = common::next_change(&mut thread_sub, Duration::from_secs(8), |change| {
        if matches!(
            change,
            ThreadChange::TextDelta { .. } | ThreadChange::TurnItemUpserted { .. }
        ) {
            saw_text_delta.store(true, Ordering::Relaxed);
        }
        matches!(
            change,
            ThreadChange::TurnState {
                turn_id: id,
                status: TurnStatus::Completed,
                ..
            } if *id == turn_id
        )
    })
    .await;
    assert!(matches!(
        finished_change,
        ThreadChange::TurnState {
            status: TurnStatus::Completed,
            ..
        }
    ));
    assert!(
        saw_text_delta.load(Ordering::Relaxed),
        "conversation timeline must stream items during PTY flood"
    );
    assert_eq!(
        common::wait_turn_terminal(&services.runtime, thread_id, turn_id).await,
        TurnStatus::Completed
    );

    // Confirm the concurrent fast terminal observer received the end marker without lagging.
    let fast_out = fast_watcher
        .await
        .expect("fast terminal observer task must not panic");
    assert!(fast_out.contains("ISOLATION_FLOOD_DONE"));

    // Confirm the unread slow subscriber received `ResyncRequired` (> 256 KiB) and recovers cleanly via re-attach.
    let mut saw_resync = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(500), slow_sub.recv()).await {
            Ok(Some(TerminalStreamEvent::ResyncRequired { dropped_bytes, .. })) => {
                assert!(dropped_bytes > TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES);
                saw_resync = true;
                break;
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break,
        }
    }
    assert!(
        saw_resync,
        "slow subscriber must observe ResyncRequired under flood"
    );

    let resynced = services.terminals.attach(session.terminal_id).unwrap();
    assert!(
        resynced.snapshot.scrollback.len() <= TERMINAL_RECONNECT_SNAPSHOT_MAX_BYTES,
        "reconnect snapshot must stay within 128 KiB tail cap, got {} bytes",
        resynced.snapshot.scrollback.len()
    );
    assert!(resynced.snapshot.truncated);
    assert!(
        resynced
            .snapshot
            .scrollback
            .contains("ISOLATION_FLOOD_DONE")
    );
    assert!(!resynced.snapshot.scrollback.contains('\u{FFFD}'));

    drop(resynced);
    drop(slow_sub);
    drop(thread_sub);
    services.runtime.shutdown().await;
}

/// Simulates the desktop host's 15-second exit watchdog path (`exit.rs` calling
/// `reclaim_all_managed_processes` directly when shutdown stalls) and proves both live PTY shells
/// and nested grandchildren are terminated with zero orphan processes.
#[tokio::test]
async fn watchdog_reclamation_reclaims_pty_shell_and_grandchild_without_runtime_shutdown() {
    let _guard = process_registry_lock().write().await;
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = open_services(db_dir.path(), Vec::new(), TerminalPolicy::default());
    let ws = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    let spawner_js = ws_dir.path().join("watchdog_grandchild.cjs");
    fs::write(
        &spawner_js,
        r#"
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const outFile = process.argv[2];
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], { stdio: "ignore" });
fs.writeFileSync(outFile, String(grand.pid));
setInterval(() => {}, 60000);
"#,
    )
    .unwrap();

    let session = services
        .terminals
        .create(shell_input(ws.id), None)
        .await
        .unwrap();
    let shell_pid = session.pid.expect("spawned shell must expose pid");
    let pid_file = ws_dir.path().join("watchdog.pid");
    services
        .terminals
        .write(
            session.terminal_id,
            format!("node watchdog_grandchild.cjs watchdog.pid{}", nl()),
        )
        .await
        .unwrap();

    let grandchild_pid = wait_for_pid_file(&pid_file, Duration::from_secs(10)).await;
    assert!(is_pid_alive(shell_pid));
    assert!(is_pid_alive(grandchild_pid));

    // Trigger the exact global process-tree reclamation helper invoked by the 15-second exit watchdog
    // in `apps/desktop/src-tauri/src/exit.rs` without calling `services.runtime.shutdown()` first.
    let reclaimed = reclaim_all_managed_processes();
    assert!(
        reclaimed >= 1,
        "watchdog reclamation must terminate the registered PTY process tree"
    );
    wait_until_pid_dead(shell_pid, Duration::from_secs(5)).await;
    wait_until_pid_dead(grandchild_pid, Duration::from_secs(5)).await;

    // Subsequent runtime cleanup remains completely safe and idempotent.
    services.terminals.shutdown_all().await;
}
