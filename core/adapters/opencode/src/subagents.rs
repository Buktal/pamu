//! OpenCode 2.x native subagent projection: tracks child sessions carrying `parentID == parent_session_id`
//! across `/api/event` SSE frames and translates child execution, text, reasoning, and tool events
//! into Pamu `SubagentLifecycle` and `SubagentItemDelta` events.

use std::collections::HashMap;

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::tools::compact_title;
use pamu_provider_api::{
    ProviderEvent, SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentOrigin,
    SubagentStatus, ToolCallStatus,
};

use crate::events;

/// Bookkeeping for one OpenCode 2.x child session spawned by the active parent session.
struct TrackedChildSession {
    child_session_id: String,
    parent_tool_call_id: Option<String>,
    name: String,
    role: Option<String>,
    task_title: Option<String>,
    status: SubagentStatus,
    current_step_summary: Option<String>,
    error: Option<String>,
}

/// Tracks child OpenCode 2.x sessions linked via `parentID` during a live parent session.
#[derive(Default)]
pub(crate) struct OpenCodeSubagentTracker {
    children: HashMap<String, TrackedChildSession>,
    interaction_to_child: HashMap<Uuid, String>,
}

impl OpenCodeSubagentTracker {
    /// Clears interaction attribution links once a parent turn finishes.
    pub(crate) fn clear_turn_interactions(&mut self) {
        self.interaction_to_child.clear();
    }

    /// Returns whether `session_id` is a known child session of the parent session.
    pub(crate) fn contains_child(&self, session_id: &str) -> bool {
        self.children.contains_key(session_id)
    }

    /// Detects whether an SSE envelope belongs to a child session of `parent_session_id`,
    /// registering newly discovered child sessions automatically and returning the child session ID.
    pub(crate) fn resolve_child_session(
        &mut self,
        parent_session_id: &str,
        kind: &str,
        data: &Value,
    ) -> Option<String> {
        let session_obj = data.get("session").unwrap_or(data);
        let parent_id = data["parentID"]
            .as_str()
            .or_else(|| session_obj["parentID"].as_str())
            .or_else(|| data["info"]["parentID"].as_str());
        let candidate_id = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str())
            .or_else(|| session_obj["id"].as_str())
            .or_else(|| data["info"]["id"].as_str())
            .filter(|id| !id.is_empty() && *id != parent_session_id)?;

