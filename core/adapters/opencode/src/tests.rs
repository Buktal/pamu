//! Unit tests for OpenCode 2.x child session (`parentID`) subagent projection and interaction attribution.
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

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

/// Verifies local OpenCode 2.x server pool keys isolate distinct workspaces and distinct
/// `workspace_mcp_hash` sets (with no trust-state field), and build native MCP payloads.
#[test]
fn isolates_local_opencode_pool_key_by_workspace_and_mcp_hash() {
    use pamu_provider_api::{
        HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
        ResolvedExternalMcpServer, ResolvedProviderLaunch,
    };
    use std::path::PathBuf;

    let settings = ResolvedProviderLaunch::new("opencode");
    let exe = PathBuf::from("/usr/local/bin/opencode");
    let ws_a = PathBuf::from("/tmp/ws-a");
    let ws_b = PathBuf::from("/tmp/ws-b");
    let ws_a_key = crate::local_server::build_server_key(&settings, exe.clone(), &ws_a, "");
    let ws_b_key = crate::local_server::build_server_key(&settings, exe.clone(), &ws_b, "");
    let mcp_a_key = crate::local_server::build_server_key(&settings, exe.clone(), &ws_a, "hash-a");
    let mcp_b_key = crate::local_server::build_server_key(&settings, exe, &ws_a, "hash-b");
    assert_ne!(
        ws_a_key, ws_b_key,
        "distinct workspaces must never share one local OpenCode process"
    );
    assert_ne!(
        mcp_a_key, mcp_b_key,
        "workspaces with distinct authorized MCP sets must never share one OpenCode server"
    );
    assert_ne!(ws_a_key, mcp_a_key);

    let local_srv = ResolvedExternalMcpServer {
        id: "u1".into(),
        name: "github".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::Stdio {
            command: "npx".into(),
            args: vec!["-y".into(), "mcp-github".into()],
            env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                "GITHUB_TOKEN",
                "ghp_tok",
            )],
        },
        secret_values: vec!["ghp_tok".into()],
    };
    let local_payload = crate::session::mcp::build_opencode_mcp_payload(&local_srv);
    assert_eq!(local_payload["name"], "github");
    assert_eq!(local_payload["config"]["type"], "local");
    assert_eq!(
        local_payload["config"]["command"],
        serde_json::json!(["npx", "-y", "mcp-github"])
    );
    assert_eq!(
        local_payload["config"]["environment"]["GITHUB_TOKEN"],
        "ghp_tok"
    );

    let remote_srv = ResolvedExternalMcpServer {
        id: "u2".into(),
        name: "linear".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: "https://mcp.linear.app/mcp".into(),
                headers: vec![("X-Org".into(), "acme".into())],
                bearer_token: Some("lin_tok".into()),
            },
        ),
        secret_values: vec!["lin_tok".into()],
    };
    let remote_payload = crate::session::mcp::build_opencode_mcp_payload(&remote_srv);
    assert_eq!(remote_payload["name"], "linear");
    assert_eq!(remote_payload["config"]["type"], "remote");
    assert_eq!(
        remote_payload["config"]["url"],
        "https://mcp.linear.app/mcp"
    );
    assert_eq!(remote_payload["config"]["headers"]["X-Org"], "acme");
    assert_eq!(
        remote_payload["config"]["headers"]["Authorization"],
        "Bearer lin_tok"
    );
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

#[test]
fn opencode_auth_probe_detects_remote_providers_and_local_env_or_auth_json() {
    use pamu_adapter_support::auth::inspect_local_api_or_auth_json;
    use pamu_provider_api::{ProviderAuthStatus, ResolvedProviderLaunch};

    assert_eq!(
        crate::http::parse_remote_provider_auth(&json!({ "connected": ["anthropic", "openai"] })),
        ProviderAuthStatus::Authenticated {
            label: Some("anthropic, openai".into()),
            account: None,
        }
    );
    assert_eq!(
        crate::http::parse_remote_provider_auth(&json!({ "connected": [] })),
        ProviderAuthStatus::Unauthenticated { detail: None }
    );
    assert_eq!(
        crate::http::parse_remote_provider_auth(&json!({
            "data": [
                { "id": "openai", "name": "OpenAI", "connected": false },
                { "id": "deepseek", "name": "DeepSeek", "connected": true }
            ]
        })),
        ProviderAuthStatus::Authenticated {
            label: Some("DeepSeek".into()),
            account: None,
        }
    );

    let dir = tempfile::tempdir().unwrap();
    let auth_path = dir.path().join("opencode").join("auth.json");
    std::fs::create_dir_all(auth_path.parent().unwrap()).unwrap();
    std::fs::write(
        &auth_path,
        r#"{"openrouter":{"type":"api","key":"sk-or-test"}}"#,
    )
    .unwrap();

    assert_eq!(
        inspect_local_api_or_auth_json(&[], std::slice::from_ref(&auth_path), false),
        ProviderAuthStatus::Authenticated {
            label: Some("openrouter".into()),
            account: None,
        }
    );

    let mut settings = ResolvedProviderLaunch::new("opencode");
    settings.runtime.environment = vec![("DEEPSEEK_API_KEY".into(), "sk-ds".into())];
    assert_eq!(
        crate::local_server::inspect_local_auth(&settings),
        ProviderAuthStatus::Authenticated {
            label: Some("API Key (DEEPSEEK_API_KEY)".into()),
            account: None,
        }
    );

    assert_eq!(
        inspect_local_api_or_auth_json(&[], &[dir.path().join("missing.json")], false),
        ProviderAuthStatus::Unauthenticated { detail: None }
    );
}

/// Creates a dangling symlink (Unix) or directory junction (Windows) escaping `workspace`.
fn create_dangling_escape_link(
    workspace: &std::path::Path,
    outside_missing: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let link_path = workspace.join("escape");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside_missing, &link_path)
            .ok()
            .map(|()| link_path)
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_file(outside_missing, &link_path).is_ok() {
            return Some(link_path);
        }
        let outside_dir = outside_missing.parent()?.join("dangling-target-dir");
        std::fs::create_dir_all(&outside_dir).ok()?;
        pamu_platform::process::create_windows_junction(&link_path, &outside_dir).ok()?;
        std::fs::remove_dir(&outside_dir).ok()?;
        Some(link_path)
    }
}

