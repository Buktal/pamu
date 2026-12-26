//! Standalone Codex native thread forking via short-lived `codex app-server` JSON-RPC
//! (`thread/read` + `thread/fork`). Allocates an independent native thread ID at either
//! the full session tail or a specific completed turn boundary without mutating disk files.

use std::time::Duration;

use serde_json::{Map, Value, json};

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ResolvedProviderLaunch,
};

use crate::{
    home,
    rpc_client::{CodexRpcClient, CodexRpcError, Peer},
};

/// Bounded time budget for one standalone Codex `thread/fork` JSON-RPC flow.
const CODEX_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one immediate Codex native session fork via `codex app-server` `thread/fork`.
pub(crate) async fn run_fork_native_session(
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let source_id = request.source_native_session_id.trim().to_string();
    if source_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "Source thread is missing a valid Codex native session ID".into(),
        ));
    }

    let target_dir = request
        .target_workspace
        .as_deref()
        .unwrap_or(&request.workspace);
    let outcome = CodexRpcClient::run(
        &launch,
        None,
        None,
        Some(target_dir),
        CODEX_FORK_TIMEOUT,
        async |peer| execute_codex_fork_rpc(peer, &source_id, target_dir, &request, &launch).await,
    )
    .await;

    match outcome {
        Ok(result) => Ok(result),
        Err(CodexRpcError::Locate(err)) => Err(NativeSessionOpError::Io(err.message)),
        Err(CodexRpcError::Spawn(msg)) => Err(NativeSessionOpError::Io(msg)),
        Err(CodexRpcError::Handshake(msg)) => Err(classify_codex_rpc_error(msg)),
        Err(CodexRpcError::Inner(err)) => Err(err),
        Err(CodexRpcError::TimedOut) => Err(NativeSessionOpError::Timeout(
            "Codex native session fork timed out".into(),
        )),
    }
}

/// Runs the optional `thread/read` -> `thread/fork` JSON-RPC exchange on an initialized `peer`.
async fn execute_codex_fork_rpc(
    peer: &mut Peer,
    source_id: &str,
    target_dir: &std::path::Path,
    request: &ForkNativeSessionRequest,
    launch: &ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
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
        NativeSessionOpError::Protocol(
            "Codex `thread/fork` did not return a valid new thread ID".into(),
        )
    })?;
    if new_thread_id == source_id {
        return Err(NativeSessionOpError::Protocol(
            "Codex `thread/fork` returned the same session ID as the source".into(),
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
        native_session_id: new_thread_id,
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
            "Codex fork turn ordinal must be at least 1".into(),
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
            NativeSessionOpError::NotFound(
                "Could not read historical turn list from Codex source session".into(),
            )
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
                "Native turn ID for turn {ordinal} was not found in Codex source session"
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
    } else if lower.contains("timeout") || lower.contains("timed out") {
        NativeSessionOpError::Timeout(message)
    } else {
        NativeSessionOpError::Protocol(message)
    }
}
