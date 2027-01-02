//! Curated read-only workbench tool `pamu_worktree_checkpoint_status` returning Managed Worktree
//! metadata for a registered workspace and/or Workspace Checkpoint summaries for a thread within 8 KiB.

use rmcp::{
    ErrorData as McpError,
    handler::server::tool::ToolCallContext,
    model::{CallToolResponse, Tool, ToolAnnotations},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    checkpoints::TurnCheckpointSummary,
    host_contracts::format_thread_deep_link,
    mcp::{
        config::MCP_INSPECT_MAX_BYTES,
        delegate_dispatch::{resolve_registered_workspace, trim_non_empty},
        payload::{
            ToolResult, fit_bounded_list_payload, runtime_err, serialized_len, tool_err,
            tool_ok_json, truncate_utf8_bytes,
        },
        schema::object_schema,
        server::McpServerSession,
        workbench::{parse_uuid_arg, require_internal_workbench_access, unwrap_tool_response},
    },
    worktrees::ManagedWorktreeInfo,
};

/// Maximum number of per-file paths serialized per checkpoint summary entry.
const MAX_CHECKPOINT_PATHS_PER_TURN: usize = 12;

/// Maximum number of worktrees serialized per response before truncation.
const MAX_WORKTREES_PER_RESPONSE: usize = 25;