/// Verifies `policy::evaluate_permission_asked` in `AutoEdit` blocks escaping or dangling
/// symlinks/junctions while allowing valid non-existent workspace paths, and parses nested cache usage.
#[test]
fn enforces_opencode_policy_symlinks_context_usage_and_child_block_key() {
    use pamu_adapter_support::policy::PermissionDecision;
    use pamu_provider_api::PermissionMode;

    use crate::{
        interaction::evaluate_permission_asked, session::dispatch::parse_opencode_context_usage,
    };

    let outer = tempfile::tempdir().unwrap();
    let workspace = outer.path().join("workspace");
    let outside = outer.path().join("outside");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    assert_eq!(
        evaluate_permission_asked(
            PermissionMode::AutoEdit,
            &workspace,
            false,
            "edit",
            &["src/new.rs".into()],
        ),
        PermissionDecision::AutoAllow
    );

    let outside_missing = outside.join("secret.txt");
    let escape_link = create_dangling_escape_link(&workspace, &outside_missing)
        .expect("expected dangling symlink or junction");
    assert_eq!(
        evaluate_permission_asked(
            PermissionMode::AutoEdit,
            &workspace,
            false,
            "edit",
            &[
                escape_link.to_string_lossy().into_owned(),
                "escape/nested.txt".into()
            ],
        ),
        PermissionDecision::PromptUser
    );

    let usage = parse_opencode_context_usage(&json!({
        "tokens": {
            "input": 400,
            "cache": { "read": 1_200, "write": 150 },
            "output": 200,
            "reasoning": 50
        },
        "contextWindow": 128_000
    }))
    .expect("nested cache/reasoning context usage should parse");
    assert_eq!(usage.used_tokens, 2_000);
    assert_eq!(usage.max_tokens, Some(128_000));

    let mut tracker = OpenCodeSubagentTracker::default();
    let turn_id = Uuid::new_v4();
    let child_id = tracker
        .resolve_child_session(
            "parent-1",
            "session.created",
            &json!({ "id": "child-1", "parentID": "parent-1" }),
        )
        .unwrap();
    let delta_events = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.delta",
        &json!({
            "sessionID": "child-1",
            "assistantMessageID": "msg-asst-9",
            "ordinal": 2,
            "delta": "hi"
        }),
    );
    assert!(matches!(
        delta_events.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.item_id == "msg-asst-9:2"
    ));
}

/// Verifies `local_server::prune_expired_servers`, `SseReconnectPolicy` backoff/circuit breaker,
/// and `sse::decode_sse_data` malformed-payload diagnostics.
#[test]
fn hardens_local_server_pool_pruning_sse_backoff_and_malformed_frame_diagnostics() {
    use std::{collections::HashMap, sync::Weak, time::Duration};

    use pamu_provider_api::ResolvedProviderLaunch;

    use crate::{
        local_server::{LocalServer, build_server_key, prune_expired_servers},
        session::reconnect::SseReconnectPolicy,
        sse::decode_sse_data,
    };

    // 1. Expired Weak entries in LocalServers are removed when pruning.
    let settings = ResolvedProviderLaunch::new("opencode");
    let key_expired = build_server_key(
        &settings,
        std::path::PathBuf::from("/usr/local/bin/opencode"),
        std::path::Path::new("/tmp/ws-expired"),
        "",
    );
    let mut pool: HashMap<_, Weak<LocalServer>> = HashMap::new();
    pool.insert(key_expired, Weak::new());
    assert_eq!(pool.len(), 1);
    prune_expired_servers(&mut pool);
    assert!(pool.is_empty());

    // 2. SseReconnectPolicy: exponential backoff -> circuit breaker -> healthy reset.
    let mut policy = SseReconnectPolicy::default();
    assert_eq!(
        policy.on_idle_eof(Duration::from_millis(100)).unwrap(),
        Duration::from_millis(250)
    );
    assert_eq!(
        policy.on_idle_eof(Duration::from_millis(100)).unwrap(),
        Duration::from_millis(500)
    );
    assert_eq!(
        policy.on_idle_eof(Duration::from_millis(100)).unwrap(),
        Duration::from_millis(1_000)
    );
    assert_eq!(
        policy.on_idle_eof(Duration::from_millis(100)).unwrap(),
        Duration::from_millis(2_000)
    );
    let err = policy.on_idle_eof(Duration::from_millis(100)).unwrap_err();
    assert!(
        err.contains("circuit breaker"),
        "expected circuit breaker msg: {err}"
    );

    // Healthy long connection resets consecutive short EOF streak back to initial delay.
    assert_eq!(
        policy.on_idle_eof(Duration::from_secs(6)).unwrap(),
        Duration::from_millis(250)
    );

    // 3. decode_sse_data parses valid JSON and produces secret-redacted diagnostics on malformed JSON.
    let valid = decode_sse_data(r#"{"type":"session.execution.succeeded"}"#, &[]).unwrap();
    assert_eq!(valid["type"], "session.execution.succeeded");

    let malformed = decode_sse_data(
        "  {broken Authorization: Bearer tok-sse-secret-888 sk-ant-api03-abcdefghijklmnop123456 custom-secret-val}  ",
        &["custom-secret-val".to_string()],
    )
    .unwrap_err();
    assert!(!malformed.message.is_empty());
    assert!(!malformed.redacted_preview.contains("tok-sse-secret-888"));
    assert!(!malformed.redacted_preview.contains("sk-ant-api03"));
    assert!(!malformed.redacted_preview.contains("custom-secret-val"));
    assert!(malformed.redacted_preview.contains("[REDACTED]"));

    // 4. RemoteMcpRegistryState enforces exact cap (64 origins), LRU overflow eviction (65th),
    // recency promotion on update, and 128/origin cap.
    let mut registry = crate::session::mcp::RemoteMcpRegistryState::default();
    for idx in 0..crate::session::mcp::MAX_REMOTE_MCP_REGISTRY_ENDPOINTS {
        let origin = format!("https://remote-{idx}.example.com");
        registry.update(
            &origin,
            std::collections::BTreeSet::from(["srv".to_string()]),
        );
    }
    assert_eq!(
        registry.entries.len(),
        crate::session::mcp::MAX_REMOTE_MCP_REGISTRY_ENDPOINTS
    );
    assert!(
        registry
            .tracked_for("https://remote-0.example.com")
            .contains("srv")
    );

    let overflow_names: std::collections::BTreeSet<String> = (0
        ..crate::session::mcp::MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT + 10)
        .map(|i| format!("mcp-{i:03}"))
        .collect();
    registry.update("https://remote-overflow.example.com", overflow_names);
    assert_eq!(
        registry.entries.len(),
        crate::session::mcp::MAX_REMOTE_MCP_REGISTRY_ENDPOINTS
    );
    assert!(
        registry
            .tracked_for("https://remote-0.example.com")
            .is_empty()
    );
    assert_eq!(
        registry
            .tracked_for("https://remote-overflow.example.com")
            .len(),
        crate::session::mcp::MAX_REMOTE_MCP_SERVERS_PER_ENDPOINT
    );

    // Updating remote-1 promotes it so the next overflow evicts remote-2 instead.
    registry.update(
        "https://remote-1.example.com",
        std::collections::BTreeSet::from(["srv-refreshed".to_string()]),
    );
    registry.update(
        "https://remote-overflow-2.example.com",
        std::collections::BTreeSet::from(["srv".to_string()]),
    );
    assert!(
        registry
            .tracked_for("https://remote-1.example.com")
            .contains("srv-refreshed")
    );
    assert!(
        registry
            .tracked_for("https://remote-2.example.com")
            .is_empty()
    );
}

/// Verifies child shell tools surface non-zero exit status and keep remote paths safe.
#[test]
fn child_shell_tool_nonzero_exit_and_remote_path_safety() {
    let mut tracker = OpenCodeSubagentTracker::default();
    let turn_id = Uuid::new_v4();
    let child_id = tracker
        .resolve_child_session(
            "parent-1",
            "session.created",
            &json!({ "id": "child-1", "parentID": "parent-1" }),
        )
        .unwrap();
    let _ = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.called",
        &json!({
            "sessionID": "child-1",
            "id": "cmd-1",
            "name": "bash",
            "kind": "execute",
            "input": { "command": "exit 2" }
        }),
    );
    let done = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.success",
        &json!({ "sessionID": "child-1", "id": "cmd-1", "metadata": { "exit": 2 } }),
    );
    assert!(matches!(
        done.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.status == Some(ToolCallStatus::Failed)
    ));

    let root_ws = std::path::Path::new("/");
    let normal_ws = std::path::Path::new("/srv/repo");
    assert!(!pamu_adapter_support::policy::is_safe_remote_relative_path(
        root_ws,
        "/etc/passwd"
    ));
    assert!(!pamu_adapter_support::policy::is_safe_remote_relative_path(
        normal_ws,
        "/srv/repo/a\0b.rs"
    ));
    assert!(pamu_adapter_support::policy::is_safe_remote_relative_path(
        normal_ws,
        "/srv/repo/src/main.rs"
    ));
}

