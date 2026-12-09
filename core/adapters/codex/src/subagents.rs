//! Codex app-server native subagent projection: maps `collabAgentToolCall` / `collabToolCall`
//! items, child `threadId` notifications, child approval/question bubbling with `SubagentOrigin`,
//! and individual child turn cancellation onto Pamu `ProviderEvent`s.

use std::collections::HashMap;

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::tools::compact_title;
use pamu_provider_api::{
    ProviderEvent, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentOrigin,
    SubagentStatus, ToolCallStatus, ToolKind,
};

use crate::events;

/// Maximum UTF-8 characters preserved for a subagent prompt preview.
const MAX_PROMPT_PREVIEW_CHARS: usize = 512;

/// Bookkeeping for one Codex collaborative child thread spawned during an active parent turn.
struct TrackedSubagent {
    native_subagent_id: String,
    parent_tool_call_id: Option<String>,
    name: String,
    role: Option<String>,
    task_title: Option<String>,
    prompt_preview: Option<String>,
    status: SubagentStatus,
    active_turn_id: Option<String>,
    current_step_summary: Option<String>,
    error: Option<String>,
}

/// Stateful per-session tracker correlating parent `collabAgentToolCall` items with child `threadId` streams.
#[derive(Default)]
pub(crate) struct CodexSubagentTracker {
    subagents: HashMap<String, TrackedSubagent>,
    interaction_to_subagent: HashMap<Uuid, String>,
}

/// Returns true when a Codex item type spawns, messages, waits on, or closes a collaborative subagent.
pub(crate) fn is_collab_item_type(item_type: &str) -> bool {
    matches!(item_type, "collabAgentToolCall" | "collabToolCall")
}

/// Truncates a raw prompt string to a bounded preview length.
fn preview_prompt(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= MAX_PROMPT_PREVIEW_CHARS {
        return Some(trimmed.to_string());
    }
    let truncated: String = trimmed.chars().take(MAX_PROMPT_PREVIEW_CHARS - 1).collect();
    Some(format!("{truncated}…"))
}

/// Maps a Codex collaborative agent status string into Pamu's unified 8-state `SubagentStatus`.
fn map_codex_subagent_status(raw: Option<&str>, completed_frame: bool) -> SubagentStatus {
    match raw.map(str::to_ascii_lowercase).as_deref() {
        Some("pending" | "queued" | "pending_init" | "pendinginit") => SubagentStatus::Pending,
        Some("in_progress" | "inprogress" | "running" | "active") => SubagentStatus::Running,
        Some("waiting" | "waiting_input" | "waiting_approval") => SubagentStatus::Waiting,
        Some("idle" | "ready") => SubagentStatus::Idle,
        Some("completed" | "done" | "succeeded") => SubagentStatus::Completed,
        Some("failed" | "error" | "errored") => SubagentStatus::Failed,
        Some("cancelled" | "canceled" | "closed" | "stopped" | "shutdown") => {
            SubagentStatus::Cancelled
        }
        Some("interrupted" | "aborted") => SubagentStatus::Interrupted,
        _ if completed_frame => SubagentStatus::Completed,
        _ => SubagentStatus::Running,
    }
}

/// Extracts all child thread identifiers referenced by a Codex `collabAgentToolCall` item.
fn extract_child_thread_ids(item: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    for key in ["receiverThreadIds", "agentThreadIds", "childThreadIds"] {
        if let Some(arr) = item.get(key).and_then(Value::as_array) {
            for val in arr {
                if let Some(id) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
                    && !ids.iter().any(|existing| existing == id)
                {
                    ids.push(id.to_string());
                }
            }
        }
    }
    for key in [
        "receiverThreadId",
        "agentThreadId",
        "subagentThreadId",
        "childThreadId",
        "targetThreadId",
    ] {
        if let Some(id) = item
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && !ids.iter().any(|existing| existing == id)
        {
            ids.push(id.to_string());
        }
    }
    if ids.is_empty()
        && let Some(fallback) = item["id"].as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        ids.push(fallback.to_string());
    }
    ids
}

impl CodexSubagentTracker {
    /// Clears interaction mappings when a parent turn finishes.
    pub(crate) fn clear_turn_interactions(&mut self) {
        self.interaction_to_subagent.clear();
    }

