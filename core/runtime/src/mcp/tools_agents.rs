//! Implementations of `pamu_list_agents` (ready instances, default models, and registered
//! workspaces) and `pamu_ask` (strictly single-shot stateless `read_only` consultation with empty
//! `<data_dir>/mcp-scratch/` isolation when workspace is omitted and automatic archiving on finish).

use std::path::PathBuf;

use pamu_platform::paths::ensure_mcp_scratch_dir;
use pamu_provider_api::{PermissionMode, TurnInput, TurnStatus};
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
            MCP_DEFAULT_ASK_WAIT_MS, MCP_INSPECT_MAX_BYTES, MCP_POST_TURN_CLEANUP_WAIT,
            MCP_WAIT_MAX_MS,
        },
        delegate_dispatch::{check_dispatch_entry_policy, trim_non_empty},
        payload::{
            ToolResult, fit_json_object_to_budget, runtime_err, runtime_err_response, tool_err,
            tool_err_json, tool_ok_json,
        },
        schema::object_schema,
        server::McpServerSession,
        tools_delegate::{resolve_provider_instance_id, resolve_registered_workspace},
        tools_wait::wait_for_single_turn_with_progress,
    },
    model::{CreateThread, Workspace},
    runtime::ThreadProvenance,
};

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_list_agents`.
pub(crate) fn list_agents_tool() -> Tool {
    Tool::new(
        "pamu_list_agents",
        "List ready Pamu provider instances, their default models, registered workspaces, and active local MCP policy limits.",
        object_schema(json!({}), &[]),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_ask`.