/// Verifies child tool tracking evicts only the oldest LRU entry past 256 while retaining recent active tools.
#[test]
fn child_tool_tracking_evicts_lru_without_wiping_recent_entries() {
    let mut tracker = OpenCodeSubagentTracker::default();
    let turn_id = Uuid::new_v4();
    let child_id = tracker
        .resolve_child_session(
            "parent-cap",
            "session.created",
            &json!({ "id": "child-cap", "parentID": "parent-cap" }),
        )
        .unwrap();

    for idx in 0..=256 {
        let _ = tracker.handle_child_event(
            turn_id,
            &child_id,
            "session.tool.called",
            &json!({
                "sessionID": "child-cap",
                "id": format!("cmd-{idx}"),
                "name": "bash",
                "kind": "execute",
                "input": { "command": "exit 2" }
            }),
        );
    }

    // Only cmd-0 was evicted past the 256-entry LRU cap; cmd-1 and cmd-256 remain tracked.
    let evicted_done = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.success",
        &json!({ "sessionID": "child-cap", "id": "cmd-0", "metadata": { "exit": 2 } }),
    );
    assert!(matches!(
        evicted_done.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.status == Some(ToolCallStatus::Completed)
    ));

    let retained_older_done = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.success",
        &json!({ "sessionID": "child-cap", "id": "cmd-1", "metadata": { "exit": 2 } }),
    );
    assert!(matches!(
        retained_older_done.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.status == Some(ToolCallStatus::Failed)
    ));

    let fresh_done = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.tool.success",
        &json!({ "sessionID": "child-cap", "id": "cmd-256", "metadata": { "exit": 2 } }),
    );
    assert!(matches!(
        fresh_done.first(),
        Some(ProviderEvent::SubagentItemDelta { delta, .. })
            if delta.status == Some(ToolCallStatus::Failed)
    ));
}

