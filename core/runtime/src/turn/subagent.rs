//! Pure timeline subagent summary projection helpers: deterministic `subagent_id`/`item_id`
//! derivation and bounded `TurnItem::SubagentSummary` merge logic for lifecycle and item-delta events.

use pamu_provider_api::{
    SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentStatus, ToolCallStatus,
};
use uuid::Uuid;

use crate::{
    model::{
        MAX_SUBAGENT_TRACE_ITEM_BYTES, MAX_SUBAGENT_TRACE_ITEMS, MAX_SUBAGENT_TRACE_TOTAL_BYTES,
        SubagentTraceEntry, TurnItem,
    },
    redaction::redact_secrets_with_values,
};

use super::truncate_utf8_head_str;

/// Derives the deterministic timeline item identifier and RFC 4122 UUID v5 for one native subagent on a turn.
pub(crate) fn subagent_item_identity(turn_id: Uuid, native_subagent_id: &str) -> (Uuid, String) {
    let subagent_id = Uuid::new_v5(&turn_id, native_subagent_id.as_bytes());
    let item_id = format!("subagent-{subagent_id}");
    (subagent_id, item_id)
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
    let start = trimmed.ceil_char_boundary(trimmed.len().saturating_sub(max_bytes));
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
    known_secrets: &[String],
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
    let scrubbed_error = delta
        .error
        .as_deref()
        .map(|raw| redact_secrets_with_values(raw, known_secrets));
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
                .map(|raw| redact_secrets_with_values(raw, known_secrets))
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

/// Enforces both item-count (128) and aggregate-byte (256 KiB) upper bounds via leading FIFO eviction,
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

/// Marks every open trace entry completed (and settles `Running` tool status) when a subagent reaches a terminal state.
pub(crate) fn settle_open_subagent_trace_items(
    trace_items: &mut [SubagentTraceEntry],
    terminal_status: SubagentStatus,
) {
    if !terminal_status.is_terminal() {
        return;
    }
    let settled_status = if matches!(terminal_status, SubagentStatus::Failed) {
        ToolCallStatus::Failed
    } else {
        ToolCallStatus::Completed
    };
    for entry in trace_items.iter_mut() {
        entry.completed = true;
        if entry.status == Some(ToolCallStatus::Running) {
            entry.status = Some(settled_status);
        }
    }
}

/// Mutates an existing `TurnItem::SubagentSummary` in place from `update`, avoiding full `trace_items` copies.
pub(super) fn apply_subagent_lifecycle_in_place(
    existing: &mut TurnItem,
    update: &SubagentLifecycleUpdate,
    known_secrets: &[String],
    now_ms: i64,
) -> bool {
    const MAX_PREVIEW_BYTES: usize = 4096;
    let TurnItem::SubagentSummary {
        name,
        role,
        task_title,
        prompt_preview,
        status,
        can_cancel,
        has_detailed_stream,
        summary,
        error,
        trace_items,
        ended_at,
        ..
    } = existing
    else {
        return false;
    };
    *name = update.name.clone();
    if let Some(next_role) = update.role.clone() {
        *role = Some(next_role);
    }
    if let Some(next_title) = update.task_title.clone() {
        *task_title = Some(next_title);
    }
    if let Some(next_prompt) =
        cap_optional_utf8(update.prompt_preview.as_deref(), MAX_PREVIEW_BYTES)
    {
        *prompt_preview = Some(next_prompt);
    }
    *status = update.status;
    *can_cancel = update.status.is_active() && update.can_cancel;
    *has_detailed_stream = *has_detailed_stream || update.has_detailed_stream;
    if let Some(next_summary) = cap_optional_utf8(update.current_step_summary.as_deref(), 512) {
        *summary = Some(next_summary);
    }
    if let Some(next_error) = update
        .error
        .as_deref()
        .map(|raw| redact_secrets_with_values(raw, known_secrets))
        .as_deref()
        .and_then(|err| cap_optional_utf8(Some(err), MAX_PREVIEW_BYTES))
    {
        *error = Some(next_error);
    }
    if update.status.is_terminal() {
        // Settle every still-open trace entry when the subagent finishes so UI progress bars never stick.
        settle_open_subagent_trace_items(trace_items, update.status);
    }
    *ended_at = if update.status.is_terminal() {
        Some(ended_at.unwrap_or(now_ms))
    } else {
        None
    };
    true
}

/// Builds or merges one `TurnItem::SubagentSummary` in place from an incoming `SubagentLifecycleUpdate`.
pub(crate) fn merge_subagent_lifecycle_item(
    existing: Option<TurnItem>,
    turn_id: Uuid,
    update: &SubagentLifecycleUpdate,
    known_secrets: &[String],
    now_ms: i64,
) -> TurnItem {
    const MAX_PREVIEW_BYTES: usize = 4096;
    if let Some(mut item) = existing
        && apply_subagent_lifecycle_in_place(&mut item, update, known_secrets, now_ms)
    {
        return item;
    }
    let (subagent_id, item_id) = subagent_item_identity(turn_id, &update.native_subagent_id);
    let ended_at = update.status.is_terminal().then_some(now_ms);
    TurnItem::SubagentSummary {
        id: item_id,
        subagent_id,
        native_subagent_id: update.native_subagent_id.clone(),
        name: update.name.clone(),
        role: update.role.clone(),
        task_title: update.task_title.clone(),
        prompt_preview: cap_optional_utf8(update.prompt_preview.as_deref(), MAX_PREVIEW_BYTES),
        status: update.status,
        can_cancel: update.status.is_active() && update.can_cancel,
        has_detailed_stream: update.has_detailed_stream,
        summary: cap_optional_utf8(update.current_step_summary.as_deref(), 512),
        error: update
            .error
            .as_deref()
            .map(|raw| redact_secrets_with_values(raw, known_secrets))
            .as_deref()
            .and_then(|err| cap_optional_utf8(Some(err), MAX_PREVIEW_BYTES)),
        trace_items: Vec::new(),
        trace_omitted_count: 0,
        started_at: now_ms,
        ended_at,
    }
}

/// Applies one `SubagentItemDelta` into `trace_items`, derives step/failure preview text, and enforces bounds.
fn apply_trace_delta_and_summarize(
    trace_items: &mut Vec<SubagentTraceEntry>,
    omitted_count: &mut u32,
    delta: &SubagentItemDelta,
    known_secrets: &[String],
) -> (Option<String>, Option<String>) {
    let updated_idx = upsert_trace_entry(trace_items, delta, known_secrets);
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
                .map(|raw| redact_secrets_with_values(raw, known_secrets))
                .as_deref()
                .and_then(|text| cap_optional_utf8(Some(text), 4096))
                .or_else(|| step_text.clone())
        })
        .flatten();
    enforce_trace_bounds(trace_items, omitted_count, updated_idx);
    (step_text, failure_text)
}

