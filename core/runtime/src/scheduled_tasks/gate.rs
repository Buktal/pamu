//! Supervised optional pre-check command runner for scheduled tasks.
//! Executes inside the resolved execution root under `ManagedChild` process-tree ownership with
//! closed stdin, bounded timeout/output capture, and secret/path scrubbing.

use std::{path::Path, time::Duration};

use pamu_platform::process::{command as platform_command, read_bounded_output_within};
use tokio_util::sync::CancellationToken;

use crate::redaction::{redact_absolute_paths, redact_secrets};

/// Terminal outcome of running an optional scheduled-task pre-check command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateOutcome {
    pub passed: bool,
    pub interrupted: bool,
    pub exit_code: Option<i32>,
    pub output: Option<String>,
    pub failure_message: Option<String>,
}

/// Builds a platform shell command executing `script` inside `cwd` with non-interactive defaults
/// and optional injected environment variables.
fn build_gate_command(
    script: &str,
    cwd: &Path,
    extra_env: &[(String, String)],
) -> tokio::process::Command {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = platform_command(Path::new("cmd.exe"));
        c.raw_arg(format!("/d /s /c \"{script}\""));
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = platform_command(Path::new("/bin/sh"));
        c.arg("-c").arg(script);
        c
    };
    cmd.current_dir(cwd);
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    cmd
}

/// Formats and scrubs bounded combined stdout/stderr captured from a pre-check command.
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

/// Runs `script` inside `cwd`, cancelling immediately when `shutdown` fires.
pub async fn run_gate_command(
    script: &str,
    cwd: &Path,
    timeout: Duration,
    max_output_bytes: usize,
    shutdown: &CancellationToken,
) -> GateOutcome {
    run_gate_command_with_env(script, cwd, &[], timeout, max_output_bytes, shutdown).await
}

/// Runs `script` inside `cwd` with `extra_env`, cancelling immediately when `shutdown` fires.
pub(crate) async fn run_gate_command_with_env(
    script: &str,
    cwd: &Path,
    extra_env: &[(String, String)],
    timeout: Duration,
    max_output_bytes: usize,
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
    let cmd = build_gate_command(script, cwd, extra_env);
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
            cmd,
            "scheduled task pre-check",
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