/// Verifies `is_loopback_url` rejects `127.` domain spoofing (`http://127.example.com`) and accepts
/// true IPv4/IPv6 loopback addresses and `localhost`, and verifies `extract_error_body_message` redacts secrets.
#[test]
fn loopback_url_check_and_error_body_secret_redaction() {
    use reqwest::Url;

    assert!(!pamu_platform::http::is_loopback_url(
        &Url::parse("http://127.example.com").unwrap()
    ));
    assert!(!pamu_platform::http::is_loopback_url(
        &Url::parse("https://127.0.0.1.evil.example").unwrap()
    ));
    assert!(pamu_platform::http::is_loopback_url(
        &Url::parse("http://127.0.0.1:8080").unwrap()
    ));
    assert!(pamu_platform::http::is_loopback_url(
        &Url::parse("http://127.0.1.2:8080").unwrap()
    ));
    assert!(pamu_platform::http::is_loopback_url(
        &Url::parse("http://[::1]:8080").unwrap()
    ));
    assert!(pamu_platform::http::is_loopback_url(
        &Url::parse("http://localhost:8080").unwrap()
    ));

    let secret = "opencode-secret-api-token-54321";
    let body = format!(r#"{{"error":{{"message":"rejected credential {secret}"}}}}"#);
    let msg = crate::http::extract_error_body_message(&body, &[secret.to_string()])
        .expect("error message extracted");
    assert!(
        !msg.contains(secret),
        "secret leaked into error body message: {msg}"
    );
    assert!(msg.contains("[REDACTED]"));
}

/// Verifies child subagents receiving only non-delta terminal `session.text.ended` /
/// `session.reasoning.ended` frames preserve their full text without duplicating prior deltas.
#[test]
fn child_subagent_preserves_non_delta_ended_text_and_deduplicates_deltas() {
    let mut tracker = OpenCodeSubagentTracker::default();
    let turn_id = Uuid::new_v4();
    let child_id = tracker
        .resolve_child_session(
            "parent-text",
            "session.created",
            &json!({ "session": { "id": "child-text", "parentID": "parent-text", "title": "Writer" } }),
        )
        .expect("child registered");

    // 1. Single-shot `session.text.ended` without prior deltas must preserve full text.
    let text_ended = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.ended",
        &json!({
            "sessionID": "child-text",
            "assistantMessageID": "msg-1",
            "ordinal": 0,
            "text": "Complete final child answer"
        }),
    );
    assert!(matches!(
        text_ended.as_slice(),
        [ProviderEvent::SubagentItemDelta { delta, .. }]
            if delta.text_delta.as_deref() == Some("Complete final child answer")
                && delta.completed
    ));

    // 2. Single-shot `session.reasoning.ended` without prior deltas must preserve full reasoning.
    let reasoning_ended = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.reasoning.ended",
        &json!({
            "sessionID": "child-text",
            "assistantMessageID": "msg-1",
            "ordinal": 1,
            "text": "Step by step reasoning"
        }),
    );
    assert!(matches!(
        reasoning_ended.as_slice(),
        [ProviderEvent::SubagentItemDelta { delta, .. }]
            if delta.text_delta.as_deref() == Some("Step by step reasoning")
                && delta.completed
    ));

    // 3. Streamed deltas followed by cumulative `session.text.ended` must NOT duplicate text.
    let d1 = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.delta",
        &json!({
            "sessionID": "child-text",
            "assistantMessageID": "msg-2",
            "ordinal": 0,
            "delta": "Hello "
        }),
    );
    assert!(matches!(
        d1.as_slice(),
        [ProviderEvent::SubagentItemDelta { delta, .. }]
            if delta.text_delta.as_deref() == Some("Hello ") && !delta.completed
    ));
    let d2 = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.delta",
        &json!({
            "sessionID": "child-text",
            "assistantMessageID": "msg-2",
            "ordinal": 0,
            "delta": "world"
        }),
    );
    assert!(matches!(
        d2.as_slice(),
        [ProviderEvent::SubagentItemDelta { delta, .. }]
            if delta.text_delta.as_deref() == Some("world") && !delta.completed
    ));
    let end_after_deltas = tracker.handle_child_event(
        turn_id,
        &child_id,
        "session.text.ended",
        &json!({
            "sessionID": "child-text",
            "assistantMessageID": "msg-2",
            "ordinal": 0,
            "text": "Hello world"
        }),
    );
    assert!(matches!(
        end_after_deltas.as_slice(),
        [ProviderEvent::SubagentItemDelta { delta, .. }]
            if delta.text_delta.is_none() && delta.completed
    ));
}

/// Verifies `build_opencode_mcp_payload` strips case-insensitive custom `authorization` headers
/// when a Bearer token is configured so no duplicate header keys are serialized.
#[test]
fn opencode_remote_mcp_deduplicates_lowercase_authorization_with_bearer() {
    use pamu_provider_api::{
        HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
    };

    let srv = ResolvedExternalMcpServer {
        id: "dup-auth".into(),
        name: "linear".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: "https://mcp.linear.app/mcp".into(),
                headers: vec![
                    ("authorization".into(), "Basic stale".into()),
                    ("X-Team".into(), "core".into()),
                ],
                bearer_token: Some("tok-oc-live".into()),
            },
        ),
        secret_values: vec!["tok-oc-live".into()],
    };
    let payload = crate::session::mcp::build_opencode_mcp_payload(&srv);
    let headers = payload["config"]["headers"]
        .as_object()
        .expect("headers object");
    let auth_keys: Vec<&String> = headers
        .keys()
        .filter(|k| k.eq_ignore_ascii_case("authorization"))
        .collect();
    assert_eq!(auth_keys, vec!["Authorization"]);
    assert_eq!(headers["Authorization"], "Bearer tok-oc-live");
    assert_eq!(headers["X-Team"], "core");
}

