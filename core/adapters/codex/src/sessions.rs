//! Standalone Codex native session discovery (`thread/list`) and read-only history extraction
//! (`thread/read`) via short-lived `codex app-server` JSON-RPC. Excludes subagent and ephemeral
//! threads and normalizes turn history into compact Pamu `ImportedTurnRecord` summaries.

use std::{path::PathBuf, time::Duration};

use serde_json::{Map, Value, json};
use tokio::time::timeout;

use pamu_adapter_support::{
    sessions::{self, DEFAULT_SCAN_MAX_TOTAL, DEFAULT_SCAN_PAGE_SIZE},
    stdio::JsonProcess,
};
use pamu_platform::process;
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, PermissionMode,
    ResolvedProviderLaunch,
};

use crate::{Peer, fork::classify_codex_rpc_error, home, locate};

/// Bounded timeout for standalone Codex `thread/list` and `thread/read` JSON-RPC flows.
const CODEX_SESSIONS_TIMEOUT: Duration = Duration::from_secs(25);

/// Lists discoverable top-level Codex native threads via `codex app-server` `thread/list`.
pub(crate) async fn run_list_native_sessions(
    request: NativeSessionListRequest,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let mut peer = spawn_codex_peer(request.workspace.as_deref(), &launch)?;

    let outcome = timeout(CODEX_SESSIONS_TIMEOUT, async {
        initialize_peer(&mut peer).await?;

        let limit = if request.limit == 0 {
            DEFAULT_SCAN_PAGE_SIZE
        } else {
            request.limit.min(DEFAULT_SCAN_PAGE_SIZE)
        };
        let mut params = Map::new();
        params.insert("limit".into(), json!(limit));
        if let Some(cursor) = request
            .cursor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            params.insert("cursor".into(), Value::String(cursor.to_string()));
        }
        if let Some(workspace) = request.workspace.as_deref() {
            params.insert(
                "cwd".into(),
                Value::String(workspace.to_string_lossy().into_owned()),
            );
        }

        let response = peer
            .call_within("thread/list", Value::Object(params), CODEX_SESSIONS_TIMEOUT)
            .await
            .map_err(classify_codex_rpc_error)?;

        let raw_threads = response
            .get("data")
            .or_else(|| response.get("threads"))
            .or_else(|| response.get("items"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let mut sessions = Vec::with_capacity(raw_threads.len());
        for entry in raw_threads {
            if is_excluded_codex_thread(entry) {
                continue;
            }
            let Some(summary) = parse_codex_summary(entry) else {
                continue;
            };
            if !sessions::workspace_matches(
                summary.workspace_path.as_deref(),
                request.workspace.as_deref(),
            ) {
                continue;
            }
            sessions.push(summary);
        }

        let next_cursor = response
            .get("nextCursor")
            .or_else(|| response.get("next_cursor"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let truncated = sessions.len() > DEFAULT_SCAN_MAX_TOTAL;
        if truncated {
            sessions.truncate(DEFAULT_SCAN_MAX_TOTAL);
        }

        Ok(NativeSessionListPage {
            sessions,
            next_cursor,
            truncated,
        })
    })
    .await;

    peer.close().await;

    match outcome {
        Ok(inner) => inner,
        Err(_) => Err(NativeSessionOpError::Timeout(
            "Codex 原生会话列表扫描超时".into(),
        )),
    }
}

/// Reads bounded read-only conversation history for one Codex native thread via `thread/read`.
pub(crate) async fn run_read_native_session_history(
    native_session: String,
    workspace: Option<PathBuf>,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let thread_id = native_session.trim().to_string();
    if thread_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "缺少有效的 Codex 原生会话标识".into(),
        ));
    }

    let mut peer = spawn_codex_peer(workspace.as_deref(), &launch)?;

    let outcome = timeout(CODEX_SESSIONS_TIMEOUT, async {
        initialize_peer(&mut peer).await?;

        let response = peer
            .call_within(
                "thread/read",
                json!({ "threadId": thread_id, "includeTurns": true }),
                CODEX_SESSIONS_TIMEOUT,
            )
            .await
            .map_err(classify_codex_rpc_error)?;

        let thread_doc = response.get("thread").unwrap_or(&response);
        let title = thread_doc
            .get("title")
            .or_else(|| thread_doc.get("name"))
            .and_then(Value::as_str)
            .and_then(|s| sessions::compact_preview(s, 96));
        let workspace_path = thread_doc
            .get("cwd")
            .or_else(|| thread_doc.get("workspace"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or(workspace);

        let raw_turns = thread_doc
            .get("turns")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let turns: Vec<ImportedTurnRecord> =
            raw_turns.iter().filter_map(parse_codex_turn).collect();
        let source_permission_mode = parse_codex_permission_mode(thread_doc);

        Ok(NativeSessionHistory {
            native_session: thread_id,
            title: title.or_else(|| {
                turns
                    .first()
                    .and_then(|turn| sessions::compact_preview(&turn.prompt, 96))
            }),
            workspace_path,
            turns,
            truncated: false,
            omitted_turns: 0,
            source_permission_mode,
        })
    })
    .await;

    peer.close().await;

    match outcome {
        Ok(inner) => inner,
        Err(_) => Err(NativeSessionOpError::Timeout(
            "Codex 原生会话历史读取超时".into(),
        )),
    }
}

/// Spawns one short-lived `codex app-server` JSON-RPC peer.
fn spawn_codex_peer(
    workspace: Option<&std::path::Path>,
    launch: &ResolvedProviderLaunch,
) -> Result<Peer, NativeSessionOpError> {
    let path = locate(&launch.spec).map_err(|err| NativeSessionOpError::Io(err.message))?;
    let resolved_home = home::prepare_codex_home(&launch.spec);
    let mut command = process::cli_command(&path).map_err(NativeSessionOpError::Io)?;
    command.args(&resolved_home.extra_args);
    if let Some(dir) = workspace.filter(|p| p.is_dir()) {
        let trust_launch = home::build_codex_trust_launch(
            dir,
            &pamu_provider_api::WorkspaceSessionTrustPolicy::default(),
        );
        command.args(&trust_launch.args);
        command.arg("app-server");
        command.current_dir(dir);
    } else {
        command.arg("app-server");
    }
    home::apply_codex_env(&mut command, launch, &resolved_home);
    let proc = JsonProcess::spawn(command).map_err(NativeSessionOpError::Io)?;
    Ok(Peer::new(proc))
}

/// Completes the Codex `initialize` + `initialized` JSON-RPC handshake on `peer`.
async fn initialize_peer(peer: &mut Peer) -> Result<(), NativeSessionOpError> {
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
        CODEX_SESSIONS_TIMEOUT,
    )
    .await
    .map_err(classify_codex_rpc_error)?;
    peer.send_frame(&json!({ "method": "initialized" }))
        .await
        .map_err(NativeSessionOpError::Protocol)
}

/// Reports whether a Codex `thread/list` record is a subagent or ephemeral/temporary thread.
fn is_excluded_codex_thread(entry: &Value) -> bool {
    if entry.get("ephemeral").and_then(Value::as_bool) == Some(true)
        || entry.get("isSubagent").and_then(Value::as_bool) == Some(true)
        || entry.get("is_subagent").and_then(Value::as_bool) == Some(true)
        || entry.get("temporary").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    if entry
        .get("parentThreadId")
        .or_else(|| entry.get("parent_thread_id"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        return true;
    }
    if let Some(source) = entry.get("source") {
        if let Some(text) = source.as_str() {
            let lower = text.to_ascii_lowercase();
            if lower.contains("subagent")
                || lower.contains("collab")
                || lower.contains("ephemeral")
                || lower.contains("temp")
            {
                return true;
            }
        } else if source.get("subAgent").is_some() || source.get("subagent").is_some() {
            return true;
        }
    }
    false
}

/// Parses one Codex `thread/list` JSON object into `NativeSessionSummary`.
fn parse_codex_summary(entry: &Value) -> Option<NativeSessionSummary> {
    let native_session = entry
        .get("id")
        .or_else(|| entry.get("threadId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let preview = entry
        .get("preview")
        .or_else(|| entry.get("firstPrompt"))
        .and_then(Value::as_str)
        .and_then(|s| sessions::compact_preview(s, 160));
    let title = entry
        .get("title")
        .or_else(|| entry.get("name"))
        .and_then(Value::as_str)
        .and_then(|s| sessions::compact_preview(s, 96))
        .or_else(|| {
            preview
                .as_deref()
                .and_then(|s| sessions::compact_preview(s, 96))
        });
    let workspace_path = entry
        .get("cwd")
        .or_else(|| entry.get("workspace"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let updated_at = entry
        .get("updatedAt")
        .or_else(|| entry.get("updated_at"))
        .or_else(|| entry.get("createdAt"))
        .or_else(|| entry.get("created_at"))
        .and_then(sessions::parse_timestamp_ms);
    let created_at = entry
        .get("createdAt")
        .or_else(|| entry.get("created_at"))
        .and_then(sessions::parse_timestamp_ms);
    let message_count = entry
        .get("turnCount")
        .or_else(|| entry.get("messageCount"))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    let model_id = entry
        .get("model")
        .or_else(|| entry.get("modelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    Some(NativeSessionSummary {
        native_session,
        title,
        preview,
        workspace_path,
        updated_at,
        created_at,
        message_count,
        model_id,
        external_lock_pid: None,
    })
}

/// Projects one Codex `thread/read` turn item into prompt text, assistant text, or tool summaries.
fn collect_codex_turn_item(
    item: &Value,
    prompt_parts: &mut Vec<String>,
    response_parts: &mut Vec<String>,
    tool_summaries: &mut Vec<ImportedToolSummary>,
) {
    match item.get("type").and_then(Value::as_str).unwrap_or("") {
        "userMessage" | "user_message" => {
            let text = extract_codex_message_text(item);
            if !text.is_empty() {
                prompt_parts.push(text);
            }
        }
        "agentMessage" | "agent_message" | "assistantMessage" | "assistant_message" => {
            let text = extract_codex_message_text(item);
            if !text.is_empty() {
                response_parts.push(text);
            }
        }
        "commandExecution" | "command_execution" => {
            let command = item
                .get("command")
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 120));
            let title = command
                .as_ref()
                .map_or_else(|| "shell".to_string(), |cmd| format!("shell: {cmd}"));
            tool_summaries.push(ImportedToolSummary {
                tool_name: "shell".to_string(),
                title,
                summary: command,
            });
        }
        "fileChange" | "file_change" => {
            let path = item
                .get("path")
                .or_else(|| {
                    item.get("changes")
                        .and_then(Value::as_array)
                        .and_then(|arr| arr.first())
                        .and_then(|c| c.get("path"))
                })
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 120));
            let title = path
                .as_ref()
                .map_or_else(|| "edit".to_string(), |p| format!("edit: {p}"));
            tool_summaries.push(ImportedToolSummary {
                tool_name: "edit".to_string(),
                title,
                summary: path,
            });
        }
        "mcpToolCall" | "mcp_tool_call" | "toolCall" | "tool_call" => {
            let tool_name = item
                .get("tool")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            let detail = item
                .get("title")
                .and_then(Value::as_str)
                .and_then(|s| sessions::compact_preview(s, 120));
            let title = detail
                .as_ref()
                .map_or_else(|| tool_name.clone(), |d| format!("{tool_name}: {d}"));
            tool_summaries.push(ImportedToolSummary {
                tool_name,
                title,
                summary: detail,
            });
        }
        _ => {}
    }
}

/// Normalizes one Codex `thread/read` turn record into `ImportedTurnRecord`.
fn parse_codex_turn(turn: &Value) -> Option<ImportedTurnRecord> {
    let mut prompt_parts: Vec<String> = Vec::new();
    let mut response_parts: Vec<String> = Vec::new();
    let mut tool_summaries: Vec<ImportedToolSummary> = Vec::new();

    if let Some(direct_prompt) = turn
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        prompt_parts.push(direct_prompt.to_string());
    }
    if let Some(direct_response) = turn
        .get("response")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        response_parts.push(direct_response.to_string());
    }
    if let Some(items) = turn.get("items").and_then(Value::as_array) {
        for item in items {
            collect_codex_turn_item(
                item,
                &mut prompt_parts,
                &mut response_parts,
                &mut tool_summaries,
            );
        }
    }

    let prompt = prompt_parts.join("\n").trim().to_string();
    let response = response_parts.join("\n\n").trim().to_string();
    if prompt.is_empty() && response.is_empty() && tool_summaries.is_empty() {
        return None;
    }

    Some(ImportedTurnRecord {
        prompt,
        response,
        tool_summaries,
        native_turn_ref: turn
            .get("id")
            .or_else(|| turn.get("turnId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        started_at: turn
            .get("startedAt")
            .or_else(|| turn.get("createdAt"))
            .and_then(sessions::parse_timestamp_ms),
        completed_at: turn
            .get("completedAt")
            .or_else(|| turn.get("updatedAt"))
            .and_then(sessions::parse_timestamp_ms),
    })
}

/// Extracts plain text from a Codex turn item (`text` field or `content` block array).
fn extract_codex_message_text(item: &Value) -> String {
    if let Some(text) = item.get("text").and_then(Value::as_str) {
        return text.trim().to_string();
    }
    if let Some(content) = item.get("content") {
        if let Some(text) = content.as_str() {
            return text.trim().to_string();
        }
        if let Some(blocks) = content.as_array() {
            let parts: Vec<&str> = blocks
                .iter()
                .filter_map(|block| {
                    block
                        .get("text")
                        .or_else(|| block.get("value"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            return parts.join("\n");
        }
    }
    String::new()
}

/// Extracts an external permission mode hint from Codex `thread/read` metadata so Pamu
/// can clamp dangerous `danger-full-access` / `never` sessions on import.
fn parse_codex_permission_mode(thread_doc: &Value) -> Option<PermissionMode> {
    let approval = thread_doc
        .get("approvalPolicy")
        .or_else(|| thread_doc.get("approval_policy"))
        .and_then(Value::as_str)
        .map(str::trim);
    let sandbox = thread_doc
        .get("sandbox")
        .or_else(|| thread_doc.get("sandboxMode"))
        .or_else(|| thread_doc.get("sandbox_mode"))
        .and_then(Value::as_str)
        .map(str::trim);
    let explicit = thread_doc
        .get("permissionMode")
        .or_else(|| thread_doc.get("permission_mode"))
        .and_then(Value::as_str)
        .map(str::trim);

    if explicit == Some("full_access")
        || sandbox == Some("danger-full-access")
        || (approval == Some("never") && sandbox != Some("read-only"))
    {
        return Some(PermissionMode::FullAccess);
    }
    if sandbox == Some("read-only") || explicit == Some("read_only") {
        return Some(PermissionMode::ReadOnly);
    }
    if explicit == Some("auto_edit") {
        return Some(PermissionMode::AutoEdit);
    }
    if explicit == Some("ask") {
        return Some(PermissionMode::Ask);
    }
    None
}
