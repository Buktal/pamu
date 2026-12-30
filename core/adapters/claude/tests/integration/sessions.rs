//! Contract tests for `ClaudeAdapter` native session discovery, bounded 16-line / 64 KiB
//! metadata pre-reading, `subagents`/`worktrees`/`isSidechain` exclusion, live `~/.claude/sessions`
//! external PID lock detection (excluding dead PIDs and Pamu-owned processes), and read-only
//! history extraction.

use std::{fs, path::PathBuf, process::Stdio};

use pamu_adapter_claude::ClaudeAdapter;
use pamu_platform::process::{self, ManagedChild};
use pamu_provider_api::{
    ClaudeInstanceConfig, ExternalSessionLockStatus, NativeSessionListRequest, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};

/// Builds Claude settings backed by an isolated temporary `CLAUDE_CONFIG_DIR` (`home_path`).
fn claude_home_settings(home_path: &std::path::Path) -> ResolvedProviderLaunch {
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "claude".into(),
        provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
            home_path: Some(home_path.to_string_lossy().into_owned()),
            ..ClaudeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    })
}

#[tokio::test]
async fn claude_discovers_local_sessions_excluding_sidechains_subagents_and_worktrees() {
    let temp = tempfile::tempdir().unwrap();
    let config_dir = temp.path().join("claude-home");
    let workspace_a = temp.path().join("repo-a");
    let workspace_b = temp.path().join("repo-b");
    fs::create_dir_all(&workspace_a).unwrap();
    fs::create_dir_all(&workspace_b).unwrap();

    let project_a = config_dir.join("projects").join("repo-a");
    let subagents_dir = project_a.join("subagents");
    let worktrees_dir = config_dir.join("projects").join("worktrees");
    fs::create_dir_all(&subagents_dir).unwrap();
    fs::create_dir_all(&worktrees_dir).unwrap();

    // Valid main session in workspace_a with tool_use + tool_result + subagent chatter.
    let valid_lines = [
        serde_json::json!({
            "type": "user",
            "uuid": "u-1",
            "sessionId": "claude-sess-main",
            "cwd": workspace_a,
            "customTitle": "Audit session storage",
            "timestamp": "2026-04-01T10:00:00Z",
            "message": { "role": "user", "content": "Inspect SQLite schema" }
        })
        .to_string(),
        serde_json::json!({
            "type": "assistant",
            "uuid": "a-1",
            "sessionId": "claude-sess-main",
            "cwd": workspace_a,
            "timestamp": "2026-04-01T10:01:00Z",
            "message": {
                "role": "assistant",
                "model": "claude-sonnet-4-6",
                "content": [
                    { "type": "text", "text": "Checking schema tables." },
                    { "type": "tool_use", "id": "tu-1", "name": "Read", "input": { "file_path": "schema.rs" } }
                ]
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "user",
            "uuid": "tr-1",
            "sessionId": "claude-sess-main",
            "message": {
                "role": "user",
                "content": [{ "type": "tool_result", "tool_use_id": "tu-1", "content": "RAW_TOOL_DUMP" }]
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "assistant",
            "uuid": "sub-1",
            "sessionId": "claude-sess-main",
            "parent_tool_use_id": "tu-1",
            "message": { "role": "assistant", "content": "HIDDEN_SUBAGENT_NOTE" }
        })
        .to_string(),
    ];
    fs::write(
        project_a.join("claude-sess-main.jsonl"),
        valid_lines.join("\n"),
    )
    .unwrap();

    // Sidechain session must be excluded.
    fs::write(
        project_a.join("claude-sidechain.jsonl"),
        serde_json::json!({
            "type": "user",
            "isSidechain": true,
            "sessionId": "claude-sidechain",
            "cwd": workspace_a,
            "message": { "role": "user", "content": "Sidechain task" }
        })
        .to_string(),
    )
    .unwrap();

    // Subagents and worktrees directories must be excluded.
    fs::write(
        subagents_dir.join("child.jsonl"),
        serde_json::json!({
            "type": "user",
            "sessionId": "claude-sub-dir",
            "cwd": workspace_a,
            "message": { "role": "user", "content": "Subagent dir session" }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        worktrees_dir.join("wt.jsonl"),
        serde_json::json!({
            "type": "user",
            "sessionId": "claude-wt-dir",
            "cwd": workspace_a,
            "message": { "role": "user", "content": "Worktree dir session" }
        })
        .to_string(),
    )
    .unwrap();

    // Session in workspace_b should be filtered out when filtering by workspace_a.
    fs::write(
        project_a.join("claude-other-ws.jsonl"),
        serde_json::json!({
            "type": "user",
            "sessionId": "claude-other-ws",
            "cwd": workspace_b,
            "message": { "role": "user", "content": "Other repo" }
        })
        .to_string(),
    )
    .unwrap();

    // Use a non-existent bridge path so this test exercises the fast bounded local pre-read + JSONL fallback.
    let adapter = ClaudeAdapter::new(PathBuf::from("nonexistent-bridge.mjs"));
    let settings = claude_home_settings(&config_dir);

    let filtered = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(workspace_a.clone()),
                limit: 100,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(filtered.sessions.len(), 1);
    assert_eq!(filtered.sessions[0].native_session_id, "claude-sess-main");
    assert_eq!(
        filtered.sessions[0].title.as_deref(),
        Some("Audit session storage")
    );
    assert_eq!(
        filtered.sessions[0].model_id.as_deref(),
        Some("claude-sonnet-4-6")
    );

    let history = adapter
        .read_native_session_history("claude-sess-main".into(), Some(workspace_a), settings)
        .await
        .unwrap();
    assert_eq!(history.turns.len(), 1);
    assert_eq!(history.turns[0].prompt, "Inspect SQLite schema");
    assert_eq!(history.turns[0].response, "Checking schema tables.");
    assert_eq!(history.turns[0].tool_summaries.len(), 1);
    assert_eq!(history.turns[0].tool_summaries[0].tool_name, "Read");
    let debug_text = format!("{history:?}");
    assert!(!debug_text.contains("RAW_TOOL_DUMP"));
    assert!(!debug_text.contains("HIDDEN_SUBAGENT_NOTE"));
}

#[tokio::test]
async fn claude_external_lock_detects_live_external_pid_and_excludes_dead_or_pamu_owned_pids() {
    let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let config_dir = temp.path().join("claude-home");
    let sessions_dir = config_dir.join("sessions");
    fs::create_dir_all(&sessions_dir).unwrap();

    // 1. Spawn a real live external process NOT managed by Pamu.
    let mut external_cmd = process::command(&node);
    external_cmd
        .args(["-e", "setInterval(() => {}, 10000);"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut external_child = external_cmd.spawn().unwrap();
    let external_pid = external_child.id().unwrap();

    // 2. Spawn a real live Pamu-managed child process.
    let mut managed_cmd = process::command(&node);
    managed_cmd
        .args(["-e", "setInterval(() => {}, 10000);"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut managed_child = ManagedChild::spawn(managed_cmd).unwrap();
    let managed_pid = managed_child.id().unwrap();

    // Write session lock files for external live PID, Pamu self PID, Pamu managed child PID, and a dead PID.
    fs::write(
        sessions_dir.join(format!("{external_pid}.json")),
        serde_json::json!({ "pid": external_pid, "sessionId": "sess-external-live" }).to_string(),
    )
    .unwrap();
    fs::write(
        sessions_dir.join(format!("{}.json", std::process::id())),
        serde_json::json!({ "pid": std::process::id(), "sessionId": "sess-self" }).to_string(),
    )
    .unwrap();
    fs::write(
        sessions_dir.join(format!("{managed_pid}.json")),
        serde_json::json!({ "pid": managed_pid, "sessionId": "sess-managed-child" }).to_string(),
    )
    .unwrap();
    fs::write(
        sessions_dir.join("99999999.json"),
        serde_json::json!({ "pid": 99999999u32, "sessionId": "sess-dead" }).to_string(),
    )
    .unwrap();

    let adapter = ClaudeAdapter::new(PathBuf::from("nonexistent-bridge.mjs"));
    let settings = claude_home_settings(&config_dir);

    let held = adapter
        .check_native_session_external_lock("sess-external-live".into(), None, settings.clone())
        .await
        .unwrap();
    assert_eq!(
        held,
        ExternalSessionLockStatus::Held {
            pid: Some(external_pid),
            process_name: Some("claude".into()),
        }
    );

    assert_eq!(
        adapter
            .check_native_session_external_lock("sess-self".into(), None, settings.clone())
            .await
            .unwrap(),
        ExternalSessionLockStatus::Free,
        "Pamu's own PID must never be treated as an external lock"
    );
    assert_eq!(
        adapter
            .check_native_session_external_lock("sess-managed-child".into(), None, settings.clone())
            .await
            .unwrap(),
        ExternalSessionLockStatus::Free,
        "Pamu-owned managed child processes must never be treated as external locks"
    );
    assert_eq!(
        adapter
            .check_native_session_external_lock("sess-dead".into(), None, settings)
            .await
            .unwrap(),
        ExternalSessionLockStatus::Free,
        "non-existent dead PIDs must not report an active lock"
    );

    let _ = external_child.kill().await;
    let _ = external_child.wait().await;
    let _ = managed_child.kill_tree().await;
}

#[tokio::test]
async fn claude_list_native_sessions_paginates_refreshes_on_change_and_tracks_live_locks() {
    let temp = tempfile::tempdir().unwrap();
    let config_dir = temp.path().join("claude-home");
    let workspace = temp.path().join("repo");
    let project_dir = config_dir.join("projects").join("repo");
    let sessions_dir = config_dir.join("sessions");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&project_dir).unwrap();
    fs::create_dir_all(&sessions_dir).unwrap();

    for (idx, ts) in [
        ("sess-a", "2026-04-01T10:00:00Z"),
        ("sess-b", "2026-04-02T10:00:00Z"),
        ("sess-c", "2026-04-03T10:00:00Z"),
    ] {
        fs::write(
            project_dir.join(format!("{idx}.jsonl")),
            serde_json::json!({
                "type": "user",
                "uuid": format!("u-{idx}"),
                "sessionId": idx,
                "cwd": workspace,
                "customTitle": format!("Initial {idx}"),
                "timestamp": ts,
                "message": { "role": "user", "content": format!("Prompt {idx}") }
            })
            .to_string(),
        )
        .unwrap();
    }

    let adapter = ClaudeAdapter::new(PathBuf::from("nonexistent-bridge.mjs"));
    let settings = claude_home_settings(&config_dir);

    // Cold page 1 + warm page 2 cursor pagination must return all 3 sessions without duplicates.
    let page1 = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(workspace.clone()),
                limit: 2,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page1.sessions.len(), 2);
    assert!(page1.next_cursor.is_some());

    let page2 = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(workspace.clone()),
                limit: 2,
                cursor: page1.next_cursor.clone(),
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page2.sessions.len(), 1);
    assert!(page2.next_cursor.is_none());

    // Rewriting one session file with a new title and larger byte length must invalidate its cache entry.
    fs::write(
        project_dir.join("sess-a.jsonl"),
        serde_json::json!({
            "type": "user",
            "uuid": "u-sess-a",
            "sessionId": "sess-a",
            "cwd": workspace,
            "customTitle": "Updated Title After Append",
            "timestamp": "2026-04-04T10:00:00Z",
            "message": { "role": "user", "content": "Prompt sess-a with additional bytes" }
        })
        .to_string(),
    )
    .unwrap();

    let refreshed = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(workspace.clone()),
                limit: 10,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    let updated = refreshed
        .sessions
        .iter()
        .find(|s| s.native_session_id == "sess-a")
        .expect("updated session should be listed");
    assert_eq!(
        updated.title.as_deref(),
        Some("Updated Title After Append"),
        "cache must re-parse modified Claude JSONL file"
    );
    assert_eq!(updated.external_lock_pid, None);

    // Live external lock PID must be attached dynamically during merge without modifying the JSONL file.
    if let Ok(node) = process::resolve_executable("node", None, process::native_entry) {
        let mut external_cmd = process::command(&node);
        external_cmd
            .args(["-e", "setInterval(() => {}, 10000);"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut external_child = external_cmd.spawn().unwrap();
        let external_pid = external_child.id().unwrap();
        let lock_file = sessions_dir.join(format!("{external_pid}.json"));
        fs::write(
            &lock_file,
            serde_json::json!({ "pid": external_pid, "sessionId": "sess-a" }).to_string(),
        )
        .unwrap();

        let locked_page = adapter
            .list_native_sessions(
                NativeSessionListRequest {
                    workspace: Some(workspace.clone()),
                    limit: 10,
                    cursor: None,
                },
                settings.clone(),
            )
            .await
            .unwrap();
        let locked = locked_page
            .sessions
            .iter()
            .find(|s| s.native_session_id == "sess-a")
            .unwrap();
        assert_eq!(locked.external_lock_pid, Some(external_pid));

        let _ = fs::remove_file(&lock_file);
        let _ = external_child.kill().await;
        let _ = external_child.wait().await;

        let unlocked_page = adapter
            .list_native_sessions(
                NativeSessionListRequest {
                    workspace: Some(workspace),
                    limit: 10,
                    cursor: None,
                },
                settings,
            )
            .await
            .unwrap();
        let unlocked = unlocked_page
            .sessions
            .iter()
            .find(|s| s.native_session_id == "sess-a")
            .unwrap();
        assert_eq!(unlocked.external_lock_pid, None);
    }
}

/// Real local Claude CLI probe & read-only native session discovery check.
#[tokio::test]
#[ignore = "requires local installed claude CLI"]
async fn real_local_claude_cli_probe_and_session_discovery() {
    let bridge_path = crate::claude_bridge_path();
    let adapter = ClaudeAdapter::new(bridge_path);
    let settings = ResolvedProviderLaunch::new("claude");

    let status = adapter.probe(settings.clone()).await;
    eprintln!("[real-cli] Claude probe status: {status:?}");
    assert!(
        matches!(status, pamu_provider_api::ProviderStatus::Available { .. }),
        "expected local Claude CLI to probe as Available, got {status:?}"
    );

    let identity = adapter.continuation_identity(&settings);
    eprintln!("[real-cli] Claude continuation_identity: {identity:?}");
    assert!(identity.is_some());

    let page = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: None,
                limit: 10,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .expect("list_native_sessions should succeed against local Claude CLI store");
    eprintln!(
        "[real-cli] Claude discovered {} native session(s) (truncated={}, next_cursor={:?})",
        page.sessions.len(),
        page.truncated,
        page.next_cursor
    );
    if let Some(first) = page.sessions.first() {
        let lock = adapter
            .check_native_session_external_lock(
                first.native_session_id.clone(),
                first.workspace_path.clone(),
                settings,
            )
            .await
            .unwrap();
        eprintln!(
            "[real-cli] Sample native_session_id={} lock={lock:?}",
            first.native_session_id
        );
    }
}