/// Verifies concurrent dual sessions sharing one remote OpenCode endpoint never disconnect MCP
/// servers actively leased by another session, and cleanly disconnect once all leases drop.
#[tokio::test]
async fn concurrent_remote_sessions_preserve_active_mcp_servers_until_lease_drops() {
    use std::sync::{Arc, Mutex};

    use pamu_provider_api::{
        HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, PermissionMode,
        ProviderLaunchSpec, ResolvedExternalMcpServer, ResolvedProviderLaunch, SessionContext,
        SessionMcpPolicy,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let disconnected: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let disconnected_srv = Arc::clone(&disconnected);

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let disconnected_conn = Arc::clone(&disconnected_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                if let Some(first_line) = req.lines().next()
                    && let Some(path) = first_line.split_whitespace().nth(1)
                    && let Some(rest) = path.strip_prefix("/api/mcp/")
                    && let Some(name) = rest.strip_suffix("/disconnect")
                {
                    disconnected_conn.lock().unwrap().push(name.to_string());
                }
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
            });
        }
    });

    let make_ctx = |names: &[&str]| {
        let servers = names
            .iter()
            .map(|name| ResolvedExternalMcpServer {
                id: format!("id-{name}"),
                name: (*name).to_string(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: format!("https://mcp.example.com/{name}"),
                        headers: vec![],
                        bearer_token: None,
                    },
                ),
                secret_values: vec![],
            })
            .collect();
        SessionContext {
            workspace: std::path::PathBuf::from("/workspace"),
            native_session_id: None,
            permission_mode: PermissionMode::default(),
            model_id: None,
            reasoning_effort: None,
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "opencode".into(),
                ..Default::default()
            }),
            workspace_trust: SessionMcpPolicy {
                external_mcp_servers: servers,
                ..Default::default()
            },
        }
    };

    let endpoint = crate::http::Endpoint::external(&format!("http://{addr}"), None, &[]).unwrap();
    let registry = Arc::new(crate::RemoteMcpRegistry::default());
    let (ev_tx, _ev_rx) = mpsc::channel(32);

    // Session A registers `mcp-a` and `mcp-shared`.
    let lease_a = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(&["mcp-a", "mcp-shared"]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");

    // Session B connects concurrently with `mcp-b` and `mcp-shared`: must NOT disconnect `mcp-a`!
    let lease_b = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(&["mcp-b", "mcp-shared"]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");
    assert!(
        disconnected.lock().unwrap().is_empty(),
        "Session B must never disconnect mcp-a while Session A is active"
    );

    // Once Session A drops, Session C syncing `mcp-b` disconnects unreferenced `mcp-a`,
    // while keeping `mcp-shared` alive for Session B.
    drop(lease_a);
    let _lease_c = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(&["mcp-b"]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap();
    assert_eq!(*disconnected.lock().unwrap(), vec!["mcp-a".to_string()]);

    // Once Session B drops as well, a session syncing `mcp-b` disconnects `mcp-shared`.
    drop(lease_b);
    let _lease_d = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(&["mcp-b"]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap();
    assert_eq!(
        *disconnected.lock().unwrap(),
        vec!["mcp-a".to_string(), "mcp-shared".to_string()]
    );

    server_task.abort();
}

#[test]
fn read_only_keeps_ask_rules_and_hard_rejects_mutating_actions() {
    use pamu_provider_api::PermissionMode;

    let rules = crate::interaction::session_permission_rules(PermissionMode::ReadOnly);
    let entries = rules.as_array().expect("permission rules array");
    assert!(
        !entries.iter().any(|rule| rule["effect"] == "deny"),
        "read_only must not emit deny rules that hide tools from the model schema: {rules}"
    );
    assert!(
        entries
            .iter()
            .any(|rule| rule["action"] == "*" && rule["effect"] == "ask"),
        "read_only must lead with wildcard ask rule to block mutating MCP/unlisted tools: {rules}"
    );
    for allowed_action in ["read", "lsp", "question", "form"] {
        assert!(
            entries
                .iter()
                .any(|rule| rule["action"] == allowed_action && rule["effect"] == "allow"),
            "read_only must allow {allowed_action} after the wildcard ask rule: {rules}"
        );
    }

    let workspace = std::path::Path::new("/workspace");
    for action in [
        "edit",
        "write",
        "patch",
        "shell",
        "bash",
        "external_directory",
        "mcp_dbx_create_table",
    ] {
        let decision = crate::interaction::evaluate_permission_asked(
            PermissionMode::ReadOnly,
            workspace,
            true,
            action,
            &["src/main.rs".into()],
        );
        assert!(
            matches!(
                decision,
                pamu_adapter_support::policy::PermissionDecision::HardReject(_)
            ),
            "expected HardReject for {action}, got {decision:?}"
        );
    }
    for action in ["read", "grep", "glob", "lsp", "question", "form"] {
        let decision = crate::interaction::evaluate_permission_asked(
            PermissionMode::ReadOnly,
            workspace,
            true,
            action,
            &["src/main.rs".into()],
        );
        assert_eq!(
            decision,
            pamu_adapter_support::policy::PermissionDecision::AutoAllow,
            "expected AutoAllow for {action}"
        );
    }
}

/// Verifies OpenCode 2.x prompt payloads prepend `handoff_context` cleanly and attach structured
/// `skills: [{ id }]` references without mutating the user's original prompt wording.
#[tokio::test]
async fn opencode_prompt_payload_prepends_handoff_and_attaches_skills() {
    use pamu_provider_api::{SkillReference, TurnInput};

    let payload = crate::session::dispatch::build_prompt_payload(&TurnInput {
        prompt: "$deploy staging".into(),
        handoff_context: Some(
            "<earlier_conversation>\nUser: baseline\n</earlier_conversation>".into(),
        ),
        skills: vec![
            SkillReference {
                name: "deploy".into(),
                path: None,
                resolved_path: Some("/repo/.opencode/skills/deploy/SKILL.md".into()),
                user_invocation_only: false,
            },
            SkillReference {
                name: "audit".into(),
                path: None,
                resolved_path: None,
                user_invocation_only: true,
            },
        ],
        ..TurnInput::default()
    })
    .await;

    assert_eq!(
        payload["text"],
        "<earlier_conversation>\nUser: baseline\n</earlier_conversation>\n\n$deploy staging"
    );
    assert_eq!(
        payload["skills"],
        json!([{ "id": "deploy" }, { "id": "audit" }])
    );
}

/// Verifies `merge_opencode_config_disabled_mcps` preserves existing fields while disabling
/// targeted workspace MCPs, and `LocalServers::shutdown` completes cleanly when idle.
#[test]
fn opencode_merges_disabled_mcps_into_existing_config_and_shuts_down() {
    let merged = crate::local_server::merge_opencode_config_disabled_mcps(
        Some(r#"{"theme":"dark","mcp":{"keep":{"enabled":true},"drop":{"command":["x"]}}}"#),
        &["drop".into(), "added".into()],
    )
    .expect("merged config JSON");
    let parsed: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(parsed["theme"], "dark");
    assert_eq!(parsed["mcp"]["keep"]["enabled"], true);
    assert_eq!(parsed["mcp"]["drop"]["command"], json!(["x"]));
    assert_eq!(parsed["mcp"]["drop"]["enabled"], false);
    assert_eq!(parsed["mcp"]["added"]["enabled"], false);

    let servers = crate::local_server::LocalServers::default();
    servers.shutdown();
}

/// Verifies `IdleServerPool` enforces `MAX_IDLE_LOCAL_SERVERS` at/over cap, drains expired entries,
/// and removes exact exited server instances without affecting sibling entries.
#[test]
fn idle_server_pool_enforces_cap_expiry_and_exited_removal() {
    use std::sync::Arc;
    use tokio::time::{Duration, Instant};

    use pamu_provider_api::ResolvedProviderLaunch;

    use crate::local_server::{IdleServerPool, MAX_IDLE_LOCAL_SERVERS, build_server_key};

    assert_eq!(MAX_IDLE_LOCAL_SERVERS, 4);
    let make_key = |label: &str| {
        build_server_key(
            &ResolvedProviderLaunch::new("opencode"),
            std::path::PathBuf::from("/usr/local/bin/opencode"),
            std::path::Path::new(&format!("/tmp/ws-{label}")),
            "",
        )
    };
    let mut pool: IdleServerPool<&'static str> = IdleServerPool::new(MAX_IDLE_LOCAL_SERVERS);
    let now = Instant::now();
    let k1 = make_key("1");
    let k2 = make_key("2");
    let k3 = make_key("3");
    let k4 = make_key("4");
    let k5 = make_key("5");
    let s1 = Arc::new("s1");
    let s2 = Arc::new("s2");
    let s3 = Arc::new("s3");
    let s4 = Arc::new("s4");
    let s5 = Arc::new("s5");

    // Fill to exact bound (4): zero evictions.
    assert!(
        pool.retain_with_cap(&k1, &s1, now, now + Duration::from_secs(10))
            .is_empty()
    );
    assert!(
        pool.retain_with_cap(&k2, &s2, now, now + Duration::from_secs(5))
            .is_empty()
    );
    assert!(
        pool.retain_with_cap(&k3, &s3, now, now + Duration::from_secs(20))
            .is_empty()
    );
    assert!(
        pool.retain_with_cap(&k4, &s4, now, now + Duration::from_secs(15))
            .is_empty()
    );

    // Over-bound (5th): earliest deadline (`k2`) is evicted.
    let evicted = pool.retain_with_cap(&k5, &s5, now, now + Duration::from_secs(30));
    assert_eq!(evicted.len(), 1);
    assert_eq!(evicted[0].0, k2);

    // Exited removal drops only matching Arc pointer identity.
    let wrong_arc = Arc::new("s3");
    assert!(pool.remove_matching(&k3, &wrong_arc).is_empty());
    let removed = pool.remove_matching(&k3, &s3);
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0].0, k3);

    // Draining at t=+12s removes `k1` (deadline 10s), leaving `k4` and `k5`.
    let expired = pool.drain_expired(now + Duration::from_secs(12));
    assert_eq!(expired.len(), 1);
    assert_eq!(expired[0].0, k1);
    let remaining = pool.drain_all();
    assert_eq!(remaining.len(), 2);
    assert!(pool.is_empty());
}

/// Verifies MCP registration and disconnect run concurrently with bounded concurrency,
/// reducing 8 x 100 ms per-request phases well below sequential runtime and capping peak in-flight requests.
#[tokio::test]
async fn mcp_sync_parallelizes_registration_and_disconnect_with_bounded_concurrency() {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use pamu_provider_api::{
        HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, PermissionMode,
        ProviderLaunchSpec, ResolvedExternalMcpServer, ResolvedProviderLaunch, SessionContext,
        SessionMcpPolicy,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
    };

    use crate::session::mcp::MAX_CONCURRENT_MCP_HTTP_REQUESTS;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let register_in_flight = Arc::new(AtomicUsize::new(0));
    let register_peak = Arc::new(AtomicUsize::new(0));
    let disconnect_in_flight = Arc::new(AtomicUsize::new(0));
    let disconnect_peak = Arc::new(AtomicUsize::new(0));

    let reg_cur_srv = Arc::clone(&register_in_flight);
    let reg_peak_srv = Arc::clone(&register_peak);
    let disc_cur_srv = Arc::clone(&disconnect_in_flight);
    let disc_peak_srv = Arc::clone(&disconnect_peak);

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let reg_cur = Arc::clone(&reg_cur_srv);
            let reg_peak = Arc::clone(&reg_peak_srv);
            let disc_cur = Arc::clone(&disc_cur_srv);
            let disc_peak = Arc::clone(&disc_peak_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("");
                let (cur, peak) = if path.ends_with("/disconnect") {
                    (&disc_cur, &disc_peak)
                } else {
                    (&reg_cur, &reg_peak)
                };
                let active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(active, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(100)).await;
                cur.fetch_sub(1, Ordering::SeqCst);
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
            });
        }
    });

    let make_ctx = |count: usize, prefix: &str| {
        let servers = (0..count)
            .map(|idx| {
                let name = format!("{prefix}-{idx:02}");
                ResolvedExternalMcpServer {
                    id: format!("id-{name}"),
                    name: name.clone(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        HydratedExternalMcpRemoteTransport {
                            url: format!("https://mcp.example.com/{name}"),
                            headers: vec![],
                            bearer_token: None,
                        },
                    ),
                    secret_values: vec![],
                }
            })
            .collect();
        SessionContext {
            workspace: std::path::PathBuf::from("/workspace"),
            native_session_id: None,
            permission_mode: PermissionMode::default(),
            model_id: None,
            reasoning_effort: None,
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "opencode".into(),
                ..Default::default()
            }),
            workspace_trust: SessionMcpPolicy {
                external_mcp_servers: servers,
                ..Default::default()
            },
        }
    };

    let endpoint = crate::http::Endpoint::external(&format!("http://{addr}"), None, &[]).unwrap();
    let registry = Arc::new(crate::RemoteMcpRegistry::default());
    let (ev_tx, _ev_rx) = mpsc::channel(32);

    // Phase 1: Register 8 servers with 100 ms artificial delay each.
    let reg_start = Instant::now();
    let lease_8 = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(8, "srv"),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");
    let reg_elapsed = reg_start.elapsed();
    let reg_peak_8 = register_peak.load(Ordering::SeqCst);

    // Phase 2: Drop lease and sync empty set so all 8 servers disconnect with 100 ms delay each.
    drop(lease_8);
    let disc_start = Instant::now();
    let lease_empty = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(0, "srv"),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");
    let disc_elapsed = disc_start.elapsed();
    let disc_peak_8 = disconnect_peak.load(Ordering::SeqCst);
    drop(lease_empty);

    assert!(
        reg_elapsed < Duration::from_millis(250),
        "expected concurrent registration of 8x100ms servers under 250ms, got {reg_elapsed:?}"
    );
    assert!(
        disc_elapsed < Duration::from_millis(250),
        "expected concurrent disconnect of 8x100ms servers under 250ms, got {disc_elapsed:?}"
    );
    assert!(
        reg_peak_8 > 1 && reg_peak_8 <= MAX_CONCURRENT_MCP_HTTP_REQUESTS,
        "expected registration peak concurrency in 2..={MAX_CONCURRENT_MCP_HTTP_REQUESTS}, got {reg_peak_8}"
    );
    assert!(
        disc_peak_8 > 1 && disc_peak_8 <= MAX_CONCURRENT_MCP_HTTP_REQUESTS,
        "expected disconnect peak concurrency in 2..={MAX_CONCURRENT_MCP_HTTP_REQUESTS}, got {disc_peak_8}"
    );

    // Phase 3: Exceed the concurrency cap (12 servers) to verify peak never exceeds MAX_CONCURRENT_MCP_HTTP_REQUESTS.
    register_peak.store(0, Ordering::SeqCst);
    disconnect_peak.store(0, Ordering::SeqCst);
    let lease_12 = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(MAX_CONCURRENT_MCP_HTTP_REQUESTS + 4, "cap"),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");
    let reg_peak_12 = register_peak.load(Ordering::SeqCst);
    drop(lease_12);
    let _lease_done = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(0, "cap"),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap();
    let disc_peak_12 = disconnect_peak.load(Ordering::SeqCst);

    assert!(
        reg_peak_12 > 1 && reg_peak_12 <= MAX_CONCURRENT_MCP_HTTP_REQUESTS,
        "expected 12-server registration peak concurrency in 2..={MAX_CONCURRENT_MCP_HTTP_REQUESTS}, got {reg_peak_12}"
    );
    assert!(
        disc_peak_12 > 1 && disc_peak_12 <= MAX_CONCURRENT_MCP_HTTP_REQUESTS,
        "expected 12-server disconnect peak concurrency in 2..={MAX_CONCURRENT_MCP_HTTP_REQUESTS}, got {disc_peak_12}"
    );

    server_task.abort();
}

