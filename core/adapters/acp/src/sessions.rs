//! Standalone ACP v1 native session discovery (`session/list`) and read-only history replay
//! (`session/load`). Strictly enforces `ADR-0002` capability honesty: executes `session/list`
//! only when `initialize` advertises `sessionCapabilities.list` AND (`loadSession` or
//! `sessionCapabilities.resume`), otherwise returning `NativeSessionOpError::Unsupported`.

use std::{path::PathBuf, time::Duration};

use agent_client_protocol::{
    Client,
    schema::ProtocolVersion,
    v1::{
        self,
        schema::{
            ContentBlock, InitializeRequest, ListSessionsRequest, SessionNotification,
            SessionUpdate,
        },
    },
};
use tokio::time::timeout;

use pamu_adapter_support::{process, sessions, stdio::StderrCapture};
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, ProviderSettings,
};

use crate::{
    HANDSHAKE,
    catalog::authenticate_if_configured,
    flavor::{AcpFlavor, build_spawn_command},
    transport,
};

/// Bounded timeout ceiling for standalone ACP `session/list` and `session/load` operations.
const ACP_SESSIONS_TIMEOUT: Duration = Duration::from_secs(25);

/// Quiet drain window after `session/load` resolves to collect all replayed `SessionNotification`s.
const ACP_LOAD_REPLAY_QUIET_WINDOW: Duration = Duration::from_millis(200);

/// Gracefully waits for a short-lived ACP helper child, killing its process tree on timeout.
async fn reap_acp_child(child: &mut process::ManagedChild) {
    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }
}

/// Converts an ACP `ListSessionsResponse` into a workspace-filtered `NativeSessionListPage`.
fn normalize_acp_session_list(
    response: agent_client_protocol::v1::schema::ListSessionsResponse,
    workspace_filter: Option<&std::path::Path>,
) -> NativeSessionListPage {
    let mut summaries = Vec::with_capacity(response.sessions.len());
    for info in response.sessions {
        let id = info.session_id.to_string();
        if id.trim().is_empty() {
            continue;
        }
        let workspace_path = (!info.cwd.as_os_str().is_empty()).then_some(info.cwd);
        if !sessions::workspace_matches(workspace_path.as_deref(), workspace_filter) {
            continue;
        }
        let title = info
            .title
            .as_deref()
            .and_then(|s| sessions::compact_preview(s, 96));
        let updated_at = info
            .updated_at
            .as_deref()
            .and_then(sessions::parse_iso8601_ms);
        summaries.push(NativeSessionSummary {
            native_session: id,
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
    settings: ProviderSettings,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let resolved = flavor
        .resolve_command(&settings)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let _temp_guard = resolved.temp_guard.clone();
    let command = build_spawn_command(&resolved, request.workspace.as_deref())
        .map_err(NativeSessionOpError::Io)?;
    let (mut child, stdin, stdout, stderr) =
        process::spawn_piped(command).map_err(NativeSessionOpError::Io)?;
    let peer = transport::bridge(stdin, stdout);

    let outcome = timeout(ACP_SESSIONS_TIMEOUT, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                let initialize = timeout(HANDSHAKE, async {
                    cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                        .block_task()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                authenticate_if_configured(&cx, &settings).await?;

                let caps = &initialize.agent_capabilities;
                let can_list = caps.session_capabilities.list.is_some();
                let can_restore = caps.load_session || caps.session_capabilities.resume.is_some();
                if !can_list || !can_restore {
                    return Ok(Err(NativeSessionOpError::Unsupported));
                }

                let mut list_req = ListSessionsRequest::new();
                if let Some(workspace) = request.workspace.as_deref() {
                    let canonical =
                        dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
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
                    ))),
                    Err(error) => Ok(Err(classify_acp_error(error))),
                }
            })
            .await
    })
    .await;

    reap_acp_child(&mut child).await;
    finish_session_op_outcome(
        outcome,
        "ACP 原生会话列表扫描超时",
        &stderr,
        &settings.runtime.secret_values,
    )
    .await
}

