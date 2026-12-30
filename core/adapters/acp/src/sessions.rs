//! Standalone ACP v1 native session discovery (`session/list`) and read-only history replay
//! (`session/load`). Strictly enforces `ADR-0002` capability honesty: executes `session/list`
//! only when `initialize` advertises `sessionCapabilities.list` AND (`loadSession` or
//! `sessionCapabilities.resume`), otherwise returning `NativeSessionOpError::Unsupported`.

use std::{path::PathBuf, time::Duration};

use agent_client_protocol::v1::{
    self,
    schema::{ContentBlock, ListSessionsRequest, SessionUpdate},
};
use tokio::time::timeout;

use pamu_adapter_support::sessions::{self, ImportedHistoryCollector};
use pamu_provider_api::{
    ImportedToolSummary, NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest,
    NativeSessionOpError, NativeSessionSummary, ResolvedProviderLaunch,
};

use crate::{
    catalog::authenticate_if_configured,
    ephemeral::AcpEphemeralClient,
    flavor::{AcpFlavor, build_initialize_request},
};

/// Bounded timeout ceiling for standalone ACP `session/list` and `session/load` operations.
const ACP_SESSIONS_TIMEOUT: Duration = Duration::from_secs(25);

/// Quiet drain window after `session/load` resolves to collect all replayed `SessionNotification`s.
const ACP_LOAD_REPLAY_QUIET_WINDOW: Duration = Duration::from_millis(200);

/// Converts an ACP `ListSessionsResponse` into a workspace-filtered `NativeSessionListPage`.
async fn normalize_acp_session_list(
    response: agent_client_protocol::v1::schema::ListSessionsResponse,
    workspace_filter: Option<&std::path::Path>,
) -> NativeSessionListPage {
    let mut parsed = Vec::with_capacity(response.sessions.len());
    for info in response.sessions {
        let id = info.session_id.to_string();
        if id.trim().is_empty() {
            continue;
        }
        let workspace_path = (!info.cwd.as_os_str().is_empty()).then_some(info.cwd);
        let title = info
            .title
            .as_deref()
            .and_then(|s| sessions::compact_preview(s, 96));
        let updated_at = info
            .updated_at
            .as_deref()
            .and_then(sessions::parse_iso8601_ms);
        parsed.push(NativeSessionSummary {
            native_session_id: id,
            title: title.clone(),
            preview: title,
            workspace_path,
            updated_at,
            created_at: None,
            message_count: None,
            model_id: None,
            external_lock_pid: None,
        });
    }
    let summaries =
        sessions::filter_by_workspace(parsed, workspace_filter, |s| s.workspace_path.as_deref())
            .await;
    let next_cursor = response
        .next_cursor
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    NativeSessionListPage {
        sessions: summaries,
        next_cursor,
        truncated: false,
    }
}

/// Lists discoverable native ACP sessions when the peer advertises both `sessionCapabilities.list`
/// and a restorable session capability (`loadSession` or `sessionCapabilities.resume`).
pub(crate) async fn run_list_native_sessions(
    flavor: &dyn AcpFlavor,
    request: NativeSessionListRequest,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let resolved = flavor
        .resolve_command(&launch)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let handshake_budget = flavor.handshake_timeout();
    let client = AcpEphemeralClient::new(
        &resolved,
        request.workspace.as_deref(),
        ACP_SESSIONS_TIMEOUT.max(handshake_budget),
        &launch.runtime.secret_values,
    );

    client
        .run_session_op("ACP native session list scan timed out", async |cx| {
            let initialize = timeout(handshake_budget, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;

            authenticate_if_configured(&cx, &launch.spec, handshake_budget).await?;

            let caps = &initialize.agent_capabilities;
            let can_list = caps.session_capabilities.list.is_some();
            let can_restore = caps.load_session || caps.session_capabilities.resume.is_some();
            if !can_list || !can_restore {
                return Ok(Err(NativeSessionOpError::Unsupported));
            }

            let mut list_req = ListSessionsRequest::new();
            if let Some(workspace) = request.workspace.clone() {
                let fallback = workspace.clone();
                let canonical = tokio::task::spawn_blocking(move || {
                    dunce::canonicalize(&workspace).unwrap_or(workspace)
                })
                .await
                .unwrap_or(fallback);
                list_req = list_req.cwd(canonical);
            }
            if let Some(cursor) = request
                .cursor
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                list_req = list_req.cursor(cursor.to_string());
            }

            match cx.send_request(list_req).block_task().await {
                Ok(response) => Ok(Ok(normalize_acp_session_list(
                    response,
                    request.workspace.as_deref(),
                )
                .await)),
                Err(error) => Ok(Err(classify_acp_session_op_error(error))),
            }
        })
        .await
}