    /// Returns whether `thread_id` belongs to a tracked collaborative child thread.
    pub(crate) fn contains_child_thread(&self, thread_id: &str) -> bool {
        self.subagents.contains_key(thread_id)
    }

    /// Resolves `(child_thread_id, active_turn_id)` for cancelling one Codex child thread.
    pub(crate) fn cancel_target(
        &self,
        native_subagent_id: &str,
    ) -> Option<(String, Option<String>)> {
        let entry = self.subagents.get(native_subagent_id)?;
        Some((
            entry.native_subagent_id.clone(),
            entry.active_turn_id.clone(),
        ))
    }

    /// Registers or updates subagents from a parent `collabAgentToolCall` / `collabToolCall` item.
    pub(crate) fn handle_parent_collab_item(
        &mut self,
        turn_id: Uuid,
        item: &Value,
        completed_frame: bool,
    ) -> Vec<ProviderEvent> {
        let meta = parse_parent_collab_meta(item);
        let agents_states = item.get("agentsStates").and_then(Value::as_object);
        let item_status = item["status"].as_str();
        let child_ids = extract_child_thread_ids(item);
        let mut out = Vec::with_capacity(child_ids.len());

        for child_id in child_ids {
            let per_agent_state = agents_states.and_then(|map| map.get(&child_id));
            let (status, step_summary, error) = resolve_collab_child_state(
                &meta.action,
                completed_frame,
                item_status,
                item["error"].as_str(),
                per_agent_state,
            );
            let entry = self
                .subagents
                .entry(child_id.clone())
                .or_insert_with(|| TrackedSubagent {
                    native_subagent_id: child_id.clone(),
                    parent_tool_call_id: meta.parent_call_id.clone(),
                    name: meta
                        .explicit_name
                        .clone()
                        .or_else(|| meta.role.clone())
                        .unwrap_or_else(|| "Subagent".into()),
                    role: meta.role.clone(),
                    task_title: meta.task_title.clone(),
                    prompt_preview: meta.prompt_preview.clone(),
                    status,
                    active_turn_id: None,
                    current_step_summary: step_summary.clone(),
                    error: error.clone(),
                });
            apply_collab_meta_to_entry(entry, &meta, status, step_summary, error);
            out.push(Self::lifecycle_event(turn_id, entry));
        }

        out
    }