/// Verifies concurrent MCP registration and disconnect preserve deterministic notice ordering,
/// redact secrets from failure details, and stop immediately when the events channel closes.
#[tokio::test]
async fn mcp_sync_preserves_failure_order_redacts_secrets_and_stops_on_closed_events_channel() {
    use std::{sync::Arc, time::Duration};

    use pamu_provider_api::{
        HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, PermissionMode,
        ProviderEvent, ProviderLaunchSpec, ProviderNotice, ResolvedExternalMcpServer,
        ResolvedProviderLaunch, SessionContext, SessionMcpPolicy,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    // Intentionally return slower responses for earlier servers so out-of-order completion
    // would scramble notices if results were not yielded in original configuration order.
    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("");

                let response = if path.starts_with("/api/mcp/") && path.ends_with("/disconnect") {
                    if path.contains("srv-a") {
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 23\r\nConnection: close\r\n\r\ndisconnect secret-tok-a"
                    } else if path.contains("srv-b") {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 23\r\nConnection: close\r\n\r\ndisconnect secret-tok-b"
                    } else {
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                    }
                } else if req.contains("\"name\":\"fail-first\"") {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 21\r\nConnection: close\r\n\r\nfailed secret-token-1"
                } else if req.contains("\"name\":\"fail-second\"") {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 21\r\nConnection: close\r\n\r\nfailed secret-token-2"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                };

                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });

    let make_server = |name: &str, secret: &str| ResolvedExternalMcpServer {
        id: format!("id-{name}"),
        name: name.to_string(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: format!("https://mcp.example.com/{name}"),
                headers: vec![],
                bearer_token: Some(secret.to_string()),
            },
        ),
        secret_values: vec![secret.to_string()],
    };
    let make_ctx = |servers: Vec<ResolvedExternalMcpServer>| SessionContext {
        workspace: std::path::PathBuf::from("/workspace"),
        native_session_id: None,
        permission_mode: PermissionMode::default(),
        model_id: None,
        reasoning_effort: None,
        launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "opencode".into(),
            ..Default::default()
        }),
        workspace_trust: SessionMcpPolicy {
            external_mcp_servers: servers,
            ..Default::default()
        },
    };

    let endpoint = crate::http::Endpoint::external(&format!("http://{addr}"), None, &[]).unwrap();
    let registry = Arc::new(crate::RemoteMcpRegistry::default());
    let (ev_tx, mut ev_rx) = mpsc::channel(32);

    // 1. Failing registrations complete out of order (fail-second finishes before fail-first),
    //    yet notices are emitted in original configuration order with secrets redacted.
    let lease_1 = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(vec![
            make_server("fail-first", "secret-token-1"),
            make_server("srv-b", "secret-tok-b"),
            make_server("fail-second", "secret-token-2"),
            make_server("srv-a", "secret-tok-a"),
        ]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap()
    .expect("external endpoint returns lease");

    let ev1 = ev_rx.recv().await.unwrap();
    let ev2 = ev_rx.recv().await.unwrap();
    let ev3 = ev_rx.recv().await.unwrap();
    match ev1 {
        ProviderEvent::Notice {
            notice:
                ProviderNotice::ExternalMcpRegistrationFailed {
                    server_name,
                    detail,
                },
            ..
        } => {
            assert_eq!(server_name, "fail-first");
            assert!(
                !detail.contains("secret-token-1"),
                "secret leaked: {detail}"
            );
        }
        other => panic!("expected first registration failure notice, got {other:?}"),
    }
    match ev2 {
        ProviderEvent::Notice {
            notice:
                ProviderNotice::ExternalMcpRegistrationFailed {
                    server_name,
                    detail,
                },
            ..
        } => {
            assert_eq!(server_name, "fail-second");
            assert!(
                !detail.contains("secret-token-2"),
                "secret leaked: {detail}"
            );
        }
        other => panic!("expected second registration failure notice, got {other:?}"),
    }
    assert!(matches!(
        ev3,
        ProviderEvent::Notice {
            notice: ProviderNotice::RemoteMcpIsolationNotice { ref unsynced_servers, .. },
            ..
        } if unsynced_servers.is_empty()
    ));

    // 2. Disconnecting srv-a (80ms fail) and srv-b (10ms fail) preserves sorted removed_names order.
    drop(lease_1);
    let _lease_2 = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(vec![]),
        &ev_tx,
        &registry,
    )
    .await
    .unwrap();
    let ev4 = ev_rx.recv().await.unwrap();
    match ev4 {
        ProviderEvent::Notice {
            notice:
                ProviderNotice::RemoteMcpIsolationNotice {
                    unsynced_servers, ..
                },
            ..
        } => {
            assert_eq!(
                unsynced_servers,
                vec!["srv-a".to_string(), "srv-b".to_string()]
            );
        }
        other => panic!("expected RemoteMcpIsolationNotice, got {other:?}"),
    }

    // 3. If events channel closes while emitting a registration failure notice, sync returns Err.
    let (closed_tx, closed_rx) = mpsc::channel(1);
    drop(closed_rx);
    let err = crate::session::mcp::sync_external_mcp_servers(
        &endpoint,
        &make_ctx(vec![
            make_server("fail-first", "secret-token-1"),
            make_server("fail-second", "secret-token-2"),
        ]),
        &closed_tx,
        &registry,
    )
    .await
    .err()
    .expect("expected channel-closed error");
    assert!(!err.is_empty());

    server_task.abort();
}

