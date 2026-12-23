//! Dedicated single-binary acceptance test for process-wide exit watchdog reclamation.
//! Kept isolated from `tests/integration/main.rs` so `reclaim_all_managed_processes()` never
//! terminates live PTY shells or subprocesses spawned concurrently by sibling integration modules
//! when running under `cargo test --workspace`.

use std::{fs, path::Path, time::Duration};

use pamu_agent_runtime::{
    RuntimeBuilder, RuntimeServicesOptions, TerminalPolicy, terminal::CreateTerminalInput,
};
use pamu_platform::process::reclaim_all_managed_processes;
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

/// Reports whether an OS process with `pid` is still alive.
#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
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

/// Simulates the desktop host's 15-second exit watchdog path (`exit.rs` calling
/// `reclaim_all_managed_processes` directly when shutdown stalls) and proves both live PTY shells
/// and nested grandchildren are terminated with zero orphan processes.
#[tokio::test]
async fn watchdog_reclamation_reclaims_pty_shell_and_grandchild_without_runtime_shutdown() {
    let db_dir = tempfile::tempdir().unwrap();
    let ws_dir = tempfile::tempdir().unwrap();
    let services = RuntimeBuilder::new(db_dir.path().join("agent.sqlite3"), Vec::new())
        .services_options(RuntimeServicesOptions {
            terminal: TerminalPolicy::default(),
            ..RuntimeServicesOptions::default()
        })
        .build_services()
        .expect("runtime services must open cleanly");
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
    // in `apps/desktop/src-tauri/src/lifecycle/exit.rs` without calling `services.runtime.shutdown()` first.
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
