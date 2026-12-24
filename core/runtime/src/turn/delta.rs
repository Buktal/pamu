//! Streaming delta coalescing queue and live turn item intake (assistant text, bounded reasoning,
//! and terminal-normalized tool calls).

use pamu_provider_api::{ToolCallStatus, ToolKind};
use uuid::Uuid;

use crate::{
    model::{AnsiSpan, ThreadChange, TurnItem, TurnItemDeltaField},
    redaction::redact_secrets_with_values,
};

use super::{
    live::LiveTurnState,
    terminal::{
        MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES, TerminalNormalizer, append_ansi_spans,
        normalize_terminal_output, truncate_optional_head, truncate_utf8_head,
    },
};

/// Coalesced streaming delta queued for the next batch broadcast window.
#[derive(Clone, Debug)]
enum PendingDelta {
    Text {
        item_id: String,
        text: String,
    },
    Reasoning {
        item_id: String,
        text: String,
        truncated: bool,
    },
    ToolOutput {
        item_id: String,
        text: String,
        spans: Vec<AnsiSpan>,
        replace: bool,
        truncated: bool,
    },
}

/// Borrowed normalized tool-output delta passed into `PendingDeltaQueue::push_tool_output`
/// without copying the full 64 KiB output buffer unless a replace frame is required.
pub(super) struct ToolOutputDeltaUpdate<'a> {
    pub item_id: String,
    pub text: String,
    pub spans: Vec<AnsiSpan>,
    pub replace: bool,
    pub truncated: bool,
    pub full_output: &'a str,
    pub full_spans: &'a [AnsiSpan],
}

/// Ordered buffer of coalesced high-frequency deltas awaiting the next leading-edge / 24 ms batch window.
#[derive(Clone, Debug, Default)]
pub(super) struct PendingDeltaQueue {
    entries: Vec<PendingDelta>,
}

impl PendingDeltaQueue {
    /// Returns whether no deltas are queued for broadcast.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Coalesces trailing assistant text into the latest pending text entry for the same item.
    pub fn push_text(&mut self, item_id: String, text: &str) {
        if let Some(PendingDelta::Text {
            item_id: existing_id,
            text: existing_text,
        }) = self.entries.last_mut()
            && existing_id == &item_id
        {
            existing_text.push_str(text);
            return;
        }
        self.entries.push(PendingDelta::Text {
            item_id,
            text: text.to_string(),
        });
    }

    /// Coalesces an append-only reasoning delta with any pending delta for the same reasoning item.
    pub fn push_reasoning(&mut self, item_id: String, text: String, truncated: bool) {
        if let Some(PendingDelta::Reasoning {
            text: existing_text,
            truncated: existing_trunc,
            ..
        }) = self.entries.iter_mut().rev().find(
            |entry| matches!(entry, PendingDelta::Reasoning { item_id: id, .. } if id == &item_id),
        ) {
            existing_text.push_str(&text);
            *existing_trunc = truncated;
            return;
        }
        self.entries.push(PendingDelta::Reasoning {
            item_id,
            text,
            truncated,
        });
    }

    /// Coalesces a tool output delta with any pending delta for the same tool call item.
    pub fn push_tool_output(&mut self, update: ToolOutputDeltaUpdate<'_>) {
        let ToolOutputDeltaUpdate {
            item_id,
            text,
            spans,
            replace,
            truncated,
            full_output,
            full_spans,
        } = update;
        if let Some(PendingDelta::ToolOutput {
            text: existing_text,
            spans: existing_spans,
            replace: existing_replace,
            truncated: existing_trunc,
            ..
        }) = self.entries.iter_mut().rev().find(
            |entry| matches!(entry, PendingDelta::ToolOutput { item_id: id, .. } if id == &item_id),
        ) {
            if !replace && !*existing_replace {
                existing_text.push_str(&text);
                append_ansi_spans(existing_spans, &spans);
            } else {
                existing_text.clear();
                existing_text.push_str(full_output);
                existing_spans.clear();
                existing_spans.extend_from_slice(full_spans);
                *existing_replace = true;
            }
            *existing_trunc = truncated;
            return;
        }
        self.entries.push(PendingDelta::ToolOutput {
            item_id,
            text,
            spans,
            replace,
            truncated,
        });
    }

