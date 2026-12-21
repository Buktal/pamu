//! Pure timeline subagent summary projection helpers: deterministic `subagent_id`/`item_id`
//! derivation and bounded `TurnItem::SubagentSummary` merge logic for lifecycle and item-delta events.

use std::collections::HashMap;

use pamu_provider_api::{
    SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentStatus,
};
use uuid::Uuid;

use crate::model::{
    MAX_SUBAGENT_TRACE_ITEM_BYTES, MAX_SUBAGENT_TRACE_ITEMS, MAX_SUBAGENT_TRACE_TOTAL_BYTES,
    SubagentTraceEntry, TurnItem,
};

use super::truncate_utf8_head_str;

/// Derives the deterministic timeline item identifier and RFC 4122 UUID v5 for one native subagent on a turn.
pub(crate) fn subagent_item_identity(turn_id: Uuid, native_subagent_id: &str) -> (Uuid, String) {
    let subagent_id = Uuid::new_v5(&turn_id, native_subagent_id.as_bytes());
    let item_id = format!("subagent-{subagent_id}");
    (subagent_id, item_id)
}

/// Looks up an existing `TurnItem::SubagentSummary` in a slice using its indexed map.
pub(super) fn find_subagent_item<'a>(
    items: &'a [TurnItem],
    index_by_id: &HashMap<String, usize>,
    turn_id: Uuid,
    native_subagent_id: &str,
) -> Option<&'a TurnItem> {
    let (_, item_id) = subagent_item_identity(turn_id, native_subagent_id);
    index_by_id.get(&item_id).and_then(|&idx| items.get(idx))
}

/// Truncates an optional string field to `max_bytes` on a UTF-8 char boundary from the start.
fn cap_optional_utf8(value: Option<&str>, max_bytes: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_utf8_head_str(s, max_bytes).0)
}

/// Truncates an optional string field to its trailing `max_bytes` on a UTF-8 char boundary.
fn cap_optional_utf8_tail(value: Option<&str>, max_bytes: usize) -> Option<String> {
    let trimmed = value.map(str::trim).filter(|s| !s.is_empty())?;
    if trimmed.len() <= max_bytes {
        return Some(trimmed.to_string());
    }
    let mut start = trimmed.len().saturating_sub(max_bytes);
    while start < trimmed.len() && !trimmed.is_char_boundary(start) {
        start += 1;
    }
    Some(trimmed[start..].to_string())
}

/// Truncates an optional string preserving whitespace and reporting whether bytes were omitted.
fn cap_field_utf8(value: Option<&str>, max_bytes: usize) -> (Option<String>, bool) {
    let Some(raw) = value.filter(|s| !s.is_empty()) else {
        return (None, false);
    };
    let (capped, truncated) = truncate_utf8_head_str(raw, max_bytes);
    (Some(capped), truncated)
}

/// Appends `chunk` onto an optional bounded UTF-8 buffer capped at `MAX_SUBAGENT_TRACE_ITEM_BYTES`.
fn append_capped_utf8(target: &mut Option<String>, chunk: Option<&str>, truncated: &mut bool) {
    let Some(extra) = chunk.filter(|s| !s.is_empty()) else {
        return;
    };
    let current = target.get_or_insert_with(String::new);
    if current.len() >= MAX_SUBAGENT_TRACE_ITEM_BYTES {
        *truncated = true;
        return;
    }
    let remaining = MAX_SUBAGENT_TRACE_ITEM_BYTES - current.len();
    let (piece, was_cut) = truncate_utf8_head_str(extra, remaining);
    current.push_str(&piece);
    if was_cut {
        *truncated = true;
    }
}

