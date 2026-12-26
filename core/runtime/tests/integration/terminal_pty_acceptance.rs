//! Real-PTY integration and four-class boundary acceptance tests for the Integrated Terminal.
//! Verifies real shell lifecycle, CJK UTF-8 echo, resize, exit codes (0 & non-zero), restart,
//! invalid/out-of-boundary cwd rejection, write-lease non-blocking, 4/workspace & 8/global caps,
//! exact 10,000-line / 4 MiB scrollback eviction safety, 256 KiB slow-subscriber resync under real
//! PTY flood, and OS process-tree zero-orphan reclamation on stop, close, and `shutdown_all`.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]

use std::{fs, path::Path, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    CommandFailureCode, MAX_ACTIVE_TERMINALS_GLOBAL, MAX_TERMINALS_PER_EXECUTION_ROOT,
    RuntimeError, RuntimeServices, RuntimeServicesOptions, ScrollbackBuffer,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_SCROLLBACK_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_LINES,
    TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalPolicy, TerminalSubscription,
    terminal::{CreateTerminalInput, TerminalStatus, TerminalStreamEvent},
};
use uuid::Uuid;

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

/// Opens a fresh `RuntimeServices` bundle backed by a temporary SQLite database with custom terminal policy.
fn open_services(db_dir: &Path, terminal_policy: TerminalPolicy) -> RuntimeServices {
    pamu_agent_runtime::RuntimeBuilder::new(
        db_dir.join("agent.sqlite3"),
        Vec::<Arc<dyn pamu_provider_api::ProviderAdapter>>::new(),
    )
    .services_options(RuntimeServicesOptions {
        terminal: terminal_policy,
        ..RuntimeServicesOptions::default()
    })
    .build_services()
    .expect("runtime services must open cleanly")
}

/// Drains live stream events from `sub` until `predicate` matches accumulated output or timeout expires.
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

/// Waits until `sub` observes a `StateChanged` event with `TerminalStatus::Exited` and returns `(exit_code, exit_signal)`.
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
    panic!("timed out waiting for terminal session to transition to Exited");
}

/// Checks whether an OS process with `pid` is still alive.
fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        // Query via Windows tasklist/OpenProcess using std::process or FFI? Keep dependency-free:
        // `cmd /c` is slow; use `pamu_adapter_support` or `tasklist /FI "PID eq ..."`?
        // Actually `powershell`/`tasklist` is fine for a handful of assertions, or PowerShell-free `tasklist /NH /FI "PID eq N"`.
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

/// Waits up to `timeout` for a marker file written by a shell grandchild to appear and contain a valid PID.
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
    panic!(
        "timed out waiting for grandchild pid file at {}",
        path.display()
    );
}

/// Waits up to `timeout` for `pid` to disappear from the OS process table.
async fn wait_until_pid_dead(pid: u32, timeout: Duration) {
    let deadline = tokio::time::Instant::now() + timeout;
    while is_pid_alive(pid) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        !is_pid_alive(pid),
        "expected process {pid} to be reclaimed with zero orphans"
    );
}

