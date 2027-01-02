//! Implementation of `pamu_wait_tasks` (`any`/`all`, monotonic `since_cursor` transition detection,
//! hard `wait_ms <= 150_000` clamp, and 15 s `notifications/progress` heartbeats) plus the shared
//! single-turn wait helper used by `pamu_ask` and `pamu_delegate`.

use std::time::{Duration, Instant};

use pamu_provider_api::TurnStatus;
use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, ProgressNotificationParam, Tool, ToolAnnotations},
    service::{RequestContext, RoleServer},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    host_contracts::format_thread_deep_link,
    mcp::{
        config::{
            MCP_DEFAULT_WAIT_TASKS_MS, MCP_INSPECT_MAX_BYTES, MCP_MAX_PARENT_DEPTH,
            MCP_WAIT_MAX_MS, MCP_WAIT_MAX_TASKS,
        },
        payload::{
            ToolResult, runtime_err_response, serialized_len, tool_err, tool_err_json,
            tool_ok_json, truncate_utf8_bytes,
        },
        schema::{object_schema, string_enum_prop},
        server::McpServerSession,
        state::McpCore,
        tools_agents::turn_status_label,
    },
    model::{ThreadChange, ThreadEvent},
};

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_wait_tasks`.
pub(crate) fn wait_tasks_tool() -> Tool {
    Tool::new(
        "pamu_wait_tasks",
        "Wait for one (mode=\"any\") or all (mode=\"all\") delegated Pamu tasks to settle or advance past since_cursor, clamping wait_ms to 150000 ms and sending periodic progress notifications.",
        object_schema(
            json!({
                "task_ids": {
                    "type": "array",
                    "description": "List of Pamu thread UUIDs returned by pamu_delegate or pamu_ask (1..=32 entries).",
                    "items": {
                        "type": "string"
                    }
                },
                "mode": string_enum_prop(
                    "Wait condition: \"any\" returns as soon as any task settles or advances; \"all\" waits until every task settles or advances.",
                    &["any", "all"]
                ),
                "since_cursor": {
                    "type": "integer",
                    "description": "Optional monotonic cursor previously returned by Pamu. Returns immediately if state already advanced past since_cursor."
                },
                "wait_ms": {
                    "type": "integer",
                    "description": "Maximum milliseconds to wait (hard-clamped to 0..=150000, default 30000)."
                }
            }),
            &["task_ids"],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

/// Deserialized parameters accepted by `pamu_wait_tasks`.
#[derive(Debug, Deserialize)]
struct WaitTasksParams {
    task_ids: Vec<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    since_cursor: Option<u64>,
    #[serde(default)]
    wait_ms: Option<u64>,
}

/// Parsed wait mode for `pamu_wait_tasks`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum WaitMode {
    Any,
    All,
}

/// Snapshot of one task's live status evaluated inside `pamu_wait_tasks`.
struct EvaluatedTask {
    thread_id: Uuid,
    is_primary_thread: bool,
    workspace_id: Option<Uuid>,
    worktree_path: Option<String>,
    worktree_branch: Option<String>,
    worktree_reclaimed: bool,
    latest_turn_id: Option<Uuid>,
    status: &'static str,
    is_ready_state: bool,
    has_pending_interaction: bool,
    pending_interaction_count: usize,
    response_preview: String,
    error: Option<String>,
    changed_since_cursor: bool,
}

/// Outcome returned by `wait_for_single_turn_with_progress`.
pub(crate) struct SingleTurnWaitOutcome {
    pub status_str: &'static str,
    pub is_terminal: bool,
    pub has_pending_interaction: bool,
    pub response_text: String,
    pub error: Option<String>,
}

/// Rejects waiting on the caller's own thread or any ancestor thread to prevent internal deadlocks.
async fn check_wait_targets_allowed(
    session: &McpServerSession,
    task_ids: &[Uuid],
) -> ToolResult<()> {
    let Some(caller_id) = session.scope.caller_thread_id() else {
        return Ok(());
    };
    for &target_id in task_ids {
        let forbidden = session
            .core
            .services
            .runtime
            .is_ancestor_or_self_thread(caller_id, target_id, MCP_MAX_PARENT_DEPTH)
            .await
            .map_err(|err| Box::new(runtime_err_response(&err)))?;
        if forbidden {
            return Err(tool_err(
                "forbidden_target_thread",
                "Internal MCP scopes cannot wait on their own thread or an ancestor thread.",
                None,
            ));
        }
    }
    Ok(())
}

/// Handles `pamu_wait_tasks` with monotonic `since_cursor` detection, `wait_ms <= 150_000`
/// clamping, `Semaphore(2)` history protection, and periodic `notifications/progress` heartbeats.
pub(crate) async fn handle_wait_tasks(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let policy = session.core.policy_provider.local_mcp_settings();
    if !session.scope.is_enabled_by_policy(&policy) {
        return Ok(tool_err_json(
            "local_mcp_disabled",
            "Local MCP service is currently disabled in Pamu settings.",
            None,
        ));
    }

    let (task_ids, mode, since_cursor, requested_wait_ms) =
        match parse_wait_params(ctx.arguments.take()) {
            Ok(parsed) => parsed,
            Err(resp) => return Ok(*resp),
        };
    if let Err(resp) = check_wait_targets_allowed(session, &task_ids).await {
        return Ok(*resp);
    }
    let effective_wait_ms = requested_wait_ms.min(MCP_WAIT_MAX_MS);
    let wait_ms_clamped = requested_wait_ms > MCP_WAIT_MAX_MS;

    let mut cursor_rx = session.core.subscribe_cursor();
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(effective_wait_ms);
    let mut progress_interval = build_progress_interval(session.core.timing.progress_interval);
    let mut progress_tick = 0u64;

    loop {
        let tasks = evaluate_tasks(&session.core, &task_ids, since_cursor).await;
        let satisfied = is_wait_satisfied(&tasks, mode, since_cursor.is_some());
        if satisfied || effective_wait_ms == 0 || tokio::time::Instant::now() >= deadline {
            return Ok(build_wait_response(
                &tasks,
                session.core.current_cursor(),
                satisfied,
                !satisfied,
                effective_wait_ms,
                wait_ms_clamped,
            ));
        }

        tokio::select! {
            biased;
            _ = ctx.request_context.ct.cancelled() => {
                return Ok(build_wait_response(
                    &tasks,
                    session.core.current_cursor(),
                    false,
                    false,
                    effective_wait_ms,
                    wait_ms_clamped,
                ));
            }
            _ = tokio::time::sleep_until(deadline) => {
                let final_tasks = evaluate_tasks(&session.core, &task_ids, since_cursor).await;
                let final_satisfied = is_wait_satisfied(&final_tasks, mode, since_cursor.is_some());
                return Ok(build_wait_response(
                    &final_tasks,
                    session.core.current_cursor(),
                    final_satisfied,
                    !final_satisfied,
                    effective_wait_ms,
                    wait_ms_clamped,
                ));
            }
            _ = progress_interval.tick() => {
                progress_tick += 1;
                let pending = tasks.iter().filter(|t| !t.is_ready_state).count();
                send_progress_heartbeat(
                    &ctx.request_context,
                    progress_tick,
                    format!(
                        "Waiting on {pending}/{} Pamu tasks ({}s elapsed)",
                        tasks.len(),
                        started.elapsed().as_secs()
                    ),
                ).await;
            }
            changed = cursor_rx.changed() => {
                if changed.is_err() {
                    return Ok(build_wait_response(
                        &tasks,
                        session.core.current_cursor(),
                        false,
                        true,
                        effective_wait_ms,
                        wait_ms_clamped,
                    ));
                }
            }
        }
    }
}

/// Parses and validates `pamu_wait_tasks` arguments.
fn parse_wait_params(
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<(Vec<Uuid>, WaitMode, Option<u64>, u64)> {
    let params: WaitTasksParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_wait_tasks parameters: {err}"),
                None,
            )
        })?;
    if params.task_ids.is_empty() || params.task_ids.len() > MCP_WAIT_MAX_TASKS {
        return Err(tool_err(
            "invalid_request",
            format!("task_ids must contain between 1 and {MCP_WAIT_MAX_TASKS} thread UUIDs."),
            None,
        ));
    }
    let mut ids = Vec::with_capacity(params.task_ids.len());
    for raw in params.task_ids {
        let id = Uuid::parse_str(raw.trim()).map_err(|_| {
            tool_err(
                "invalid_request",
                format!("Invalid task UUID in task_ids: `{raw}`."),
                None,
            )
        })?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let mode = match params.mode.as_deref().map(str::trim) {
        None | Some("") | Some("any") => WaitMode::Any,
        Some("all") => WaitMode::All,
        Some(other) => {
            return Err(tool_err(
                "invalid_request",
                format!("Unsupported wait mode `{other}`; expected \"any\" or \"all\"."),
                None,
            ));
        }
    };
    Ok((
        ids,
        mode,
        params.since_cursor,
        params.wait_ms.unwrap_or(MCP_DEFAULT_WAIT_TASKS_MS),
    ))
}

/// Evaluates current state of each requested thread under the shared `Semaphore(2)` read guard.
async fn evaluate_tasks(
    core: &McpCore,
    task_ids: &[Uuid],
    since_cursor: Option<u64>,
) -> Vec<EvaluatedTask> {
    let sem = core.history_read_semaphore();
    let _permit = sem.acquire_owned().await.ok();
    let mut out = Vec::with_capacity(task_ids.len());
    for &thread_id in task_ids {
        let changed_since_cursor = since_cursor.is_some_and(|cursor| {
            core.thread_cursor(thread_id)
                .is_some_and(|latest| latest > cursor)
        });
        let snap = match core.services.runtime.snapshot(thread_id).await {
            Ok(snap) => snap,
            Err(_) => {
                out.push(EvaluatedTask {
                    thread_id,
                    is_primary_thread: false,
                    workspace_id: None,
                    worktree_path: None,
                    worktree_branch: None,
                    worktree_reclaimed: core.is_worktree_reclaimed(thread_id),
                    latest_turn_id: None,
                    status: "not_found",
                    is_ready_state: true,
                    has_pending_interaction: false,
                    pending_interaction_count: 0,
                    response_preview: String::new(),
                    error: Some("Thread not found".to_string()),
                    changed_since_cursor,
                });
                continue;
            }
        };
        let pending_count = snap.requests.len();
        let latest_turn = snap.turns.last();
        let (status, is_ready, response_preview, error, latest_turn_id) = match latest_turn {
            Some(turn) if pending_count > 0 && !turn.status.is_terminal() => (
                "waiting_for_interaction",
                true,
                truncate_utf8_bytes(&turn.response, 512).0,
                turn.error.clone(),
                Some(turn.id),
            ),
            Some(turn) => (
                turn_status_label(turn.status),
                turn.status.is_terminal(),
                truncate_utf8_bytes(&turn.response, 512).0,
                turn.error.clone(),
                Some(turn.id),
            ),
            None => ("idle", true, String::new(), None, None),
        };
        out.push(EvaluatedTask {
            thread_id,
            is_primary_thread: snap.thread.side_chat_parent_thread_id.is_none(),
            workspace_id: snap.thread.workspace_id,
            worktree_path: snap
                .thread
                .worktree_path
                .map(|p| p.to_string_lossy().into_owned()),
            worktree_branch: snap.thread.worktree_branch,
            worktree_reclaimed: core.is_worktree_reclaimed(thread_id),
            latest_turn_id,
            status,
            is_ready_state: is_ready,
            has_pending_interaction: pending_count > 0,
            pending_interaction_count: pending_count,
            response_preview,
            error,
            changed_since_cursor,
        });
    }
    out
}

/// Checks whether the `any`/`all` wait condition is met (including `since_cursor` advance).
fn is_wait_satisfied(tasks: &[EvaluatedTask], mode: WaitMode, has_since_cursor: bool) -> bool {
    let task_ready = |task: &EvaluatedTask| {
        task.is_ready_state || (has_since_cursor && task.changed_since_cursor)
    };
    match mode {
        WaitMode::Any => tasks.iter().any(task_ready),
        WaitMode::All => tasks.iter().all(task_ready),
    }
}

/// Serializes the `pamu_wait_tasks` response and guarantees it fits within `MCP_INSPECT_MAX_BYTES`.
fn build_wait_response(
    tasks: &[EvaluatedTask],
    cursor: u64,
    completed: bool,
    timed_out: bool,
    effective_wait_ms: u64,
    wait_ms_clamped: bool,
) -> CallToolResponse {
    let task_values: Vec<Value> = tasks
        .iter()
        .map(|task| {
            json!({
                "thread_id": task.thread_id.to_string(),
                "deep_link": (task.status != "not_found" && task.is_primary_thread)
                    .then(|| format_thread_deep_link(task.thread_id)),
                "workspace_id": task.workspace_id.map(|id| id.to_string()),
                "worktree_path": task.worktree_path,
                "worktree_branch": task.worktree_branch,
                "worktree_reclaimed": task.worktree_reclaimed,
                "latest_turn_id": task.latest_turn_id.map(|id| id.to_string()),
                "status": task.status,
                "has_pending_interaction": task.has_pending_interaction,
                "pending_interaction_count": task.pending_interaction_count,
                "response_preview": task.response_preview,
                "error": task.error,
                "changed_since_cursor": task.changed_since_cursor,
            })
        })
        .collect();

    let mut obj = Map::new();
    obj.insert("cursor".to_string(), Value::from(cursor));
    obj.insert("completed".to_string(), Value::Bool(completed));
    obj.insert("timed_out".to_string(), Value::Bool(timed_out));
    obj.insert(
        "effective_wait_ms".to_string(),
        Value::from(effective_wait_ms),
    );
    obj.insert("wait_ms_clamped".to_string(), Value::Bool(wait_ms_clamped));
    obj.insert("tasks".to_string(), Value::Array(task_values));
    fit_wait_response_to_budget(&mut obj);
    tool_ok_json(Value::Object(obj))
}

/// Enforces the `<= MCP_INSPECT_MAX_BYTES` (8 KiB) receipt budget on a non-paginated
/// `pamu_wait_tasks` response keyed by `"tasks"` without injecting pagination fields.
pub(crate) fn fit_wait_response_to_budget(obj: &mut Map<String, Value>) {
    if serialized_len(obj) <= MCP_INSPECT_MAX_BYTES {
        return;
    }
    obj.insert("truncated".to_string(), Value::Bool(true));

    // Pass 1: progressively tighten preview and error strings across tasks.
    for cap in [256usize, 128, 64, 0] {
        if serialized_len(obj) <= MCP_INSPECT_MAX_BYTES {
            return;
        }
        if let Some(Value::Array(tasks)) = obj.get_mut("tasks") {
            for task in tasks.iter_mut() {
                shrink_wait_task_text_fields(task, cap);
            }
        }
    }

    // Pass 2: drop trailing tasks until the serialized receipt fits strictly inside 8 KiB.
    let mut omitted = 0u64;
    while serialized_len(obj) > MCP_INSPECT_MAX_BYTES {
        let popped = obj
            .get_mut("tasks")
            .and_then(Value::as_array_mut)
            .and_then(Vec::pop)
            .is_some();
        if !popped {
            break;
        }
        omitted += 1;
        obj.insert("omitted_tasks".to_string(), Value::from(omitted));
    }
}

/// Shrinks verbose text fields on one `pamu_wait_tasks` task entry to at most `max_bytes`.
fn shrink_wait_task_text_fields(task: &mut Value, max_bytes: usize) {
    let Some(map) = task.as_object_mut() else {
        return;
    };
    for key in ["response_preview", "error"] {
        if let Some(Value::String(text)) = map.get_mut(key) {
            let (trimmed, was_cut) = truncate_utf8_bytes(text, max_bytes);
            if was_cut {
                *text = trimmed;
            }
        }
    }
}

/// Waits for a single `(thread_id, turn_id)` to reach terminal status or open an interaction
/// request within `wait_ms`, sending periodic `notifications/progress` heartbeats.
pub(crate) async fn wait_for_single_turn_with_progress(
    core: &McpCore,
    thread_id: Uuid,
    turn_id: Uuid,
    mut events: broadcast::Receiver<ThreadEvent>,
    wait_ms: u64,
    request_ctx: &RequestContext<RoleServer>,
) -> SingleTurnWaitOutcome {
    if let Some(done) = read_single_turn_outcome(core, thread_id, turn_id).await
        && (done.is_terminal || done.has_pending_interaction)
    {
        return done;
    }
    let started = Instant::now();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
    let mut progress_interval = build_progress_interval(core.timing.progress_interval);
    let mut tick = 0u64;

    loop {
        tokio::select! {
            biased;
            _ = request_ctx.ct.cancelled() => break,
            _ = tokio::time::sleep_until(deadline) => break,
            _ = progress_interval.tick() => {
                tick += 1;
                send_progress_heartbeat(
                    request_ctx,
                    tick,
                    format!("Waiting for turn {turn_id} ({}s elapsed)", started.elapsed().as_secs()),
                ).await;
            }
            next = events.recv() => match next {
                Ok(event) => {
                    match event.change {
                        ThreadChange::TurnState { turn_id: ev_turn, status, .. }
                            if ev_turn == turn_id && status.is_terminal() =>
                        {
                            break;
                        }
                        ThreadChange::InteractionOpened { .. } => {
                            break;
                        }
                        _ => {}
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(done) = read_single_turn_outcome(core, thread_id, turn_id).await
                        && (done.is_terminal || done.has_pending_interaction)
                    {
                        return done;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    }

    read_single_turn_outcome(core, thread_id, turn_id)
        .await
        .unwrap_or(SingleTurnWaitOutcome {
            status_str: "running",
            is_terminal: false,
            has_pending_interaction: false,
            response_text: String::new(),
            error: None,
        })
}

/// Reads the current snapshot state of one `(thread_id, turn_id)` under `Semaphore(2)`.
async fn read_single_turn_outcome(
    core: &McpCore,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Option<SingleTurnWaitOutcome> {
    let _permit = core.history_read_semaphore().acquire_owned().await.ok();
    let snap = core.services.runtime.snapshot(thread_id).await.ok()?;
    let turn = snap.turns.into_iter().find(|t| t.id == turn_id)?;
    let has_pending = !snap.requests.is_empty();
    let status_str = if has_pending && !turn.status.is_terminal() {
        "waiting_for_interaction"
    } else {
        turn_status_label(turn.status)
    };
    Some(SingleTurnWaitOutcome {
        status_str,
        is_terminal: matches!(
            turn.status,
            TurnStatus::Completed | TurnStatus::Failed | TurnStatus::Interrupted
        ),
        has_pending_interaction: has_pending,
        response_text: turn.response,
        error: turn.error.or_else(|| turn.failure.map(|f| f.summary)),
    })
}

/// Builds a Tokio interval whose first tick fires after `period` (skipping the immediate t=0 tick).
fn build_progress_interval(period: Duration) -> tokio::time::Interval {
    let safe_period = period.max(Duration::from_millis(10));
    let mut interval =
        tokio::time::interval_at(tokio::time::Instant::now() + safe_period, safe_period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval
}

/// Emits one `notifications/progress` notification when the client supplied a `_meta.progressToken`.
async fn send_progress_heartbeat(
    request_ctx: &RequestContext<RoleServer>,
    tick: u64,
    message: String,
) {
    let Some(token) = request_ctx.meta.get_progress_token() else {
        return;
    };
    let params = ProgressNotificationParam::new(token, tick as f64).with_message(message);
    let _ = request_ctx.peer.notify_progress(params).await;
}
