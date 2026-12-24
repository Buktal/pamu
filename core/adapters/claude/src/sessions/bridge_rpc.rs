//! Short-lived Claude Agent SDK bridge subprocess RPC helpers for `--list-sessions` and
//! `--read-session-history`.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

use pamu_adapter_support::{
    sessions::DEFAULT_SCAN_MAX_TOTAL,
    stdio::{MAX_NDJSON_LINE_BYTES, spawn_piped},
};
use pamu_platform::process;
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionOpError,
    NativeSessionSummary, ResolvedProviderLaunch, redaction::redact_secrets_with_values,
};

use crate::{env, locate};

/// Bounded timeout for standalone Claude SDK bridge session discovery / history commands.
const CLAUDE_BRIDGE_SESSION_TIMEOUT: Duration = Duration::from_secs(20);

/// Builds a configured Node + Claude bridge subcommand invocation with isolated Claude environment.
pub(crate) async fn build_bridge_command(
    bridge: &Path,
    subcommand_flag: &str,
    workspace: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> Result<tokio::process::Command, NativeSessionOpError> {
    let paths = locate(bridge, launch)
        .await
        .map_err(|err| NativeSessionOpError::Io(err.to_string()))?;
    let mut command = process::command(&paths.node);
    command.arg(bridge).arg(&paths.claude).arg(subcommand_flag);
    if let Some(dir) = workspace.filter(|p| p.is_dir()) {
        command.current_dir(dir);
    }
    env::apply_claude_env(&mut command, launch);
    Ok(command)
}

/// Invokes the bundled Claude SDK bridge `--list-sessions` subcommand when runtime deps are present.
pub(super) async fn query_bridge_list_sessions(
    bridge: &Path,
    workspace: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> Result<Vec<NativeSessionSummary>, NativeSessionOpError> {
    let command = build_bridge_command(bridge, "--list-sessions", workspace, launch).await?;
    let payload = json!({
        "dir": workspace.map(|p| p.to_string_lossy().into_owned()),
        "limit": DEFAULT_SCAN_MAX_TOTAL,
    });
    let parsed = run_bridge_json_command(command, &payload, &launch.runtime.secret_values).await?;
    let rows = parsed
        .get("sessions")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            NativeSessionOpError::Protocol("Invalid Claude session list response format".into())
        })?;

    let mut results = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(native_session) = row
            .get("nativeSession")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        results.push(NativeSessionSummary {
            native_session: native_session.to_string(),
            title: row.get("title").and_then(Value::as_str).map(str::to_string),
            preview: row
                .get("preview")
                .and_then(Value::as_str)
                .map(str::to_string),
            workspace_path: row
                .get("workspacePath")
                .and_then(Value::as_str)
                .map(PathBuf::from),
            updated_at: row.get("updatedAt").and_then(Value::as_i64),
            created_at: row.get("createdAt").and_then(Value::as_i64),
            message_count: row
                .get("messageCount")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok()),
            model_id: row
                .get("modelId")
                .and_then(Value::as_str)
                .map(str::to_string),
            external_lock_pid: None,
        });
    }
    Ok(results)
}

/// Invokes the bundled Claude SDK bridge `--read-session-history` subcommand.
pub(super) async fn query_bridge_read_history(
    bridge: &Path,
    native_session: &str,
    workspace: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let command = build_bridge_command(bridge, "--read-session-history", workspace, launch).await?;
    let payload = json!({
        "nativeSession": native_session,
        "dir": workspace.map(|p| p.to_string_lossy().into_owned()),
    });
    let parsed = run_bridge_json_command(command, &payload, &launch.runtime.secret_values).await?;
    let history = parsed.get("history").ok_or_else(|| {
        NativeSessionOpError::Protocol(
            "Claude history read response is missing result object".into(),
        )
    })?;
    let turns = history
        .get("turns")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_bridge_turn).collect())
        .unwrap_or_default();

    Ok(NativeSessionHistory {
        native_session: native_session.to_string(),
        title: history
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string),
        workspace_path: history
            .get("workspacePath")
            .and_then(Value::as_str)
            .map(PathBuf::from),
        turns,
        truncated: history
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        omitted_turns: history
            .get("omittedTurns")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0),
        source_permission_mode: None,
    })
}