/// Mutates an existing `TurnItem::SubagentSummary` in place with `delta`, avoiding `trace_items` clones.
pub(super) fn apply_subagent_delta_in_place(
    existing: &mut TurnItem,
    delta: &SubagentItemDelta,
    known_secrets: &[String],
) -> bool {
    let TurnItem::SubagentSummary {
        status,
        can_cancel,
        has_detailed_stream,
        summary,
        error,
        trace_items,
        trace_omitted_count,
        ..
    } = existing
    else {
        return false;
    };
    let scrubbed_err = delta
        .error
        .as_deref()
        .map(|raw| redact_secrets_with_values(raw, known_secrets));
    let err_text = cap_optional_utf8(scrubbed_err.as_deref(), 4096);
    let (step_text, failure_text) =
        apply_trace_delta_and_summarize(trace_items, trace_omitted_count, delta, known_secrets);
    *can_cancel = *can_cancel && status.is_active();
    *has_detailed_stream = true;
    if let Some(next_summary) = step_text {
        *summary = Some(next_summary);
    }
    if let Some(next_error) = err_text.or(failure_text) {
        *error = Some(next_error);
    }
    true
}

/// Updates one `TurnItem::SubagentSummary` in place with a live step preview and bounded trace entry merge.
pub(crate) fn merge_subagent_delta_item(
    existing: Option<TurnItem>,
    turn_id: Uuid,
    delta: &SubagentItemDelta,
    known_secrets: &[String],
    now_ms: i64,
) -> TurnItem {
    if let Some(mut item) = existing
        && apply_subagent_delta_in_place(&mut item, delta, known_secrets)
    {
        return item;
    }
    let scrubbed_err = delta
        .error
        .as_deref()
        .map(|raw| redact_secrets_with_values(raw, known_secrets));
    let err_text = cap_optional_utf8(scrubbed_err.as_deref(), 4096);
    let (subagent_id, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
    let mut trace_items = Vec::new();
    let mut trace_omitted_count = 0;
    let (step_text, failure_text) = apply_trace_delta_and_summarize(
        &mut trace_items,
        &mut trace_omitted_count,
        delta,
        known_secrets,
    );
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
