//! Standalone Codex native thread forking via short-lived `codex app-server` JSON-RPC
//! (`thread/read` + `thread/fork`). Allocates an independent native thread ID at either
//! the full session tail or a specific completed turn boundary without mutating disk files.

use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::time::timeout;

use pamu_adapter_support::stdio::JsonProcess;
use pamu_platform::process;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ResolvedProviderLaunch,
};

use crate::{Peer, home, locate};

/// Bounded time budget for one standalone Codex `thread/fork` JSON-RPC flow.
const CODEX_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one immediate Codex native session fork via `codex app-server` `thread/fork`.
pub(crate) async fn run_fork_native_session(
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let source_id = request.source_native_session.trim().to_string();
    if source_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "源线程缺少有效的 Codex 原生会话标识".into(),
        ));
    }

    let path = locate(&launch.spec).map_err(|err| NativeSessionOpError::Io(err.message))?;
    let resolved_home = home::prepare_codex_home(&launch.spec);
    let target_dir = request
        .target_workspace
        .as_deref()
        .unwrap_or(&request.workspace);
    let trust_launch = home::build_codex_trust_launch(
        target_dir,
        &pamu_provider_api::WorkspaceSessionTrustPolicy::default(),
    );
    let mut command = process::cli_command(&path).map_err(NativeSessionOpError::Io)?;
    command
        .args(&resolved_home.extra_args)
        .args(&trust_launch.args)
        .arg("app-server")
        .current_dir(target_dir);
    home::apply_codex_env(&mut command, &launch, &resolved_home);

    let process = JsonProcess::spawn(command).map_err(NativeSessionOpError::Io)?;
    let mut peer = Peer::new(process);
    let result = timeout(
        CODEX_FORK_TIMEOUT,
        execute_codex_fork_rpc(&mut peer, &source_id, target_dir, &request, &launch),
    )
    .await;
    peer.close().await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err(NativeSessionOpError::Timeout(
            "Codex 原生会话分叉超时".into(),
        )),
    }
}

/// Runs the `initialize` -> optional `thread/read` -> `thread/fork` JSON-RPC exchange on `peer`.
async fn execute_codex_fork_rpc(
    peer: &mut Peer,
    source_id: &str,
    target_dir: &std::path::Path,
    request: &ForkNativeSessionRequest,
    launch: &ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    peer.call_within(
        "initialize",
        json!({
            "clientInfo": {
                "name": "pamu",
                "title": "Pamu",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": { "experimentalApi": true },
        }),
        CODEX_FORK_TIMEOUT,
    )
    .await
    .map_err(classify_codex_rpc_error)?;
    peer.send_frame(&json!({ "method": "initialized" }))
        .await
        .map_err(NativeSessionOpError::Protocol)?;

    let last_turn_id = resolve_last_turn_id(peer, source_id, request).await?;
    let mut params = Map::new();
    params.insert("threadId".into(), Value::String(source_id.to_string()));
    params.insert(
        "cwd".into(),
        Value::String(target_dir.to_string_lossy().into_owned()),
    );
    if let Some(turn_id) = last_turn_id {
        params.insert("lastTurnId".into(), Value::String(turn_id));
    }
    if let Some(title) = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        params.insert("title".into(), Value::String(title.to_string()));
    }

    let response = peer
        .call_within("thread/fork", Value::Object(params), CODEX_FORK_TIMEOUT)
        .await
        .map_err(classify_codex_rpc_error)?;

    let new_thread_id = extract_forked_thread_id(&response).ok_or_else(|| {
        NativeSessionOpError::Protocol("Codex `thread/fork` 未返回有效的新线程标识".into())
    })?;
    if new_thread_id == source_id {
        return Err(NativeSessionOpError::Protocol(
            "Codex `thread/fork` 返回了与源会话相同的标识".into(),
        ));
    }

    let title = response
        .get("thread")
        .and_then(|thread| thread.get("title"))
        .or_else(|| response.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| request.title.clone());

    Ok(ForkNativeSessionResult {
        native_session: new_thread_id,
        continuation_identity: Some(home::continuation_identity(launch)),
        title,
    })
}

/// Resolves an optional turn-level fork boundary into a concrete Codex `lastTurnId`.
async fn resolve_last_turn_id(
    peer: &mut Peer,
    source_id: &str,
    request: &ForkNativeSessionRequest,
) -> Result<Option<String>, NativeSessionOpError> {
    if let Some(explicit) = request
        .up_to_native_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Ok(Some(explicit.to_string()));
    }
    let Some(ordinal) = request.up_to_turn_ordinal else {
        return Ok(None);
    };
    if ordinal == 0 {
        return Err(NativeSessionOpError::NotFound(
            "Codex 分叉轮次序号必须大于等于 1".into(),
        ));
    }

    let thread_doc = peer
        .call_within(
            "thread/read",
            json!({ "threadId": source_id, "includeTurns": true }),
            CODEX_FORK_TIMEOUT,
        )
        .await
        .map_err(classify_codex_rpc_error)?;

    let turns = thread_doc
        .get("thread")
        .and_then(|t| t.get("turns"))
        .or_else(|| thread_doc.get("turns"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            NativeSessionOpError::NotFound("无法从 Codex 源会话读取历史轮次列表".into())
        })?;
    let index = (ordinal - 1) as usize;
    let turn_id = turns
        .get(index)
        .and_then(|turn| turn.get("id").or_else(|| turn.get("turnId")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            NativeSessionOpError::NotFound(format!(
                "Codex 源会话中未找到第 {ordinal} 轮对应的原生轮次标识"
            ))
        })?;
    Ok(Some(turn_id.to_string()))
}

/// Extracts the newly created thread identifier from a Codex `thread/fork` response payload.
fn extract_forked_thread_id(response: &Value) -> Option<String> {
    response
        .get("thread")
        .and_then(|thread| thread.get("id"))
        .or_else(|| response.get("threadId"))
        .or_else(|| response.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Maps raw Codex JSON-RPC error strings onto typed `NativeSessionOpError` variants.
pub(crate) fn classify_codex_rpc_error(message: String) -> NativeSessionOpError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("method not found")
        || lower.contains("-32601")
        || lower.contains("unsupported")
    {
        NativeSessionOpError::Unsupported
    } else if lower.contains("not found") || lower.contains("unknown thread") {
        NativeSessionOpError::NotFound(message)
    } else if lower.contains("超时") || lower.contains("timed out") {
        NativeSessionOpError::Timeout(message)
    } else {
        NativeSessionOpError::Protocol(message)
    }
}