/// Merges one incoming `SubagentItemDelta` into an existing or newly appended `SubagentTraceEntry`
/// and returns its index in `trace_items`.
fn upsert_trace_entry(
    trace_items: &mut Vec<SubagentTraceEntry>,
    delta: &SubagentItemDelta,
) -> usize {
    let (capped_id, id_cut) = truncate_utf8_head_str(&delta.item_id, MAX_SUBAGENT_TRACE_ITEM_BYTES);
    let idx = if let Some(existing_idx) = trace_items
        .iter()
        .position(|item| item.item_id == capped_id)
    {
        existing_idx
    } else {
        trace_items.push(SubagentTraceEntry {
            item_id: capped_id,
            kind: delta.kind,
            title: None,
            tool_name: None,
            tool_kind: delta.tool_kind,
            status: delta.status,
            text: None,
            input_preview: None,
            output: None,
            error: None,
            truncated: id_cut,
            completed: delta.completed,
        });
        trace_items.len() - 1
    };
    let entry = &mut trace_items[idx];

    entry.kind = delta.kind;
    if let Some(kind) = delta.tool_kind {
        entry.tool_kind = Some(kind);
    }
    if let Some(status) = delta.status {
        entry.status = Some(status);
    }
    if let (Some(title), cut) =
        cap_field_utf8(delta.title.as_deref(), MAX_SUBAGENT_TRACE_ITEM_BYTES)
    {
        entry.title = Some(title);
        entry.truncated |= cut;
    }
    if let (Some(tool_name), cut) =
        cap_field_utf8(delta.tool_name.as_deref(), MAX_SUBAGENT_TRACE_ITEM_BYTES)
    {
        entry.tool_name = Some(tool_name);
        entry.truncated |= cut;
    }
    if let (Some(input_preview), cut) = cap_field_utf8(
        delta.input_preview.as_deref(),
        MAX_SUBAGENT_TRACE_ITEM_BYTES,
    ) {
        entry.input_preview = Some(input_preview);
        entry.truncated |= cut;
    }
    let scrubbed_error = delta.error.as_deref().map(crate::redaction::redact_secrets);
    if let (Some(err), cut) =
        cap_field_utf8(scrubbed_error.as_deref(), MAX_SUBAGENT_TRACE_ITEM_BYTES)
    {
        entry.error = Some(err);
        entry.truncated |= cut;
    }
    let scrubbed_failure_text = (delta.kind == SubagentItemKind::Failure)
        .then(|| {
            delta
                .text_delta
                .as_deref()
                .map(crate::redaction::redact_secrets)
        })
        .flatten();
    append_capped_utf8(
        &mut entry.text,
        scrubbed_failure_text
            .as_deref()
            .or(delta.text_delta.as_deref()),
        &mut entry.truncated,
    );
    append_capped_utf8(
        &mut entry.output,
        delta.output_delta.as_deref(),
        &mut entry.truncated,
    );
    if delta.completed {
        entry.completed = true;
    }
    idx
}

/// Enforces both item-count (128) and aggregate-byte (64 KiB) upper bounds via leading FIFO eviction,
/// relocating an updated leading entry to the tail before evicting so `omitted_count` always matches
/// entries omitted ahead of `trace_items[0]`.
fn enforce_trace_bounds(
    trace_items: &mut Vec<SubagentTraceEntry>,
    omitted_count: &mut u32,
    mut protected_idx: usize,
) {
    let mut evict_leading = |items: &mut Vec<SubagentTraceEntry>| -> usize {
        if protected_idx == 0 && items.len() > 1 {
            let promoted = items.remove(0);
            items.push(promoted);
            protected_idx = items.len() - 1;
        }
        protected_idx = protected_idx.saturating_sub(1);
        items.remove(0).payload_bytes()
    };

    while trace_items.len() > MAX_SUBAGENT_TRACE_ITEMS {
        let _ = evict_leading(trace_items);
        *omitted_count = omitted_count.saturating_add(1);
    }

    let mut total_bytes: usize = trace_items
        .iter()
        .map(SubagentTraceEntry::payload_bytes)
        .sum();
    while total_bytes > MAX_SUBAGENT_TRACE_TOTAL_BYTES && trace_items.len() > 1 {
        let removed_bytes = evict_leading(trace_items);
        total_bytes = total_bytes.saturating_sub(removed_bytes);
        *omitted_count = omitted_count.saturating_add(1);
    }
}

/// Builds or merges one `TurnItem::SubagentSummary` from an incoming `SubagentLifecycleUpdate`.
pub(crate) fn merge_subagent_lifecycle_item(
    existing: Option<&TurnItem>,
    turn_id: Uuid,
    update: &SubagentLifecycleUpdate,
    now_ms: i64,
) -> TurnItem {
    const MAX_PREVIEW_BYTES: usize = 4096;
    let (subagent_id, item_id) = subagent_item_identity(turn_id, &update.native_subagent_id);
    let (
        prev_role,
        prev_title,
        prev_prompt,
        prev_has_stream,
        prev_summary,
        prev_error,
        prev_trace_items,
        prev_omitted_count,
        prev_started,
        prev_ended,
    ) = match existing {
        Some(TurnItem::SubagentSummary {
            role,
            task_title,
            prompt_preview,
            has_detailed_stream,
            summary,
            error,
            trace_items,
            trace_omitted_count,
            started_at,
            ended_at,
            ..
        }) => (
            role.clone(),
            task_title.clone(),
            prompt_preview.clone(),
            *has_detailed_stream,
            summary.clone(),
            error.clone(),
            trace_items.clone(),
            *trace_omitted_count,
            *started_at,
            *ended_at,
        ),
        _ => (
            None,
            None,
            None,
            false,
            None,
            None,
            Vec::new(),
            0,
            now_ms,
            None,
        ),
    };
    let ended_at = if update.status.is_terminal() {
        Some(prev_ended.unwrap_or(now_ms))
    } else {
        None
    };
    TurnItem::SubagentSummary {
        id: item_id,
        subagent_id,
        native_subagent_id: update.native_subagent_id.clone(),
        name: update.name.clone(),
        role: update.role.clone().or(prev_role),
        task_title: update.task_title.clone().or(prev_title),
        prompt_preview: cap_optional_utf8(update.prompt_preview.as_deref(), MAX_PREVIEW_BYTES)
            .or(prev_prompt),
        status: update.status,
        can_cancel: update.status.is_active() && update.can_cancel,
        has_detailed_stream: prev_has_stream || update.has_detailed_stream,
        summary: cap_optional_utf8(update.current_step_summary.as_deref(), 512).or(prev_summary),
        error: update
            .error
            .as_deref()
            .map(crate::redaction::redact_secrets)
            .as_deref()
            .and_then(|err| cap_optional_utf8(Some(err), MAX_PREVIEW_BYTES))
            .or(prev_error),
        trace_items: prev_trace_items,
        trace_omitted_count: prev_omitted_count,
        started_at: prev_started,
        ended_at,
    }
}