/// Verifies full real-PTY lifecycle: create, English + CJK UTF-8 echo, resize, clean exit (0),
/// restart in place, non-zero exit (42), explicit stop, clear, and close.
#[tokio::test]
async fn real_pty_lifecycle_utf8_cjk_resize_exit_codes_stop_and_restart() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = open_services(db_dir.path(), TerminalPolicy::default());
    let workspace = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    // 1. Create real PTY session in the registered workspace.
    let created = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: Some(100),
                rows: Some(30),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(created.status, TerminalStatus::Running);
    assert!(created.pid.is_some());
    assert_eq!(created.cols, 100);
    assert_eq!(created.rows, 30);

    // 2. Attach and verify English + CJK UTF-8 echo (force UTF-8 codepage on Windows cmd.exe).
    let mut sub = services.terminals.attach(created.terminal_id).unwrap();
    let echo_cmd = if cfg!(windows) {
        format!("chcp 65001 >nul && echo PAMU_OK_中文测试{}", nl())
    } else {
        format!("echo PAMU_OK_中文测试{}", nl())
    };
    services
        .terminals
        .write(created.terminal_id, echo_cmd)
        .await
        .unwrap();
    let output =
        wait_for_output_contains(&mut sub, "PAMU_OK_中文测试", Duration::from_secs(10)).await;
    assert!(
        output.contains("PAMU_OK_中文测试"),
        "expected CJK UTF-8 echo in PTY output, got: {output:?}"
    );

    // 3. Resize PTY grid and verify persisted metadata.
    let resized = services
        .terminals
        .resize(created.terminal_id, 120, 40)
        .await
        .unwrap();
    assert_eq!(resized.cols, 120);
    assert_eq!(resized.rows, 40);

    // 4. Clean exit (exitCode = 0) preserves scrollback and reports exact code 0.
    services
        .terminals
        .write(created.terminal_id, format!("exit 0{}", nl()))
        .await
        .unwrap();
    let (exit_code, _) = wait_for_exited(&mut sub, Duration::from_secs(10)).await;
    assert_eq!(exit_code, Some(0));

    let reattached = services.terminals.attach(created.terminal_id).unwrap();
    assert_eq!(reattached.snapshot.session.status, TerminalStatus::Exited);
    assert_eq!(reattached.snapshot.session.exit_code, Some(0));
    assert!(reattached.snapshot.scrollback.contains("PAMU_OK_中文测试"));
    drop(reattached);

    // 5. Restart in place and verify non-zero exit code (42).
    let restarted = services
        .terminals
        .restart(created.terminal_id, None)
        .await
        .unwrap();
    assert_eq!(restarted.status, TerminalStatus::Running);
    assert_eq!(restarted.exit_code, None);
    assert!(restarted.pid.is_some());

    services
        .terminals
        .write(created.terminal_id, format!("exit 42{}", nl()))
        .await
        .unwrap();
    let (nonzero_code, _) = wait_for_exited(&mut sub, Duration::from_secs(10)).await;
    assert_eq!(nonzero_code, Some(42));

    // 6. Restart again, test explicit `stop()`, verify `Exited` state + `clear()`, then `close()`.
    let _ = services
        .terminals
        .restart(created.terminal_id, None)
        .await
        .unwrap();
    let stopped = services.terminals.stop(created.terminal_id).await.unwrap();
    assert_eq!(stopped.status, TerminalStatus::Exited);

    services.terminals.clear(created.terminal_id).unwrap();
    let after_clear = services.terminals.attach(created.terminal_id).unwrap();
    assert!(after_clear.snapshot.scrollback.is_empty());
    drop(after_clear);
    drop(sub);

    services.terminals.close(created.terminal_id).await.unwrap();
    assert!(services.terminals.list(Some(workspace.id)).is_empty());
}

