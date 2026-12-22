//! Standalone OpenCode 2.x native session forking over HTTP (`POST /api/session/{id}/fork`,
//! optional successor message lookup via `GET /api/session/{id}/message`, cross-workspace
//! `POST /api/session/{forkId}/move`, and atomic `DELETE /api/session/{forkId}` rollback on move failure).

use std::{path::Path, sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::{Map, Value, json};

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ResolvedProviderLaunch,
};

use crate::{
    http::{self, Endpoint, HttpError},
    local_server::{self, LocalServers},
};

/// Bounded HTTP budget for OpenCode fork and move requests.
const OPENCODE_FORK_TIMEOUT: Duration = Duration::from_secs(25);

/// Bounded HTTP budget for best-effort remote session rollback deletion after a failed `/move`.
const OPENCODE_ROLLBACK_DELETE_TIMEOUT: Duration = Duration::from_secs(5);

/// Returns a deterministic native session store identity key for an OpenCode 2.x instance.
pub(crate) fn continuation_identity(launch: &ResolvedProviderLaunch) -> String {
    if let Some(url) = http::effective_server_url(&launch.spec) {
        let normalized = http::parse_server_url(url)
            .map(String::from)
            .unwrap_or_else(|_| url.trim().to_string());
        return format!("opencode:remote:{normalized}");
    }
    let custom_dir = launch
        .runtime
        .environment
        .iter()
        .find(|(key, _)| {
            key.eq_ignore_ascii_case("OPENCODE_CONFIG_DIR")
                || key.eq_ignore_ascii_case("XDG_DATA_HOME")
        })
        .map(|(k, v)| format!("{k}={v}"));
    match custom_dir {
        Some(dir) => format!("opencode:local:{dir}"),
        None => "opencode:local:default".to_string(),
    }
}

/// Executes one immediate OpenCode 2.x native session fork, moving the forked session when
/// `target_workspace` differs from `workspace` and rolling back with `DELETE` if `move` fails.
pub(crate) async fn run_fork_native_session(
    servers: &LocalServers,
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let source_id = request.source_native_session.trim().to_string();
    if source_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "源线程缺少有效的 OpenCode 原生会话标识".into(),
        ));
    }

    let (api, _owned_server) = acquire_endpoint(servers, &request.workspace, &launch).await?;

    let message_id = resolve_cutoff_message_id(&api, &source_id, &request).await?;
    let mut fork_body = Map::new();
    if let Some(id) = message_id {
        fork_body.insert("messageID".into(), Value::String(id));
    }
    let workspace_str = request.workspace.to_string_lossy().into_owned();
    let query = [("location[directory]", workspace_str.as_str())];

    let forked_raw = api
        .call_raw(
            Method::POST,
            &["api", "session", &source_id, "fork"],
            &query,
            Some(Value::Object(fork_body)),
            OPENCODE_FORK_TIMEOUT,
        )
        .await
        .map_err(map_http_error)?;
    let forked = unwrap_data(&forked_raw);
    let fork_id = forked
        .get("id")
        .or_else(|| forked.get("sessionID"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            NativeSessionOpError::Protocol("OpenCode `/fork` 未返回有效的新会话标识".into())
        })?
        .to_string();
    if fork_id == source_id {
        return Err(NativeSessionOpError::Protocol(
            "OpenCode `/fork` 返回了与源会话相同的标识".into(),
        ));
    }

    // When forking into a different execution root (e.g. new managed worktree), relocate the
    // forked OpenCode session; if relocation fails, delete the remote forked session atomically.
    if let Some(target_workspace) = request.target_workspace.as_deref()
        && !same_workspace(&request.workspace, target_workspace)
    {
        let target_dir = target_workspace.to_string_lossy().into_owned();
        let move_res = api
            .call_raw(
                Method::POST,
                &["api", "session", &fork_id, "move"],
                &[],
                Some(json!({ "directory": target_dir })),
                OPENCODE_FORK_TIMEOUT,
            )
            .await;
        if let Err(move_err) = move_res {
            let _ = api
                .call_raw(
                    Method::DELETE,
                    &["api", "session", &fork_id],
                    &[],
                    None,
                    OPENCODE_ROLLBACK_DELETE_TIMEOUT,
                )
                .await;
            return Err(NativeSessionOpError::Protocol(format!(
                "OpenCode 跨目录移动分叉会话失败，已回滚删除远端分叉会话：{}",
                move_err.message
            )));
        }
    }

    let title = forked
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| request.title.clone());

    Ok(ForkNativeSessionResult {
        native_session: fork_id,
        continuation_identity: Some(continuation_identity(&launch)),
        title,
    })
}

