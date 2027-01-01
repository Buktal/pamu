//! Snapshot preview projection and on-demand detail extraction for persisted and live `TurnItem`s.

use crate::model::{Turn, TurnItem, TurnItemDetail};
use pamu_provider_api::ToolCallStatus;

use super::terminal::{
    MAX_SNAPSHOT_PREVIEW_BYTES, spans_plain_text, truncate_optional_head, truncate_spans_tail,
    truncate_utf8_head,
};

/// Hydrates a persisted turn's items and reconstructs `response` from persisted `AssistantText` items.
pub(crate) fn hydrate_turn_items(turn: &mut Turn, items: Vec<TurnItem>) {
    if turn.response.is_empty() {
        let mut combined = String::new();
        for item in &items {
            if let TurnItem::AssistantText { text, .. } = item {
                combined.push_str(text);
            }
        }
        turn.response = combined;
    }
    turn.items = items;
}

/// Projects one `TurnItem` for inclusion in a `ThreadSnapshot` without cloning full payloads before truncation.
/// Actively running items keep their full live buffer; completed items cap large payloads to `<= 4 KiB` previews.
pub(crate) fn project_item_for_snapshot(item: &TurnItem, is_live_turn: bool) -> TurnItem {
    match item {
        TurnItem::Reasoning {
            id,
            text,
            truncated,
            created_at,
            completed_at,
            ..
        } if !(is_live_turn && completed_at.is_none()) => {
            let (preview, more) = truncate_utf8_head(text, MAX_SNAPSHOT_PREVIEW_BYTES);
            TurnItem::Reasoning {
                id: id.clone(),
                text: preview,
                truncated: *truncated,
                has_more_detail: more,
                created_at: *created_at,
                completed_at: *completed_at,
            }
        }
        TurnItem::ToolCall {
            id,
            call_id,
            tool_kind,
            tool_name,
            title,
            status,
            command,
            input,
            input_truncated,
            output,
            output_spans,
            output_truncated,
            result,
            result_truncated,
            exit_code,
            error,
            started_at,
            completed_at,
            ..
        } if !(is_live_turn && *status == ToolCallStatus::Running) => {
            let (input_preview, input_more) =
                truncate_optional_head(input.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
            let (output_preview, spans_preview, output_more) =
                preview_optional_spans_tail(output.as_deref(), output_spans);
            let (result_preview, result_more) =
                truncate_optional_head(result.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
            let (error_preview, error_more) =
                truncate_optional_head(error.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
            TurnItem::ToolCall {
                id: id.clone(),
                call_id: call_id.clone(),
                tool_kind: *tool_kind,
                tool_name: tool_name.clone(),
                title: title.clone(),
                status: *status,
                command: command.clone(),
                input: input_preview,
                input_truncated: *input_truncated,
                output: output_preview,
                output_spans: spans_preview,
                output_truncated: *output_truncated,
                result: result_preview,
                result_truncated: *result_truncated,
                exit_code: *exit_code,
                error: error_preview,
                has_more_detail: input_more || output_more || result_more || error_more,
                started_at: *started_at,
                completed_at: *completed_at,
            }
        }
        _ => {
            let mut projected = item.clone();
            project_item_for_snapshot_in_place(&mut projected, is_live_turn);
            projected
        }
    }
}

/// Projects one owned `TurnItem` in place for inclusion in a `ThreadSnapshot` without cloning full payloads.
/// Actively running items keep their full live buffer; completed items cap large payloads to `<= 4 KiB` previews.
pub(crate) fn project_item_for_snapshot_in_place(item: &mut TurnItem, is_live_turn: bool) {
    match item {
        TurnItem::AssistantText { .. }
        | TurnItem::PlanUpdate { .. }
        | TurnItem::Failure { .. }
        | TurnItem::Compaction { .. }
        | TurnItem::Handoff { .. }
        | TurnItem::ForkNotice { .. }
        | TurnItem::SubagentSummary { .. }
        | TurnItem::PermissionRuleAudit { .. }
        | TurnItem::UserSteer { .. } => {}
        TurnItem::Reasoning {
            text,
            has_more_detail,
            completed_at,
            ..
        } => {
            if is_live_turn && completed_at.is_none() {
                *has_more_detail = false;
            } else {
                *has_more_detail = truncate_string_head_in_place(text, MAX_SNAPSHOT_PREVIEW_BYTES);
            }
        }
        TurnItem::ToolCall {
            status,
            input,
            output,
            output_spans,
            result,
            error,
            has_more_detail,
            ..
        } => {
            if is_live_turn && *status == ToolCallStatus::Running {
                *has_more_detail = false;
            } else {
                let input_more = truncate_optional_head_in_place(input, MAX_SNAPSHOT_PREVIEW_BYTES);
                let output_more = preview_optional_spans_tail_in_place(output, output_spans);
                let result_more =
                    truncate_optional_head_in_place(result, MAX_SNAPSHOT_PREVIEW_BYTES);
                let error_more = truncate_optional_head_in_place(error, MAX_SNAPSHOT_PREVIEW_BYTES);
                *has_more_detail = input_more || output_more || result_more || error_more;
            }
        }
    }
}

/// Extracts the full retained payload from a reasoning or tool-call item for on-demand IPC retrieval.
pub(crate) fn extract_item_detail(item: &TurnItem) -> Option<TurnItemDetail> {
    match item {
        TurnItem::Reasoning {
            id,
            text,
            truncated,
            ..
        } => Some(TurnItemDetail::Reasoning {
            item_id: id.clone(),
            text: text.clone(),
            truncated: *truncated,
        }),
        TurnItem::ToolCall {
            id,
            input,
            input_truncated,
            output,
            output_spans,
            output_truncated,
            result,
            result_truncated,
            error,
            ..
        } => Some(TurnItemDetail::ToolCall {
            item_id: id.clone(),
            input: input.clone(),
            input_truncated: *input_truncated,
            output: output.clone(),
            output_spans: output_spans.clone(),
            output_truncated: *output_truncated,
            result: result.clone(),
            result_truncated: *result_truncated,
            error: error.clone(),
        }),
        TurnItem::AssistantText { .. }
        | TurnItem::PlanUpdate { .. }
        | TurnItem::Failure { .. }
        | TurnItem::Compaction { .. }
        | TurnItem::Handoff { .. }
        | TurnItem::ForkNotice { .. }
        | TurnItem::SubagentSummary { .. }
        | TurnItem::PermissionRuleAudit { .. }
        | TurnItem::UserSteer { .. } => None,
    }
}

/// Truncates `text` in place to at most `max_bytes` from the start on a UTF-8 character boundary.
fn truncate_string_head_in_place(text: &mut String, max_bytes: usize) -> bool {
    if text.len() <= max_bytes {
        return false;
    }
    let end = text.floor_char_boundary(max_bytes);
    text.truncate(end);
    text.shrink_to_fit();
    true
}

/// Truncates an optional string in place to at most `max_bytes` from the start on a UTF-8 character boundary.
fn truncate_optional_head_in_place(value: &mut Option<String>, max_bytes: usize) -> bool {
    match value.as_mut() {
        Some(text) => truncate_string_head_in_place(text, max_bytes),
        None => false,
    }
}

/// Truncates structured `AnsiSpan` segments in place to at most `max_bytes` plain-text UTF-8 tail bytes.
fn truncate_spans_tail_in_place(spans: &mut Vec<crate::model::AnsiSpan>, max_bytes: usize) -> bool {
    let total_bytes: usize = spans.iter().map(|span| span.text.len()).sum();
    if total_bytes <= max_bytes {
        return false;
    }
    if max_bytes == 0 {
        spans.clear();
        spans.shrink_to_fit();
        return true;
    }

    let mut to_drop = total_bytes - max_bytes;
    let mut drop_count = 0usize;
    while drop_count < spans.len() && spans[drop_count].text.len() <= to_drop {
        to_drop -= spans[drop_count].text.len();
        drop_count += 1;
    }
    if drop_count > 0 {
        spans.drain(..drop_count);
    }
    if let Some(first) = spans.first_mut()
        && to_drop > 0
    {
        let cut = first.text.ceil_char_boundary(to_drop);
        if cut >= first.text.len() {
            spans.remove(0);
        } else if cut > 0 {
            first.text.drain(..cut);
            first.text.shrink_to_fit();
        }
    }
    spans.shrink_to_fit();
    true
}

/// Applies a `<= 4 KiB` UTF-8-safe tail preview to tool output text and structured ANSI spans in place.
fn preview_optional_spans_tail_in_place(
    output: &mut Option<String>,
    spans: &mut Vec<crate::model::AnsiSpan>,
) -> bool {
    if !spans.is_empty() {
        let more = truncate_spans_tail_in_place(spans, MAX_SNAPSHOT_PREVIEW_BYTES);
        *output = Some(spans_plain_text(spans));
        return more;
    }
    let Some(text) = output.as_mut() else {
        return false;
    };
    if text.len() <= MAX_SNAPSHOT_PREVIEW_BYTES {
        return false;
    }
    let to_drop = text.len() - MAX_SNAPSHOT_PREVIEW_BYTES;
    let cut = text.ceil_char_boundary(to_drop);
    text.drain(..cut);
    text.shrink_to_fit();
    true
}

/// Builds a `<= 4 KiB` UTF-8-safe tail preview for tool output text and structured ANSI spans.
fn preview_optional_spans_tail(
    text: Option<&str>,
    spans: &[crate::model::AnsiSpan],
) -> (Option<String>, Vec<crate::model::AnsiSpan>, bool) {
    if !spans.is_empty() {
        let (preview_spans, more) = truncate_spans_tail(spans, MAX_SNAPSHOT_PREVIEW_BYTES);
        let preview_text = spans_plain_text(&preview_spans);
        return (Some(preview_text), preview_spans, more);
    }
    match text {
        Some(raw) => {
            if raw.len() <= MAX_SNAPSHOT_PREVIEW_BYTES {
                return (Some(raw.to_string()), Vec::new(), false);
            }
            let to_drop = raw.len() - MAX_SNAPSHOT_PREVIEW_BYTES;
            let cut = raw.ceil_char_boundary(to_drop);
            (Some(raw[cut..].to_string()), Vec::new(), true)
        }
        None => (None, Vec::new(), false),
    }
}
