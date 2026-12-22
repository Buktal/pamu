//! Active turn execution state, turn-item preview projection, ANSI terminal normalization,
//! and credential-redacted failure construction.

mod delta;
pub(crate) mod failure;
pub(crate) mod live;
pub(crate) mod subagent;
pub(crate) mod terminal;

#[cfg(test)]
mod tests;

use crate::model::{Turn, TurnItem, TurnItemDetail};
use pamu_provider_api::ToolCallStatus;

use self::terminal::{
    MAX_SNAPSHOT_PREVIEW_BYTES, spans_plain_text, truncate_optional_head, truncate_spans_tail,
    truncate_utf8_head,
};

pub(crate) use self::failure::MAX_FAILURE_SUMMARY_BYTES;
pub use self::live::StreamingConfig;
pub use self::terminal::truncate_utf8_head as truncate_utf8_head_str;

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

/// Projects one `TurnItem` for inclusion in a `ThreadSnapshot`.
/// Actively running items keep their full live buffer; completed items cap large payloads to `<= 4 KiB` previews.
pub(crate) fn project_item_for_snapshot(item: &TurnItem, is_live_turn: bool) -> TurnItem {
    let mut projected = item.clone();
    match &mut projected {
        TurnItem::AssistantText { .. }
        | TurnItem::PlanUpdate { .. }
        | TurnItem::Failure { .. }
        | TurnItem::Compaction { .. }
        | TurnItem::Handoff { .. }
        | TurnItem::ForkNotice { .. }
        | TurnItem::SubagentSummary { .. } => {}
        TurnItem::Reasoning {
            text,
            has_more_detail,
            completed_at,
            ..
        } => {
            if is_live_turn && completed_at.is_none() {
                *has_more_detail = false;
            } else {
                let (preview, more) = truncate_utf8_head(text, MAX_SNAPSHOT_PREVIEW_BYTES);
                *text = preview;
                *has_more_detail = more;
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
                let (input_preview, input_more) =
                    truncate_optional_head(input.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                let (output_preview, spans_preview, output_more) =
                    preview_optional_spans_tail(output.as_deref(), output_spans);
                let (result_preview, result_more) =
                    truncate_optional_head(result.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                let (error_preview, error_more) =
                    truncate_optional_head(error.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                *input = input_preview;
                *output = output_preview;
                *output_spans = spans_preview;
                *result = result_preview;
                *error = error_preview;
                *has_more_detail = input_more || output_more || result_more || error_more;
            }
        }
    }
    projected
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
        | TurnItem::SubagentSummary { .. } => None,
    }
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
            let plain_span = [crate::model::AnsiSpan {
                text: raw.to_string(),
                ..crate::model::AnsiSpan::default()
            }];
            let (preview_spans, more) =
                truncate_spans_tail(&plain_span, MAX_SNAPSHOT_PREVIEW_BYTES);
            let preview_text = spans_plain_text(&preview_spans);
            (Some(preview_text), Vec::new(), more)
        }
        None => (None, Vec::new(), false),
    }
}
