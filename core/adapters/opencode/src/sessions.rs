//! Standalone OpenCode 2.x native session discovery (`GET /api/session?parentID=null`) and
//! read-only history extraction (`GET /api/session/{id}/message`) over HTTP. Filters out child
//! subagent sessions and normalizes OpenCode message parts into compact `ImportedTurnRecord` items.

use std::{path::PathBuf, time::Duration};

use reqwest::Method;
use serde_json::Value;

use pamu_adapter_support::sessions::{self, DEFAULT_SCAN_MAX_TOTAL, DEFAULT_SCAN_PAGE_SIZE};
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, ResolvedProviderLaunch,
};

use crate::{
    fork::map_http_error,
    http::unwrap_data_ref,
    local_server::{self, LocalServers},
};

/// Bounded HTTP timeout for OpenCode session list and history requests.
const OPENCODE_SESSIONS_TIMEOUT: Duration = Duration::from_secs(25);

/// Lists top-level OpenCode 2.x sessions via `GET /api/session?parentID=null`.
pub(crate) async fn run_list_native_sessions(
    servers: &LocalServers,
    request: NativeSessionListRequest,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let fallback_workspace = request
        .workspace
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let (api, _owned_server) =
        local_server::acquire_auxiliary_endpoint(servers, &fallback_workspace, &launch)
            .await
            .map_err(|error| NativeSessionOpError::Protocol(error.message))?;

    let dir_string = request
        .workspace
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned());
    let mut query: Vec<(&str, &str)> = vec![("parentID", "null")];
    if let Some(dir) = dir_string.as_deref() {
        query.push(("location[directory]", dir));
    }

    let raw = api
        .call_raw(
            Method::GET,
            &["api", "session"],
            &query,
            None,
            OPENCODE_SESSIONS_TIMEOUT,
        )
        .await
        .map_err(map_http_error)?;

    let list = unwrap_data_ref(&raw)
        .as_array()
        .ok_or_else(|| NativeSessionOpError::Protocol("OpenCode 会话列表响应格式无效".into()))?;

    let mut summaries = Vec::with_capacity(list.len());
    for entry in list {
        if has_parent_session(entry) {
            continue;
        }
        let Some(summary) = parse_opencode_summary(entry) else {
            continue;
        };
        if !sessions::workspace_matches(
            summary.workspace_path.as_deref(),
            request.workspace.as_deref(),
        ) {
            continue;
        }
        summaries.push(summary);
    }

    let limit = if request.limit == 0 {
        DEFAULT_SCAN_PAGE_SIZE
    } else {
        request.limit
    };
    Ok(sessions::paginate_summaries(
        summaries,
        limit,
        request.cursor.as_deref(),
        DEFAULT_SCAN_MAX_TOTAL,
    ))
}