pub(crate) fn ask_tool() -> Tool {
    Tool::new(
        "pamu_ask",
        "Run a strictly single-shot stateless read-only consultation with a Pamu provider. Runs in an empty isolated scratch directory when workspace is omitted and auto-archives on completion.",
        object_schema(
            json!({
                "prompt": {
                    "type": "string",
                    "description": "Question or consultation prompt to send to the selected agent."
                },
                "workspace": {
                    "type": "string",
                    "description": "Optional registered Pamu workspace ID (UUID) or canonical path for read-only inspection. Omit for an isolated empty scratch directory."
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
                "wait_ms": {
                    "type": "integer",
                    "description": "Maximum milliseconds to wait for the answer (0..=150000, default 60000)."
                }
            }),
            &["prompt"],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(false)
            .open_world(false),
    )
}

/// Deserialized parameters accepted by `pamu_ask`.
#[derive(Debug, Deserialize)]
struct AskParams {
    prompt: String,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    wait_ms: Option<u64>,
}

/// Handles `pamu_list_agents`, returning ready provider instances, default models, and workspaces.
pub(crate) async fn handle_list_agents(
    ctx: ToolCallContext<'_, McpServerSession>,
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

    let runtime = &session.core.services.runtime;
    let status = match runtime.get_runtime_status().await {
        Ok(snapshot) => snapshot,
        Err(err) => return Ok(runtime_err_response(&err)),
    };
    let workspaces = match runtime.workspaces().await {
        Ok(list) => list,
        Err(err) => return Ok(runtime_err_response(&err)),
    };

    let default_instance = policy.default_provider_instance_id.as_deref();
    let agents: Vec<Value> = status
        .instances
        .into_iter()
        .filter(|item| item.enabled && (item.available || item.last_probe_at_ms.is_none()))
        .map(|item| {
            let probe_status = if item.available { "ready" } else { "unprobed" };
            let is_default = default_instance == Some(item.instance_id.as_str());
            json!({
                "instance_id": item.instance_id,
                "display_name": item.display_name,
                "provider": item.provider,
                "default_model": item.latest_model_id,
                "is_default": is_default,
                "probe_status": probe_status,
            })
        })
        .collect();

    let workspace_items: Vec<Value> = workspaces
        .into_iter()
        .map(|ws| {
            json!({
                "workspace_id": ws.id.to_string(),
                "name": ws.name,
                "path": ws.path.to_string_lossy(),
                "available": ws.available,
                "is_git_repo": ws.is_git_repo,
                "git_branch": ws.git_branch,
                "default_instance_id": ws.default_instance_id,
                "default_model_id": ws.default_model_id,
            })
        })
        .collect();

    let effective_ceiling = session.scope.effective_ceiling(&policy, None);
    Ok(tool_ok_json(json!({
        "agents": agents,
        "workspaces": workspace_items,
        "policy": {
            "max_permission_mode": effective_ceiling.as_str(),
            "default_use_worktree": policy.default_use_worktree,
            "allow_model_override": policy.allow_model_override,
            "default_provider_instance_id": policy.default_provider_instance_id,
        }
    })))
}

/// Resolved execution target for `pamu_ask` (either an isolated empty scratch dir or a registered workspace).
struct AskTarget {
    workspace_record: Option<Workspace>,
    execution_root: PathBuf,
    scratch_isolated: bool,
}

/// Parses and validates `pamu_ask` arguments, explicitly rejecting stateless-violating keys.
fn parse_ask_params(raw_args: Option<Map<String, Value>>) -> ToolResult<AskParams> {
    let args = raw_args.unwrap_or_default();
    if args.contains_key("thread_id") {
        return Err(tool_err(
            "invalid_request",
            "pamu_ask is strictly single-shot stateless and does not accept thread_id; use pamu_delegate with permission_mode=\"read_only\" for multi-turn discussions.",
            None,
        ));
    }
    if let Some(mode_val) = args.get("permission_mode").and_then(Value::as_str)
        && mode_val != "read_only"
    {
        return Err(tool_err(
            "invalid_request",
            "pamu_ask is hard-locked to read_only permission_mode.",
            None,
        ));
    }
    let params: AskParams = serde_json::from_value(Value::Object(args)).map_err(|err| {
        tool_err(
            "invalid_request",
            format!("Invalid pamu_ask parameters: {err}"),
            None,
        )
    })?;
    if params.prompt.trim().is_empty() {
        return Err(tool_err(
            "invalid_request",
            "pamu_ask requires a non-empty prompt.",
            None,
        ));
    }
    Ok(params)
}

/// Resolves the execution root for `pamu_ask` (empty `<data_dir>/mcp-scratch/` or registered workspace).
async fn resolve_ask_target(
    session: &McpServerSession,
    workspace_arg: Option<&str>,
) -> ToolResult<AskTarget> {
    match trim_non_empty(workspace_arg) {
        None => {
            let data_dir = session.core.data_dir.clone();
            let scratch_dir =
                tokio::task::spawn_blocking(move || ensure_mcp_scratch_dir(&data_dir))
                    .await
                    .map_err(|err| {
                        tool_err(
                            "scratch_dir_error",
                            format!("Failed to prepare isolated scratch directory: {err}"),
                            None,
                        )
                    })?
                    .map_err(|err| {
                        tool_err(
                            "scratch_dir_error",
                            format!("Failed to prepare isolated scratch directory: {err}"),
                            None,
                        )
                    })?;
            Ok(AskTarget {
                workspace_record: None,
                execution_root: scratch_dir,
                scratch_isolated: true,
            })
        }
        Some(ws_ref) => {
            let ws = resolve_registered_workspace(&session.core.services.runtime, ws_ref).await?;
            Ok(AskTarget {
                execution_root: ws.path.clone(),
                workspace_record: Some(ws),
                scratch_isolated: false,
            })
        }
    }
}

/// Handles `pamu_ask` end-to-end: validates stateless read-only constraints, binds scratch or
/// registered workspace, runs under-lock TOCTOU check, dispatches, waits, and auto-archives.
pub(crate) async fn handle_ask(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let params = match parse_ask_params(ctx.arguments.take()) {
        Ok(p) => p,
        Err(resp) => return Ok(*resp),
    };
    let normalized_model = trim_non_empty(params.model_id.as_deref()).map(str::to_string);
    let initial_policy =
        match check_dispatch_entry_policy(session, "pamu_ask", normalized_model.as_deref()) {
            Ok(policy) => policy,
            Err(resp) => return Ok(*resp),
        };

    let target = match resolve_ask_target(session, params.workspace.as_deref()).await {
        Ok(target) => target,
        Err(resp) => return Ok(*resp),
    };
    let instance_id = match resolve_provider_instance_id(
        &session.core.services.runtime,
        params.agent.as_deref(),
        initial_policy.default_provider_instance_id.as_deref(),
        target
            .workspace_record
            .as_ref()
            .and_then(|ws| ws.default_instance_id.as_deref()),
    ) {
        Ok(id) => id,
        Err(resp) => return Ok(*resp),
    };

    let caller_label = session.effective_caller_label(&ctx.request_context);
    let dispatch = match dispatch_ask_turn(
        session,
        &target,
        &instance_id,
        params.prompt,
        normalized_model,
        params.reasoning_effort,
        caller_label,
    )
    .await
    {
        Ok(d) => d,
        Err(resp) => return Ok(*resp),
    };

    let requested_wait = params.wait_ms.unwrap_or(MCP_DEFAULT_ASK_WAIT_MS);
    let effective_wait_ms = requested_wait.min(MCP_WAIT_MAX_MS);
    let wait_outcome = wait_for_single_turn_with_progress(
        &session.core,
        dispatch.thread_id,
        dispatch.turn_id,
        dispatch.wait_events,
        effective_wait_ms,
        &ctx.request_context,
    )
    .await;

    let archived = if wait_outcome.is_terminal {
        tokio::time::timeout(MCP_POST_TURN_CLEANUP_WAIT, dispatch.archived_rx)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(false)
    } else {
        false
    };

    Ok(build_ask_receipt(
        dispatch.thread_id,
        dispatch.turn_id,
        &target,
        session.core.current_cursor(),
        archived,
        effective_wait_ms,
        requested_wait > MCP_WAIT_MAX_MS,
        wait_outcome,
    ))
}

/// Builds a bounded `<= 8 KiB` JSON receipt for `pamu_ask`.
#[expect(
    clippy::too_many_arguments,
    reason = "receipt builder passes explicit structured ask metadata fields"
)]
fn build_ask_receipt(
    thread_id: Uuid,
    turn_id: Uuid,
    target: &AskTarget,
    cursor: u64,
    archived: bool,
    effective_wait_ms: u64,
    wait_ms_clamped: bool,
    wait_outcome: crate::mcp::tools_wait::SingleTurnWaitOutcome,
) -> CallToolResponse {
    let mut receipt = Map::new();
    receipt.insert(
        "thread_id".to_string(),
        Value::String(thread_id.to_string()),
    );
    receipt.insert(
        "deep_link".to_string(),
        Value::String(format_thread_deep_link(thread_id)),
    );
    receipt.insert("turn_id".to_string(), Value::String(turn_id.to_string()));
    receipt.insert(
        "status".to_string(),
        Value::String(wait_outcome.status_str.to_string()),
    );
    receipt.insert("cursor".to_string(), Value::from(cursor));
    receipt.insert(
        "permission_mode".to_string(),
        Value::String(PermissionMode::ReadOnly.as_str().to_string()),
    );
    receipt.insert(
        "workspace_id".to_string(),
        target
            .workspace_record
            .as_ref()
            .map(|ws| Value::String(ws.id.to_string()))
            .unwrap_or(Value::Null),
    );
    receipt.insert(
        "scratch_isolated".to_string(),
        Value::Bool(target.scratch_isolated),
    );
    receipt.insert("archived".to_string(), Value::Bool(archived));
    receipt.insert(
        "effective_wait_ms".to_string(),
        Value::from(effective_wait_ms),
    );
    receipt.insert("wait_ms_clamped".to_string(), Value::Bool(wait_ms_clamped));
    receipt.insert(
        "response".to_string(),
        Value::String(wait_outcome.response_text),
    );
    if let Some(error) = wait_outcome.error {
        receipt.insert("error".to_string(), Value::String(error));
    }
    receipt.insert("truncated".to_string(), Value::Bool(false));
    fit_json_object_to_budget(&mut receipt, "response", MCP_INSPECT_MAX_BYTES);
    tool_ok_json(Value::Object(receipt))
}