/// Verifies invalid/out-of-boundary `cwd`, missing workspace directories, invalid resize dimensions,
/// and 64 KiB write upper bound enforcement.
#[tokio::test]
async fn rejects_invalid_cwd_out_of_boundary_paths_and_oversized_writes() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let sub_dir = ws_dir.path().join("sub");
    let dot_git = ws_dir.path().join(".git");
    let plain_file = ws_dir.path().join("readme.txt");
    fs::create_dir_all(&sub_dir).unwrap();
    fs::create_dir_all(&dot_git).unwrap();
    fs::write(&plain_file, "hello").unwrap();

    let services = open_services(db_dir.path(), TerminalPolicy::default());
    let workspace = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    // Unregistered workspace ID fails cleanly.
    let err = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: Uuid::new_v4(),
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        RuntimeError::Core(pamu_agent_runtime::RuntimeCoreError::WorkspaceNotFound)
    ));

    // Traversal, absolute path, `.git`, non-dir file, and missing subdirectory are all rejected.
    let abs_outside = if cfg!(windows) { r"C:\Windows" } else { "/tmp" };
    for bad_cwd in [
        "../outside",
        abs_outside,
        ".git",
        "readme.txt",
        "does-not-exist",
    ] {
        let result = services
            .terminals
            .create(
                CreateTerminalInput {
                    workspace_id: workspace.id,
                    worktree_path: None,
                    cwd: Some(bad_cwd.into()),
                    shell: Some(test_shell()),
                    label: None,
                    cols: None,
                    rows: None,
                },
                None,
            )
            .await;
        assert!(
            result.is_err(),
            "expected invalid cwd {bad_cwd:?} to be rejected"
        );
    }

    // Valid relative subdirectory succeeds and stays inside workspace boundary.
    let ok_session = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: Some("sub".into()),
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    assert!(ok_session.cwd.ends_with("sub"));

    // Invalid resize rejected.
    let bad_size = services
        .terminals
        .resize(ok_session.terminal_id, 0, 24)
        .await
        .unwrap_err();
    assert!(matches!(
        bad_size,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::InvalidSize)
    ));

    // Write over 64 KiB rejected with structured error code.
    let too_large = services
        .terminals
        .write(
            ok_session.terminal_id,
            "a".repeat(TERMINAL_MAX_WRITE_BYTES + 1),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        too_large,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::WriteTooLarge)
    ));
    assert_eq!(too_large.code(), CommandFailureCode::TerminalWriteTooLarge);

    services
        .terminals
        .close(ok_session.terminal_id)
        .await
        .unwrap();

    // Deleting the workspace directory on disk after registration causes creation to fail cleanly.
    let moved_dir = tempfile::tempdir().unwrap();
    let moved_path = moved_dir.path().join("vanished");
    fs::create_dir_all(&moved_path).unwrap();
    let moved_ws = services
        .runtime
        .register_workspace(moved_path.clone())
        .await
        .unwrap();
    fs::remove_dir_all(&moved_path).unwrap();

    let vanished_err = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: moved_ws.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        vanished_err,
        RuntimeError::WorkspaceFile(pamu_agent_runtime::WorkspaceFileError::EntryNotFound)
    ));
}

/// Verifies strict 4-per-workspace and 8-global-active concurrency caps without evicting existing terminals.
#[tokio::test]
async fn enforces_4_per_workspace_and_8_global_active_caps_without_evicting_existing() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_root = tempfile::tempdir().unwrap();
    let dir1 = ws_root.path().join("ws1");
    let dir2 = ws_root.path().join("ws2");
    let dir3 = ws_root.path().join("ws3");
    fs::create_dir_all(&dir1).unwrap();
    fs::create_dir_all(&dir2).unwrap();
    fs::create_dir_all(&dir3).unwrap();

    let services = open_services(db_dir.path(), TerminalPolicy::default());
    let ws1 = services.runtime.register_workspace(dir1).await.unwrap();
    let ws2 = services.runtime.register_workspace(dir2).await.unwrap();
    let ws3 = services.runtime.register_workspace(dir3).await.unwrap();

    // Workspace 1: 4 succeed, 5th rejected without killing any existing tab.
    let mut ws1_ids = Vec::new();
    for _ in 0..MAX_TERMINALS_PER_EXECUTION_ROOT {
        let info = services
            .terminals
            .create(
                CreateTerminalInput {
                    workspace_id: ws1.id,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: None,
                    rows: None,
                },
                None,
            )
            .await
            .unwrap();
        ws1_ids.push(info.terminal_id);
    }
    let ws1_over = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws1.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        ws1_over,
        RuntimeError::Terminal(pamu_agent_runtime::TerminalError::ExecutionRootLimitReached)
    ));
    assert_eq!(
        ws1_over.code(),
        CommandFailureCode::TerminalExecutionRootLimitReached
    );
    assert_eq!(
        services
            .terminals
            .list(Some(ws1.id))
            .iter()
            .filter(|s| s.status == TerminalStatus::Running)
            .count(),
        MAX_TERMINALS_PER_EXECUTION_ROOT
    );

    // Workspace 2: 4 more succeed (reaching global cap of 8 active PTYs).
    for _ in 0..MAX_TERMINALS_PER_EXECUTION_ROOT {
        let _ = services
            .terminals
            .create(
                CreateTerminalInput {
                    workspace_id: ws2.id,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: None,
                    rows: None,
                },
                None,
            )
            .await
            .unwrap();
    }
    assert_eq!(
        services.terminals.list(None).len(),
        MAX_ACTIVE_TERMINALS_GLOBAL
    );

    // Workspace 3: 9th global active PTY rejected without disturbing the 8 running PTYs.
    let global_over = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws3.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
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
    assert_eq!(
        services
            .terminals
            .list(None)
            .iter()
            .filter(|s| s.status == TerminalStatus::Running)
            .count(),
        MAX_ACTIVE_TERMINALS_GLOBAL
    );

    // Closing one terminal frees both its workspace and global slot immediately.
    services.terminals.close(ws1_ids[0]).await.unwrap();
    let replacement = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: ws3.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(replacement.status, TerminalStatus::Running);

    services.terminals.shutdown_all().await;
    assert!(services.terminals.list(None).is_empty());
}

