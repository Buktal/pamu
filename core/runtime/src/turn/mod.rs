//! Active turn execution state, turn-item preview projection, ANSI terminal normalization,
//! credential-redacted failure construction, and legacy plain-text turn hydration.

mod delta;
pub(crate) mod failure;
pub(crate) mod live;
pub(crate) mod subagent;
pub(crate) mod terminal;

#[cfg(test)]
mod tests;
use uuid::Uuid;

use crate::{
    diagnostics::ERROR_ID_PREFIX,
    model::{FailureDetail, ToolCallStatus, Turn, TurnItem, TurnItemDetail, TurnStatus},
    redaction::redact_secrets,
};

use self::{
    failure::{DEFAULT_TURN_FAILURE_SUMMARY, build_failure_detail},
    terminal::{
        MAX_SNAPSHOT_PREVIEW_BYTES, spans_plain_text, truncate_optional_head, truncate_spans_tail,
        truncate_utf8_head,
    },
};

pub(crate) use self::failure::MAX_FAILURE_SUMMARY_BYTES;
pub use self::live::{STREAM_BATCH_INTERVAL, STREAM_CHECKPOINT_INTERVAL, StreamingConfig};
pub use self::terminal::{
    MAX_SNAPSHOT_PREVIEW_BYTES as SNAPSHOT_PREVIEW_BYTES_LIMIT, MAX_STRUCTURED_ITEM_BYTES,
    MAX_TOOL_OUTPUT_BYTES, truncate_utf8_head as truncate_utf8_head_str,
};

/// Returns the deterministic item identifier synthesized for a legacy plain-text turn response.
pub(crate) fn legacy_text_item_id(turn_id: Uuid) -> String {
    format!("legacy-text-{turn_id}")
}

/// Hydrates a persisted turn's items and reconstructs `response` from persisted `AssistantText` items.
pub(crate) fn hydrate_turn_items(turn: &mut Turn, mut items: Vec<TurnItem>) {
    if turn.response.is_empty() {
        let mut combined = String::new();
        for item in &items {
            if let TurnItem::AssistantText { text, .. } = item {
                combined.push_str(text);
            }
        }
        turn.response = combined;
    } else if items.is_empty() {
        items.push(TurnItem::AssistantText {
            id: legacy_text_item_id(turn.id),
            text: turn.response.clone(),
            created_at: turn.started_at,
        });
    }
    if turn.status == TurnStatus::Failed
        && turn.failure.is_none()
        && let Some(error_text) = turn.error.as_deref()
    {
        turn.failure = Some(synthesize_legacy_failure_detail(turn.id, error_text));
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

/// Synthesizes a structured `FailureDetail` for legacy failed turns lacking `failure_json`.
pub(crate) fn synthesize_legacy_failure_detail(turn_id: Uuid, error_text: &str) -> FailureDetail {
    let (body, error_id) = match error_text.rsplit_once(ERROR_ID_PREFIX) {
        Some((prefix, id_part)) => match Uuid::parse_str(id_part.trim()) {
            Ok(parsed) => (prefix, parsed),
            Err(_) => (error_text, turn_id),
        },
        None => (error_text, turn_id),
    };
    build_failure_detail(
        None,
        Some(&redact_secrets(body)),
        DEFAULT_TURN_FAILURE_SUMMARY,
        error_id,
    )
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
