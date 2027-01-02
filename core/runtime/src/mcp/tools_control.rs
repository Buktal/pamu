//! Implementation of `pamu_task_control`: paginated task/item inspection strictly bounded to
//! `<= 8 KiB` with structured thread/workspace/worktree identifiers and validated `pamu://thread/<id>`
//! return links, plus safe active-turn cancellation under `Semaphore(2)` history-read governance.

use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, Tool, ToolAnnotations},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    host_contracts::format_thread_deep_link,
    mcp::{
        config::{
            MCP_DEFAULT_INSPECT_PAGE_LIMIT, MCP_INSPECT_MAX_BYTES, MCP_MAX_INSPECT_PAGE_LIMIT,
            MCP_MAX_PARENT_DEPTH,
        },
        payload::{
            ToolResult, fit_bounded_list_payload, fit_json_object_to_budget, runtime_err_response,
            serialized_len, tool_err, tool_err_json, tool_ok_json, truncate_utf8_bytes,
        },
        schema::{object_schema, string_enum_prop},
        server::McpServerSession,
        tools_agents::turn_status_label,
    },
    model::{ThreadSnapshot, Turn, TurnItem, TurnItemDetail},
};

/// Chunk byte size used when paginating a single `TurnItemDetail` payload via `item_id`.
const DETAIL_CHUNK_BYTES: usize = 5 * 1024;

