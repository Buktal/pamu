//! Supervised shell command runner for scheduled-task pre-checks and ephemeral worktree setup hooks.
//! Executes inside the resolved execution root under `ManagedChild` process-tree ownership with
//! closed stdin, bounded timeout/output capture, Windows temporary `.cmd` script execution for
//! multiline commands and setup hooks, and secret/path scrubbing.

use std::{path::Path, time::Duration};

use pamu_platform::process::{command as platform_command, read_bounded_output_within};
use tokio_util::sync::CancellationToken;

use crate::redaction::{redact_absolute_paths, redact_secrets};

/// Terminal outcome of running a scheduled-task pre-check command or worktree setup hook.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateOutcome {
    pub passed: bool,
    pub interrupted: bool,
    pub exit_code: Option<i32>,
    pub output: Option<String>,
    pub failure_message: Option<String>,
}

/// Prepared shell command paired with an optional temporary Windows `.cmd` file guard.
struct PreparedShellCommand {
    command: tokio::process::Command,
    temp_script: Option<tempfile::TempPath>,
}

/// Writes `script` into a closed CRLF `.cmd` temp file so `cmd.exe` executes every line cleanly.
#[cfg(windows)]
fn write_temp_cmd_script(script: &str) -> std::io::Result<tempfile::TempPath> {
    use std::io::Write;
    let crlf_body = script.replace("\r\n", "\n").replace('\n', "\r\n");
    let body = format!("@echo off\r\n{crlf_body}\r\n");
    let mut file = tempfile::Builder::new()
        .prefix("pamu-scheduled-task-")
        .suffix(".cmd")
        .tempfile()?;
    file.write_all(body.as_bytes())?;
    file.flush()?;
    // Close the OS write handle before launching `cmd.exe` to avoid Windows sharing violations.
    Ok(file.into_temp_path())
}

/// Builds a platform shell command executing `script` inside `cwd` with non-interactive defaults
/// and optional injected environment variables.
async fn prepare_shell_command(
    script: &str,
    cwd: &Path,
    extra_env: &[(String, String)],
    force_script_file_on_windows: bool,
) -> std::io::Result<PreparedShellCommand> {
    #[cfg(windows)]
    let (mut cmd, temp_script) = if force_script_file_on_windows || script.contains(['\n', '\r']) {
        let owned = script.to_string();
        let temp_path = tokio::task::spawn_blocking(move || write_temp_cmd_script(&owned))
            .await
            .map_err(std::io::Error::other)??;
        let mut c = platform_command(Path::new("cmd.exe"));
        c.arg("/d").arg("/c").arg(temp_path.as_os_str());
        (c, Some(temp_path))
    } else {
        let mut c = platform_command(Path::new("cmd.exe"));
        c.raw_arg(format!("/d /s /c \"{script}\""));
        (c, None)
    };
    #[cfg(not(windows))]
    let (mut cmd, temp_script) = {
        let _ = force_script_file_on_windows;
        let mut c = platform_command(Path::new("/bin/sh"));
        c.arg("-c").arg(script);
        (c, None)
    };
    cmd.current_dir(cwd);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    Ok(PreparedShellCommand {
        command: cmd,
        temp_script,
    })
}

/// Formats and scrubs bounded combined stdout/stderr captured from a shell command.
fn format_gate_output(stdout: &[u8], stderr: &[u8], max_bytes: usize) -> Option<String> {
    let stdout_text = String::from_utf8_lossy(stdout);
    let stderr_text = String::from_utf8_lossy(stderr);
    let combined = match (stdout_text.trim(), stderr_text.trim()) {
        ("", "") => return None,
        (out, "") => out.to_string(),
        ("", err) => err.to_string(),
        (out, err) => format!("{out}\n{err}"),
    };
    let scrubbed = redact_absolute_paths(&redact_secrets(&combined));
    let (truncated, _) = crate::turn::truncate_utf8_head_str(&scrubbed, max_bytes);
    Some(truncated)
}

/// Runs `script` inside `cwd` with `extra_env` under `ManagedChild`, cancelling immediately when `shutdown` fires.
#[expect(
    clippy::too_many_arguments,
    reason = "shared low-level shell runner parameterized by env, label, timeout, bounds, and Windows script mode"
)]
async fn run_shell_script(
    script: &str,
    cwd: &Path,
    extra_env: &[(String, String)],
    label: &str,
    timeout: Duration,
    max_output_bytes: usize,
    force_script_file_on_windows: bool,
    shutdown: &CancellationToken,
) -> GateOutcome {
    if shutdown.is_cancelled() {
        return GateOutcome {
            passed: false,
            interrupted: true,
            exit_code: None,
            output: None,
            failure_message: None,
        };
    }
    let prepared =
        match prepare_shell_command(script, cwd, extra_env, force_script_file_on_windows).await {
            Ok(prepared) => prepared,
            Err(err) => {
                return GateOutcome {
                    passed: false,
                    interrupted: false,
                    exit_code: None,
                    output: None,
                    failure_message: Some(redact_absolute_paths(&redact_secrets(&format!(
                        "Failed to prepare {label} script: {err}"
                    )))),
                };
            }
        };
    // Keep the temp script file alive until after `ManagedChild` has exited or been killed on cancel.
    let _temp_script = prepared.temp_script;
    let outcome = tokio::select! {
        _ = shutdown.cancelled() => {
            return GateOutcome {
                passed: false,
                interrupted: true,
                exit_code: None,
                output: None,
                failure_message: None,
            };
        }
        res = read_bounded_output_within(
            prepared.command,
            label,
            timeout,
            max_output_bytes as u64,
            true,
        ) => res,
    };
    match outcome {
        Ok((stdout, stderr, status)) => {
            let output = format_gate_output(&stdout, &stderr, max_output_bytes);
            GateOutcome {
                passed: status.success(),
                interrupted: false,
                exit_code: status.code(),
                output,
                failure_message: None,
            }
        }
        Err(err) => GateOutcome {
            passed: false,
            interrupted: false,
            exit_code: None,
            output: None,
            failure_message: Some(redact_absolute_paths(&redact_secrets(&err.message))),
        },
    }
}

/// Runs a scheduled-task pre-check `script` inside `cwd`, cancelling immediately when `shutdown` fires.
pub async fn run_gate_command(
    script: &str,
    cwd: &Path,
    timeout: Duration,
    max_output_bytes: usize,
    shutdown: &CancellationToken,
) -> GateOutcome {
    run_shell_script(
        script,
        cwd,
        &[],
        "scheduled task pre-check",
        timeout,
        max_output_bytes,
        false,
        shutdown,
    )
    .await
}

/// Runs an ephemeral managed worktree setup hook inside `cwd` with injected `extra_env` and Windows temp-script execution.
pub(super) async fn run_worktree_setup_command(
    script: &str,
    cwd: &Path,
    extra_env: &[(String, String)],
    timeout: Duration,
    max_output_bytes: usize,
    shutdown: &CancellationToken,
) -> GateOutcome {
    run_shell_script(
        script,
        cwd,
        extra_env,
        "scheduled task worktree setup",
        timeout,
        max_output_bytes,
        true,
        shutdown,
    )
    .await
}
