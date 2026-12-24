//! Codex `turn/start` payload builders: inline image attachment preparation and Pamu
//! `PermissionMode` to Codex `(approvalPolicy, sandboxPolicy)` mapping.

use serde_json::{Value, json};

use pamu_adapter_support::attachments::prepare_prompt_attachments_async;
use pamu_provider_api::{PermissionMode, TurnInput};

/// Maximum per-image and cumulative inline byte budgets for Codex `turn/start` data URL images.
const CODEX_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const CODEX_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Builds Codex `turn/start` `input` items: text with appended claimed paths plus data URL image blocks.
pub(super) async fn build_codex_turn_input(input: &TurnInput) -> Vec<Value> {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        true,
        CODEX_MAX_INLINE_IMAGE_BYTES,
        CODEX_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
    let mut items = Vec::with_capacity(1 + prepared.inline_images.len());
    items.push(json!({ "type": "text", "text": prepared.prompt_text }));
    for image in prepared.inline_images {
        items.push(json!({
            "type": "image",
            "url": image.data_uri(),
        }));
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
