//! Contract tests for `PiAdapter::list_native_sessions` (local JSONL bounded metadata pre-read)
//! and `PiAdapter::read_native_session_history` (tree JSONL active main-branch extraction).

use std::fs;

use pamu_adapter_pi::PiAdapter;
use pamu_provider_api::{
    NativeSessionListRequest, ProviderAdapter, ProviderLaunchSpec, ResolvedProviderLaunch,
    ResolvedRuntimeContext,
};

#[tokio::test]
async fn pi_scans_local_jsonl_sessions_and_extracts_active_tree_main_branch() {
    let temp = tempfile::tempdir().unwrap();
    let sessions_dir = temp.path().join("pi-sessions");
    let workspace = temp.path().join("repo");
    fs::create_dir_all(&sessions_dir).unwrap();
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(sessions_dir.join("subagents")).unwrap();

    // Tree JSONL with two branches off `u1`: abandoned branch (`a-old`) vs active leaf (`a-main`).
    let session_file = sessions_dir.join("main-session.jsonl");
    let lines = [
        serde_json::json!({
            "type": "session",
            "id": "pi-sess-1",
            "cwd": workspace,
            "title": "Pi Tree Branch Session",
            "timestamp": "2026-04-02T09:00:00Z",
            "leafId": "a-main"
        })
        .to_string(),
        serde_json::json!({
            "type": "message",
            "id": "u1",
            "parentId": null,
            "timestamp": "2026-04-02T09:00:01Z",
            "message": { "role": "user", "content": "Refactor parser" }
        })
        .to_string(),
        // Abandoned sibling branch must NOT appear in imported history.
        serde_json::json!({
            "type": "message",
            "id": "a-old",
            "parentId": "u1",
            "timestamp": "2026-04-02T09:00:02Z",
            "message": { "role": "assistant", "content": "ABANDONED_BRANCH_REPLY" }
        })
        .to_string(),
        // Active main branch ending at leaf `a-main`.
        serde_json::json!({
            "type": "message",
            "id": "a-main",
            "parentId": "u1",
            "timestamp": "2026-04-02T09:00:05Z",
            "message": {
                "role": "assistant",
                "content": [
                    { "type": "toolCall", "name": "read", "arguments": { "path": "src/parser.rs" } },
                    { "type": "text", "text": "Main branch parser updated." }
                ]
            }
        })
        .to_string(),
    ];
    fs::write(&session_file, lines.join("\n")).unwrap();

    // Files inside `subagents/` must be ignored.
    fs::write(
        sessions_dir.join("subagents").join("ignored.jsonl"),
        serde_json::json!({
            "type": "session",
            "cwd": workspace,
            "title": "Ignored Subagent"
        })
        .to_string(),
    )
    .unwrap();

    let settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "pi".into(),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            environment: vec![(
                "PI_SESSION_DIR".into(),
                sessions_dir.to_string_lossy().into_owned(),
            )],
            ..ResolvedRuntimeContext::default()
        },
    };

    let adapter = PiAdapter;
    let page = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(workspace.clone()),
                limit: 50,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page.sessions.len(), 1);
    assert_eq!(
        page.sessions[0].title.as_deref(),
        Some("Pi Tree Branch Session")
    );
    let canonical_session = page.sessions[0].native_session_id.clone();
    assert!(std::path::Path::new(&canonical_session).is_file());

    let history = adapter
        .read_native_session_history(canonical_session, Some(workspace), settings)
        .await
        .unwrap();
    assert_eq!(history.turns.len(), 1);
    assert_eq!(history.turns[0].prompt, "Refactor parser");
    assert_eq!(history.turns[0].response, "Main branch parser updated.");
    assert_eq!(history.turns[0].tool_summaries.len(), 1);
    assert_eq!(history.turns[0].tool_summaries[0].tool_name, "read");
    assert!(!format!("{history:?}").contains("ABANDONED_BRANCH_REPLY"));
}