/// Maximum number of per-turn tool/audit item summaries embedded in one inspect turn record.
const MAX_INSPECT_TOOL_SUMMARIES_PER_TURN: usize = 16;

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_task_control`.
pub(crate) fn task_control_tool() -> Tool {
    Tool::new(
        "pamu_task_control",
        "Inspect paginated details (strictly <= 8 KiB per page with structured IDs and validated pamu://thread/<id> deep_link) or cancel an active turn on a Pamu thread.",
        object_schema(
            json!({
                "action": string_enum_prop(
                    "Operation to perform: \"inspect\" returns paginated thread/turn/item details (<= 8 KiB); \"cancel\" interrupts an active turn.",
                    &["inspect", "cancel"]
                ),
                "thread_id": {
                    "type": "string",
                    "description": "Target Pamu thread UUID."
                },
                "turn_id": {
                    "type": "string",
                    "description": "Optional specific turn UUID to inspect or cancel."
                },
                "item_id": {
                    "type": "string",
                    "description": "Optional tool/reasoning item ID for paginated full-detail inspection (requires turn_id)."
                },
                "page": {
                    "type": "integer",
                    "description": "1-based page number for paginated inspect output (default 1)."
                },
                "page_size": {
                    "type": "integer",
                    "description": "Items per page for inspect output (1..=50, default 10)."
                }
            }),
            &["action", "thread_id"],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(false)
            .destructive(false)
            .idempotent(false)
            .open_world(false),
    )
}

/// Deserialized parameters accepted by `pamu_task_control`.
#[derive(Debug, Deserialize)]
struct TaskControlParams {
    action: String,
    thread_id: String,
    #[serde(default)]
    turn_id: Option<String>,
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    page: Option<usize>,
    #[serde(default)]
    page_size: Option<usize>,
}

/// Validated `pamu_task_control` request.
struct ValidatedControl {
    action: ControlAction,
    thread_id: Uuid,
    turn_id: Option<Uuid>,
    item_id: Option<String>,
    page: usize,
    page_size: usize,
}

/// Supported actions on `pamu_task_control`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ControlAction {
    Inspect,
    Cancel,
}

/// Handles `pamu_task_control` (`inspect` or `cancel`).
pub(crate) async fn handle_task_control(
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

    let req = match parse_control_params(ctx.arguments.take()) {
        Ok(parsed) => parsed,
        Err(resp) => return Ok(*resp),
    };

    if let Some(caller_id) = session.scope.caller_thread_id() {
        let forbidden = match session
            .core
            .services
            .runtime
            .is_ancestor_or_self_thread(caller_id, req.thread_id, MCP_MAX_PARENT_DEPTH)
            .await
        {
            Ok(flag) => flag,
            Err(err) => return Ok(runtime_err_response(&err)),
        };
        if forbidden {
            return Ok(tool_err_json(
                "forbidden_target_thread",
                "Internal MCP scopes cannot inspect or cancel their own thread or an ancestor thread.",
                None,
            ));
        }
    }

    match req.action {
        ControlAction::Cancel => Ok(handle_cancel(session, req.thread_id, req.turn_id).await),
        ControlAction::Inspect => Ok(handle_inspect(session, &req).await),
    }
}

/// Validates and normalizes `pamu_task_control` arguments.
fn parse_control_params(raw_args: Option<Map<String, Value>>) -> ToolResult<ValidatedControl> {
    let params: TaskControlParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_task_control parameters: {err}"),
                None,
            )
        })?;
    let action = match params.action.trim() {
        "inspect" => ControlAction::Inspect,
        "cancel" => ControlAction::Cancel,
        other => {
            return Err(tool_err(
                "invalid_request",
                format!("Unsupported action `{other}`; expected \"inspect\" or \"cancel\"."),
                None,
            ));
        }
    };
    let thread_id = Uuid::parse_str(params.thread_id.trim()).map_err(|_| {
        tool_err(
            "invalid_request",
            "thread_id must be a valid UUID string.",
            None,
        )
    })?;
    let turn_id = match params
        .turn_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) => Some(Uuid::parse_str(raw).map_err(|_| {
            tool_err(
                "invalid_request",
                "turn_id must be a valid UUID string.",
                None,
            )
        })?),
        None => None,
    };
    let item_id = params
        .item_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if item_id.is_some() && turn_id.is_none() {
        return Err(tool_err(
            "invalid_request",
            "Inspecting a specific item_id requires turn_id.",
            None,
        ));
    }
    let page = params.page.unwrap_or(1).max(1);
    let page_size = params
        .page_size
        .unwrap_or(MCP_DEFAULT_INSPECT_PAGE_LIMIT)
        .clamp(1, MCP_MAX_INSPECT_PAGE_LIMIT);
    Ok(ValidatedControl {
        action,
        thread_id,
        turn_id,
        item_id,
        page,
        page_size,
    })
}

/// Cancels an explicit `turn_id` or the currently active turn on `thread_id`.
async fn handle_cancel(
    session: &McpServerSession,
    thread_id: Uuid,
    explicit_turn_id: Option<Uuid>,
) -> CallToolResponse {
    let runtime = &session.core.services.runtime;
    let thread = match runtime.thread_by_id(thread_id).await {
        Ok(t) => t,
        Err(err) => return runtime_err_response(&err),
    };
    let cancelled_turn = match explicit_turn_id {
        Some(turn_id) => match runtime.interrupt(thread_id, turn_id).await {
            Ok(()) => Some(turn_id),
            Err(err) => return runtime_err_response(&err),
        },
        None => match runtime.interrupt_active_turn_for_thread(thread_id).await {
            Ok(id) => id,
            Err(err) => return runtime_err_response(&err),
        },
    };
    let deep_link = thread
        .side_chat_parent_thread_id
        .is_none()
        .then(|| format_thread_deep_link(thread_id));
    session.core.bump_thread_cursor(thread_id);
    tool_ok_json(json!({
        "action": "cancel",
        "thread_id": thread_id.to_string(),
        "deep_link": deep_link,
        "turn_id": cancelled_turn.map(|id| id.to_string()),
        "cancelled": cancelled_turn.is_some(),
        "workspace_id": thread.workspace_id.map(|id| id.to_string()),
        "worktree_path": thread.worktree_path.map(|p| p.to_string_lossy().into_owned()),
        "worktree_branch": thread.worktree_branch,
        "cursor": session.core.current_cursor(),
    }))
}

/// Inspects thread turns or a specific `TurnItemDetail` under `Semaphore(2)`, enforcing `<= 8 KiB`.
async fn handle_inspect(session: &McpServerSession, req: &ValidatedControl) -> CallToolResponse {
    let _permit = match session.core.history_read_semaphore().acquire_owned().await {
        Ok(permit) => permit,
        Err(_) => {
            return tool_err_json(
                "runtime_shutting_down",
                "History read limiter closed.",
                None,
            );
        }
    };
    let runtime = &session.core.services.runtime;
    let snapshot = match runtime.snapshot(req.thread_id).await {
        Ok(snap) => snap,
        Err(err) => return runtime_err_response(&err),
    };

    if let (Some(turn_id), Some(item_id)) = (req.turn_id, req.item_id.as_deref()) {
        let detail = match runtime
            .get_turn_item_detail(req.thread_id, turn_id, item_id)
            .await
        {
            Ok(d) => d,
            Err(err) => return runtime_err_response(&err),
        };
        return build_item_detail_page(session, &snapshot, turn_id, item_id, detail, req.page);
    }

    build_turns_inspect_page(session, &snapshot, req)
}

/// Pagination slice coordinates passed into post-budget pagination reconciliation.
struct InspectPageWindow {
    start: usize,
    requested_page: usize,
    requested_page_size: usize,
    total_items: usize,
    requested_count: usize,
}

/// Finds the largest step `1..=max_step` dividing `next_offset` so `(next_page - 1) * step == next_offset`.
fn compute_next_page_step(next_offset: usize, max_step: usize) -> usize {
    let upper = max_step.clamp(1, MCP_MAX_INSPECT_PAGE_LIMIT);
    for step in (1..=upper).rev() {
        if next_offset.is_multiple_of(step) {
            return step;
        }
    }
    1
}

/// Recomputes pagination fields from the post-budget item count so budget-dropped turns remain reachable.
fn update_inspect_pagination(
    obj: &mut Map<String, Value>,
    window: &InspectPageWindow,
    returned_count: usize,
) {
    let budget_popped = returned_count < window.requested_count;
    if budget_popped {
        obj.insert("truncated".to_string(), Value::Bool(true));
    }
    let next_offset = window.start.saturating_add(returned_count);
    let has_next_page = returned_count > 0 && next_offset < window.total_items;

    let (effective_page_size, next_page, next_page_size) = if !has_next_page {
        let page_size = if budget_popped && returned_count > 0 {
            returned_count
        } else {
            window.requested_page_size
        };
        (page_size, None, None)
    } else if budget_popped {
        let step = compute_next_page_step(next_offset, returned_count);
        (step, Some((next_offset / step) + 1), Some(step))
    } else {
        (
            window.requested_page_size,
            Some(window.requested_page + 1),
            Some(window.requested_page_size),
        )
    };

    let total_pages = window
        .total_items
        .div_ceil(effective_page_size.max(1))
        .max(1);
    obj.insert(
        "page_size".to_string(),
        Value::from(effective_page_size as u64),
    );
    obj.insert("total_pages".to_string(), Value::from(total_pages as u64));
    obj.insert("has_next_page".to_string(), Value::Bool(has_next_page));
    obj.insert(
        "next_page".to_string(),
        next_page.map_or(Value::Null, |p| Value::from(p as u64)),
    );
    obj.insert(
        "next_page_size".to_string(),
        next_page_size.map_or(Value::Null, |s| Value::from(s as u64)),
    );
}

/// Builds a `<= 8 KiB` paginated turn/item inspection response with structured IDs and deep link.
fn build_turns_inspect_page(
    session: &McpServerSession,
    snapshot: &ThreadSnapshot,
    req: &ValidatedControl,
) -> CallToolResponse {
    let matching_turns: Vec<&Turn> = match req.turn_id {
        Some(target_turn) => snapshot
            .turns
            .iter()
            .filter(|turn| turn.id == target_turn)
            .collect(),
        None => snapshot.turns.iter().collect(),
    };

    let total_items = matching_turns.len();
    let start = (req.page - 1).saturating_mul(req.page_size);
    let page_slice = if start < total_items {
        &matching_turns[start..(start + req.page_size).min(total_items)]
    } else {
        &[]
    };
    let window = InspectPageWindow {
        start,
        requested_page: req.page,
        requested_page_size: req.page_size,
        total_items,
        requested_count: page_slice.len(),
    };

    let mut response_truncated = false;
    let items: Vec<Value> = page_slice
        .iter()
        .map(|turn| serialize_turn_summary(turn, &mut response_truncated))
        .collect();

    let mut obj = build_inspect_header(session, snapshot);
    obj.insert("page".to_string(), Value::from(req.page as u64));
    obj.insert("total_items".to_string(), Value::from(total_items as u64));
    obj.insert("truncated".to_string(), Value::Bool(response_truncated));
    update_inspect_pagination(&mut obj, &window, items.len());
    obj.insert("items".to_string(), Value::Array(items));

    fit_bounded_list_payload(&mut obj, "items", None);
    loop {
        let returned_count = obj
            .get("items")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        update_inspect_pagination(&mut obj, &window, returned_count);
        if serialized_len(&obj) <= MCP_INSPECT_MAX_BYTES || returned_count == 0 {
            break;
        }
        if let Some(Value::Array(arr)) = obj.get_mut("items") {
            arr.pop();
        }
        obj.insert("truncated".to_string(), Value::Bool(true));
    }
    tool_ok_json(Value::Object(obj))
}

/// Builds a `<= 8 KiB` paginated chunk response for a single `TurnItemDetail`.
fn build_item_detail_page(
    session: &McpServerSession,
    snapshot: &ThreadSnapshot,
    turn_id: Uuid,
    item_id: &str,
    detail: TurnItemDetail,
    page: usize,
) -> CallToolResponse {
    let (kind, full_text, source_truncated) = match detail {
        TurnItemDetail::Reasoning {
            text, truncated, ..
        } => ("reasoning", text, truncated),
        TurnItemDetail::ToolCall {
            input,
            output,
            result,
            error,
            output_truncated,
            result_truncated,
            ..
        } => {
            let combined = output.or(result).or(error).or(input).unwrap_or_default();
            ("tool_call", combined, output_truncated || result_truncated)
        }
    };
    let chunks = split_utf8_chunks(&full_text, DETAIL_CHUNK_BYTES);
    let total_pages = chunks.len().max(1);
    let chunk_text = chunks.get(page - 1).cloned().unwrap_or_default();
    let has_next_page = page < total_pages;

    let mut obj = build_inspect_header(session, snapshot);
    obj.insert("turn_id".to_string(), Value::String(turn_id.to_string()));
    obj.insert("item_id".to_string(), Value::String(item_id.to_string()));
    obj.insert("detail_kind".to_string(), Value::String(kind.to_string()));
    obj.insert("page".to_string(), Value::from(page as u64));
    obj.insert("total_pages".to_string(), Value::from(total_pages as u64));
    obj.insert("has_next_page".to_string(), Value::Bool(has_next_page));
    obj.insert(
        "next_page".to_string(),
        if has_next_page {
            Value::from((page + 1) as u64)
        } else {
            Value::Null
        },
    );
    obj.insert("detail_chunk".to_string(), Value::String(chunk_text));
    obj.insert(
        "truncated".to_string(),
        Value::Bool(source_truncated || has_next_page),
    );
    fit_json_object_to_budget(&mut obj, "detail_chunk", MCP_INSPECT_MAX_BYTES);
    tool_ok_json(Value::Object(obj))
}

/// Serializes pending interaction summaries attached to an inspect header.
fn serialize_pending_interactions(snapshot: &ThreadSnapshot) -> Vec<Value> {
    snapshot
        .requests
        .iter()
        .map(|req| {
            let (kind, title) = match &req.interaction {
                pamu_provider_api::Interaction::Approval { title, .. } => {
                    ("approval", title.as_str())
                }
                pamu_provider_api::Interaction::Question { questions } => (
                    "question",
                    questions
                        .first()
                        .map(|q| q.prompt.as_str())
                        .unwrap_or("Question"),
                ),
            };
            json!({
                "request_id": req.id.to_string(),
                "turn_id": req.turn_id.to_string(),
                "kind": kind,
                "title": truncate_utf8_bytes(title, 128).0,
            })
        })
        .collect()
}

/// Populates common structured metadata fields for `pamu_task_control(action = "inspect")`.
fn build_inspect_header(
    session: &McpServerSession,
    snapshot: &ThreadSnapshot,
) -> Map<String, Value> {
    let pending = serialize_pending_interactions(snapshot);
    let deep_link = if snapshot.thread.side_chat_parent_thread_id.is_none() {
        Value::String(format_thread_deep_link(snapshot.thread.id))
    } else {
        Value::Null
    };

    let mut obj = Map::new();
    obj.insert("action".to_string(), Value::String("inspect".to_string()));
    obj.insert(
        "thread_id".to_string(),
        Value::String(snapshot.thread.id.to_string()),
    );
    obj.insert("deep_link".to_string(), deep_link);
    obj.insert(
        "workspace_id".to_string(),
        snapshot
            .thread
            .workspace_id
            .map(|id| Value::String(id.to_string()))
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "worktree_path".to_string(),
        snapshot
            .thread
            .worktree_path
            .as_ref()
            .map(|p| Value::String(p.to_string_lossy().into_owned()))
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "worktree_branch".to_string(),
        snapshot
            .thread
            .worktree_branch
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "worktree_reclaimed".to_string(),
        Value::Bool(session.core.is_worktree_reclaimed(snapshot.thread.id)),
    );
    obj.insert(
        "origin".to_string(),
        Value::String(snapshot.thread.origin.as_str().to_string()),
    );
    obj.insert(
        "archived".to_string(),
        Value::Bool(snapshot.thread.archived_at.is_some()),
    );
    obj.insert(
        "permission_mode".to_string(),
        Value::String(snapshot.thread.permission_mode.as_str().to_string()),
    );
    obj.insert(
        "instance_id".to_string(),
        Value::String(snapshot.thread.instance_id.clone()),
    );
    obj.insert(
        "model_id".to_string(),
        snapshot
            .thread
            .model_id
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "has_pending_interaction".to_string(),
        Value::Bool(!pending.is_empty()),
    );
    obj.insert("pending_interactions".to_string(), Value::Array(pending));
    obj.insert(
        "cursor".to_string(),
        Value::from(session.core.current_cursor()),
    );
    obj
}

/// Serializes one `Turn` into a compact inspect summary with bounded text previews.
fn serialize_turn_summary(turn: &Turn, any_truncated: &mut bool) -> Value {
    let (prompt_preview, prompt_cut) = truncate_utf8_bytes(&turn.prompt, 512);
    let (response_preview, resp_cut) = truncate_utf8_bytes(&turn.response, 4096);
    let all_tool_summaries: Vec<Value> = turn
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::ToolCall {
                id,
                tool_name,
                status,
                has_more_detail,
                ..
            } => Some(json!({
                "item_id": id,
                "kind": "tool_call",
                "tool_name": tool_name,
                "status": status.as_str(),
                "has_more_detail": has_more_detail,
            })),
            TurnItem::PermissionRuleAudit {
                id,
                effect,
                pattern,
                ..
            } => Some(json!({
                "item_id": id,
                "kind": "permission_rule_audit",
                "effect": effect,
                "pattern": pattern,
            })),
            _ => None,
        })
        .collect();
    let items_cut = all_tool_summaries.len() > MAX_INSPECT_TOOL_SUMMARIES_PER_TURN;
    let tool_summaries: Vec<Value> = all_tool_summaries
        .into_iter()
        .take(MAX_INSPECT_TOOL_SUMMARIES_PER_TURN)
        .collect();
    let turn_truncated = prompt_cut || resp_cut || items_cut;
    if turn_truncated {
        *any_truncated = true;
    }

    json!({
        "turn_id": turn.id.to_string(),
        "ordinal": turn.ordinal,
        "status": turn_status_label(turn.status),
        "permission_mode": turn.permission_mode.as_str(),
        "prompt": prompt_preview,
        "response": response_preview,
        "error": turn.error,
        "truncated": turn_truncated,
        "items": tool_summaries,
    })
}

/// Splits UTF-8 `text` into non-overlapping chunks each `<= chunk_bytes` at valid char boundaries.
fn split_utf8_chunks(text: &str, chunk_bytes: usize) -> Vec<String> {
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut chunks = Vec::new();
    let mut offset = 0usize;
    while offset < text.len() {
        let mut end = (offset + chunk_bytes).min(text.len());
        while end > offset && !text.is_char_boundary(end) {
            end -= 1;
        }
        chunks.push(text[offset..end].to_string());
        offset = end;
    }
    chunks
}
