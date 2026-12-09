//! Pure timeline subagent summary projection helpers: deterministic `subagent_id`/`item_id`
//! derivation and bounded `TurnItem::SubagentSummary` merge logic for lifecycle and item-delta events.

use std::collections::HashMap;

use pamu_provider_api::{
    SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentStatus,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::model::TurnItem;

use super::truncate_utf8_head_str;

/// Derives the deterministic timeline item identifier and UUID for one native subagent on a turn.
pub(crate) fn subagent_item_identity(turn_id: Uuid, native_subagent_id: &str) -> (Uuid, String) {
    let mut hasher = Sha256::new();
    hasher.update(turn_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(native_subagent_id.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let subagent_id = Uuid::from_bytes(bytes);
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

/// Truncates an optional string field to `max_bytes` on a UTF-8 char boundary.
fn cap_optional_utf8(value: Option<&str>, max_bytes: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_utf8_head_str(s, max_bytes).0)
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
    let (prev_role, prev_title, prev_prompt, prev_summary, prev_error, prev_started, prev_ended) =
        match existing {
            Some(TurnItem::SubagentSummary {
                role,
                task_title,
                prompt_preview,
                summary,
                error,
                started_at,
                ended_at,
                ..
            }) => (
                role.clone(),
                task_title.clone(),
                prompt_preview.clone(),
                summary.clone(),
                error.clone(),
                *started_at,
                *ended_at,
            ),
            _ => (None, None, None, None, None, now_ms, None),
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
        summary: cap_optional_utf8(update.current_step_summary.as_deref(), 512).or(prev_summary),
        error: cap_optional_utf8(update.error.as_deref(), MAX_PREVIEW_BYTES).or(prev_error),
        started_at: prev_started,
        ended_at,
    }
}

/// Updates one `TurnItem::SubagentSummary` with a concise live step/failure delta preview.
pub(crate) fn merge_subagent_delta_item(
    existing: Option<&TurnItem>,
    turn_id: Uuid,
    delta: &SubagentItemDelta,
    now_ms: i64,
) -> TurnItem {
    let step_text = cap_optional_utf8(
        delta
            .title
            .as_deref()
            .or(delta.tool_name.as_deref())
            .or(delta.text_delta.as_deref()),
        512,
    );
    let err_text = cap_optional_utf8(delta.error.as_deref(), 4096);
    let failure_text = (delta.kind == SubagentItemKind::Failure)
        .then(|| step_text.clone())
        .flatten();
    if let Some(TurnItem::SubagentSummary {
        id,
        subagent_id,
        native_subagent_id,
        name,
        role,
        task_title,
        prompt_preview,
        status,
        summary,
        error,
        started_at,
        ended_at,
    }) = existing
    {
        return TurnItem::SubagentSummary {
            id: id.clone(),
            subagent_id: *subagent_id,
            native_subagent_id: native_subagent_id.clone(),
            name: name.clone(),
            role: role.clone(),
            task_title: task_title.clone(),
            prompt_preview: prompt_preview.clone(),
            status: *status,
            summary: step_text.or_else(|| summary.clone()),
            error: err_text.or(failure_text).or_else(|| error.clone()),
            started_at: *started_at,
            ended_at: *ended_at,
        };
    }
    let (subagent_id, item_id) = subagent_item_identity(turn_id, &delta.native_subagent_id);
    TurnItem::SubagentSummary {
        id: item_id,
        subagent_id,
        native_subagent_id: delta.native_subagent_id.clone(),
        name: delta.native_subagent_id.clone(),
        role: None,
        task_title: None,
        prompt_preview: None,
        status: SubagentStatus::Running,
        summary: step_text,
        error: err_text.or(failure_text),
        started_at: now_ms,
        ended_at: None,
    }
}
