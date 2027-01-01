//! Curated workbench tool `pamu_scheduled_tasks` for listing, inspecting run history, creating,
//! toggling, triggering, and deleting Pamu local scheduled tasks with ceiling clamping and 8 KiB receipts.

use pamu_provider_api::PermissionMode;
use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, Tool, ToolAnnotations},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    host_contracts::LocalMcpSettings,
    mcp::{
        config::clamp_permission_mode,
        delegate_dispatch::{
            resolve_provider_instance_id, resolve_registered_workspace, trim_non_empty,
        },
        payload::{
            ToolResult, fit_bounded_list_payload, runtime_err, tool_err, tool_ok_json,
            truncate_utf8_bytes,
        },
        schema::{object_schema, string_enum_prop},
        server::McpServerSession,
        workbench::{
            parse_uuid_arg, require_internal_workbench_access, require_non_empty_arg,
            unwrap_tool_response,
        },
    },
    scheduled_tasks::{
        CreateScheduledTaskInput, ScheduledTask, ScheduledTaskDestinationMode, ScheduledTaskRun,
        ScheduledTaskWorktreeConfig, TaskSchedule,
    },
    support::now_epoch_millis,
};

/// Default page limit for scheduled task list / run history responses.
const DEFAULT_SCHEDULE_LIST_LIMIT: usize = 20;