/// Applies one `SubagentItemDelta` into `trace_items`, derives step/failure preview text, and enforces bounds.
fn apply_trace_delta_and_summarize(
    trace_items: &mut Vec<SubagentTraceEntry>,
    omitted_count: &mut u32,
    delta: &SubagentItemDelta,
) -> (Option<String>, Option<String>) {
    let updated_idx = upsert_trace_entry(trace_items, delta);
    let has_text_delta = delta
        .text_delta
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let step_text = cap_optional_utf8(delta.title.as_deref().or(delta.tool_name.as_deref()), 512)
        .or_else(|| {
            has_text_delta.then(|| {
                cap_optional_utf8_tail(
                    trace_items[updated_idx]
                        .text
                        .as_deref()
                        .or(delta.text_delta.as_deref()),
                    512,
                )
            })?
        });
    let failure_text = (delta.kind == SubagentItemKind::Failure)
        .then(|| {
            delta
                .text_delta
                .as_deref()
                .map(crate::redaction::redact_secrets)
                .as_deref()
                .and_then(|text| cap_optional_utf8(Some(text), 4096))
                .or_else(|| step_text.clone())
        })
        .flatten();
    enforce_trace_bounds(trace_items, omitted_count, updated_idx);
    (step_text, failure_text)
}

/// Updates one `TurnItem::SubagentSummary` with a live step preview and bounded trace entry merge.
pub(crate) fn merge_subagent_delta_item(
    existing: Option<&TurnItem>,
    turn_id: Uuid,
    delta: &SubagentItemDelta,
    now_ms: i64,
) -> TurnItem {
    let scrubbed_err = delta.error.as_deref().map(crate::redaction::redact_secrets);
    let err_text = cap_optional_utf8(scrubbed_err.as_deref(), 4096);
    if let Some(TurnItem::SubagentSummary {
        id,
        subagent_id,
        native_subagent_id,
        name,
        role,
        task_title,
        prompt_preview,
        status,
        can_cancel,
        has_detailed_stream: _,
        summary,
        error,
        trace_items,
        trace_omitted_count,
        started_at,
        ended_at,
    }) = existing
    {
        let mut next_trace = trace_items.clone();
        let mut next_omitted = *trace_omitted_count;
        let (step_text, failure_text) =
            apply_trace_delta_and_summarize(&mut next_trace, &mut next_omitted, delta);
        return TurnItem::SubagentSummary {
            id: id.clone(),
            subagent_id: *subagent_id,
            native_subagent_id: native_subagent_id.clone(),
            name: name.clone(),
            role: role.clone(),
            task_title: task_title.clone(),
            prompt_preview: prompt_preview.clone(),
            status: *status,
            can_cancel: *can_cancel && status.is_active(),
            has_detailed_stream: true,
            summary: step_text.or_else(|| summary.clone()),
            error: err_text.or(failure_text).or_else(|| error.clone()),
            trace_items: next_trace,
            trace_omitted_count: next_omitted,
            started_at: *started_at,
            ended_at: *ended_at,
        };
    }
    let (subagent_id, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
    let mut trace_items = Vec::new();
    let mut trace_omitted_count = 0;
    let (step_text, failure_text) =
        apply_trace_delta_and_summarize(&mut trace_items, &mut trace_omitted_count, delta);
    TurnItem::SubagentSummary {
        id: item_id,
        subagent_id,
        native_subagent_id: delta.native_subagent_id.clone(),
        name: delta.native_subagent_id.clone(),
        role: None,
        task_title: None,
        prompt_preview: None,
        status: SubagentStatus::Running,
        can_cancel: false,
        has_detailed_stream: true,
        summary: step_text,
        error: err_text.or(failure_text),
        trace_items,
        trace_omitted_count,
        started_at: now_ms,
        ended_at: None,
    }
}