    /// Translates one JSON-RPC notification belonging to a tracked child `threadId`.
    pub(crate) fn handle_child_notification(
        &mut self,
        turn_id: Uuid,
        child_thread_id: &str,
        method: &str,
        params: &Value,
    ) -> Vec<ProviderEvent> {
        let Some(entry) = self.subagents.get_mut(child_thread_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match method {
            "turn/started" => {
                entry.active_turn_id = params["turn"]["id"].as_str().map(ToOwned::to_owned);
                entry.status = SubagentStatus::Running;
                entry.error = None;
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "turn/completed" => {
                apply_child_turn_completed(entry, params);
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "item/agentMessage/delta" => {
                push_child_text_delta(
                    turn_id,
                    &entry.native_subagent_id,
                    params,
                    SubagentItemKind::AssistantText,
                    &mut out,
                );
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                push_child_text_delta(
                    turn_id,
                    &entry.native_subagent_id,
                    params,
                    SubagentItemKind::Reasoning,
                    &mut out,
                );
            }
            "item/commandExecution/outputDelta" | "item/fileChange/outputDelta" => {
                push_child_tool_output_delta(
                    turn_id,
                    &entry.native_subagent_id,
                    method,
                    params,
                    &mut out,
                );
            }
            "item/started" => push_child_item_started(turn_id, entry, params, &mut out),
            "item/completed" => {
                push_child_item_completed(turn_id, &entry.native_subagent_id, params, &mut out);
            }
            "turn/plan/updated" => {
                push_child_plan_update(turn_id, &entry.native_subagent_id, params, &mut out);
            }
            _ => {}
        }
        out
    }

    /// Marks a tracked child subagent `Waiting` and returns its `SubagentOrigin` plus lifecycle event.
    pub(crate) fn begin_child_interaction(
        &mut self,
        turn_id: Uuid,
        child_thread_id: &str,
        request_id: Uuid,
    ) -> Option<(SubagentOrigin, ProviderEvent)> {
        let entry = self.subagents.get_mut(child_thread_id)?;
        entry.status = SubagentStatus::Waiting;
        self.interaction_to_subagent
            .insert(request_id, child_thread_id.to_string());
        let origin = SubagentOrigin {
            subagent_id: entry.native_subagent_id.clone(),
            name: entry.name.clone(),
            role: entry.role.clone(),
        };
        Some((origin, Self::lifecycle_event(turn_id, entry)))
    }

    /// Restores a waiting child subagent back to `Running` when its bubbled request settles.
    pub(crate) fn end_child_interaction(
        &mut self,
        turn_id: Uuid,
        request_id: Uuid,
    ) -> Option<ProviderEvent> {
        let child_id = self.interaction_to_subagent.remove(&request_id)?;
        let entry = self.subagents.get_mut(&child_id)?;
        if entry.status == SubagentStatus::Waiting {
            entry.status = SubagentStatus::Running;
            return Some(Self::lifecycle_event(turn_id, entry));
        }
        None
    }

    /// Builds a `ProviderEvent::SubagentLifecycle` snapshot from `entry`.
    fn lifecycle_event(turn_id: Uuid, entry: &TrackedSubagent) -> ProviderEvent {
        ProviderEvent::SubagentLifecycle {
            turn_id,
            update: SubagentLifecycleUpdate {
                native_subagent_id: entry.native_subagent_id.clone(),
                parent_tool_call_id: entry.parent_tool_call_id.clone(),
                name: entry.name.clone(),
                role: entry.role.clone(),
                task_title: entry.task_title.clone(),
                prompt_preview: entry.prompt_preview.clone(),
                status: entry.status,
                can_cancel: entry.status.is_active(),
                has_detailed_stream: true,
                current_step_summary: entry.current_step_summary.clone(),
                error: entry.error.clone(),
            },
        }
    }
}

/// Extracted metadata from a parent Codex `collabAgentToolCall` / `collabToolCall` item.
struct ParentCollabMeta {
    parent_call_id: Option<String>,
    action: String,
    role: Option<String>,
    explicit_name: Option<String>,
    prompt_preview: Option<String>,
    task_title: Option<String>,
}

/// Extracts shared parent collaboration metadata fields from one Codex collab tool call JSON object.
fn parse_parent_collab_meta(item: &Value) -> ParentCollabMeta {
    let prompt = item["prompt"]
        .as_str()
        .or_else(|| item["message"].as_str())
        .or_else(|| item["arguments"]["prompt"].as_str())
        .or_else(|| item["arguments"]["message"].as_str());
    ParentCollabMeta {
        parent_call_id: item["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        action: item["tool"]
            .as_str()
            .or_else(|| item["action"].as_str())
            .unwrap_or_default()
            .to_ascii_lowercase(),
        role: item["agentType"]
            .as_str()
            .or_else(|| item["agent_type"].as_str())
            .or_else(|| item["role"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        explicit_name: item["nickname"]
            .as_str()
            .or_else(|| item["agentName"].as_str())
            .or_else(|| item["name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        prompt_preview: preview_prompt(prompt),
        task_title: item["description"]
            .as_str()
            .or_else(|| item["title"].as_str())
            .or(prompt)
            .map(compact_title)
            .filter(|s| !s.is_empty()),
    }
}

/// Computes `(status, step_summary, error)` for one child subagent entry in a parent collab item.
fn resolve_collab_child_state(
    action: &str,
    completed_frame: bool,
    item_status: Option<&str>,
    item_error: Option<&str>,
    per_agent_state: Option<&Value>,
) -> (SubagentStatus, Option<String>, Option<String>) {
    let raw_agent_status = per_agent_state
        .and_then(|s| s["status"].as_str())
        .or_else(|| {
            if matches!(action, "spawn_agent" | "spawnagent" | "send_input") {
                if completed_frame && item_status == Some("failed") {
                    Some("failed")
                } else {
                    Some("running")
                }
            } else if matches!(action, "close_agent" | "closeagent") {
                Some("cancelled")
            } else {
                item_status
            }
        });
    let status = map_codex_subagent_status(raw_agent_status, completed_frame && action == "wait");
    let step_summary = per_agent_state
        .and_then(|s| s["message"].as_str().or_else(|| s["summary"].as_str()))
        .map(compact_title)
        .filter(|s| !s.is_empty());
    let error = if status == SubagentStatus::Failed {
        per_agent_state
            .and_then(|s| s["error"].as_str().or_else(|| s["message"].as_str()))
            .or(item_error)
            .map(ToOwned::to_owned)
            .or_else(|| Some("子 Agent 执行失败".into()))
    } else {
        None
    };
    (status, step_summary, error)
}

/// Merges parent collab metadata and resolved child state onto an existing `TrackedSubagent`.
fn apply_collab_meta_to_entry(
    entry: &mut TrackedSubagent,
    meta: &ParentCollabMeta,
    status: SubagentStatus,
    step_summary: Option<String>,
    error: Option<String>,
) {
    if entry.parent_tool_call_id.is_none() {
        entry.parent_tool_call_id = meta.parent_call_id.clone();
    }
    if let Some(ref name) = meta.explicit_name {
        entry.name = name.clone();
    }
    if entry.role.is_none() {
        entry.role = meta.role.clone();
    }
    if let Some(ref title) = meta.task_title
        && (entry.task_title.is_none() || meta.action == "send_input")
    {
        entry.task_title = Some(title.clone());
    }
    if entry.prompt_preview.is_none() {
        entry.prompt_preview = meta.prompt_preview.clone();
    }
    entry.status = status;
    if let Some(step) = step_summary {
        entry.current_step_summary = Some(step);
    }
    entry.error = error;
}

/// Settles a tracked child subagent entry on Codex `turn/completed`.
fn apply_child_turn_completed(entry: &mut TrackedSubagent, params: &Value) {
    entry.active_turn_id = None;
    match params["turn"]["status"].as_str() {
        Some("completed") => {
            entry.status = if params["turn"]["reusable"].as_bool() == Some(true) {
                SubagentStatus::Idle
            } else {
                SubagentStatus::Completed
            };
            entry.error = None;
        }
        Some("interrupted") => {
            entry.status = SubagentStatus::Interrupted;
        }
        _ => {
            entry.status = SubagentStatus::Failed;
            let msg = params["turn"]["error"]["message"]
                .as_str()
                .or_else(|| params["turn"]["error"].as_str())
                .unwrap_or("子 Agent 执行失败");
            entry.error = Some(msg.to_string());
        }
    }
}

/// Emits one text or reasoning `SubagentItemDelta` from a Codex child notification.
fn push_child_text_delta(
    turn_id: Uuid,
    subagent_id: &str,
    params: &Value,
    kind: SubagentItemKind,
    out: &mut Vec<ProviderEvent>,
) {
    let (Some(item_id), Some(delta)) = (params["itemId"].as_str(), params["delta"].as_str()) else {
        return;
    };
    if delta.is_empty() {
        return;
    }
    out.push(ProviderEvent::SubagentItemDelta {
        turn_id,
        delta: SubagentItemDelta {
            native_subagent_id: subagent_id.to_string(),
            item_id: item_id.to_string(),
            kind,
            title: None,
            tool_name: None,
            tool_kind: None,
            status: None,
            text_delta: Some(delta.to_string()),
            input_preview: None,
            output_delta: None,
            error: None,
            completed: false,
        },
    });
}

/// Emits one streaming tool-output `SubagentItemDelta` from a Codex child notification.
fn push_child_tool_output_delta(
    turn_id: Uuid,
    subagent_id: &str,
    method: &str,
    params: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    let (Some(item_id), Some(chunk)) = (params["itemId"].as_str(), params["delta"].as_str()) else {
        return;
    };
    if chunk.is_empty() {
        return;
    }
    let kind = if method.contains("commandExecution") {
        ToolKind::Command
    } else {
        ToolKind::FileChange
    };
    out.push(ProviderEvent::SubagentItemDelta {
        turn_id,
        delta: SubagentItemDelta {
            native_subagent_id: subagent_id.to_string(),
            item_id: format!("tool:{item_id}"),
            kind: SubagentItemKind::ToolCall,
            title: None,
            tool_name: None,
            tool_kind: Some(kind),
            status: Some(ToolCallStatus::Running),
            text_delta: None,
            input_preview: None,
            output_delta: Some(chunk.to_string()),
            error: None,
            completed: false,
        },
    });
}

/// Emits step summary lifecycle update and running tool delta on child `item/started`.
fn push_child_item_started(
    turn_id: Uuid,
    entry: &mut TrackedSubagent,
    params: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    let Some(started) = events::parse_started_tool(&params["item"]) else {
        return;
    };
    let step = compact_title(&started.title);
    if !step.is_empty() {
        entry.current_step_summary = Some(step);
        out.push(CodexSubagentTracker::lifecycle_event(turn_id, entry));
    }
    out.push(ProviderEvent::SubagentItemDelta {
        turn_id,
        delta: SubagentItemDelta {
            native_subagent_id: entry.native_subagent_id.clone(),
            item_id: format!("tool:{}", started.call_id),
            kind: SubagentItemKind::ToolCall,
            title: Some(started.title),
            tool_name: Some(started.tool_name),
            tool_kind: Some(started.kind),
            status: Some(ToolCallStatus::Running),
            text_delta: None,
            input_preview: started.input,
            output_delta: None,
            error: None,
            completed: false,
        },
    });
}

/// Emits terminal text, reasoning, or tool completion delta on child `item/completed`.
fn push_child_item_completed(
    turn_id: Uuid,
    subagent_id: &str,
    params: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    let item = &params["item"];
    match item["type"].as_str() {
        Some("agentMessage") | Some("reasoning") => {
            let Some(item_id) = item["id"].as_str() else {
                return;
            };
            let kind = if item["type"].as_str() == Some("reasoning") {
                SubagentItemKind::Reasoning
            } else {
                SubagentItemKind::AssistantText
            };
            out.push(ProviderEvent::SubagentItemDelta {
                turn_id,
                delta: SubagentItemDelta {
                    native_subagent_id: subagent_id.to_string(),
                    item_id: item_id.to_string(),
                    kind,
                    title: None,
                    tool_name: None,
                    tool_kind: None,
                    status: None,
                    text_delta: None,
                    input_preview: None,
                    output_delta: None,
                    error: None,
                    completed: true,
                },
            });
        }
        _ => {
            let Some(done) = events::parse_completed_tool(item) else {
                return;
            };
            let started = events::parse_started_tool(item);
            out.push(ProviderEvent::SubagentItemDelta {
                turn_id,
                delta: SubagentItemDelta {
                    native_subagent_id: subagent_id.to_string(),
                    item_id: format!("tool:{}", done.call_id),
                    kind: SubagentItemKind::ToolCall,
                    title: started.as_ref().map(|s| s.title.clone()),
                    tool_name: started.as_ref().map(|s| s.tool_name.clone()),
                    tool_kind: started.map(|s| s.kind),
                    status: Some(done.status),
                    text_delta: None,
                    input_preview: None,
                    output_delta: done.output.or(done.result),
                    error: done.error,
                    completed: true,
                },
            });
        }
    }
}

/// Emits a `PlanUpdate` subagent trace item from a child `turn/plan/updated` notification.
fn push_child_plan_update(
    turn_id: Uuid,
    subagent_id: &str,
    params: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    let Some(ProviderEvent::PlanUpdated {
        explanation, steps, ..
    }) = events::parse_plan_update(turn_id, params)
    else {
        return;
    };
    let summary = steps
        .iter()
        .map(|s| format!("[{:?}] {}", s.status, s.content))
        .collect::<Vec<_>>()
        .join("\n");
    out.push(ProviderEvent::SubagentItemDelta {
        turn_id,
        delta: SubagentItemDelta {
            native_subagent_id: subagent_id.to_string(),
            item_id: format!("plan:{}", params["turnId"].as_str().unwrap_or("0")),
            kind: SubagentItemKind::PlanUpdate,
            title: explanation,
            tool_name: None,
            tool_kind: None,
            status: None,
            text_delta: Some(summary),
            input_preview: None,
            output_delta: None,
            error: None,
            completed: true,
        },
    });
}