/// Reads replayed read-only history for one ACP session via `session/load` when supported,
/// or returns an empty history record when the peer supports `session/resume` without replay.
pub(crate) async fn run_read_native_session_history(
    flavor: &dyn AcpFlavor,
    native_session: String,
    workspace: Option<PathBuf>,
    settings: ProviderSettings,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let session_id = native_session.trim().to_string();
    if session_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "缺少有效的 ACP 原生会话标识".into(),
        ));
    }

    let resolved = flavor
        .resolve_command(&settings)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let _temp_guard = resolved.temp_guard.clone();
    let cwd = workspace
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let canonical_cwd = dunce::canonicalize(&cwd).unwrap_or_else(|_| cwd.clone());
    let command =
        build_spawn_command(&resolved, Some(&canonical_cwd)).map_err(NativeSessionOpError::Io)?;
    let (mut child, stdin, stdout, stderr) =
        process::spawn_piped(command).map_err(NativeSessionOpError::Io)?;
    let peer = transport::bridge(stdin, stdout);

    let outcome = timeout(ACP_SESSIONS_TIMEOUT, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                let initialize = timeout(HANDSHAKE, async {
                    cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                        .block_task()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                authenticate_if_configured(&cx, &settings).await?;

                let caps = &initialize.agent_capabilities;
                if !caps.load_session {
                    if caps.session_capabilities.resume.is_some() {
                        return Ok(Ok(NativeSessionHistory {
                            native_session: session_id.clone(),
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
                    Err(error) => return Ok(Err(classify_acp_error(error))),
                };
                Ok(Ok(collect_loaded_session_history(
                    setup.session,
                    &session_id,
                    &canonical_cwd,
                )
                .await))
            })
            .await
    })
    .await;

    reap_acp_child(&mut child).await;
    finish_session_op_outcome(
        outcome,
        "ACP 原生会话历史读取超时",
        &stderr,
        &settings.runtime.secret_values,
    )
    .await
}

/// Normalizes a bounded ACP session query outcome, enriching protocol and timeout failures with stderr.
pub(crate) async fn finish_session_op_outcome<T>(
    outcome: Result<
        Result<Result<T, NativeSessionOpError>, agent_client_protocol::Error>,
        tokio::time::error::Elapsed,
    >,
    timeout_message: &str,
    stderr: &StderrCapture,
    secrets: &[String],
) -> Result<T, NativeSessionOpError> {
    let err = match outcome {
        Ok(Ok(Ok(value))) => return Ok(value),
        Ok(Ok(Err(inner))) => inner,
        Ok(Err(proto_error)) => classify_acp_error(proto_error),
        Err(_) => NativeSessionOpError::Timeout(timeout_message.to_string()),
    };
    Err(match err {
        NativeSessionOpError::Protocol(msg) => {
            NativeSessionOpError::Protocol(stderr.format_error(msg, secrets).await)
        }
        NativeSessionOpError::Timeout(msg) => {
            NativeSessionOpError::Timeout(stderr.format_error(msg, secrets).await)
        }
        other => other,
    })
}

/// Drains replayed `SessionNotification` updates from a loaded ACP session into `NativeSessionHistory`.
async fn collect_loaded_session_history(
    mut active: v1::ActiveSession<'_, agent_client_protocol::Agent>,
    session_id: &str,
    canonical_cwd: &std::path::Path,
) -> NativeSessionHistory {
    let mut collector = ReplayHistoryCollector::default();
    while let Ok(Ok(message)) = timeout(ACP_LOAD_REPLAY_QUIET_WINDOW, active.read_update()).await {
        if let v1::SessionMessage::Message(dispatch) = message {
            let _ = agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                .if_notification(async |notification: SessionNotification| {
                    collector.push_update(notification.update);
                    Ok(())
                })
                .await;
        }
    }
    let turns = collector.finish();
    let title = turns
        .first()
        .and_then(|turn| sessions::compact_preview(&turn.prompt, 96));
    NativeSessionHistory {
        native_session: session_id.to_string(),
        title,
        workspace_path: Some(canonical_cwd.to_path_buf()),
        turns,
        truncated: false,
        omitted_turns: 0,
        source_permission_mode: None,
    }
}

/// Accumulates replayed ACP `session/load` notifications into ordered `ImportedTurnRecord`s.
#[derive(Default)]
struct ReplayHistoryCollector {
    turns: Vec<ImportedTurnRecord>,
    current: Option<ImportedTurnRecord>,
    in_assistant_phase: bool,
}

impl ReplayHistoryCollector {
    /// Applies one replayed `SessionUpdate` onto the current turn sequence.
    fn push_update(&mut self, update: SessionUpdate) {
        match update {
            SessionUpdate::UserMessageChunk(chunk) => {
                if let ContentBlock::Text(text) = chunk.content
                    && !text.text.is_empty()
                {
                    if self.in_assistant_phase
                        && let Some(prev) = self.current.take()
                    {
                        self.turns.push(prev);
                        self.in_assistant_phase = false;
                    }
                    let turn = self.current.get_or_insert_with(empty_imported_turn);
                    turn.prompt.push_str(&text.text);
                }
            }
            SessionUpdate::AgentMessageChunk(chunk) => {
                if let ContentBlock::Text(text) = chunk.content
                    && !text.text.is_empty()
                {
                    self.in_assistant_phase = true;
                    let turn = self.current.get_or_insert_with(empty_imported_turn);
                    turn.response.push_str(&text.text);
                }
            }
            SessionUpdate::ToolCall(tool_call) => {
                self.in_assistant_phase = true;
                let turn = self.current.get_or_insert_with(empty_imported_turn);
                let title = sessions::compact_preview(&tool_call.title, 120)
                    .unwrap_or_else(|| "tool".to_string());
                turn.tool_summaries.push(ImportedToolSummary {
                    tool_name: format!("{:?}", tool_call.kind).to_ascii_lowercase(),
                    title: title.clone(),
                    summary: Some(title),
                });
            }
            _ => {}
        }
    }

    /// Finalizes accumulated replay records into trimmed non-empty turns.
    fn finish(mut self) -> Vec<ImportedTurnRecord> {
        if let Some(last) = self.current.take() {
            self.turns.push(last);
        }
        self.turns
            .into_iter()
            .filter_map(|mut turn| {
                turn.prompt = turn.prompt.trim().to_string();
                turn.response = turn.response.trim().to_string();
                (!turn.prompt.is_empty()
                    || !turn.response.is_empty()
                    || !turn.tool_summaries.is_empty())
                .then_some(turn)
            })
            .collect()
    }
}

/// Constructs an empty `ImportedTurnRecord` ready for replayed chunk accumulation.
fn empty_imported_turn() -> ImportedTurnRecord {
    ImportedTurnRecord {
        prompt: String::new(),
        response: String::new(),
        tool_summaries: Vec::new(),
        native_turn_ref: None,
        started_at: None,
        completed_at: None,
    }
}

/// Maps ACP JSON-RPC errors onto typed `NativeSessionOpError` variants.
pub(crate) fn classify_acp_error(error: agent_client_protocol::Error) -> NativeSessionOpError {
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