/// Returns the Antigravity-safe MCP tool descriptor for `pamu_worktree_checkpoint_status`.
pub(super) fn worktree_checkpoint_status_tool() -> Tool {
    Tool::new(
        "pamu_worktree_checkpoint_status",
        "Inspect read-only Managed Worktree status for a registered workspace and/or Workspace Checkpoint summaries for a thread.",
        object_schema(
            json!({
                "workspace": {
                    "type": "string",
                    "description": "Optional registered Pamu workspace UUID or canonical path whose Managed Worktrees should be inspected."
                },
                "thread_id": {
                    "type": "string",
                    "description": "Optional Pamu thread UUID whose execution root worktree and Workspace Checkpoints should be inspected."
                }
            }),
            &[],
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

/// Deserialized parameters accepted by `pamu_worktree_checkpoint_status`.
#[derive(Debug, Deserialize)]
struct WorktreeCheckpointStatusParams {
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
}

/// Handles `pamu_worktree_checkpoint_status` under `Semaphore(2)` history-read governance.
pub(super) async fn handle_worktree_checkpoint_status(
    mut ctx: ToolCallContext<'_, McpServerSession>,
) -> Result<CallToolResponse, McpError> {
    let session = ctx.service;
    let res = dispatch_worktree_checkpoint_status(session, ctx.arguments.take()).await;
    Ok(unwrap_tool_response(res))
}

/// Executes read-only worktree and checkpoint status collection bounded to 8 KiB.
async fn dispatch_worktree_checkpoint_status(
    session: &McpServerSession,
    raw_args: Option<Map<String, Value>>,
) -> ToolResult<CallToolResponse> {
    let _policy = require_internal_workbench_access(session)?;
    let params: WorktreeCheckpointStatusParams =
        serde_json::from_value(Value::Object(raw_args.unwrap_or_default())).map_err(|err| {
            tool_err(
                "invalid_request",
                format!("Invalid pamu_worktree_checkpoint_status parameters: {err}"),
                None,
            )
        })?;
    let mut target_workspace_id = match trim_non_empty(params.workspace.as_deref()) {
        Some(ws_ref) => Some(
            resolve_registered_workspace(&session.core.services.runtime, ws_ref)
                .await?
                .id,
        ),
        None => None,
    };

    let mut thread_payload: Option<Value> = None;
    let mut checkpoint_items: Vec<Value> = Vec::new();
    let mut truncated = false;

    if let Some(raw_tid) = trim_non_empty(params.thread_id.as_deref()) {
        let thread_id = parse_uuid_arg(raw_tid, "thread_id")?;
        let snapshot = {
            let _permit = session
                .core
                .history_read_semaphore()
                .acquire_owned()
                .await
                .map_err(|_| {
                    tool_err(
                        "runtime_shutting_down",
                        "History read limiter closed.",
                        None,
                    )
                })?;
            session
                .core
                .services
                .runtime
                .snapshot(thread_id)
                .await
                .map_err(|err| runtime_err(&err))?
        };
        if target_workspace_id.is_none() {
            target_workspace_id = snapshot.thread.workspace_id;
        }
        let active_restore = session
            .core
            .services
            .checkpoints
            .has_active_restore(thread_id, snapshot.thread.execution_root());
        for turn in snapshot.turns.iter().rev() {
            if let Some(summary) = turn.checkpoint.as_ref() {
                checkpoint_items.push(serialize_checkpoint_summary(summary));
            }
        }
        thread_payload = Some(json!({
            "thread_id": snapshot.thread.id.to_string(),
            "deep_link": snapshot
                .thread
                .side_chat_parent_thread_id
                .is_none()
                .then(|| format_thread_deep_link(snapshot.thread.id)),
            "workspace_id": snapshot.thread.workspace_id.map(|id| id.to_string()),
            "execution_root": snapshot.thread.execution_root().to_string_lossy(),
            "worktree_path": snapshot.thread.worktree_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "worktree_branch": snapshot.thread.worktree_branch,
            "worktree_reclaimed": session.core.is_worktree_reclaimed(thread_id),
            "active_checkpoint_restore": active_restore,
        }));
    }

    let (worktree_summary, wt_truncated) =
        collect_workspace_worktrees(session, target_workspace_id).await?;
    truncated |= wt_truncated;

    let mut obj = Map::new();
    if let Some(ws_info) = worktree_summary {
        obj.insert("workspace_worktrees".to_string(), ws_info);
    }
    if let Some(thread_info) = thread_payload {
        obj.insert("thread".to_string(), thread_info);
    }
    obj.insert("truncated".to_string(), Value::Bool(truncated));
    obj.insert("items".to_string(), Value::Array(checkpoint_items));
    fit_bounded_list_payload(&mut obj, "items", None);
    trim_workspace_worktrees_to_budget(&mut obj);
    Ok(tool_ok_json(Value::Object(obj)))
}

/// Pops trailing entries from `workspace_worktrees` if the serialized payload still exceeds 8 KiB.
fn trim_workspace_worktrees_to_budget(obj: &mut Map<String, Value>) {
    while serialized_len(obj) > MCP_INSPECT_MAX_BYTES {
        let popped = obj
            .get_mut("workspace_worktrees")
            .and_then(Value::as_object_mut)
            .and_then(|ws| {
                ws.get_mut("worktrees")
                    .and_then(Value::as_array_mut)
                    .and_then(Vec::pop)
                    .or_else(|| {
                        ws.get_mut("workspaces")
                            .and_then(Value::as_array_mut)
                            .and_then(Vec::pop)
                    })
            })
            .is_some();
        if !popped {
            break;
        }
        obj.insert("truncated".to_string(), Value::Bool(true));
    }
}

/// Collects Managed Worktree metadata for `workspace_id`, or summary counts across workspaces when omitted.
async fn collect_workspace_worktrees(
    session: &McpServerSession,
    workspace_id: Option<uuid::Uuid>,
) -> ToolResult<(Option<Value>, bool)> {
    if let Some(ws_id) = workspace_id {
        let (list, _targets) = session
            .core
            .services
            .worktrees
            .list_metadata(ws_id)
            .await
            .map_err(|err| runtime_err(&err))?;
        let total = list.worktrees.len();
        let truncated = total > MAX_WORKTREES_PER_RESPONSE;
        let entries: Vec<Value> = list
            .worktrees
            .iter()
            .take(MAX_WORKTREES_PER_RESPONSE)
            .map(serialize_worktree_info)
            .collect();
        return Ok((
            Some(json!({
                "workspace_id": ws_id.to_string(),
                "is_git_repo": list.is_git_repo,
                "total_worktrees": total,
                "worktrees": entries,
            })),
            truncated,
        ));
    }

    let workspaces = session
        .core
        .services
        .runtime
        .workspaces()
        .await
        .map_err(|err| runtime_err(&err))?;
    let mut summaries = Vec::new();
    for ws in workspaces.into_iter().take(16) {
        let wt_count = if ws.is_git_repo && ws.available {
            session
                .core
                .services
                .worktrees
                .list_metadata(ws.id)
                .await
                .map(|(list, _)| list.worktrees.len())
                .unwrap_or(0)
        } else {
            0
        };
        summaries.push(json!({
            "workspace_id": ws.id.to_string(),
            "name": ws.name,
            "is_git_repo": ws.is_git_repo,
            "worktree_count": wt_count,
        }));
    }
    Ok((Some(json!({ "workspaces": summaries })), false))
}

/// Serializes one `ManagedWorktreeInfo` into compact read-only JSON.
fn serialize_worktree_info(info: &ManagedWorktreeInfo) -> Value {
    let thread_ids: Vec<String> = info
        .threads
        .iter()
        .take(8)
        .map(|t| t.thread_id.to_string())
        .collect();
    json!({
        "path": info.path,
        "branch": info.branch,
        "head_oid": info.head_oid,
        "health": info.health,
        "thread_ids": thread_ids,
        "thread_count": info.threads.len(),
        "dirty": info.dirty.as_ref().map(|d| json!({
            "is_dirty": d.is_dirty,
            "staged_count": d.staged_count,
            "unstaged_count": d.unstaged_count,
            "untracked_count": d.untracked_count,
            "total_count": d.total_count,
        })),
    })
}

/// Serializes one `TurnCheckpointSummary` with bounded per-file paths.
fn serialize_checkpoint_summary(summary: &TurnCheckpointSummary) -> Value {
    let file_paths: Vec<String> = summary
        .files
        .iter()
        .take(MAX_CHECKPOINT_PATHS_PER_TURN)
        .map(|file| truncate_utf8_bytes(&file.path, 160).0)
        .collect();
    json!({
        "turn_id": summary.turn_id.to_string(),
        "status": summary.status.as_str(),
        "file_count": summary.file_count,
        "addition_count": summary.addition_count,
        "deletion_count": summary.deletion_count,
        "head_changed": summary.head_changed,
        "files_truncated": summary.files_truncated || summary.files.len() > file_paths.len(),
        "file_paths": file_paths,
        "restored_at": summary.restored_at,
        "updated_at": summary.updated_at,
    })
}