/// Acquires a verified remote or shared local OpenCode 2.x HTTP endpoint.
pub(crate) async fn acquire_endpoint(
    servers: &LocalServers,
    workspace: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<(Endpoint, Option<Arc<local_server::LocalServer>>), NativeSessionOpError> {
    if let Some(url) = http::effective_server_url(&launch.spec) {
        let api = Endpoint::external(url, launch.runtime.server_password.as_deref())
            .map_err(NativeSessionOpError::Protocol)?;
        api.probe_v2_version()
            .await
            .map_err(|error| NativeSessionOpError::Protocol(error.message))?;
        Ok((api, None))
    } else {
        let server = local_server::acquire_local_server(servers, launch, workspace, "", false)
            .await
            .map_err(|error| NativeSessionOpError::Io(error.message))?;
        Ok((server.endpoint.clone(), Some(server)))
    }
}

/// Resolves an optional turn-level cutoff into the OpenCode exclusive successor `messageID`.
/// In OpenCode 2.x, `POST /api/session/{id}/fork` keeps messages strictly before `messageID`, so
/// forking at turn `N` passes the user message ID of turn `N + 1` (or omits `messageID` at tail).
async fn resolve_cutoff_message_id(
    api: &Endpoint,
    source_id: &str,
    request: &ForkNativeSessionRequest,
) -> Result<Option<String>, NativeSessionOpError> {
    let explicit = request
        .up_to_native_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if explicit.is_none() && request.up_to_turn_ordinal.is_none() {
        return Ok(None);
    }
    if explicit.is_none() && request.up_to_turn_ordinal == Some(0) {
        return Err(NativeSessionOpError::NotFound(
            "OpenCode 分叉轮次序号必须大于等于 1".into(),
        ));
    }

    let workspace_str = request.workspace.to_string_lossy().into_owned();
    let query = [("location[directory]", workspace_str.as_str())];
    let payload = api
        .call_raw(
            Method::GET,
            &["api", "session", source_id, "message"],
            &query,
            None,
            OPENCODE_FORK_TIMEOUT,
        )
        .await
        .map_err(map_http_error)?;
    let list = unwrap_data(&payload)
        .as_array()
        .ok_or_else(|| NativeSessionOpError::Protocol("OpenCode 消息列表响应格式无效".into()))?;

    let mut entries: Vec<(String, bool)> = Vec::new();
    for entry in list {
        let info = entry.get("info").unwrap_or(entry);
        let role = info.get("role").and_then(Value::as_str).unwrap_or("");
        let is_user = role.eq_ignore_ascii_case("user");
        if let Some(id) = info
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            entries.push((id.to_string(), is_user));
        }
    }

    if let Some(explicit_id) = explicit {
        let Some(pos) = entries.iter().position(|(id, _)| id == explicit_id) else {
            return Err(NativeSessionOpError::NotFound(format!(
                "OpenCode 原生会话中未找到消息边界 {explicit_id}"
            )));
        };
        if entries[pos].1 {
            return Ok(entries[pos + 1..]
                .iter()
                .find(|(_, is_user)| *is_user)
                .map(|(id, _)| id.clone()));
        }
        return Ok(entries.get(pos + 1).map(|(id, _)| id.clone()));
    }

    let ordinal_usize = request.up_to_turn_ordinal.unwrap_or_default() as usize;
    let user_message_ids: Vec<&str> = entries
        .iter()
        .filter_map(|(id, is_user)| is_user.then_some(id.as_str()))
        .collect();
    if user_message_ids.len() < ordinal_usize {
        return Err(NativeSessionOpError::NotFound(format!(
            "OpenCode 原生会话中未找到第 {ordinal_usize} 轮对应的消息边界"
        )));
    }
    // Turn `ordinal` is the last turn: omit `messageID` to fork the entire session through its tail.
    Ok(user_message_ids
        .get(ordinal_usize)
        .map(|id| (*id).to_string()))
}

/// Returns whether two workspace paths resolve to the same canonical directory.
fn same_workspace(left: &Path, right: &Path) -> bool {
    let a = dunce::canonicalize(left).unwrap_or_else(|_| left.to_path_buf());
    let b = dunce::canonicalize(right).unwrap_or_else(|_| right.to_path_buf());
    a == b
}

/// Unwraps an optional top-level `{ "data": ... }` OpenCode JSON envelope.
pub(crate) fn unwrap_data(value: &Value) -> &Value {
    value.get("data").unwrap_or(value)
}

/// Maps OpenCode HTTP transport and status errors onto `NativeSessionOpError`.
pub(crate) fn map_http_error(error: HttpError) -> NativeSessionOpError {
    match error.status {
        Some(404) => NativeSessionOpError::NotFound(error.message),
        Some(405 | 501) => NativeSessionOpError::Unsupported,
        _ => {
            let lower = error.message.to_ascii_lowercase();
            if lower.contains("超时") || lower.contains("timed out") {
                NativeSessionOpError::Timeout(error.message)
            } else {
                NativeSessionOpError::Protocol(error.message)
            }
        }
    }
}
