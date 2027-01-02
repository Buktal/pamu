//! Unit tests for runtime IPC wire message serialization and execution settings patches.

use std::path::PathBuf;

use pamu_agent_runtime::model::{
    StreamCloseReason, StreamMessage, Thread, ThreadChange, ThreadEvent, ThreadSnapshot,
};
use pamu_provider_api::{PermissionMode, ProviderLaunchSpec};
use uuid::Uuid;

use super::threads::ThreadExecutionSettingsPatch;

/// Verifies StreamMessage serializes with the exact tagged JSON layout expected by the UI projection store.
#[test]
fn stream_message_serializes_snapshot_and_event_variants() {
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    let snapshot_msg = StreamMessage::Snapshot {
        snapshot: ThreadSnapshot {
            thread: Thread {
                id: thread_id,
                workspace_id: None,
                workspace: PathBuf::from("/tmp/demo"),
                worktree_path: None,
                worktree_branch: None,
                execution_root_available: true,
                provider: ProviderLaunchSpec::new("claude"),
                instance_id: "claude".into(),
                instance_display_name: Some("Claude Code".into()),
                instance_accent_color: None,
                instance_deleted: false,
                title: None,
                is_title_locked: false,
                native_session_id: None,
                forked_from_thread_id: None,
                forked_from_turn_id: None,
                forked_from_turn_ordinal: None,
                side_chat_parent_thread_id: None,
                origin: pamu_agent_runtime::ThreadOrigin::Desktop,
                mcp_caller_label: None,
                mcp_parent_thread_id: None,
                import_source_provider_id: None,
                is_import_history_truncated: false,
                imported_at: None,
                context_usage: None,
                is_context_usage_pending: false,
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                pinned_at: None,
                archived_at: None,
                tags: Vec::new(),
                created_at: 1,
                updated_at: 1,
            },
            seq: 3,
            turns: vec![],
            requests: vec![],
            plan: None,
            capabilities: None,
            notices: vec![],
            compaction_starting: false,
            queued_followups: vec![],
            followup_pause_reason: None,
            pending_immediate_followup_id: None,
            older_cursor: None,
            has_more_history: false,
            total_turn_count: 0,
        },
    };
    let snapshot_json = serde_json::to_value(&snapshot_msg).unwrap();
    assert_eq!(snapshot_json["type"], "snapshot");
    assert_eq!(snapshot_json["snapshot"]["seq"], 3);

    let event_msg = StreamMessage::Event(ThreadEvent {
        seq: 4,
        change: ThreadChange::TextDelta {
            turn_id,
            item_id: "text-1".into(),
            text: "hi".into(),
        },
    });
    let event_json = serde_json::to_value(&event_msg).unwrap();
    assert_eq!(event_json["type"], "event");
    assert_eq!(event_json["seq"], 4);
    assert_eq!(event_json["change"]["type"], "textDelta");
    assert_eq!(event_json["change"]["itemId"], "text-1");
    assert_eq!(event_json["change"]["text"], "hi");

    let closed_msg = StreamMessage::Closed {
        reason: StreamCloseReason::Shutdown,
    };
    let closed_json = serde_json::to_value(&closed_msg).unwrap();
    assert_eq!(closed_json["type"], "closed");
    assert_eq!(closed_json["reason"], "shutdown");
}

/// Verifies ThreadExecutionSettingsPatch distinguishes omitted fields, explicit JSON null, and string values.
#[test]
fn thread_execution_settings_patch_distinguishes_omitted_and_null() {
    let omitted: ThreadExecutionSettingsPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(omitted.permission_mode, None);
    assert_eq!(omitted.model_id, None);
    assert_eq!(omitted.reasoning_effort, None);

    let cleared: ThreadExecutionSettingsPatch =
        serde_json::from_str(r#"{"modelId":null,"reasoningEffort":"high"}"#).unwrap();
    assert_eq!(cleared.model_id, Some(None));
    assert_eq!(cleared.reasoning_effort, Some(Some("high".to_string())));
}