/// Verifies `decode_permission` only promotes `resources` to `command` when there is a single
/// non-empty single-line entry.
#[test]
fn decode_permission_promotes_only_single_line_single_resource_command() {
    let (single, _) = crate::interaction::decode_permission(
        "sess-1",
        &json!({
            "id": "perm-1",
            "action": "bash",
            "resources": ["  cargo test --lib  "]
        }),
    )
    .expect("single resource permission should decode");
    assert!(matches!(
        single,
        pamu_provider_api::Interaction::Approval { command: Some(ref cmd), .. }
            if cmd == "cargo test --lib"
    ));

    let (multi, _) = crate::interaction::decode_permission(
        "sess-1",
        &json!({
            "id": "perm-2",
            "action": "bash",
            "resources": ["echo first", "rm -rf /"]
        }),
    )
    .expect("multi resource permission should decode");
    assert!(matches!(
        multi,
        pamu_provider_api::Interaction::Approval { command: None, .. }
    ));

    let (multiline, _) = crate::interaction::decode_permission(
        "sess-1",
        &json!({
            "id": "perm-3",
            "action": "shell",
            "resources": ["echo ok\nrm -rf /"]
        }),
    )
    .expect("multiline resource permission should decode");
    assert!(matches!(
        multiline,
        pamu_provider_api::Interaction::Approval { command: None, .. }
    ));
}