/// Reads bounded read-only conversation history for one OpenCode 2.x session via
/// `GET /api/session/{id}/message`.
pub(crate) async fn run_read_native_session_history(
    servers: &LocalServers,
    native_session: String,
    workspace: Option<PathBuf>,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let session_id = native_session.trim().to_string();
    if session_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "缺少有效的 OpenCode 原生会话标识".into(),
        ));
    }

    let fallback_workspace = workspace
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let (api, _owned_server) =
        local_server::acquire_auxiliary_endpoint(servers, &fallback_workspace, &launch)
            .await
            .map_err(|error| NativeSessionOpError::Protocol(error.message))?;

    let dir_string = workspace.as_ref().map(|p| p.to_string_lossy().into_owned());
    let mut query: Vec<(&str, &str)> = Vec::new();
    if let Some(dir) = dir_string.as_deref() {
        query.push(("location[directory]", dir));
    }

    let session_meta = api
        .call_raw(
            Method::GET,
            &["api", "session", &session_id],
            &query,
            None,
            OPENCODE_SESSIONS_TIMEOUT,
        )
        .await
        .ok();
    let meta_obj = session_meta.as_ref().map(unwrap_data_ref);
    let mut title = meta_obj
        .and_then(|obj| obj.get("title"))
        .and_then(Value::as_str)
        .and_then(|s| sessions::compact_preview(s, 96));
    let workspace_path = meta_obj
        .and_then(|obj| obj.get("directory").or_else(|| obj.get("cwd")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or(workspace);

    let payload = api
        .call_raw(
            Method::GET,
            &["api", "session", &session_id, "message"],
            &query,
            None,
            OPENCODE_SESSIONS_TIMEOUT,
        )
        .await
        .map_err(map_http_error)?;
    let list = unwrap_data_ref(&payload)
        .as_array()
        .ok_or_else(|| NativeSessionOpError::Protocol("OpenCode 消息列表响应格式无效".into()))?;

    let turns = normalize_opencode_messages(list);
    if title.is_none() {
        title = turns
            .first()
            .and_then(|turn| sessions::compact_preview(&turn.prompt, 96));
    }

    Ok(NativeSessionHistory {
        native_session: session_id,
        title,
        workspace_path,
        turns,
        truncated: false,
        omitted_turns: 0,
        source_permission_mode: None,
    })
}

/// Reports whether an OpenCode session object references a parent session (subagent child).
fn has_parent_session(entry: &Value) -> bool {
    entry
        .get("parentID")
        .or_else(|| entry.get("parentId"))
        .or_else(|| entry.get("parent_id"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
}

/// Parses one OpenCode `/api/session` JSON object into `NativeSessionSummary`.
fn parse_opencode_summary(entry: &Value) -> Option<NativeSessionSummary> {
    let native_session = entry
        .get("id")
        .or_else(|| entry.get("sessionID"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let title = entry
        .get("title")
        .and_then(Value::as_str)
        .and_then(|s| sessions::compact_preview(s, 96));
    let preview = entry
        .get("summary")
        .and_then(Value::as_str)
        .and_then(|s| sessions::compact_preview(s, 160))
        .or_else(|| title.clone());
    let workspace_path = entry
        .get("directory")
        .or_else(|| entry.get("cwd"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let time = entry.get("time");
    let created_at = time
        .and_then(|t| t.get("created"))
        .or_else(|| entry.get("createdAt"))
        .and_then(sessions::parse_timestamp_ms);
    let updated_at = time
        .and_then(|t| t.get("updated"))
        .or_else(|| entry.get("updatedAt"))
        .and_then(sessions::parse_timestamp_ms)
        .or(created_at);

    Some(NativeSessionSummary {
        native_session,
        title,
        preview,
        workspace_path,
        updated_at,
        created_at,
        message_count: None,
        model_id: entry
            .get("modelID")
            .or_else(|| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::to_string),
        external_lock_pid: None,
    })
}

/// Pairs OpenCode `/api/session/{id}/message` records into ordered `ImportedTurnRecord`s.
fn normalize_opencode_messages(entries: &[Value]) -> Vec<ImportedTurnRecord> {
    let mut turns: Vec<ImportedTurnRecord> = Vec::new();
    let mut current: Option<ImportedTurnRecord> = None;

    for entry in entries {
        let info = entry.get("info").unwrap_or(entry);
        let role = info.get("role").and_then(Value::as_str).unwrap_or("");
        let msg_id = info
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let ts = info
            .get("time")
            .and_then(|t| t.get("created").or_else(|| t.get("completed")))
            .or_else(|| info.get("createdAt"))
            .and_then(sessions::parse_timestamp_ms);
        let (text, tools) = extract_opencode_parts(entry);

        if role.eq_ignore_ascii_case("user") {
            if text.is_empty() {
                continue;
            }
            if let Some(prev) = current.take() {
                turns.push(prev);
            }
            current = Some(ImportedTurnRecord {
                prompt: text,
                response: String::new(),
                tool_summaries: Vec::new(),
                native_turn_ref: msg_id,
                started_at: ts,
                completed_at: ts,
            });
        } else if role.eq_ignore_ascii_case("assistant") {
            if text.is_empty() && tools.is_empty() {
                continue;
            }
            let turn = current.get_or_insert_with(|| ImportedTurnRecord {
                prompt: String::new(),
                response: String::new(),
                tool_summaries: Vec::new(),
                native_turn_ref: msg_id.clone(),
                started_at: ts,
                completed_at: ts,
            });
            if !text.is_empty() {
                if !turn.response.is_empty() {
                    turn.response.push_str("\n\n");
                }
                turn.response.push_str(&text);
            }
            turn.tool_summaries.extend(tools);
            if msg_id.is_some() {
                turn.native_turn_ref = msg_id;
            }
            if ts.is_some() {
                turn.completed_at = ts;
            }
        }
    }

    if let Some(last) = current {
        turns.push(last);
    }
    turns
}

/// Extracts plain text and compact tool summaries from one OpenCode message object's `parts`.
fn extract_opencode_parts(entry: &Value) -> (String, Vec<ImportedToolSummary>) {
    let mut text_parts: Vec<String> = Vec::new();
    let mut tool_summaries: Vec<ImportedToolSummary> = Vec::new();

    if let Some(direct) = entry
        .get("text")
        .or_else(|| entry.get("content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        text_parts.push(direct.to_string());
    }

    if let Some(parts) = entry.get("parts").and_then(Value::as_array) {
        for part in parts {
            let part_type = part.get("type").and_then(Value::as_str).unwrap_or("");
            if part_type == "text" {
                if let Some(text) = part
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    text_parts.push(text.to_string());
                }
            } else if part_type == "tool" || part_type == "tool-invocation" {
                let tool_name = part
                    .get("tool")
                    .or_else(|| part.get("name"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool")
                    .to_string();
                let detail = part
                    .get("state")
                    .and_then(|s| {
                        s.get("title")
                            .or_else(|| s.get("input").and_then(|i| i.get("command")))
                    })
                    .or_else(|| part.get("title"))
                    .and_then(Value::as_str)
                    .and_then(|s| sessions::compact_preview(s, 120));
                let title = match &detail {
                    Some(d) => format!("{tool_name}: {d}"),
                    None => tool_name.clone(),
                };
                tool_summaries.push(ImportedToolSummary {
                    tool_name,
                    title,
                    summary: detail,
                });
            }
        }
    }

    (text_parts.join("\n"), tool_summaries)
}