/// Verifies exact 10,000-line / 4 MiB scrollback boundaries with UTF-8/CSI/OSC safety AND real-PTY
/// high-speed flood triggering 256 KiB slow-subscriber overflow resync.
#[tokio::test]
async fn enforces_scrollback_bounds_and_real_pty_256kib_backpressure_resync() {
    // Part A: Exact production bounds (10,000 lines and 4 MiB) + overflow UTF-8 & CSI/OSC preservation.
    let mut line_buf =
        ScrollbackBuffer::new(TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SCROLLBACK_MAX_BYTES);
    for i in 1..=TERMINAL_SCROLLBACK_MAX_LINES {
        line_buf.push(&format!("L{i:05}\n"));
    }
    assert_eq!(line_buf.line_count(), TERMINAL_SCROLLBACK_MAX_LINES);
    assert!(!line_buf.truncated());
    line_buf.push("L10001\n");
    assert_eq!(line_buf.line_count(), TERMINAL_SCROLLBACK_MAX_LINES);
    assert!(line_buf.truncated());
    let (line_snap, _) = line_buf.snapshot();
    assert!(line_snap.starts_with("L00002\n"));
    assert!(line_snap.ends_with("L10001\n"));

    let mut byte_buf =
        ScrollbackBuffer::new(TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SCROLLBACK_MAX_BYTES);
    let prefix_padding = "A".repeat(TERMINAL_SCROLLBACK_MAX_BYTES - 32);
    byte_buf.push(&prefix_padding);
    byte_buf.push("\x1b[38;5;196m中文"); // 11 + 6 = 17 bytes
    byte_buf.push("\x1b]0;Title\x07TAIL!!"); // 10 + 6 = 16 bytes -> total = 4 MiB + 1 byte -> triggers byte eviction!
    assert!(byte_buf.truncated());
    assert!(byte_buf.len_bytes() <= TERMINAL_SCROLLBACK_MAX_BYTES);
    let (byte_snap, _) = byte_buf.snapshot();
    assert!(byte_snap.ends_with("TAIL!!"));
    assert!(byte_snap.contains("中文"));

    // Part B: Real PTY flood exceeding 256 KiB triggers `ResyncRequired` on an unread slow subscriber.
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = open_services(db_dir.path(), TerminalPolicy::default());
    let workspace = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    let session = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: Some(120),
                rows: Some(30),
            },
            None,
        )
        .await
        .unwrap();

    // Attach a slow subscriber and deliberately DO NOT poll it while flooding > 350 KiB of distinct
    // lines (unique content + periodic yields prevent Windows ConPTY from screen-diff collapsing).
    let flood_js = ws_dir.path().join("flood.cjs");
    fs::write(
        &flood_js,
        r#"
let i = 0;
function pump() {
  let chunk = "";
  for (let j = 0; j < 200 && i < 6000; j++, i++) {
    chunk += `ROW_${String(i).padStart(5, "0")}_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_${(i * 7919) % 10000}\n`;
  }
  process.stdout.write(chunk);
  if (i < 6000) {
    setTimeout(pump, 1);
  } else {
    process.stdout.write("FLOOD_DONE_MARKER\n");
  }
}
pump();
"#,
    )
    .unwrap();
    let mut slow_sub = services.terminals.attach(session.terminal_id).unwrap();
    services
        .terminals
        .write(session.terminal_id, format!("node flood.cjs{}", nl()))
        .await
        .unwrap();

    // Use a separate fast watcher to wait until the flood finishes printing its final marker.
    let mut fast_sub = services.terminals.attach(session.terminal_id).unwrap();
    let fast_out =
        wait_for_output_contains(&mut fast_sub, "FLOOD_DONE_MARKER", Duration::from_secs(15)).await;
    assert!(fast_out.contains("FLOOD_DONE_MARKER"));

    // Now poll the slow subscriber: it MUST observe `ResyncRequired` with dropped_bytes > 256 KiB!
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
        "slow subscriber must receive ResyncRequired after > 256 KiB unread PTY flood"
    );

    // Re-attaching recovers the latest bounded snapshot cleanly including the end marker.
    let resynced = services.terminals.attach(session.terminal_id).unwrap();
    assert!(resynced.snapshot.scrollback.contains("FLOOD_DONE_MARKER"));

    drop(resynced);
    drop(fast_sub);
    drop(slow_sub);
    services.terminals.shutdown_all().await;
}

