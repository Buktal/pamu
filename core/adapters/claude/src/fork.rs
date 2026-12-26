//! Standalone Claude Code native session forking via the bundled SDK bridge (`--fork-session`).
//! Delegates subprocess spawning and `ManagedChild::kill_tree()` process-tree ownership to the
//! shared bridge RPC helper without modifying workspace files on disk.

use std::{path::Path, time::Duration};

use serde_json::{Value, json};

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ResolvedProviderLaunch,
};

use crate::{env, sessions};

/// Internal timeout ceiling for standalone Claude bridge `--fork-session` subprocess execution.
const CLAUDE_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one immediate Claude Code native session fork via the SDK bridge `--fork-session` mode.
pub(crate) async fn run_fork_native_session(
    bridge: &Path,
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let command =
        sessions::build_bridge_command(bridge, "--fork-session", Some(&request.workspace), &launch)
            .await?;
    let payload = json!({
        "sourceNativeSessionId": request.source_native_session_id,
        "workspace": request.workspace.to_string_lossy(),
        "targetWorkspace": request.target_workspace.as_ref().map(|p| p.to_string_lossy().into_owned()),
        "upToTurnOrdinal": request.up_to_turn_ordinal,
        "upToNativeRef": request.up_to_native_ref,
        "title": request.title,
    });

    let parsed = sessions::run_bridge_json_command_with_timeout(
        command,
        Some(&payload),
        CLAUDE_FORK_TIMEOUT,
        "Claude native session fork timed out",
        &launch.runtime.secret_values,
    )
    .await?;
    parse_claude_fork_value(&parsed, &launch)
}

/// Decodes a verified `ok: true` `--fork-session` JSON envelope into `ForkNativeSessionResult`.
fn parse_claude_fork_value(
    parsed: &Value,
    launch: &ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let result = parsed.get("result").ok_or_else(|| {
        NativeSessionOpError::Protocol(
            "Claude session fork response is missing result object".into(),
        )
    })?;
    let native_session_id = result
        .get("nativeSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            NativeSessionOpError::Protocol(
                "Claude session fork did not return a new session ID".into(),
            )
        })?
        .to_string();
    let title = result
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    Ok(ForkNativeSessionResult {
        native_session_id,
        continuation_identity: Some(env::continuation_identity(launch)),
        title,
    })
}
