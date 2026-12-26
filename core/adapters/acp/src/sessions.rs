//! Standalone ACP v1 native session discovery (`session/list`) and read-only history replay
//! (`session/load`). Strictly enforces `ADR-0002` capability honesty: executes `session/list`
//! only when `initialize` advertises `sessionCapabilities.list` AND (`loadSession` or
//! `sessionCapabilities.resume`), otherwise returning `NativeSessionOpError::Unsupported`.

use std::{collections::VecDeque, path::PathBuf, time::Duration};

use agent_client_protocol::v1::{
    self,
    schema::{ContentBlock, ListSessionsRequest, SessionUpdate},
};
use tokio::time::timeout;

use pamu_adapter_support::{
    sessions::{
        self, DEFAULT_IMPORT_FIELD_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES, DEFAULT_IMPORT_MAX_TURNS,
        MAX_IMPORTED_TOOLS_PER_TURN,
    },
    turn::append_bounded_utf8,
};
use pamu_provider_api::{
    ImportedToolSummary, ImportedTurnRecord, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeSessionSummary, ResolvedProviderLaunch,
};

use crate::{
    HANDSHAKE,
    catalog::authenticate_if_configured,
    ephemeral::AcpEphemeralClient,
    flavor::{AcpFlavor, build_initialize_request},
};

/// Bounded timeout ceiling for standalone ACP `session/list` and `session/load` operations.
const ACP_SESSIONS_TIMEOUT: Duration = Duration::from_secs(25);