/// Maximum page limit for scheduled task list / run history responses.
const MAX_SCHEDULE_LIST_LIMIT: usize = 50;

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_scheduled_tasks`.
pub(super) fn scheduled_tasks_tool() -> Tool {
    Tool::new(
        "pamu_scheduled_tasks",
        "Query and manage Pamu local scheduled tasks (list, list_runs, create, set_enabled, run_now, delete).",
        object_schema(
            json!({
                "action": string_enum_prop(
                    "Operation to perform on local scheduled tasks.",
                    &["list", "list_runs", "create", "set_enabled", "run_now", "delete"]
                ),
                "workspace": {
                    "type": "string",
                    "description": "Registered workspace UUID or canonical path (optional filter for list; required for create)."
                },
                "task_id": {
                    "type": "string",
                    "description": "Target scheduled task UUID (required for list_runs, set_enabled, run_now, delete)."
                },
                "title": {
                    "type": "string",
                    "description": "Task title (required for create)."
                },
                "prompt": {
                    "type": "string",
                    "description": "Task instruction prompt (required for create)."
                },
                "schedule_kind": string_enum_prop(
                    "Trigger schedule kind for create.",
                    &["interval", "daily", "weekdays", "weekly", "once"]
                ),
                "interval_minutes": {
                    "type": "integer",
                    "description": "Interval in minutes (>= 1) when schedule_kind is \"interval\"."
                },
                "hour": {
                    "type": "integer",
                    "description": "Hour of day (0..=23) for daily, weekdays, or weekly schedules."
                },
                "minute": {
                    "type": "integer",
                    "description": "Minute of hour (0..=59) for daily, weekdays, or weekly schedules."
                },
                "weekdays": {
                    "type": "array",
                    "description": "ISO weekday numbers (1=Mon..7=Sun) when schedule_kind is \"weekly\".",
                    "items": { "type": "integer" }
                },
                "run_at_ms": {
                    "type": "integer",
                    "description": "Target Unix epoch milliseconds when schedule_kind is \"once\"."
                },
                "timezone": {
                    "type": "string",
                    "description": "Optional IANA timezone name for fixed-time schedules (omit for host local timezone)."
                },
                "agent": {
                    "type": "string",
                    "description": "Optional target provider instance ID for create."
                },
                "permission_mode": string_enum_prop(
                    "Requested 4-tier permission mode for create (clamped to active ceiling).",
                    &["read_only", "ask", "auto_edit", "full_access"]
                ),
                "destination_mode": string_enum_prop(
                    "Thread destination strategy for create.",
                    &["fresh_session", "new_thread", "continue_thread"]
                ),
                "enabled": {
                    "type": "boolean",
                    "description": "Enabled flag for set_enabled (required) or create (default true)."
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum entries to return for list or list_runs (1..=50, default 20)."
                }
            }),
            &["action"],
        ),
    )
    .with_annotations(
        ToolAnnotations::new()
            .read_only(false)
            .destructive(true)
            .idempotent(false)
            .open_world(false),
    )
}

/// Deserialized parameters accepted by `pamu_scheduled_tasks`.
#[derive(Debug, Deserialize)]
struct ScheduledTasksParams {
    action: String,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    schedule_kind: Option<String>,
    #[serde(default)]
    interval_minutes: Option<i64>,
    #[serde(default)]
    hour: Option<u8>,
    #[serde(default)]
    minute: Option<u8>,
    #[serde(default)]
    weekdays: Option<Vec<u8>>,
    #[serde(default)]
    run_at_ms: Option<i64>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    destination_mode: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    limit: Option<usize>,
}

/// Handles `pamu_scheduled_tasks` across list, list_runs, create, set_enabled, run_now, and delete.
pub(super) async fn handle_scheduled_tasks(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let res = dispatch_scheduled_tasks(session, ctx.arguments.take()).await;
    Ok(unwrap_tool_response(res))
}

/// Validates policy/arguments and dispatches to the requested scheduled-task operation.
async fn dispatch_scheduled_tasks(
    session: &McpServerSession,
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<CallToolResponse> {
    let _initial_policy = require_internal_workbench_access(session)?;
    let params: ScheduledTasksParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_scheduled_tasks parameters: {err}"),
                None,
            )
        })?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_SCHEDULE_LIST_LIMIT)
        .clamp(1, MAX_SCHEDULE_LIST_LIMIT);

    match params.action.trim() {
        "list" => handle_list(session, params.workspace.as_deref(), limit).await,
        "list_runs" => handle_list_runs(session, params.task_id.as_deref(), limit).await,
        action @ ("create" | "set_enabled" | "run_now" | "delete") => {
            reject_subagent_schedule_mutation(session)?;
            let _guard = session.core.policy_dispatch_lock.lock().await;
            let fresh_policy = require_internal_workbench_access(session)?;
            match action {
                "create" => handle_create(session, &fresh_policy, &params).await,
                "set_enabled" => {
                    handle_set_enabled(
                        session,
                        &fresh_policy,
                        params.task_id.as_deref(),
                        params.enabled,
                    )
                    .await
                }
                "run_now" => {
                    handle_run_now(session, &fresh_policy, params.task_id.as_deref()).await
                }
                "delete" => handle_delete(session, &fresh_policy, params.task_id.as_deref()).await,
                _ => unreachable!(),
            }
        }
        other => Err(tool_err(
            "invalid_request",
            format!("Unsupported scheduled tasks action `{other}`."),
            None,
        )),
    }
}

/// Blocks internal subagents (`depth <= 1`) from creating, toggling, running, or deleting scheduled tasks.
fn reject_subagent_schedule_mutation(session: &McpServerSession) -> ToolResult<()> {
    if session.scope.is_subagent() {
        return Err(tool_err(
            "recursion_depth_exceeded",
            "Internal subagents cannot mutate or trigger scheduled tasks (maximum recursion depth is 1).",
            None,
        ));
    }
    Ok(())
}

/// Loads one persisted scheduled task by ID or returns `scheduled_task_not_found`.
async fn load_scheduled_task_by_id(
    session: &McpServerSession,
    task_id: uuid::Uuid,
) -> ToolResult<ScheduledTask> {
    let tasks = session
        .core
        .services
        .scheduled_tasks
        .list(None)
        .await
        .map_err(|err| runtime_err(&err))?;
    tasks
        .into_iter()
        .find(|item| item.id == task_id)
        .ok_or_else(|| {
            tool_err(
                "scheduled_task_not_found",
                "Scheduled task was not found.",
                None,
            )
        })
}

/// Lists persisted scheduled tasks (optionally filtered to one registered workspace) within 8 KiB.
async fn handle_list(
    session: &McpServerSession,
    workspace_arg: Option<&str>,
    limit: usize,
) -> ToolResult<CallToolResponse> {
    let workspace_id = match trim_non_empty(workspace_arg) {
        Some(ws_ref) => Some(
            resolve_registered_workspace(&session.core.services.runtime, ws_ref)
                .await?
                .id,
        ),
        None => None,
    };
    let tasks = session
        .core
        .services
        .scheduled_tasks
        .list(workspace_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    let total = tasks.len();
    let items: Vec<Value> = tasks
        .iter()
        .take(limit)
        .map(serialize_task_summary)
        .collect();
    let mut obj = Map::new();
    obj.insert("action".to_string(), Value::String("list".to_string()));
    obj.insert("total".to_string(), Value::from(total as u64));
    obj.insert("truncated".to_string(), Value::Bool(total > items.len()));
    obj.insert("items".to_string(), Value::Array(items));
    fit_bounded_list_payload(&mut obj, "items", None);
    Ok(tool_ok_json(Value::Object(obj)))
}

/// Lists bounded run history records for one scheduled task within 8 KiB.
async fn handle_list_runs(
    session: &McpServerSession,
    task_id_arg: Option<&str>,
    limit: usize,
) -> ToolResult<CallToolResponse> {
    let task_id = parse_uuid_arg(require_non_empty_arg(task_id_arg, "task_id")?, "task_id")?;
    let runs = session
        .core
        .services
        .scheduled_tasks
        .list_runs(task_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    let total = runs.len();
    let items: Vec<Value> = runs.iter().take(limit).map(serialize_run_summary).collect();
    let mut obj = Map::new();
    obj.insert("action".to_string(), Value::String("list_runs".to_string()));
    obj.insert("task_id".to_string(), Value::String(task_id.to_string()));
    obj.insert("total".to_string(), Value::from(total as u64));
    obj.insert("truncated".to_string(), Value::Bool(total > items.len()));
    obj.insert("items".to_string(), Value::Array(items));
    fit_bounded_list_payload(&mut obj, "items", None);
    Ok(tool_ok_json(Value::Object(obj)))
}

/// Creates a new scheduled task with registered workspace validation and permission clamping.
async fn handle_create(
    session: &McpServerSession,
    policy: &LocalMcpSettings,
    params: &ScheduledTasksParams,
) -> ToolResult<CallToolResponse> {
    let ws_ref = require_non_empty_arg(params.workspace.as_deref(), "workspace")?;
    let workspace = resolve_registered_workspace(&session.core.services.runtime, ws_ref).await?;
    let title = require_non_empty_arg(params.title.as_deref(), "title")?.to_string();
    let prompt = require_non_empty_arg(params.prompt.as_deref(), "prompt")?.to_string();
    let schedule = parse_task_schedule(params)?;
    let instance_id = resolve_provider_instance_id(
        &session.core.services.runtime,
        params.agent.as_deref(),
        policy.default_provider_instance_id.as_deref(),
        workspace.default_instance_id.as_deref(),
    )?;
    let requested_mode = match trim_non_empty(params.permission_mode.as_deref()) {
        Some(raw) => PermissionMode::parse(raw).ok_or_else(|| {
            tool_err(
                "invalid_request",
                "permission_mode must be read_only, ask, auto_edit, or full_access.",
                None,
            )
        })?,
        None => PermissionMode::ReadOnly,
    };
    let ceiling = session.scope.effective_ceiling(policy, None);
    if !ceiling.allows_writes() {
        return Err(tool_err(
            "permission_exceeded",
            "Active internal permission ceiling does not allow creating scheduled tasks.",
            None,
        ));
    }
    let effective_mode = clamp_permission_mode(requested_mode, ceiling);
    let destination_mode = match trim_non_empty(params.destination_mode.as_deref()) {
        None => ScheduledTaskDestinationMode::FreshSession,
        Some(raw) => ScheduledTaskDestinationMode::parse(raw).ok_or_else(|| {
            tool_err(
                "invalid_request",
                "destination_mode must be fresh_session, new_thread, or continue_thread.",
                None,
            )
        })?,
    };
    let created = session
        .core
        .services
        .scheduled_tasks
        .create(CreateScheduledTaskInput {
            workspace_id: workspace.id,
            title,
            prompt,
            rich_prompt_json: None,
            references: Vec::new(),
            schedule,
            destination_mode,
            worktree_config: ScheduledTaskWorktreeConfig::WorkspaceRoot,
            instance_id,
            model_id: None,
            reasoning_effort: None,
            permission_mode: effective_mode,
            gate_command: None,
            enabled: params.enabled.unwrap_or(true),
        })
        .await
        .map_err(|err| runtime_err(&err))?;

    Ok(tool_ok_json(json!({
        "action": "create",
        "permission_clamped": effective_mode != requested_mode,
        "task": serialize_task_summary(&created),
    })))
}

/// Enables or pauses an existing scheduled task after verifying write and permission ceilings.
async fn handle_set_enabled(
    session: &McpServerSession,
    policy: &LocalMcpSettings,
    task_id_arg: Option<&str>,
    enabled: Option<bool>,
) -> ToolResult<CallToolResponse> {
    let task_id = parse_uuid_arg(require_non_empty_arg(task_id_arg, "task_id")?, "task_id")?;
    let enabled = enabled.ok_or_else(|| {
        tool_err(
            "invalid_request",
            "set_enabled requires boolean `enabled`.",
            None,
        )
    })?;
    let ceiling = session.scope.effective_ceiling(policy, None);
    if !ceiling.allows_writes() {
        return Err(tool_err(
            "permission_exceeded",
            "Active internal permission ceiling does not allow modifying scheduled tasks.",
            None,
        ));
    }
    let task = load_scheduled_task_by_id(session, task_id).await?;
    if enabled && clamp_permission_mode(task.permission_mode, ceiling) != task.permission_mode {
        return Err(tool_err(
            "permission_exceeded",
            "Target scheduled task exceeds this internal thread's active permission ceiling.",
            None,
        ));
    }
    let updated = session
        .core
        .services
        .scheduled_tasks
        .set_enabled(task_id, enabled)
        .await
        .map_err(|err| runtime_err(&err))?;
    Ok(tool_ok_json(json!({
        "action": "set_enabled",
        "task": serialize_task_summary(&updated),
    })))
}

/// Triggers an immediate manual run after checking the task's permission against the caller's ceiling.
async fn handle_run_now(
    session: &McpServerSession,
    policy: &LocalMcpSettings,
    task_id_arg: Option<&str>,
) -> ToolResult<CallToolResponse> {
    let task_id = parse_uuid_arg(require_non_empty_arg(task_id_arg, "task_id")?, "task_id")?;
    let task = load_scheduled_task_by_id(session, task_id).await?;
    let ceiling = session.scope.effective_ceiling(policy, None);
    if clamp_permission_mode(task.permission_mode, ceiling) != task.permission_mode {
        return Err(tool_err(
            "permission_exceeded",
            "Target scheduled task exceeds this internal thread's active permission ceiling.",
            None,
        ));
    }
    let run_id = session
        .core
        .services
        .scheduled_tasks
        .run_now(task_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    Ok(tool_ok_json(json!({
        "action": "run_now",
        "task_id": task_id.to_string(),
        "run_id": run_id.to_string(),
    })))
}

/// Hard-deletes a scheduled task after enforcing write-capable and task-level permission ceilings.
async fn handle_delete(
    session: &McpServerSession,
    policy: &LocalMcpSettings,
    task_id_arg: Option<&str>,
) -> ToolResult<CallToolResponse> {
    let task_id = parse_uuid_arg(require_non_empty_arg(task_id_arg, "task_id")?, "task_id")?;
    let ceiling = session.scope.effective_ceiling(policy, None);
    if !ceiling.allows_writes() {
        return Err(tool_err(
            "permission_exceeded",
            "Active internal permission ceiling does not allow deleting scheduled tasks.",
            None,
        ));
    }
    let task = load_scheduled_task_by_id(session, task_id).await?;
    if clamp_permission_mode(task.permission_mode, ceiling) != task.permission_mode {
        return Err(tool_err(
            "permission_exceeded",
            "Target scheduled task exceeds this internal thread's active permission ceiling.",
            None,
        ));
    }
    let deleted = session
        .core
        .services
        .scheduled_tasks
        .delete(task_id)
        .await
        .map_err(|err| runtime_err(&err))?;
    Ok(tool_ok_json(json!({
        "action": "delete",
        "task_id": task_id.to_string(),
        "deleted": deleted,
    })))
}

/// Translates flat Antigravity-safe schedule arguments into a typed `TaskSchedule`.
fn parse_task_schedule(params: &ScheduledTasksParams) -> ToolResult<TaskSchedule> {
    let kind = require_non_empty_arg(params.schedule_kind.as_deref(), "schedule_kind")?;
    let timezone = trim_non_empty(params.timezone.as_deref()).map(str::to_string);
    match kind {
        "interval" => {
            let mins = params.interval_minutes.unwrap_or(0);
            if mins < 1 {
                return Err(tool_err(
                    "invalid_request",
                    "interval schedule requires interval_minutes >= 1.",
                    None,
                ));
            }
            Ok(TaskSchedule::Interval {
                every_ms: mins.saturating_mul(60_000),
                anchor_ms: now_epoch_millis(),
            })
        }
        "once" => {
            let run_at_ms = params.run_at_ms.ok_or_else(|| {
                tool_err(
                    "invalid_request",
                    "once schedule requires run_at_ms epoch milliseconds.",
                    None,
                )
            })?;
            Ok(TaskSchedule::Once { run_at_ms })
        }
        "daily" => Ok(TaskSchedule::FixedTime {
            hour: params.hour.unwrap_or(9),
            minute: params.minute.unwrap_or(0),
            weekdays: vec![1, 2, 3, 4, 5, 6, 7],
            timezone,
        }),
        "weekdays" => Ok(TaskSchedule::FixedTime {
            hour: params.hour.unwrap_or(9),
            minute: params.minute.unwrap_or(0),
            weekdays: vec![1, 2, 3, 4, 5],
            timezone,
        }),
        "weekly" => {
            let weekdays = params.weekdays.clone().unwrap_or_default();
            if weekdays.is_empty() {
                return Err(tool_err(
                    "invalid_request",
                    "weekly schedule requires non-empty weekdays (1..=7).",
                    None,
                ));
            }
            Ok(TaskSchedule::FixedTime {
                hour: params.hour.unwrap_or(9),
                minute: params.minute.unwrap_or(0),
                weekdays,
                timezone,
            })
        }
        other => Err(tool_err(
            "invalid_request",
            format!("Unsupported schedule_kind `{other}`."),
            None,
        )),
    }
}

/// Serializes one `ScheduledTask` into a compact summary JSON entry.
fn serialize_task_summary(task: &ScheduledTask) -> Value {
    json!({
        "task_id": task.id.to_string(),
        "workspace_id": task.workspace_id.to_string(),
        "workspace_name": task.workspace_name,
        "title": truncate_utf8_bytes(&task.title, 120).0,
        "enabled": task.enabled,
        "lifecycle_status": task.lifecycle_status.as_str(),
        "schedule_kind": task.schedule.kind_str(),
        "destination_mode": task.destination_mode.as_str(),
        "instance_id": task.instance_id,
        "permission_mode": task.permission_mode.as_str(),
        "next_run_at": task.next_run_at,
        "last_run_at": task.last_run_at,
        "last_run_status": task.last_run_status.map(|s| s.as_str()),
    })
}

/// Serializes one `ScheduledTaskRun` into a compact summary JSON entry.
fn serialize_run_summary(run: &ScheduledTaskRun) -> Value {
    json!({
        "run_id": run.id.to_string(),
        "task_id": run.task_id.to_string(),
        "trigger_kind": run.trigger_kind.as_str(),
        "status": run.status.as_str(),
        "skip_reason": run.skip_reason.map(|s| s.as_str()),
        "thread_id": run.thread_id.map(|id| id.to_string()),
        "turn_id": run.turn_id.map(|id| id.to_string()),
        "error": run.error_message.as_deref().map(|e| truncate_utf8_bytes(e, 256).0),
        "started_at": run.started_at,
        "completed_at": run.completed_at,
    })
}