#[test]
fn round12_decode_permission_recognizes_pwsh_run_shell_command_and_command_line_key() {
    let (pwsh_perm, _) = crate::interaction::decode_permission(
        "sess-1",
        &json!({
            "id": "perm-pwsh",
            "action": "pwsh",
            "resources": ["Get-ChildItem"]
        }),
    )
    .expect("pwsh permission should decode");
    assert!(matches!(
        pwsh_perm,
        pamu_provider_api::Interaction::Approval { command: Some(ref cmd), .. }
            if cmd == "Get-ChildItem"
    ));

    let (shell_perm, _) = crate::interaction::decode_permission(
        "sess-1",
        &json!({
            "id": "perm-rsc",
            "action": "run_shell_command",
            "CommandLine": "cargo test --lib"
        }),
    )
    .expect("run_shell_command permission should decode");
    assert!(matches!(
        shell_perm,
        pamu_provider_api::Interaction::Approval { command: Some(ref cmd), .. }
            if cmd == "cargo test --lib"
    ));
}

#[test]
fn text_gen_block_key_prefers_opencode_v2_message_and_ordinal_before_fallbacks() {
    assert_eq!(
        crate::text_gen::text_gen_block_key(&json!({
            "assistantMessageID": "msg-1",
            "ordinal": 0
        })),
        "msg-1:0"
    );
    assert_eq!(
        crate::text_gen::text_gen_block_key(&json!({
            "assistantMessageID": "msg-1",
            "ordinal": 1
        })),
        "msg-1:1"
    );
    assert_eq!(
        crate::text_gen::text_gen_block_key(&json!({
            "assistantMessageID": "msg-2",
            "ordinal": 0
        })),
        "msg-2:0"
    );
    assert_eq!(
        crate::text_gen::text_gen_block_key(&json!({ "partID": "part-a" })),
        "part-a"
    );
    assert_eq!(
        crate::text_gen::text_gen_block_key(&json!({ "id": "blk-9" })),
        "blk-9"
    );
    assert_eq!(crate::text_gen::text_gen_block_key(&json!({})), "default");
}

/// Verifies OpenCode local API Key mode probes all configured multi-provider endpoints without
/// short-circuiting and prefixes composite model IDs (`openrouter/anthropic/claude-3.7-sonnet`).
#[tokio::test]
async fn opencode_api_key_catalog_prefixes_composite_ids_and_merges_multiple_endpoints() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_models_server(body: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0_u8; 2048];
                let _ = stream.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    let openrouter_url =
        spawn_models_server(r#"{"data":[{"id":"anthropic/claude-3.7-sonnet"}]}"#).await;
    let deepseek_url = spawn_models_server(r#"{"data":[{"id":"deepseek-reasoner"}]}"#).await;

    let dir = tempfile::tempdir().unwrap();
    let mut launch = pamu_provider_api::ResolvedProviderLaunch::new("opencode");
    launch.spec.executable_path = Some(dir.path().join("missing-opencode-bin"));
    launch.runtime.environment = vec![
        ("OPENROUTER_API_KEY".into(), "sk-or-test".into()),
        ("OPENROUTER_BASE_URL".into(), openrouter_url),
        ("DEEPSEEK_API_KEY".into(), "sk-ds-test".into()),
        ("DEEPSEEK_BASE_URL".into(), deepseek_url),
    ];

    let servers = std::sync::Arc::new(crate::local_server::LocalServers::default());
    let catalog = crate::catalog::run_list_catalog(&servers, dir.path().to_path_buf(), launch)
        .await
        .expect("multi-provider OpenCode API Key catalog must succeed");
    let ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert!(
        ids.contains(&"openrouter/anthropic/claude-3.7-sonnet"),
        "OpenCode must prefix composite OpenRouter model IDs, got: {ids:?}"
    );
    assert!(
        ids.contains(&"deepseek/deepseek-reasoner"),
        "OpenCode must also probe secondary DeepSeek endpoint, got: {ids:?}"
    );
}
