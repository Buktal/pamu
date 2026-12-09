//! Unit tests for OpenCode 2.x child session (`parentID`) subagent projection and interaction attribution.
#![allow(clippy::disallowed_methods)]

use pamu_provider_api::{ProviderEvent, SubagentItemKind, SubagentStatus, ToolCallStatus};
use serde_json::json;
use uuid::Uuid;

use crate::subagents::OpenCodeSubagentTracker;

/// Verifies OpenCode `parentID` discovery, child text/tool SSE mapping, and interaction waiting origin.
#[test]
fn projects_child_parent_id_sse_and_bubbled_interaction_origin() {
    let mut tracker = OpenCodeSubagentTracker::default();
    let turn_id = Uuid::new_v4();
    let child_id = tracker
        .resolve_child_session(
            "parent-sess-1",
            "session.created",
            &json!({
                "id": "child-sess-7",
                "parentID": "parent-sess-1",
                "title": "Audit adapters",
                "agent": "reviewer"
            }),
        )
        .expect("child session carrying parentID must register");
    assert_eq!(child_id, "child-sess-7");

    let text_events = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.delta",
        &json!({ "sessionID": "child-sess-7", "messageID": "m1", "id": "p1", "delta": "Checking..." }),
    );
    assert!(matches!(
        text_events.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.kind == SubagentItemKind::AssistantText
                && delta.text_delta.as_deref() == Some("Checking...")
    ));

    let tool_done = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.success",
        &json!({ "sessionID": "child-sess-7", "id": "t-1", "content": "ok" }),
    );
    assert!(matches!(
        tool_done.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.kind == SubagentItemKind::ToolCall
                && delta.status == Some(ToolCallStatus::Completed)
    ));

    let req_id = Uuid::new_v4();
    let (origin, waiting) = tracker
        .begin_child_interaction(turn_id, &child_id, req_id)
        .unwrap();
    assert_eq!(origin.name, "reviewer");
    assert!(matches!(
        waiting,
        ProviderEvent::SubagentLifecycle { update, .. } if update.status == SubagentStatus::Waiting
    ));

    let completed = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.execution.succeeded",
        &json!({ "sessionID": "child-sess-7" }),
    );
    assert!(matches!(
        completed.first(),
        Some(ProviderEvent::SubagentLifecycle { update, .. })
            if update.status == SubagentStatus::Completed
    ));
}

/// Verifies local OpenCode 2.x server pool keys isolate untrusted vs trusted workspaces and
/// untrusted launches enforce `OPENCODE_DISABLE_PROJECT_CONFIG=1`.
#[test]
fn isolates_local_opencode_pool_key_by_project_trust_and_sets_disable_env() {
    use pamu_provider_api::ProviderSettings;
    use std::path::PathBuf;

    let settings = ProviderSettings::new("opencode");
    let exe = PathBuf::from("/usr/local/bin/opencode");
    let untrusted_key = crate::local_server::build_server_key(&settings, exe.clone(), false);
    let trusted_key = crate::local_server::build_server_key(&settings, exe, true);
    assert_ne!(
        untrusted_key, trusted_key,
        "untrusted and trusted workspaces must never share one local OpenCode process"
    );

    let mut untrusted_cmd = tokio::process::Command::new("opencode");
    crate::local_server::apply_project_trust_env(&mut untrusted_cmd, false);
    let envs: Vec<(String, Option<String>)> = untrusted_cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert!(envs.contains(&(
        "OPENCODE_DISABLE_PROJECT_CONFIG".to_string(),
        Some("1".to_string())
    )));

    let endpoint = pamu_provider_api::InjectedMcpRouterEndpoint {
        server_name: "pamu".into(),
        url: "http://127.0.0.1:44444/mcp".into(),
        bearer_token: "ephemeral-oc-token".into(),
        stdio_bridge_command: None,
        stdio_bridge_args: Vec::new(),
    };
    let payload_a = crate::session::build_opencode_thread_mcp_payload(&endpoint, "sess-alpha-111");
    let payload_b = crate::session::build_opencode_thread_mcp_payload(&endpoint, "sess-beta-222");
    assert_ne!(payload_a["name"], payload_b["name"]);
    assert_eq!(payload_a["config"]["url"], "http://127.0.0.1:44444/mcp");
}

#[test]
fn opencode_step_usage_preserves_disjoint_reasoning_ignores_zero_cost_and_extracts_retry_timing() {
    use serde_json::json;

    let step = json!({
        "providerID": "anthropic",
        "modelID": "claude-sonnet-4",
        "tokens": {
            "input": 800,
            "output": 300,
            "reasoning": 120,
            "cache": { "read": 1500, "write": 200 }
        },
        "cost": 0.018
    });
    let report = crate::events::parse_step_usage(&step).expect("step usage");
    assert_eq!(
        report.model_id.as_deref(),
        Some("anthropic/claude-sonnet-4")
    );
    assert_eq!(report.input_tokens, 800);
    assert_eq!(report.output_tokens, 300);
    assert_eq!(report.reasoning_tokens, 120);
    assert_eq!(report.cache_read_tokens, 1500);
    assert_eq!(report.cache_write_tokens, 200);
    assert_eq!(report.provider_reported_cost_usd, Some(0.018));

    let zero_cost = json!({
        "modelID": "local-llama",
        "tokens": { "input": 100, "output": 50 },
        "cost": 0.0
    });
    let report_zero = crate::events::parse_step_usage(&zero_cost).expect("zero cost usage");
    assert_eq!(report_zero.provider_reported_cost_usd, None);

    let retry = json!({ "next": 1_760_000_999_000_i64, "delayMs": 15_000 });
    let (reset_at, retry_after) = crate::events::parse_retry_scheduled_timing(&retry);
    assert_eq!(reset_at, Some(1_760_000_999_000));
    assert_eq!(retry_after, Some(15_000));
}