/// Spawns one short-lived Claude bridge JSON command under `ManagedChild` process-tree ownership
/// with a custom timeout, bounded stdout capture, and redacted diagnostics.
pub(crate) async fn run_bridge_json_command_with_timeout(
    command: tokio::process::Command,
    payload: Option<&Value>,
    op_timeout: Duration,
    timeout_message: &str,
    secret_values: &[String],
) -> Result<Value, NativeSessionOpError> {
    let payload_bytes = payload
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|err| NativeSessionOpError::Protocol(err.to_string()))?;
    let (mut child, mut stdin, stdout, stderr) =
        spawn_piped(command).map_err(NativeSessionOpError::Io)?;
    let write_res = match payload_bytes {
        Some(bytes) => stdin.write_all(&bytes).await,
        None => Ok(()),
    };
    let _ = stdin.shutdown().await;
    drop(stdin);
    if let Err(err) = write_res {
        let _ = child.kill_tree().await;
        return Err(NativeSessionOpError::Io(
            stderr
                .format_error(
                    format!("Failed to write Claude bridge request: {err}"),
                    secret_values,
                )
                .await,
        ));
    }

    let read_and_wait = async {
        let mut raw_stdout = Vec::new();
        {
            let mut capped = stdout.take((MAX_NDJSON_LINE_BYTES as u64) + 1);
            capped.read_to_end(&mut raw_stdout).await.map_err(|err| {
                NativeSessionOpError::Io(format!("Failed to read Claude bridge output: {err}"))
            })?;
        }
        // Close stdout read end before waiting or failing so an oversized writer never deadlocks on pipe backpressure.
        if raw_stdout.len() > MAX_NDJSON_LINE_BYTES {
            return Err(NativeSessionOpError::Protocol(format!(
                "Claude bridge response exceeded {MAX_NDJSON_LINE_BYTES}-byte limit"
            )));
        }
        let _ = child.wait().await;
        Ok::<Vec<u8>, NativeSessionOpError>(raw_stdout)
    };
    let raw_stdout = match timeout(op_timeout, read_and_wait).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            let _ = child.kill_tree().await;
            return Err(match err {
                NativeSessionOpError::Io(msg) => {
                    NativeSessionOpError::Io(stderr.format_error(msg, secret_values).await)
                }
                NativeSessionOpError::Protocol(msg) => {
                    NativeSessionOpError::Protocol(stderr.format_error(msg, secret_values).await)
                }
                other => other,
            });
        }
        Err(_) => {
            let _ = child.kill_tree().await;
            return Err(NativeSessionOpError::Timeout(
                stderr.format_error(timeout_message, secret_values).await,
            ));
        }
    };

    parse_bridge_json_output(&raw_stdout, &stderr, secret_values).await
}

/// Decodes and validates the final non-empty JSON object from a bridge command stdout buffer,
/// redacting any secret values from error diagnostics.
async fn parse_bridge_json_output(
    raw_stdout: &[u8],
    stderr: &pamu_adapter_support::stdio::StderrCapture,
    secret_values: &[String],
) -> Result<Value, NativeSessionOpError> {
    let stdout_text = String::from_utf8_lossy(raw_stdout);
    let Some(last_line) = stdout_text
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
    else {
        return Err(NativeSessionOpError::Protocol(
            stderr
                .format_error("Claude bridge did not return a valid result", secret_values)
                .await,
        ));
    };
    let parsed: Value = serde_json::from_str(last_line).map_err(|_| {
        NativeSessionOpError::Protocol("Invalid JSON in Claude bridge response".into())
    })?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let raw_message = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Claude bridge operation failed");
        let message = redact_secrets_with_values(raw_message, secret_values);
        return match parsed.get("kind").and_then(Value::as_str) {
            Some("not_found") => Err(NativeSessionOpError::NotFound(message)),
            Some("unsupported") => Err(NativeSessionOpError::Unsupported),
            _ => Err(NativeSessionOpError::Protocol(message)),
        };
    }
    Ok(parsed)
}

/// Spawns one short-lived Claude bridge JSON command under `ManagedChild` process-tree ownership
/// with the default session-query timeout.
async fn run_bridge_json_command(
    command: tokio::process::Command,
    payload: &Value,
    secret_values: &[String],
) -> Result<Value, NativeSessionOpError> {
    run_bridge_json_command_with_timeout(
        command,
        Some(payload),
        CLAUDE_BRIDGE_SESSION_TIMEOUT,
        "Claude native session query timed out",
        secret_values,
    )
    .await
}

/// Converts one bridge-normalized turn JSON object into `ImportedTurnRecord`.
fn parse_bridge_turn(value: &Value) -> Option<ImportedTurnRecord> {
    let prompt = value
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let response = value
        .get("response")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if prompt.is_empty() && response.is_empty() {
        return None;
    }
    let tool_summaries = value
        .get("toolSummaries")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let tool_name = item.get("toolName").and_then(Value::as_str)?.to_string();
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&tool_name)
                        .to_string();
                    let summary = item
                        .get("summary")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    Some(ImportedToolSummary {
                        tool_name,
                        title,
                        summary,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ImportedTurnRecord {
        prompt,
        response,
        tool_summaries,
        native_turn_ref: value
            .get("nativeTurnRef")
            .and_then(Value::as_str)
            .map(str::to_string),
        started_at: value.get("startedAt").and_then(Value::as_i64),
        completed_at: value.get("completedAt").and_then(Value::as_i64),
    })
}