/// Verifies OS process-tree reclamation leaves ZERO orphan shells or grandchildren on
/// `terminal_stop`, `terminal_close`, and host exit (`services.runtime.shutdown()`).
#[tokio::test]
async fn reclaims_entire_pty_process_tree_on_stop_close_and_shutdown_all() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = open_services(db_dir.path(), TerminalPolicy::default());
    let workspace = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    // Helper script spawned inside the real PTY shell that spawns a sleeping grandchild and records its PID.
    let spawner_js = ws_dir.path().join("spawn_grandchild.cjs");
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

    // Case 1: `terminal_stop` reclaims both shell and grandchild process tree.
    let s1 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    let s1_pid = s1.pid.expect("shell pid");
    let pid1_file = ws_dir.path().join("grand1.pid");
    services
        .terminals
        .write(
            s1.terminal_id,
            format!("node spawn_grandchild.cjs grand1.pid{}", nl()),
        )
        .await
        .unwrap();
    let grand1_pid = wait_for_pid_file(&pid1_file, Duration::from_secs(10)).await;
    assert!(is_pid_alive(grand1_pid));

    let stopped = services.terminals.stop(s1.terminal_id).await.unwrap();
    assert_eq!(stopped.status, TerminalStatus::Exited);
    wait_until_pid_dead(s1_pid, Duration::from_secs(5)).await;
    wait_until_pid_dead(grand1_pid, Duration::from_secs(5)).await;
    services.terminals.close(s1.terminal_id).await.unwrap();

    // Case 2: `terminal_close` reclaims running shell and grandchild process tree.
    let s2 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    let s2_pid = s2.pid.expect("shell pid");
    let pid2_file = ws_dir.path().join("grand2.pid");
    services
        .terminals
        .write(
            s2.terminal_id,
            format!("node spawn_grandchild.cjs grand2.pid{}", nl()),
        )
        .await
        .unwrap();
    let grand2_pid = wait_for_pid_file(&pid2_file, Duration::from_secs(10)).await;
    assert!(is_pid_alive(grand2_pid));

    services.terminals.close(s2.terminal_id).await.unwrap();
    wait_until_pid_dead(s2_pid, Duration::from_secs(5)).await;
    wait_until_pid_dead(grand2_pid, Duration::from_secs(5)).await;

    // Case 3: `services.runtime.shutdown()` (desktop host exit path) reclaims all active shells & grandchildren.
    let s3 = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    let s3_pid = s3.pid.expect("shell pid");
    let pid3_file = ws_dir.path().join("grand3.pid");
    services
        .terminals
        .write(
            s3.terminal_id,
            format!("node spawn_grandchild.cjs grand3.pid{}", nl()),
        )
        .await
        .unwrap();
    let grand3_pid = wait_for_pid_file(&pid3_file, Duration::from_secs(10)).await;
    assert!(is_pid_alive(grand3_pid));

    let outcome = services.runtime.shutdown().await;
    assert!(outcome.graceful);
    wait_until_pid_dead(s3_pid, Duration::from_secs(5)).await;
    wait_until_pid_dead(grand3_pid, Duration::from_secs(5)).await;
}

