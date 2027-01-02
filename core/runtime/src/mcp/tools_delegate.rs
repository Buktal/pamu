//! Schema, parameter validation, bounded LRU `idempotency_key` deduplication, top-level handler,
//! and bounded receipt serialization for `pamu_delegate`.

use pamu_provider_api::PermissionMode;
use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, Tool, ToolAnnotations},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    host_contracts::format_thread_deep_link,
    mcp::{
        config::{
            MCP_INSPECT_MAX_BYTES, MCP_MAX_IDEMPOTENCY_KEY_CHARS, MCP_POST_TURN_CLEANUP_WAIT,
            MCP_WAIT_MAX_MS,
        },
        delegate_dispatch::{
            check_dispatch_entry_policy, dispatch_delegate, prepare_delegate_plan, trim_non_empty,
        },
        payload::{ToolResult, fit_json_object_to_budget, tool_err, tool_ok_json},
        schema::{object_schema, string_enum_prop},
        server::McpServerSession,
        state::{IdempotencyRecord, IdempotencySlot},
        tools_wait::wait_for_single_turn_with_progress,
    },
};

pub(crate) use crate::mcp::delegate_dispatch::{
    resolve_provider_instance_id, resolve_registered_workspace,
};

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_delegate`.
pub(crate) fn delegate_tool() -> Tool {
    Tool::new(
        "pamu_delegate",
        "Delegate a stateful or write-capable task to a Pamu provider inside a registered workspace, with optional Managed Worktree isolation, idempotency_key deduplication, and wait_ms=0 parallel dispatch.",
        object_schema(
            json!({
                "prompt": {
                    "type": "string",
                    "description": "Task instruction to execute on the target thread."
                },
                "workspace": {
                    "type": "string",
                    "description": "Registered Pamu workspace ID (UUID) or canonical directory path. Required when starting a new thread."
                },
                "thread_id": {
                    "type": "string",
                    "description": "Optional existing thread UUID to continue instead of creating a new thread."
                },
                "agent": {
                    "type": "string",
                    "description": "Optional target Pamu provider instance ID (see pamu_list_agents)."
                },
                "model_id": {
                    "type": "string",
                    "description": "Optional model override when allowed by Pamu local MCP settings."
                },
                "reasoning_effort": {
                    "type": "string",
                    "description": "Optional reasoning effort level supported by the target model."
                },
                "permission_mode": string_enum_prop(
                    "Requested 4-tier permission mode (clamped by Pamu's active ceiling and non-Git safety rules).",
                    &["read_only", "ask", "auto_edit", "full_access"]
                ),
                "use_worktree": {
                    "type": "boolean",
                    "description": "Explicitly request (true) or disable (false) Managed Worktree isolation. Omit to use Pamu's default isolation policy."
                },
                "worktree_start_ref": {
                    "type": "string",
                    "description": "Optional Git ref used as the starting commit when creating a new Managed Worktree."
                },
                "worktree_branch": {
                    "type": "string",
                    "description": "Optional branch name for a newly created Managed Worktree."
                },
                "idempotency_key": {
                    "type": "string",
                    "description": "Optional retry deduplication key (bounded LRU). Reusing the same key with identical parameters returns the original thread/turn."
                },
                "wait_ms": {
                    "type": "integer",
                    "description": "Milliseconds to wait inline before returning (0..=150000, default 0 for immediate parallel dispatch)."
                }
            }),
            &["prompt"],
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

/// Deserialized parameters accepted by `pamu_delegate`.
#[derive(Debug, Deserialize)]
struct DelegateParams {
    prompt: String,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    use_worktree: Option<bool>,
    #[serde(default)]
    worktree_start_ref: Option<String>,
    #[serde(default)]
    worktree_branch: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    wait_ms: Option<u64>,
}

/// Validated `pamu_delegate` inputs ready for workspace/worktree preparation.
pub(crate) struct ValidatedDelegateInput {
    pub prompt: String,
    pub workspace: Option<String>,
    pub thread_id: Option<Uuid>,
    pub agent: Option<String>,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    pub requested_mode: Option<PermissionMode>,
    pub use_worktree: Option<bool>,
    pub worktree_start_ref: Option<String>,
    pub worktree_branch: Option<String>,
    pub idempotency_key: Option<String>,
    pub requested_wait_ms: u64,
}

/// Validates and normalizes `pamu_delegate` parameters.
fn parse_delegate_params(
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<ValidatedDelegateInput> {
    let params: DelegateParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_delegate parameters: {err}"),
                None,
            )
        })?;
    if params.prompt.trim().is_empty() {
        return Err(tool_err(
            "invalid_request",
            "pamu_delegate requires a non-empty prompt.",
            None,
        ));
    }
    let thread_id = match trim_non_empty(params.thread_id.as_deref()) {
        Some(raw) => Some(Uuid::parse_str(raw).map_err(|_| {
            tool_err(
                "invalid_request",
                "thread_id must be a valid UUID string.",
                None,
            )
        })?),
        None => None,
    };
    let requested_mode = match trim_non_empty(params.permission_mode.as_deref()) {
        Some(raw) => Some(PermissionMode::parse(raw).ok_or_else(|| {
            tool_err(
                "invalid_request",
                "permission_mode must be one of read_only, ask, auto_edit, or full_access.",
                None,
            )
        })?),
        None => None,
    };
    let idempotency_key = trim_non_empty(params.idempotency_key.as_deref()).map(str::to_string);
    if let Some(ref key) = idempotency_key
        && key.chars().count() > MCP_MAX_IDEMPOTENCY_KEY_CHARS
    {
        return Err(tool_err(
            "invalid_request",
            "idempotency_key exceeds maximum length of 256 characters.",
            None,
        ));
    }
    Ok(ValidatedDelegateInput {
        prompt: params.prompt,
        workspace: trim_non_empty(params.workspace.as_deref()).map(str::to_string),
        thread_id,
        agent: trim_non_empty(params.agent.as_deref()).map(str::to_string),
        model_id: trim_non_empty(params.model_id.as_deref()).map(str::to_string),
        reasoning_effort: trim_non_empty(params.reasoning_effort.as_deref()).map(str::to_string),
        requested_mode,
        use_worktree: params.use_worktree,
        worktree_start_ref: trim_non_empty(params.worktree_start_ref.as_deref())
            .map(str::to_string),
        worktree_branch: trim_non_empty(params.worktree_branch.as_deref()).map(str::to_string),
        idempotency_key,
        requested_wait_ms: params.wait_ms.unwrap_or(0),
    })
}

/// Computes a deterministic SHA-256 fingerprint for idempotency-key conflict detection.
fn compute_delegate_fingerprint(input: &ValidatedDelegateInput) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.prompt.as_bytes());
    hasher.update(b"\0");
    if let Some(ws) = input.workspace.as_deref() {
        hasher.update(ws.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(tid) = input.thread_id {
        hasher.update(tid.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(agent) = input.agent.as_deref() {
        hasher.update(agent.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(mode) = input.requested_mode {
        hasher.update(mode.as_str().as_bytes());
    }
    hasher.update(b"\0");
    if let Some(wt) = input.use_worktree {
        hasher.update([u8::from(wt)]);
    }
    hasher.update(b"\0");
    if let Some(model_id) = input.model_id.as_deref() {
        hasher.update(model_id.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(effort) = input.reasoning_effort.as_deref() {
        hasher.update(effort.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(start_ref) = input.worktree_start_ref.as_deref() {
        hasher.update(start_ref.as_bytes());
    }
    hasher.update(b"\0");
    if let Some(branch) = input.worktree_branch.as_deref() {
        hasher.update(branch.as_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Reserves an in-flight idempotency slot before Managed Worktree creation, or returns a cached
/// deduplicated receipt or conflict error immediately.
enum IdempotencyClaim {
    Proceed(Option<crate::mcp::state::IdempotencyInFlightGuard>),
    EarlyReturn(CallToolResponse),
}

/// Claims an optional `idempotency_key` slot for `input` scoped to `caller_label`.
async fn claim_delegate_idempotency(
    session: &McpServerSession,
    input: &ValidatedDelegateInput,
    caller_label: Option<&str>,
    fingerprint: &str,
) -> IdempotencyClaim {
    let Some(raw_key) = input.idempotency_key.as_deref() else {
        return IdempotencyClaim::Proceed(None);
    };
    let idempotency_ns = session
        .scope
        .idempotency_namespace(caller_label.unwrap_or("default"));
    let cache_key = format!("{idempotency_ns}:{raw_key}");
    match session
        .core
        .acquire_idempotency_slot(&cache_key, fingerprint)
        .await
    {
        IdempotencySlot::Claimed(guard) => IdempotencyClaim::Proceed(Some(guard)),
        IdempotencySlot::Deduplicated(record) => {
            IdempotencyClaim::EarlyReturn(build_deduplicated_receipt(session, &record).await)
        }
        IdempotencySlot::Conflict => IdempotencyClaim::EarlyReturn(*tool_err(
            "idempotency_key_conflict",
            "The supplied idempotency_key was already used with different delegation parameters.",
            None,
        )),
    }
}

/// Handles `pamu_delegate` end-to-end across new-thread creation and existing-thread continuation.
pub(crate) async fn handle_delegate(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let input = match parse_delegate_params(ctx.arguments.take()) {
        Ok(validated) => validated,
        Err(resp) => return Ok(*resp),
    };
    let initial_policy =
        match check_dispatch_entry_policy(session, "pamu_delegate", input.model_id.as_deref()) {
            Ok(policy) => policy,
            Err(resp) => return Ok(*resp),
        };

    let caller_label = session.effective_caller_label(&ctx.request_context);
    let fingerprint = compute_delegate_fingerprint(&input);
    let idempotency_guard =
        match claim_delegate_idempotency(session, &input, caller_label.as_deref(), &fingerprint)
            .await
        {
            IdempotencyClaim::Proceed(guard) => guard,
            IdempotencyClaim::EarlyReturn(resp) => return Ok(resp),
        };

    // Hold a lightweight per-thread continuation lock strictly when continuing an existing thread
    // so unrelated new-thread delegations and worktree creations execute concurrently.
    let dispatched = {
        let _continuation_guard = match input.thread_id {
            Some(target_id) => Some(
                session
                    .core
                    .thread_continuation_lock(target_id)
                    .lock_owned()
                    .await,
            ),
            None => None,
        };
        let plan = match prepare_delegate_plan(session, &input, &initial_policy).await {
            Ok(p) => p,
            Err(resp) => return Ok(*resp),
        };
        match dispatch_delegate(
            session,
            &input,
            &plan,
            caller_label,
            idempotency_guard,
            &fingerprint,
        )
        .await
        {
            Ok(outcome) => outcome,
            Err(resp) => return Ok(*resp),
        }
    };

    let effective_wait_ms = input.requested_wait_ms.min(MCP_WAIT_MAX_MS);
    if effective_wait_ms == 0 {
        return Ok(build_async_dispatch_receipt(
            &dispatched.record,
            dispatched.cursor,
            false,
            input.requested_wait_ms > MCP_WAIT_MAX_MS,
            effective_wait_ms,
        ));
    }
    let wait_outcome = wait_for_single_turn_with_progress(
        &session.core,
        dispatched.record.thread_id,
        dispatched.record.turn_id,
        dispatched.wait_events,
        effective_wait_ms,
        &ctx.request_context,
    )
    .await;
    let worktree_reclaimed = if wait_outcome.is_terminal {
        match dispatched.worktree_reclaimed_rx {
            Some(rx) => tokio::time::timeout(MCP_POST_TURN_CLEANUP_WAIT, rx)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or(false),
            None => false,
        }
    } else {
        false
    };
    Ok(build_settled_delegate_receipt(
        &dispatched.record,
        session.core.current_cursor(),
        wait_outcome,
        worktree_reclaimed,
        effective_wait_ms,
        input.requested_wait_ms > MCP_WAIT_MAX_MS,
    ))
}

/// Builds a deduplicated response for an idempotency cache hit.
async fn build_deduplicated_receipt(
    session: &McpServerSession,
    record: &IdempotencyRecord,
) -> CallToolResponse {
    let mut obj = base_delegate_fields(record, session.core.current_cursor(), true);
    let status = session
        .core
        .services
        .runtime
        .snapshot(record.thread_id)
        .await
        .ok()
        .and_then(|snap| {
            snap.turns
                .into_iter()
                .find(|turn| turn.id == record.turn_id)
                .map(|turn| crate::mcp::tools_agents::turn_status_label(turn.status))
        })
        .unwrap_or("running");
    obj.insert("status".to_string(), Value::String(status.to_string()));
    obj.insert(
        "worktree_reclaimed".to_string(),
        Value::Bool(session.core.is_worktree_reclaimed(record.thread_id)),
    );
    tool_ok_json(Value::Object(obj))
}

/// Builds an immediate async dispatch receipt (`wait_ms = 0`).
fn build_async_dispatch_receipt(
    record: &IdempotencyRecord,
    cursor: u64,
    deduplicated: bool,
    wait_ms_clamped: bool,
    effective_wait_ms: u64,
) -> CallToolResponse {
    let mut obj = base_delegate_fields(record, cursor, deduplicated);
    obj.insert("status".to_string(), Value::String("running".to_string()));
    obj.insert(
        "effective_wait_ms".to_string(),
        Value::from(effective_wait_ms),
    );
    obj.insert("wait_ms_clamped".to_string(), Value::Bool(wait_ms_clamped));
    tool_ok_json(Value::Object(obj))
}

/// Builds a bounded receipt after inline waiting in `pamu_delegate(wait_ms > 0)`.
fn build_settled_delegate_receipt(
    record: &IdempotencyRecord,
    cursor: u64,
    wait_outcome: crate::mcp::tools_wait::SingleTurnWaitOutcome,
    worktree_reclaimed: bool,
    effective_wait_ms: u64,
    wait_ms_clamped: bool,
) -> CallToolResponse {
    let mut obj = base_delegate_fields(record, cursor, false);
    obj.insert(
        "status".to_string(),
        Value::String(wait_outcome.status_str.to_string()),
    );
    obj.insert(
        "worktree_reclaimed".to_string(),
        Value::Bool(worktree_reclaimed),
    );
    obj.insert(
        "effective_wait_ms".to_string(),
        Value::from(effective_wait_ms),
    );
    obj.insert("wait_ms_clamped".to_string(), Value::Bool(wait_ms_clamped));
    obj.insert(
        "response".to_string(),
        Value::String(wait_outcome.response_text),
    );
    if let Some(error) = wait_outcome.error {
        obj.insert("error".to_string(), Value::String(error));
    }
    obj.insert("truncated".to_string(), Value::Bool(false));
    fit_json_object_to_budget(&mut obj, "response", MCP_INSPECT_MAX_BYTES);
    tool_ok_json(Value::Object(obj))
}

/// Populates shared structured IDs and isolation metadata for `pamu_delegate` receipts.
fn base_delegate_fields(
    record: &IdempotencyRecord,
    cursor: u64,
    deduplicated: bool,
) -> Map<String, Value> {
    let mut obj = Map::new();
    obj.insert(
        "thread_id".to_string(),
        Value::String(record.thread_id.to_string()),
    );
    obj.insert(
        "deep_link".to_string(),
        Value::String(format_thread_deep_link(record.thread_id)),
    );
    obj.insert(
        "turn_id".to_string(),
        Value::String(record.turn_id.to_string()),
    );
    obj.insert(
        "workspace_id".to_string(),
        Value::String(record.workspace_id.to_string()),
    );
    obj.insert(
        "worktree_path".to_string(),
        record
            .worktree_path
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "worktree_branch".to_string(),
        record
            .worktree_branch
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "worktree_isolated".to_string(),
        Value::Bool(record.worktree_isolated),
    );
    obj.insert(
        "permission_mode".to_string(),
        Value::String(record.permission_mode.as_str().to_string()),
    );
    obj.insert(
        "permission_clamped".to_string(),
        Value::Bool(record.permission_clamped),
    );
    obj.insert("deduplicated".to_string(), Value::Bool(deduplicated));
    obj.insert("cursor".to_string(), Value::from(cursor));
    if let Some(note) = record.isolation_note.as_ref() {
        obj.insert("isolation_note".to_string(), Value::String(note.clone()));
    }
    obj
}
