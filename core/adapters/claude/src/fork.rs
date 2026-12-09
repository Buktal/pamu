//! Standalone Claude Code native session forking via the bundled SDK bridge (`--fork-session`).
//! Delegates subprocess spawning and `ManagedChild::kill_tree()` process-tree ownership to the
//! shared bridge RPC helper without modifying workspace files on disk.

use std::{path::Path, time::Duration};

use serde_json::{Value, json};

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ProviderSettings,
};

use crate::{env, sessions};

/// Internal timeout ceiling for standalone Claude bridge `--fork-session` subprocess execution.
const CLAUDE_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one immediate Claude Code native session fork via the SDK bridge `--fork-session` mode.
pub(crate) async fn run_fork_native_session(
    bridge: &Path,
    request: ForkNativeSessionRequest,
    settings: ProviderSettings,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let command = sessions::build_bridge_command(
        bridge,
        "--fork-session",
        Some(&request.workspace),
        &settings,
    )
    .await?;
    let payload = json!({
        "sourceNativeSession": request.source_native_session,
        "workspace": request.workspace.to_string_lossy(),
        "targetWorkspace": request.target_workspace.as_ref().map(|p| p.to_string_lossy().into_owned()),
        "upToTurnOrdinal": request.up_to_turn_ordinal,
        "upToNativeRef": request.up_to_native_ref,
        "title": request.title,
    });

    let parsed = sessions::run_bridge_json_command_with_timeout(
        command,
        &payload,
        CLAUDE_FORK_TIMEOUT,
        "Claude 原生会话分叉超时",
    )
    .await?;
    parse_claude_fork_value(&parsed, &settings)
}

/// Decodes a parsed `--fork-session` JSON envelope into `ForkNativeSessionResult`.
fn parse_claude_fork_value(
    parsed: &Value,
    settings: &ProviderSettings,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Claude 会话分叉失败")
            .to_string();
        return match parsed.get("kind").and_then(Value::as_str) {
            Some("not_found") => Err(NativeSessionOpError::NotFound(message)),
            Some("unsupported") => Err(NativeSessionOpError::Unsupported),
            _ => Err(NativeSessionOpError::Protocol(message)),
        };
    }

    let result = parsed
        .get("result")
        .ok_or_else(|| NativeSessionOpError::Protocol("Claude 会话分叉缺少结果对象".into()))?;
    let native_session = result
        .get("nativeSession")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| NativeSessionOpError::Protocol("Claude 会话分叉未返回新会话 ID".into()))?
        .to_string();
    let title = result
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    Ok(ForkNativeSessionResult {
        native_session,
        continuation_identity: Some(env::continuation_identity(settings)),
        title,
    })
}