        if parent_id == Some(parent_session_id) {
            let title = session_obj["title"]
                .as_str()
                .or_else(|| data["title"].as_str())
                .or_else(|| data["info"]["title"].as_str())
                .map(compact_title)
                .filter(|s| !s.is_empty());
            let role = session_obj["agent"]
                .as_str()
                .or_else(|| data["agent"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let entry = self
                .children
                .entry(candidate_id.to_string())
                .or_insert_with(|| TrackedChildSession {
                    child_session_id: candidate_id.to_string(),
                    parent_tool_call_id: None,
                    name: role.clone().unwrap_or_else(|| "Subagent".into()),
                    role: role.clone(),
                    task_title: title.clone(),
                    status: SubagentStatus::Running,
                    current_step_summary: None,
                    error: None,
                });
            if let Some(title) = title {
                entry.task_title = Some(title);
            }
            if let Some(role) = role {
                entry.role = Some(role.clone());
                if entry.name == "Subagent" {
                    entry.name = role;
                }
            }
            if matches!(kind, "session.created" | "session.updated")
                && entry.status == SubagentStatus::Pending
            {
                entry.status = SubagentStatus::Running;
            }
            return Some(candidate_id.to_string());
        }

        self.children
            .contains_key(candidate_id)
            .then(|| candidate_id.to_string())
    }

    /// Associates a parent tool call ID with a child session ID when tool metadata reveals the link.
    pub(crate) fn link_parent_tool_call(&mut self, child_session_id: &str, call_id: &str) {
        if let Some(entry) = self.children.get_mut(child_session_id)
            && entry.parent_tool_call_id.is_none()
        {
            entry.parent_tool_call_id = Some(call_id.to_string());
        }
    }

    /// Translates one child-session SSE event into `SubagentLifecycle` and/or `SubagentItemDelta` events.
    pub(crate) fn handle_child_event(
        &mut self,
        turn_id: Uuid,
        child_session_id: &str,
        kind: &str,
        data: &Value,
    ) -> Vec<ProviderEvent> {
        let Some(entry) = self.children.get_mut(child_session_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match kind {
            "session.created" | "session.updated" | "session.execution.started" => {
                entry.status = SubagentStatus::Running;
                entry.error = None;
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "session.execution.succeeded" => {
                entry.status = SubagentStatus::Completed;
                entry.error = None;
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "session.execution.interrupted" => {
                entry.status = SubagentStatus::Interrupted;
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "session.execution.failed" => {
                let (summary, _) = events::parse_execution_failure(data);
                entry.status = SubagentStatus::Failed;
                entry.error = Some(summary);
                out.push(Self::lifecycle_event(turn_id, entry));
            }
            "session.text.delta" | "session.text.ended" => push_opencode_child_text_delta(
                turn_id,
                &entry.child_session_id,
                kind == "session.text.delta",
                "text",
                SubagentItemKind::AssistantText,
                data,
                &mut out,
            ),
            "session.reasoning.delta" | "session.reasoning.ended" => {
                push_opencode_child_text_delta(
                    turn_id,
                    &entry.child_session_id,
                    kind == "session.reasoning.delta",
                    "reasoning",
                    SubagentItemKind::Reasoning,
                    data,
                    &mut out,
                );
            }
            "session.tool.input.started"
            | "session.tool.called"
            | "session.tool.progress"
            | "session.tool.success"
            | "session.tool.failed" => {
                push_opencode_child_tool_event(turn_id, entry, kind, data, &mut out);
            }
            _ => {}
        }
        out
    }

    /// Marks a child session `Waiting` and returns its `SubagentOrigin` plus lifecycle event.
    pub(crate) fn begin_child_interaction(
        &mut self,
        turn_id: Uuid,
        child_session_id: &str,
        request_id: Uuid,
    ) -> Option<(SubagentOrigin, ProviderEvent)> {
        let entry = self.children.get_mut(child_session_id)?;
        entry.status = SubagentStatus::Waiting;
        self.interaction_to_child
            .insert(request_id, child_session_id.to_string());
        let origin = SubagentOrigin {
            subagent_id: entry.child_session_id.clone(),
            name: entry.name.clone(),
            role: entry.role.clone(),
        };
        Some((origin, Self::lifecycle_event(turn_id, entry)))
    }

    /// Restores a waiting child session back to `Running` when its interaction closes.
    pub(crate) fn end_child_interaction(
        &mut self,
        turn_id: Uuid,
        request_id: Uuid,
    ) -> Option<ProviderEvent> {
        let child_id = self.interaction_to_child.remove(&request_id)?;
        let entry = self.children.get_mut(&child_id)?;
        if entry.status == SubagentStatus::Waiting {
            entry.status = SubagentStatus::Running;
            return Some(Self::lifecycle_event(turn_id, entry));
        }
        None
    }

    /// Builds a `ProviderEvent::SubagentLifecycle` update for `entry`.
    fn lifecycle_event(turn_id: Uuid, entry: &TrackedChildSession) -> ProviderEvent {
        ProviderEvent::SubagentLifecycle {
            turn_id,
            update: SubagentLifecycleUpdate {
                native_subagent_id: entry.child_session_id.clone(),
                parent_tool_call_id: entry.parent_tool_call_id.clone(),
                name: entry.name.clone(),
                role: entry.role.clone(),
                task_title: entry.task_title.clone(),
                prompt_preview: None,
                status: entry.status,
                can_cancel: entry.status.is_active(),
                has_detailed_stream: true,
                current_step_summary: entry.current_step_summary.clone(),
                error: entry.error.clone(),
            },
        }
    }
}

/// Extracts a stable per-message block key for child OpenCode text/reasoning SSE frames.
fn child_block_key(data: &Value, fallback_prefix: &str) -> String {
    if let Some(assistant_msg_id) = data["assistantMessageID"].as_str() {
        let ordinal = data["ordinal"].as_u64().unwrap_or(0);
        return format!("{assistant_msg_id}:{ordinal}");
    }
    let message_id = data["messageID"].as_str().unwrap_or("msg");
    let block_id = data["id"]
        .as_str()
        .or_else(|| data["partID"].as_str())
        .unwrap_or(fallback_prefix);
    format!("{message_id}:{block_id}")
}

/// Emits one text or reasoning `SubagentItemDelta` for a child OpenCode SSE frame.
fn push_opencode_child_text_delta(
    turn_id: Uuid,
    child_session_id: &str,
    is_delta: bool,
    prefix: &str,
    kind: SubagentItemKind,
    data: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    let field = if is_delta { "delta" } else { "text" };
    let text = data[field].as_str().filter(|s| !s.is_empty());
    if text.is_some() || !is_delta {
        out.push(ProviderEvent::SubagentItemDelta {
            turn_id,
            delta: SubagentItemDelta {
                native_subagent_id: child_session_id.to_string(),
                item_id: child_block_key(data, prefix),
                kind,
                title: None,
                tool_name: None,
                tool_kind: None,
                status: None,
                text_delta: is_delta.then(|| text.map(ToOwned::to_owned)).flatten(),
                input_preview: None,
                output_delta: None,
                error: None,
                completed: !is_delta,
            },
        });
    }
}

/// Translates child OpenCode tool start, progress, success, and failure SSE frames into deltas.
fn push_opencode_child_tool_event(
    turn_id: Uuid,
    entry: &mut TrackedChildSession,
    kind: &str,
    data: &Value,
    out: &mut Vec<ProviderEvent>,
) {
    match kind {
        "session.tool.input.started" | "session.tool.called" => {
            let Some(desc) = events::parse_tool_descriptor(data, None) else {
                return;
            };
            let step = compact_title(&desc.title);
            if !step.is_empty() {
                entry.current_step_summary = Some(step);
                out.push(OpenCodeSubagentTracker::lifecycle_event(turn_id, entry));
            }
            out.push(ProviderEvent::SubagentItemDelta {
                turn_id,
                delta: SubagentItemDelta {
                    native_subagent_id: entry.child_session_id.clone(),
                    item_id: format!("tool:{}", desc.call_id),
                    kind: SubagentItemKind::ToolCall,
                    title: Some(desc.title),
                    tool_name: Some(desc.tool_name),
                    tool_kind: Some(desc.kind),
                    status: Some(ToolCallStatus::Running),
                    text_delta: None,
                    input_preview: desc.input,
                    output_delta: None,
                    error: None,
                    completed: false,
                },
            });
        }
        "session.tool.progress" => {
            let (Some(call_id), Some(chunk)) = (
                data["id"].as_str(),
                events::extract_tool_progress_chunk(data),
            ) else {
                return;
            };
            out.push(ProviderEvent::SubagentItemDelta {
                turn_id,
                delta: SubagentItemDelta {
                    native_subagent_id: entry.child_session_id.clone(),
                    item_id: format!("tool:{call_id}"),
                    kind: SubagentItemKind::ToolCall,
                    title: None,
                    tool_name: None,
                    tool_kind: None,
                    status: Some(ToolCallStatus::Running),
                    text_delta: None,
                    input_preview: None,
                    output_delta: Some(chunk),
                    error: None,
                    completed: false,
                },
            });
        }
        "session.tool.success" => {
            if let Some(done) = events::parse_tool_success(data, None) {
                out.push(ProviderEvent::SubagentItemDelta {
                    turn_id,
                    delta: SubagentItemDelta {
                        native_subagent_id: entry.child_session_id.clone(),
                        item_id: format!("tool:{}", done.call_id),
                        kind: SubagentItemKind::ToolCall,
                        title: None,
                        tool_name: None,
                        tool_kind: None,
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
        "session.tool.failed" => {
            if let Some(done) = events::parse_tool_failed(data) {
                out.push(ProviderEvent::SubagentItemDelta {
                    turn_id,
                    delta: SubagentItemDelta {
                        native_subagent_id: entry.child_session_id.clone(),
                        item_id: format!("tool:{}", done.call_id),
                        kind: SubagentItemKind::ToolCall,
                        title: None,
                        tool_name: None,
                        tool_kind: None,
                        status: Some(done.status),
                        text_delta: None,
                        input_preview: None,
                        output_delta: None,
                        error: done.error,
                        completed: true,
                    },
                });
            }
        }
        _ => {}
    }
}