/// Minimal test provider holding an active workspace write lease until explicitly released.
struct BlockingLeaseProvider {
    started_tx: tokio::sync::mpsc::UnboundedSender<Uuid>,
    release_rx: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

impl pamu_provider_api::ProviderAdapter for BlockingLeaseProvider {
    fn description(&self) -> pamu_provider_api::ProviderDescription {
        pamu_provider_api::ProviderDescription {
            id: "terminal-lease-test",
            name: "Terminal Lease Test",
            supports_server_url: false,
            capabilities: pamu_provider_api::ProviderCapabilities::default(),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<pamu_provider_api::ProviderStatus> {
        Box::pin(async {
            pamu_provider_api::ProviderStatus::available(
                "1.0.0",
                None,
                pamu_provider_api::ProviderAuthStatus::Authenticated {
                    label: Some("Test".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        _context: pamu_provider_api::SessionContext,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::ProviderSession, pamu_provider_api::ProviderError>,
    > {
        let started_tx = self.started_tx.clone();
        let release_rx = self.release_rx.lock().unwrap().take();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
            let (evt_tx, evt_rx) = tokio::sync::mpsc::channel(16);
            tokio::spawn(async move {
                let mut release = release_rx;
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        pamu_provider_api::ProviderCommand::Start { turn_id, .. } => {
                            let _ = evt_tx
                                .send(pamu_provider_api::ProviderEvent::TurnStarted { turn_id })
                                .await;
                            let _ = started_tx.send(turn_id);
                            if let Some(rx) = release.take() {
                                let _ = rx.await;
                            }
                            let _ = evt_tx
                                .send(pamu_provider_api::ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: pamu_provider_api::TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        pamu_provider_api::ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(pamu_provider_api::ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies manual terminal sessions are NEVER blocked while an Agent write lease is held in the same workspace.
#[tokio::test]
async fn terminal_operations_are_not_blocked_by_active_agent_write_lease() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let provider: Arc<dyn pamu_provider_api::ProviderAdapter> = Arc::new(BlockingLeaseProvider {
        started_tx,
        release_rx: std::sync::Mutex::new(Some(release_rx)),
    });
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        db_dir.path().join("agent.sqlite3"),
        vec![provider],
    )
    .build_services()
    .unwrap();
    let workspace = services
        .runtime
        .register_workspace(ws_dir.path().to_path_buf())
        .await
        .unwrap();

    // Start a mutating Agent turn that holds the workspace write lease.
    let thread = services
        .runtime
        .create_thread(pamu_agent_runtime::model::CreateThread {
            workspace: ws_dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: pamu_provider_api::ProviderLaunchSpec::new("terminal-lease-test"),
            instance_id: None,
            permission_mode: Some(pamu_provider_api::PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    services
        .runtime
        .send(thread.id, Uuid::new_v4(), "hold write lease".into())
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        services
            .git
            .is_write_lease_busy(pamu_agent_runtime::ExecutionRoot::main(workspace.id))
            .await
            .unwrap()
    );

    // Manual terminal creation + command execution succeeds immediately without waiting on the write lease.
    let session = services
        .terminals
        .create(
            CreateTerminalInput {
                workspace_id: workspace.id,
                worktree_path: None,
                cwd: None,
                shell: Some(test_shell()),
                label: None,
                cols: None,
                rows: None,
            },
            None,
        )
        .await
        .unwrap();
    let mut sub = services.terminals.attach(session.terminal_id).unwrap();
    services
        .terminals
        .write(session.terminal_id, format!("echo FREE_FROM_LEASE{}", nl()))
        .await
        .unwrap();
    let output =
        wait_for_output_contains(&mut sub, "FREE_FROM_LEASE", Duration::from_secs(10)).await;
    assert!(output.contains("FREE_FROM_LEASE"));

    drop(sub);
    let _ = release_tx.send(());
    services.runtime.shutdown().await;
}