/// Result of creating and dispatching a single-shot `pamu_ask` thread and turn.
struct AskDispatchHandle {
    thread_id: Uuid,
    turn_id: Uuid,
    wait_events: tokio::sync::broadcast::Receiver<crate::model::ThreadEvent>,
    archived_rx: tokio::sync::oneshot::Receiver<bool>,
}

/// Runs the under-lock TOCTOU policy recheck, creates the `read_only` thread, subscribes,
/// dispatches the single turn, and spawns the background auto-archiver.
async fn dispatch_ask_turn(
    session: &McpServerSession,
    target: &AskTarget,
    instance_id: &str,
    prompt: String,
    model_id: Option<String>,
    reasoning_effort: Option<String>,
    caller_label: Option<String>,
) -> ToolResult<AskDispatchHandle> {
    let _policy_guard = session.core.policy_dispatch_lock.lock().await;
    let fresh_policy = session.core.policy_provider.local_mcp_settings();
    if !session.scope.is_enabled_by_policy(&fresh_policy) {
        return Err(tool_err(
            "local_mcp_disabled",
            "Local MCP service was disabled before dispatch.",
            None,
        ));
    }
    if session.scope.is_external() && model_id.is_some() && !fresh_policy.allow_model_override {
        return Err(tool_err(
            "model_override_disabled",
            "Model override was disabled before dispatch.",
            None,
        ));
    }

    let runtime = &session.core.services.runtime;
    let resolved = runtime
        .resolve_provider_instance(instance_id)
        .map_err(|err| runtime_err(&err))?;
    let create_input = CreateThread {
        workspace: target.execution_root.clone(),
        worktree_path: None,
        worktree_branch: None,
        worktree_strategy: None,
        provider: resolved.sanitized_spec,
        instance_id: Some(resolved.instance_id),
        permission_mode: Some(PermissionMode::ReadOnly),
        model_id: model_id.clone(),
        reasoning_effort: reasoning_effort.clone(),
        side_chat_parent_thread_id: None,
    };
    let provenance = ThreadProvenance {
        origin: session.scope.thread_origin(),
        mcp_caller_label: caller_label,
        mcp_parent_thread_id: session.scope.parent_thread_id(),
    };
    let thread = if target.scratch_isolated {
        runtime
            .create_ephemeral_scratch_thread(create_input, None, provenance)
            .await
            .map_err(|err| runtime_err(&err))?
    } else {
        runtime
            .create_thread_with_provenance(create_input, None, provenance)
            .await
            .map_err(|err| runtime_err(&err))?
    };

    let sub = runtime
        .subscribe(thread.id)
        .await
        .map_err(|err| runtime_err(&err))?;
    let archiver_events = sub.events.resubscribe();
    let turn_id = Uuid::new_v4();
    session.core.bump_thread_cursor(thread.id);

    if let Err(err) = runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt,
                permission_mode: PermissionMode::ReadOnly,
                model_id,
                reasoning_effort,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
    {
        let _ = runtime.archive_thread(thread.id).await;
        return Err(runtime_err(&err));
    }

    let archived_rx = session
        .core
        .spawn_ask_auto_archiver(thread.id, turn_id, archiver_events);

    Ok(AskDispatchHandle {
        thread_id: thread.id,
        turn_id,
        wait_events: sub.events,
        archived_rx,
    })
}

/// Maps `TurnStatus` to its lowercase wire string for MCP receipts.
pub(crate) const fn turn_status_label(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Starting => "starting",
        TurnStatus::Running => "running",
        TurnStatus::Stopping => "stopping",
        TurnStatus::Completed => "completed",
        TurnStatus::Interrupted => "interrupted",
        TurnStatus::Failed => "failed",
    }
}