/// Reads replayed read-only history for one ACP session via `session/load` when supported,
/// or returns an empty history record when the peer supports `session/resume` without replay.
pub(crate) async fn run_read_native_session_history(
    flavor: &dyn AcpFlavor,
    native_session_id: String,
    workspace: Option<PathBuf>,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let session_id = native_session_id.trim().to_string();
    if session_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "Missing a valid ACP native session ID".into(),
        ));
    }

    let resolved = flavor
        .resolve_command(&launch)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let cwd = workspace
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let canonical_cwd = dunce::canonicalize(&cwd).unwrap_or_else(|_| cwd.clone());
    let handshake_budget = flavor.handshake_timeout();
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(&canonical_cwd),
        ACP_SESSIONS_TIMEOUT.max(handshake_budget),
        &launch.runtime.secret_values,
    );

    client
        .run_session_op("ACP native session history read timed out", async |cx| {
            let initialize = timeout(handshake_budget, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;

            authenticate_if_configured(&cx, &launch.spec, handshake_budget).await?;

            let caps = &initialize.agent_capabilities;
            if !caps.load_session {
                if caps.session_capabilities.resume.is_some() {
                    return Ok(Ok(NativeSessionHistory {
                        native_session_id: session_id.clone(),
                        title: None,
                        workspace_path: Some(canonical_cwd.clone()),
                        turns: Vec::new(),
                        truncated: false,
                        omitted_turns: 0,
                        source_permission_mode: None,
                    }));
                }
                return Ok(Err(NativeSessionOpError::Unsupported));
            }

            let setup = match cx
                .load_session(session_id.clone(), &canonical_cwd)
                .block_task()
                .start_session()
                .await
            {
                Ok(setup) => setup,
                Err(error) => return Ok(Err(classify_acp_session_op_error(error))),
            };
            Ok(Ok(collect_loaded_session_history(
                setup.session,
                &session_id,
                &canonical_cwd,
            )
            .await))
        })
        .await
}

/// Applies one replayed ACP `SessionUpdate` onto the shared bounded history collector.
pub(crate) fn apply_replay_update(collector: &mut ImportedHistoryCollector, update: SessionUpdate) {
    match update {
        SessionUpdate::UserMessageChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content {
                collector.push_user_chunk(&text.text);
            }
        }
        SessionUpdate::AgentMessageChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content {
                collector.push_assistant_chunk(&text.text);
            }
        }
        SessionUpdate::ToolCall(tool_call) => {
            let title = sessions::compact_preview(&tool_call.title, 120)
                .unwrap_or_else(|| "tool".to_string());
            collector.push_tool_summary(ImportedToolSummary {
                tool_name: format!("{:?}", tool_call.kind).to_ascii_lowercase(),
                title: title.clone(),
                summary: Some(title),
            });
        }
        _ => {}
    }
}

/// Drains replayed `SessionNotification` updates from a loaded ACP session into `NativeSessionHistory`.
async fn collect_loaded_session_history(
    mut active: v1::ActiveSession<'_, agent_client_protocol::Agent>,
    session_id: &str,
    canonical_cwd: &std::path::Path,
) -> NativeSessionHistory {
    let mut collector = ImportedHistoryCollector::new();
    while let Ok(Ok(message)) = timeout(ACP_LOAD_REPLAY_QUIET_WINDOW, active.read_update()).await {
        if let v1::SessionMessage::Message(dispatch) = message
            && let Some(update) = crate::session::decode_session_update_only(dispatch)
        {
            apply_replay_update(&mut collector, update);
        }
    }
    collector.into_history(
        session_id.to_string(),
        None,
        Some(canonical_cwd.to_path_buf()),
        None,
        false,
    )
}

/// Maps ACP JSON-RPC errors onto typed `NativeSessionOpError` variants.
pub(crate) fn classify_acp_session_op_error(
    error: agent_client_protocol::Error,
) -> NativeSessionOpError {
    let message = error.to_string();
    let lower = message.to_ascii_lowercase();
    if lower.contains("method not found")
        || lower.contains("-32601")
        || lower.contains("unsupported")
    {
        NativeSessionOpError::Unsupported
    } else if lower.contains("not found") || lower.contains("unknown session") {
        NativeSessionOpError::NotFound(message)
    } else {
        NativeSessionOpError::Protocol(message)
    }
}