/// Quiet drain window after `session/load` resolves to collect all replayed `SessionNotification`s.
const ACP_LOAD_REPLAY_QUIET_WINDOW: Duration = Duration::from_millis(200);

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
    let client = AcpEphemeralClient::new(
        &resolved,
        request.workspace.as_deref(),
        ACP_SESSIONS_TIMEOUT,
        &launch.runtime.secret_values,
    );

    client
        .run_session_op("ACP native session list scan timed out", async |cx| {
            let initialize = timeout(HANDSHAKE, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;

            authenticate_if_configured(&cx, &launch.spec).await?;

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
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(&canonical_cwd),
        ACP_SESSIONS_TIMEOUT,
        &launch.runtime.secret_values,
    );

    client
        .run_session_op("ACP native session history read timed out", async |cx| {
            let initialize = timeout(HANDSHAKE, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;

            authenticate_if_configured(&cx, &launch.spec).await?;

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

/// Drains replayed `SessionNotification` updates from a loaded ACP session into `NativeSessionHistory`.
async fn collect_loaded_session_history(
    mut active: v1::ActiveSession<'_, agent_client_protocol::Agent>,
    session_id: &str,
    canonical_cwd: &std::path::Path,
) -> NativeSessionHistory {
    let mut collector = ReplayHistoryCollector::default();
    while let Ok(Ok(message)) = timeout(ACP_LOAD_REPLAY_QUIET_WINDOW, active.read_update()).await {
        if let v1::SessionMessage::Message(dispatch) = message
            && let Some(update) = crate::session::decode_session_update_only(dispatch)
        {
            collector.push_update(update);
        }
    }
    let collected = collector.finish();
    NativeSessionHistory {
        native_session_id: session_id.to_string(),
        title: collected.title,
        workspace_path: Some(canonical_cwd.to_path_buf()),
        turns: collected.turns,
        truncated: collected.truncated,
        omitted_turns: collected.omitted_turns,
        source_permission_mode: None,
    }
}

/// Finalized read-only replay payload bounded to ADR 0014 turn and UTF-8 byte limits.
pub(crate) struct CollectedReplayHistory {
    pub(crate) title: Option<String>,
    pub(crate) turns: Vec<ImportedTurnRecord>,
    pub(crate) truncated: bool,
    pub(crate) omitted_turns: u32,
}

/// Bounded accumulator converting replayed ACP `session/load` notifications into ordered
/// `ImportedTurnRecord` entries while capping turns (200), per-field UTF-8 bytes (64 KiB),
/// per-turn tool summaries (64), and cumulative retained UTF-8 bytes (4 MiB).
pub(crate) struct ReplayHistoryCollector {
    turns: VecDeque<ImportedTurnRecord>,
    retained_bytes: usize,
    current: Option<ImportedTurnRecord>,
    in_assistant_phase: bool,
    first_title: Option<String>,
    truncated: bool,
    omitted_turns: u32,
    max_turns: usize,
    max_field_bytes: usize,
    max_total_bytes: usize,
}

impl Default for ReplayHistoryCollector {
    /// Creates a collector governed by the ADR 0014 production bounds (200 turns / 4 MiB / 64 KiB field).
    fn default() -> Self {
        Self::with_limits(
            DEFAULT_IMPORT_MAX_TURNS,
            DEFAULT_IMPORT_FIELD_MAX_BYTES,
            DEFAULT_IMPORT_MAX_BYTES,
        )
    }
}

impl ReplayHistoryCollector {
    /// Creates a collector with explicit turn, per-field UTF-8 byte, and cumulative UTF-8 byte bounds.
    pub(crate) fn with_limits(
        max_turns: usize,
        max_field_bytes: usize,
        max_total_bytes: usize,
    ) -> Self {
        Self {
            turns: VecDeque::new(),
            retained_bytes: 0,
            current: None,
            in_assistant_phase: false,
            first_title: None,
            truncated: false,
            omitted_turns: 0,
            max_turns,
            max_field_bytes,
            max_total_bytes,
        }
    }

    /// Applies one replayed `SessionUpdate` onto the bounded turn sequence.
    pub(crate) fn push_update(&mut self, update: SessionUpdate) {
        match update {
            SessionUpdate::UserMessageChunk(chunk) => {
                if let ContentBlock::Text(text) = chunk.content
                    && !text.text.is_empty()
                {
                    if self.in_assistant_phase
                        && let Some(prev) = self.current.take()
                    {
                        self.commit_turn(prev);
                        self.in_assistant_phase = false;
                    }
                    let turn = self.current.get_or_insert_with(empty_imported_turn);
                    if append_capped_field(&mut turn.prompt, &text.text, self.max_field_bytes) {
                        self.truncated = true;
                    }
                }
            }
            SessionUpdate::AgentMessageChunk(chunk) => {
                if let ContentBlock::Text(text) = chunk.content
                    && !text.text.is_empty()
                {
                    self.in_assistant_phase = true;
                    let turn = self.current.get_or_insert_with(empty_imported_turn);
                    if append_capped_field(&mut turn.response, &text.text, self.max_field_bytes) {
                        self.truncated = true;
                    }
                }
            }
            SessionUpdate::ToolCall(tool_call) => {
                self.in_assistant_phase = true;
                let turn = self.current.get_or_insert_with(empty_imported_turn);
                if turn.tool_summaries.len() >= MAX_IMPORTED_TOOLS_PER_TURN {
                    self.truncated = true;
                    return;
                }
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

    /// Finalizes accumulated replay records into chronological turns obeying all memory bounds.
    pub(crate) fn finish(mut self) -> CollectedReplayHistory {
        if let Some(last) = self.current.take() {
            self.commit_turn(last);
        }
        let turns: Vec<ImportedTurnRecord> = self.turns.into_iter().collect();
        let title = self.first_title.or_else(|| {
            turns
                .first()
                .and_then(|turn| sessions::compact_preview(&turn.prompt, 96))
        });
        CollectedReplayHistory {
            title,
            turns,
            truncated: self.truncated,
            omitted_turns: self.omitted_turns,
        }
    }

    /// Normalizes one completed turn, records the initial title, and evicts oldest turns to stay
    /// within `max_turns` and `max_total_bytes` on the fly.
    fn commit_turn(&mut self, mut turn: ImportedTurnRecord) {
        turn.prompt = turn.prompt.trim().to_string();
        turn.response = turn.response.trim().to_string();
        if turn.prompt.is_empty() && turn.response.is_empty() && turn.tool_summaries.is_empty() {
            return;
        }
        if self.first_title.is_none() {
            self.first_title = sessions::compact_preview(&turn.prompt, 96);
        }
        if self.max_turns == 0 || self.max_total_bytes == 0 {
            self.truncated = true;
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            return;
        }

        let mut cost = sessions::imported_turn_utf8_bytes(&turn);
        if cost > self.max_total_bytes {
            turn = sessions::clamp_imported_turn_to_bytes(turn, self.max_total_bytes);
            cost = sessions::imported_turn_utf8_bytes(&turn);
            self.truncated = true;
        }

        self.turns.push_back(turn);
        self.retained_bytes = self.retained_bytes.saturating_add(cost);
        while self.turns.len() > self.max_turns
            || (self.turns.len() > 1 && self.retained_bytes > self.max_total_bytes)
        {
            let Some(oldest) = self.turns.pop_front() else {
                break;
            };
            self.retained_bytes = self
                .retained_bytes
                .saturating_sub(sessions::imported_turn_utf8_bytes(&oldest));
            self.omitted_turns = self.omitted_turns.saturating_add(1);
            self.truncated = true;
        }
    }
}

/// Appends `chunk` onto `target` up to `max_bytes` UTF-8 bytes and reports whether bytes were dropped.
fn append_capped_field(target: &mut String, chunk: &str, max_bytes: usize) -> bool {
    let before = target.len();
    append_bounded_utf8(target, chunk, max_bytes);
    target.len() - before < chunk.len()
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