    /// Drains all queued deltas into ordered, coalesced `ThreadChange` events for `turn_id`.
    pub fn drain_changes(&mut self, turn_id: Uuid) -> Vec<ThreadChange> {
        let mut changes = Vec::with_capacity(self.entries.len());
        for pending in self.entries.drain(..) {
            match pending {
                PendingDelta::Text { item_id, text } => {
                    changes.push(ThreadChange::TextDelta {
                        turn_id,
                        item_id,
                        text,
                    });
                }
                PendingDelta::Reasoning {
                    item_id,
                    text,
                    truncated,
                } => {
                    changes.push(ThreadChange::TurnItemDelta {
                        turn_id,
                        item_id,
                        field: TurnItemDeltaField::ReasoningText,
                        text,
                        spans: None,
                        replace: false,
                        truncated,
                    });
                }
                PendingDelta::ToolOutput {
                    item_id,
                    text,
                    spans,
                    replace,
                    truncated,
                } => {
                    changes.push(ThreadChange::TurnItemDelta {
                        turn_id,
                        item_id,
                        field: TurnItemDeltaField::ToolOutput,
                        text,
                        spans: Some(spans),
                        replace,
                        truncated,
                    });
                }
            }
        }
        changes
    }
}

impl LiveTurnState {
    /// Appends assistant response text into the trailing `AssistantText` item (creating one if needed).
    pub fn push_text_delta(&mut self, text: &str, now_ms: i64) {
        if text.is_empty() {
            return;
        }
        self.response.push_str(text);
        self.dirty_for_disk = true;

        let existing_len = self.items.len();
        let (index, item_id) = match self.items.last_mut() {
            Some(TurnItem::AssistantText {
                id, text: existing, ..
            }) => {
                existing.push_str(text);
                (existing_len - 1, id.clone())
            }
            _ => {
                let item_id = format!("text-{}-{}", self.turn_id, self.next_text_seq);
                self.next_text_seq += 1;
                let index = self.push_new_item(TurnItem::AssistantText {
                    id: item_id.clone(),
                    text: text.to_string(),
                    created_at: now_ms,
                });
                (index, item_id)
            }
        };
        self.dirty_item_indices.insert(index);
        self.pending_deltas.push_text(item_id, text);
    }

