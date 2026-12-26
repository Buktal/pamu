//! Codex `turn/start` payload builders: inline image attachment preparation, structured skill
//! items, wire-exit `$` trigger escaping for handoff context, and Pamu `PermissionMode` mapping.

use serde_json::{Value, json};

use pamu_adapter_support::attachments::prepare_prompt_attachments_async;
use pamu_provider_api::{PermissionMode, TurnInput};

/// Maximum per-image and cumulative inline byte budgets for Codex `turn/start` data URL images.
const CODEX_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const CODEX_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Neutralizes `$name` skill triggers in handoff context with U+2060 while preserving numeric tokens like `$100`.
pub(crate) fn escape_codex_handoff_triggers(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (idx, &byte) in bytes.iter().enumerate() {
        if byte == b'$'
            && let Some(&next) = bytes.get(idx + 1)
            && (next.is_ascii_alphabetic() || next == b'_')
        {
            out.push_str(&text[last..=idx]);
            out.push('\u{2060}');
            last = idx + 1;
        }
    }
    if last == 0 {
        return text.to_string();
    }
    out.push_str(&text[last..]);
    out
}

/// Builds Codex `turn/start` `input` items with optional escaped handoff context, attachments, and skills.
pub(crate) async fn build_codex_turn_input(input: &TurnInput) -> Vec<Value> {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        true,
        CODEX_MAX_INLINE_IMAGE_BYTES,
        CODEX_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
    let handoff = input
        .handoff_context
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let skill_count = input
        .skills
        .iter()
        .filter(|skill| {
            skill
                .resolved_path
                .as_deref()
                .is_some_and(|path| !path.is_empty())
        })
        .count();
    let mut items = Vec::with_capacity(
        usize::from(handoff.is_some()) + 1 + prepared.inline_images.len() + skill_count,
    );
    if let Some(ctx) = handoff {
        items.push(json!({ "type": "text", "text": escape_codex_handoff_triggers(ctx) }));
    }
    if !prepared.prompt_text.is_empty() || items.is_empty() {
        items.push(json!({ "type": "text", "text": prepared.prompt_text }));
    }
    for image in prepared.inline_images {
        items.push(json!({
            "type": "image",
            "url": image.data_uri(),
        }));
    }
    for skill in &input.skills {
        if let Some(resolved_path) = skill
            .resolved_path
            .as_deref()
            .filter(|path| !path.is_empty())
        {
            items.push(json!({
                "type": "skill",
                "name": skill.name,
                "path": resolved_path,
            }));
        }
    }
    items
}

/// Maps a Pamu `PermissionMode` to Codex app-server's per-turn `(approvalPolicy, sandboxPolicy)` pair.
pub(super) fn codex_turn_policy(mode: PermissionMode) -> (Value, Value) {
    match mode {
        PermissionMode::ReadOnly => (json!("untrusted"), json!({ "type": "readOnly" })),
        PermissionMode::Ask => (json!("untrusted"), json!({ "type": "workspaceWrite" })),
        PermissionMode::AutoEdit => (json!("on-request"), json!({ "type": "workspaceWrite" })),
        PermissionMode::FullAccess => (
            // Preserve user interaction prompts (`mcp_elicitations`) while allowing tool execution without blocking.
            json!({
                "granular": {
                    "mcp_elicitations": true,
                    "request_permissions": false,
                    "rules": false,
                    "sandbox_approval": false,
                    "skill_approval": false,
                }
            }),
            json!({ "type": "dangerFullAccess" }),
        ),
    }
}