    /// Appends reasoning text to an open reasoning item while enforcing the 32 KiB head-kept bound.
    /// Never mutates a completed reasoning item; allocates a new ordered item when needed and returns `Some(item)`.
    pub fn push_reasoning_delta(
        &mut self,
        raw_item_id: &str,
        chunk: &str,
        now_ms: i64,
    ) -> Option<TurnItem> {
        if chunk.is_empty() {
            return None;
        }
        let target_index = self.resolve_open_reasoning_index(raw_item_id);
        let Some(index) = target_index else {
            let item_id = self.allocate_reasoning_id(raw_item_id);
            let (bounded, truncated) = truncate_utf8_head(chunk, MAX_STRUCTURED_ITEM_BYTES);
            let item = TurnItem::Reasoning {
                id: item_id.clone(),
                text: bounded,
                truncated,
                has_more_detail: false,
                created_at: now_ms,
                completed_at: None,
            };
            let idx = self.push_new_item(item.clone());
            self.active_reasoning_id = Some(item_id);
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return Some(item);
        };

        let TurnItem::Reasoning {
            id,
            text,
            truncated,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        if *truncated {
            // Already hit the 32 KiB head cap; discard additional reasoning bytes silently.
            return None;
        }

        let remaining = MAX_STRUCTURED_ITEM_BYTES.saturating_sub(text.len());
        let (to_append, did_truncate) = truncate_utf8_head(chunk, remaining);
        if to_append.is_empty() && !did_truncate {
            return None;
        }
        text.push_str(&to_append);
        if did_truncate {
            *truncated = true;
        }
        let item_id = id.clone();
        let now_truncated = *truncated;
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;

        self.pending_deltas
            .push_reasoning(item_id, to_append, now_truncated);
        None
    }

    /// Marks an open reasoning item completed and returns the updated item if it existed.
    pub fn complete_reasoning(&mut self, raw_item_id: &str, now_ms: i64) -> Option<TurnItem> {
        let index = self.resolve_open_reasoning_index(raw_item_id)?;
        let item_id = self.items[index].id().to_string();
        let TurnItem::Reasoning { completed_at, .. } = &mut self.items[index] else {
            return None;
        };
        if completed_at.is_some() {
            return None;
        }
        *completed_at = Some(now_ms);
        if self.active_reasoning_id.as_deref() == Some(item_id.as_str()) {
            self.active_reasoning_id = None;
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Starts (or idempotently updates) a tool call item with 32 KiB head-bounded input.
    #[expect(
        clippy::too_many_arguments,
        reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
    )]
    pub fn start_tool_call(
        &mut self,
        call_id: String,
        tool_kind: ToolKind,
        tool_name: String,
        title: String,
        command: Option<String>,
        input: Option<String>,
        now_ms: i64,
    ) -> TurnItem {
        let (bounded_input, input_truncated) =
            truncate_optional_head(input.as_deref(), MAX_STRUCTURED_ITEM_BYTES);
        if let Some(existing_id) = self.call_id_to_item_id.get(&call_id).cloned()
            && let Some(&index) = self.item_index_by_id.get(&existing_id)
        {
            if let TurnItem::ToolCall {
                tool_kind: cur_kind,
                tool_name: cur_name,
                title: cur_title,
                command: cur_cmd,
                input: cur_input,
                input_truncated: cur_input_trunc,
                ..
            } = &mut self.items[index]
            {
                *cur_kind = tool_kind;
                *cur_name = tool_name;
                *cur_title = title;
                if command.is_some() {
                    *cur_cmd = command;
                }
                if bounded_input.is_some() {
                    *cur_input = bounded_input;
                    *cur_input_trunc = input_truncated;
                }
            }
            self.dirty_item_indices.insert(index);
            self.dirty_for_disk = true;
            return self.items[index].clone();
        }

        let item_id = format!("tool-{call_id}");
        self.call_id_to_item_id
            .insert(call_id.clone(), item_id.clone());
        self.normalizers.insert(
            item_id.clone(),
            TerminalNormalizer::new(MAX_TOOL_OUTPUT_BYTES),
        );
        let item = TurnItem::ToolCall {
            id: item_id,
            call_id,
            tool_kind,
            tool_name,
            title,
            status: ToolCallStatus::Running,
            command,
            input: bounded_input,
            input_truncated,
            output: None,
            output_spans: Vec::new(),
            output_truncated: false,
            result: None,
            result_truncated: false,
            exit_code: None,
            error: None,
            has_more_detail: false,
            started_at: now_ms,
            completed_at: None,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Updates progressive metadata, input, or status on an existing tool call item.
    #[expect(
        clippy::too_many_arguments,
        reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
    )]
    pub fn update_tool_call(
        &mut self,
        call_id: &str,
        kind: Option<ToolKind>,
        title: Option<String>,
        command: Option<String>,
        input: Option<String>,
        status: Option<ToolCallStatus>,
        now_ms: i64,
    ) -> Option<TurnItem> {
        let item_id = self.call_id_to_item_id.get(call_id)?.clone();
        let &index = self.item_index_by_id.get(&item_id)?;
        let TurnItem::ToolCall {
            tool_kind: cur_kind,
            title: cur_title,
            command: cur_cmd,
            input: cur_input,
            input_truncated: cur_input_trunc,
            status: cur_status,
            completed_at: cur_completed,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        if let Some(new_kind) = kind {
            *cur_kind = new_kind;
        }
        if let Some(new_title) = title {
            *cur_title = new_title;
        }
        if let Some(new_command) = command {
            *cur_cmd = Some(new_command);
        }
        if let Some(new_input) = input {
            let (bounded, truncated) = truncate_utf8_head(&new_input, MAX_STRUCTURED_ITEM_BYTES);
            *cur_input = Some(bounded);
            *cur_input_trunc = truncated;
        }
        if let Some(new_status) = status {
            *cur_status = new_status;
            if new_status != ToolCallStatus::Running && cur_completed.is_none() {
                *cur_completed = Some(now_ms);
            }
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Feeds one raw streaming output chunk through the tool's terminal normalizer and queues a coalesced delta.
    pub fn push_tool_output_delta(&mut self, call_id: &str, chunk: &str) -> bool {
        if chunk.is_empty() {
            return false;
        }
        let Some(item_id) = self.call_id_to_item_id.get(call_id).cloned() else {
            return false;
        };
        let Some(&index) = self.item_index_by_id.get(&item_id) else {
            return false;
        };
        let normalizer = self
            .normalizers
            .entry(item_id.clone())
            .or_insert_with(|| TerminalNormalizer::new(MAX_TOOL_OUTPUT_BYTES));
        let delta = normalizer.push(chunk);
        if !delta.changed {
            return false;
        }
        let is_truncated = normalizer.is_truncated();

        if let TurnItem::ToolCall {
            output,
            output_spans,
            output_truncated,
            ..
        } = &mut self.items[index]
        {
            if delta.replace {
                let buf = output.get_or_insert_with(String::new);
                buf.clear();
                buf.push_str(normalizer.output());
                output_spans.clear();
                output_spans.extend_from_slice(normalizer.spans());
            } else {
                output.get_or_insert_with(String::new).push_str(&delta.text);
                append_ansi_spans(output_spans, &delta.spans);
            }
            *output_truncated = is_truncated;
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;

        self.pending_deltas.push_tool_output(ToolOutputDeltaUpdate {
            item_id,
            text: delta.text,
            spans: delta.spans,
            replace: delta.replace,
            truncated: is_truncated,
            full_output: normalizer.output(),
            full_spans: normalizer.spans(),
        });
        true
    }

    /// Finalizes a tool call item with normalized output, bounded structured result, exit code, and redacted error.
    #[expect(
        clippy::too_many_arguments,
        reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
    )]
    pub fn complete_tool_call(
        &mut self,
        call_id: &str,
        status: ToolCallStatus,
        output: Option<String>,
        result: Option<String>,
        exit_code: Option<i32>,
        error: Option<String>,
        known_secrets: &[String],
        now_ms: i64,
    ) -> Option<TurnItem> {
        let item_id = self.call_id_to_item_id.get(call_id)?.clone();
        let &index = self.item_index_by_id.get(&item_id)?;
        let TurnItem::ToolCall {
            status: cur_status,
            output: cur_output,
            output_spans: cur_output_spans,
            output_truncated: cur_output_trunc,
            result: cur_result,
            result_truncated: cur_result_trunc,
            exit_code: cur_exit,
            error: cur_error,
            completed_at: cur_completed,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        *cur_status = status;
        *cur_completed = Some(now_ms);
        if exit_code.is_some() {
            *cur_exit = exit_code;
        }
        if let Some(err_text) = error {
            let redacted = redact_secrets_with_values(&err_text, known_secrets);
            let (bounded, _) = truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
            *cur_error = Some(bounded);
        }
        // Only apply completion-supplied terminal output when no streaming chunks were already captured.
        if cur_output.as_deref().is_none_or(str::is_empty)
            && let Some(raw_output) = output.filter(|text| !text.is_empty())
        {
            let (normalized, spans, truncated) = normalize_terminal_output(&raw_output);
            *cur_output = Some(normalized);
            *cur_output_spans = spans;
            *cur_output_trunc = truncated;
        }
        if let Some(raw_result) = result {
            let (bounded, truncated) = truncate_utf8_head(&raw_result, MAX_STRUCTURED_ITEM_BYTES);
            *cur_result = Some(bounded);
            *cur_result_trunc = truncated;
        }

        self.normalizers.remove(&item_id);
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Resolves an open (not yet completed) reasoning item index matching `raw_item_id`.
    fn resolve_open_reasoning_index(&self, raw_item_id: &str) -> Option<usize> {
        let trimmed = raw_item_id.trim();
        let candidate_id = if trimmed.is_empty() {
            self.active_reasoning_id.clone()?
        } else {
            format!("reasoning-{trimmed}")
        };
        let &index = self.item_index_by_id.get(&candidate_id)?;
        match &self.items[index] {
            TurnItem::Reasoning {
                completed_at: None, ..
            } => Some(index),
            _ => None,
        }
    }

    /// Allocates a fresh unique reasoning item identifier without colliding with completed items.
    fn allocate_reasoning_id(&mut self, raw_item_id: &str) -> String {
        let trimmed = raw_item_id.trim();
        if !trimmed.is_empty() {
            let preferred = format!("reasoning-{trimmed}");
            if !self.item_index_by_id.contains_key(&preferred) {
                return preferred;
            }
        }
        loop {
            let seq = self.next_reasoning_seq;
            self.next_reasoning_seq += 1;
            let id = if trimmed.is_empty() {
                format!("reasoning-{}-{seq}", self.turn_id)
            } else {
                format!("reasoning-{trimmed}-{seq}")
            };
            if !self.item_index_by_id.contains_key(&id) {
                return id;
            }
        }
    }
}
