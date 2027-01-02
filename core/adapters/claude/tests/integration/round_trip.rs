//! Claude work package replay: bidirectional round trip through the SDK bridge with restart
//! recovery; the real-CLI case is ignored by default.

use std::{path::Path, sync::Arc, time::Duration};

use pamu_adapter_claude::ClaudeAdapter;
use pamu_agent_runtime::{
    INTERRUPTED_BY_EXIT_REASON, RuntimeError,
    attachments::{StageAttachmentInput, StagedAttachment},
    model::{CreateThread, ThreadChange, TurnItem},
    session_ops::CompactThreadRequest,
};
use pamu_provider_api::{
    CompactionTrigger, FailureCategory, Interaction, InteractionReply, PermissionMode,
    PlanStepStatus, ProviderAdapter, ProviderCommand, ProviderEvent, ProviderLaunchSpec,
    ProviderNotice, ResolvedProviderLaunch, SessionContext, SessionMcpPolicy, SubagentStatus,
    ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
    TurnInput, TurnStatus,
};
use pamu_runtime_testing::{new_thread, protocol_round_trip, reopen_runtime, send_complete};
use tokio::time::timeout;
use uuid::Uuid;

// Depends on system Node and the built SDK bridge (bun run build:claude).
#[tokio::test]
async fn claude_round_trips_sdk_bridge_and_resumes_the_session() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    protocol_round_trip(
        Arc::new(ClaudeAdapter::new(bridge)),
        &crate_root.join("tests/fixtures/claude-cli.js"),
    )
    .await;
}

/// Verifies Claude structured events: thinking, all 7 ToolKinds, deduplication, plan tracking,
/// nested subagent projection (`parent_tool_use_id != null` projected into `subagent_summary` turn
/// items without leaking into main thread prose), and structured turn failure.
#[tokio::test]
async fn claude_replays_structured_events_subagent_filtering_and_failures() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);

    let structured = send_complete(&runtime, thread, Uuid::new_v4(), "structured", limit).await;
    assert_eq!(
        structured.status,
        TurnStatus::Completed,
        "{:?}",
        structured.error
    );
    assert_eq!(structured.response, "Structured complete.");
    assert!(
        !structured.response.contains("CHILD_SECRET_TEXT"),
        "Nested subagent text leaked into main thread response"
    );

    // Verify single deduplicated reasoning item with no subagent thinking leaked.
    let reasonings: Vec<&str> = structured
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::Reasoning {
                text, completed_at, ..
            } => {
                assert!(completed_at.is_some(), "Reasoning item should be completed");
                Some(text.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(reasonings, vec!["Inspecting workspace state."]);

    // Verify all 7 ToolKinds and deduplication, plus absence of child-tool-1.
    let mut tools = std::collections::HashMap::new();
    for item in &structured.items {
        if let TurnItem::ToolCall {
            call_id,
            tool_kind,
            status,
            command,
            output,
            result,
            exit_code,
            error,
            ..
        } = item
        {
            assert!(
                tools
                    .insert(
                        call_id.clone(),
                        (
                            *tool_kind,
                            *status,
                            command.clone(),
                            output.clone(),
                            result.clone(),
                            *exit_code,
                            error.clone()
                        )
                    )
                    .is_none(),
                "Duplicate tool call item emitted for {call_id}"
            );
        }
    }
    assert!(
        !tools.contains_key("child-tool-1"),
        "Subagent tool leaked into main thread"
    );
    assert_eq!(tools["tool-cmd-1"].0, ToolKind::Command);
    assert_eq!(tools["tool-cmd-1"].1, ToolCallStatus::Completed);
    assert_eq!(tools["tool-cmd-1"].2.as_deref(), Some("echo hi"));
    assert_eq!(tools["tool-cmd-1"].3.as_deref(), Some("hi\n"));
    assert_eq!(tools["tool-cmd-1"].5, Some(0));

    assert_eq!(tools["tool-cmd-fail"].0, ToolKind::Command);
    assert_eq!(tools["tool-cmd-fail"].1, ToolCallStatus::Failed);
    assert_eq!(tools["tool-cmd-fail"].5, Some(2));
    assert!(
        tools["tool-cmd-fail"]
            .6
            .as_deref()
            .unwrap_or("")
            .contains("permission denied")
    );

    assert_eq!(tools["tool-read-1"].0, ToolKind::FileRead);
    assert_eq!(tools["tool-read-1"].4.as_deref(), Some("# Pamu"));
    assert_eq!(tools["tool-edit-1"].0, ToolKind::FileChange);
    assert_eq!(tools["tool-search-1"].0, ToolKind::Search);
    assert_eq!(tools["tool-web-1"].0, ToolKind::Web);
    assert_eq!(tools["tool-mcp-1"].0, ToolKind::Mcp);
    assert_eq!(tools["tool-agent-1"].0, ToolKind::Other);
    assert_eq!(tools["tool-agent-1"].1, ToolCallStatus::Completed);
    assert_eq!(
        tools["tool-agent-1"].4.as_deref(),
        Some("Subagent finished summary")
    );

    // Verify TodoWrite + TaskCreate + TaskUpdate produced the final 3-step plan on the thread.
    let snap = runtime.snapshot(thread).await.unwrap();
    let plan = snap
        .plan
        .expect("Expected thread plan from TodoWrite/TaskCreate/TaskUpdate");
    assert_eq!(plan.steps.len(), 3);
    assert_eq!(plan.steps[0].content, "Inspect repository");
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].content, "Run tests");
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);
    assert_eq!(plan.steps[2].content, "Verify build");
    assert_eq!(plan.steps[2].status, PlanStepStatus::Completed);

    // Verify nested `parent_tool_use_id: "tool-agent-1"` frames projected onto `TurnItem::SubagentSummary`
    // inside the parent turn instead of leaking into main thread prose.
    let subagent_card = snap.turns[0]
        .items
        .iter()
        .find_map(|item| match item {
            TurnItem::SubagentSummary {
                native_subagent_id,
                status,
                summary,
                ..
            } if native_subagent_id == "tool-agent-1" => Some((*status, summary.clone())),
            _ => None,
        })
        .expect("Expected TurnItem::SubagentSummary for tool-agent-1");
    assert_eq!(subagent_card.0, SubagentStatus::Completed);
    let _ = subagent_card.1;
    assert!(
        !snap.turns[0].response.contains("CHILD_SECRET_THINKING")
            && !snap.turns[0].response.contains("CHILD_SECRET_TEXT"),
        "nested subagent output must not leak into main thread prose"
    );

    // Verify structured turn failure classification (`rate_limit` -> RateLimit, retryable).
    let failed = send_complete(&runtime, thread, Uuid::new_v4(), "fail", limit).await;
    assert_eq!(failed.status, TurnStatus::Failed);
    let failure = failed.failure.expect("Expected structured FailureDetail");
    assert_eq!(failure.category, FailureCategory::RateLimit);
    assert_eq!(failure.code.as_deref(), Some("rate_limit"));
    assert!(failure.retryable);
    assert!(failure.summary.contains("429"));

    runtime.shutdown().await;
}

/// Verifies Claude permission enforcement across all 4 modes:
/// `read_only` hard-denies Write without prompting UI, `ask`/`auto_edit`/`full_access` map SDK flags,
/// changing permission mode restarts and resumes the native session, and workspace settings disabling
/// bypass mode fail closed without passing `--dangerously-skip-permissions`.
#[tokio::test]
async fn claude_enforces_permission_modes_restart_resume_and_bypass_fail_closed() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge.clone()));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(25);

    // 1. Thread starts in `read_only`: inspect CLI flags and verify Write is hard-denied with zero approval UI.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture.clone()),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let mut sub = runtime.subscribe(thread).await.unwrap();

    let ro_policy_turn =
        send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(
        ro_policy_turn.status,
        TurnStatus::Completed,
        "{:?}",
        ro_policy_turn.error
    );
    let ro_policy: serde_json::Value = serde_json::from_str(&ro_policy_turn.response).unwrap();
    assert_eq!(ro_policy["permissionMode"], "plan");
    assert!(ro_policy["tools"].as_str().unwrap_or("").is_empty());
    assert!(
        ro_policy["disallowedTools"]
            .as_str()
            .unwrap_or("")
            .is_empty()
    );
    assert_eq!(ro_policy["dangerouslySkipPermissions"], false);
    let ro_pid = ro_policy["pid"].as_i64().unwrap();
    let initial_session = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .thread
        .native_session_id
        .expect("expected native session binding");

    // Attempting a Write tool call in `read_only` must be hard-denied immediately without opening an interaction.
    let denied_turn = send_complete(&runtime, thread, Uuid::new_v4(), "write", limit).await;
    assert_eq!(denied_turn.status, TurnStatus::Completed);
    assert_eq!(denied_turn.response, "Declined");
    while let Ok(ev) = sub.events.try_recv() {
        assert!(
            !matches!(ev.change, ThreadChange::InteractionOpened { .. }),
            "read_only must hard-deny Write without opening an approval interaction"
        );
    }

    // 2. Switch to `auto_edit` on the SAME thread: bridge must restart query (new PID) and pass `--resume`.
    runtime
        .set_thread_permission_mode(thread, PermissionMode::AutoEdit)
        .await
        .unwrap();
    let auto_turn = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(
        auto_turn.status,
        TurnStatus::Completed,
        "{:?}",
        auto_turn.error
    );
    let auto_policy: serde_json::Value = serde_json::from_str(&auto_turn.response).unwrap();
    assert_eq!(auto_policy["permissionMode"], "acceptEdits");
    assert_eq!(auto_policy["dangerouslySkipPermissions"], false);
    assert_eq!(
        auto_policy["resume"].as_str(),
        Some(initial_session.as_str())
    );
    assert_ne!(auto_policy["pid"].as_i64().unwrap(), ro_pid);

    // 3. Switch to `full_access`: passes `bypassPermissions` + `--dangerously-skip-permissions`.
    runtime
        .set_thread_permission_mode(thread, PermissionMode::FullAccess)
        .await
        .unwrap();
    let full_turn = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(
        full_turn.status,
        TurnStatus::Completed,
        "{:?}",
        full_turn.error
    );
    let full_policy: serde_json::Value = serde_json::from_str(&full_turn.response).unwrap();
    assert_eq!(full_policy["permissionMode"], "bypassPermissions");
    assert_eq!(full_policy["dangerouslySkipPermissions"], true);

    // 4. Local workspace settings disabling bypass mode must fail closed on `full_access`.
    let restricted_ws = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(restricted_ws.path().join(".claude")).unwrap();
    std::fs::write(
        restricted_ws.path().join(".claude/settings.json"),
        r#"{"permissions":{"disableBypassPermissionsMode":"disable"}}"#,
    )
    .unwrap();
    let restricted_thread = runtime
        .create_thread(CreateThread {
            workspace: restricted_ws.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let mut restricted_sub = runtime.subscribe(restricted_thread).await.unwrap();
    let downgraded = send_complete(
        &runtime,
        restricted_thread,
        Uuid::new_v4(),
        "inspect-policy",
        limit,
    )
    .await;
    assert_eq!(
        downgraded.status,
        TurnStatus::Completed,
        "{:?}",
        downgraded.error
    );
    let downgraded_policy: serde_json::Value = serde_json::from_str(&downgraded.response).unwrap();
    assert_ne!(downgraded_policy["permissionMode"], "bypassPermissions");
    assert_eq!(downgraded_policy["dangerouslySkipPermissions"], false);

    let expected_notice = ProviderNotice::PermissionDowngraded {
        requested_mode: PermissionMode::FullAccess,
        effective_mode: PermissionMode::AutoEdit,
    };
    let mut saw_notice_event = false;
    while let Ok(ev) = restricted_sub.events.try_recv() {
        if let ThreadChange::ProviderNotice { notice, .. } = ev.change
            && notice == expected_notice
        {
            saw_notice_event = true;
        }
    }
    assert!(
        saw_notice_event,
        "expected ThreadChange::ProviderNotice for bypass downgrade"
    );
    let restricted_snap = runtime.snapshot(restricted_thread).await.unwrap();
    assert!(
        restricted_snap.notices.contains(&expected_notice),
        "expected snapshot.notices to retain PermissionDowngraded, got {:?}",
        restricted_snap.notices
    );

    runtime.shutdown().await;
}

/// Verifies Claude on-demand catalog discovery (models, effort levels, vision, native slash commands),
/// live `setModel` hot-switching, effort change restart-and-resume preserving `native_session`,
/// and verbatim `/<cmd> [args]` passthrough at prompt start.
#[tokio::test]
async fn claude_discovers_catalog_switches_model_effort_and_passes_slash_commands_verbatim() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let services = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build_services()
        .unwrap();
    let runtime = services.runtime;
    let limit = Duration::from_secs(25);
    let settings = ProviderLaunchSpec {
        provider: "claude".into(),
        executable_path: Some(fixture),
        ..ProviderLaunchSpec::default()
    };

    // 1. On-demand catalog query returns dynamic models (excluding synthetic `default`) & native slash commands.
    let catalog = runtime
        .list_provider_catalog(settings.clone(), folder.path().into(), false)
        .await
        .unwrap();
    assert!(!catalog.stale);
    assert!(catalog.error.is_none());
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(model_ids, vec!["claude-sonnet-4-6", "claude-opus-4-6"]);
    assert!(catalog.models[0].supports_vision);
    assert_eq!(
        catalog.models[1].effort_levels,
        vec!["low", "medium", "high", "max"]
    );
    let cmd_names: Vec<&str> = catalog
        .slash_commands
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(cmd_names, vec!["review", "init"]);

    // 2. Create thread with initial model + effort, inspect policy, then hot-switch model only (same PID).
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("claude-sonnet-4-6".into()),
            reasoning_effort: Some("medium".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let first = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    let first_policy: serde_json::Value = serde_json::from_str(&first.response).unwrap();
    assert_eq!(first_policy["model"], "claude-sonnet-4-6");
    assert_eq!(first_policy["effort"], "medium");
    let initial_pid = first_policy["pid"].as_i64().unwrap();
    let initial_session = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .thread
        .native_session_id
        .expect("expected native session");

    // Hot-switch model only via setModel without restarting process.
    runtime
        .set_thread_execution_settings(thread, None, Some(Some("claude-opus-4-6".into())), None)
        .await
        .unwrap();
    let hot = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let hot_policy: serde_json::Value = serde_json::from_str(&hot.response).unwrap();
    assert_eq!(hot_policy["pid"].as_i64().unwrap(), initial_pid);
    assert_eq!(hot_policy["hotSwitchedModel"], "claude-opus-4-6");

    // Changing effort restarts SDK query preserving `--resume <native_session>` and `--effort max`.
    runtime
        .set_thread_execution_settings(thread, None, None, Some(Some("max".into())))
        .await
        .unwrap();
    let restarted = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let restarted_policy: serde_json::Value = serde_json::from_str(&restarted.response).unwrap();
    assert_ne!(restarted_policy["pid"].as_i64().unwrap(), initial_pid);
    assert_eq!(restarted_policy["effort"], "max");
    assert_eq!(restarted_policy["model"], "claude-opus-4-6");
    assert_eq!(
        restarted_policy["resume"].as_str(),
        Some(initial_session.as_str())
    );

    // 3. Verbatim native `/<cmd> [args]` passthrough without prepended prefix text.
    let slash_turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "/review src/main.rs --strict",
        limit,
    )
    .await;
    assert_eq!(slash_turn.status, TurnStatus::Completed);
    assert_eq!(slash_turn.response, "VERBATIM:/review src/main.rs --strict");

    runtime.shutdown().await;
}

/// Verifies Claude attachment delivery: preserves leading `/command`, appends all claimed paths,
/// inlines PNG images and PDFs within the 28 MiB / 100-page session budget, and degrades over-budget PDFs
/// and generic text files to path-only references.
#[tokio::test]
async fn claude_delivers_inline_images_budgeted_pdfs_and_degrades_over_budget_pdfs() {
    const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let services = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build_services()
        .unwrap();
    let runtime = services.runtime;
    let limit = Duration::from_secs(25);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    // Create valid 3-page and 99-page PDF 1.4 documents plus a plain text log.
    let build_minimal_pdf = |page_count: usize| -> Vec<u8> {
        let mut out = Vec::from(b"%PDF-1.4\n".as_slice());
        let mut offsets = vec![0usize];
        let kids: String = (3..3 + page_count)
            .map(|id| format!("{id} 0 R"))
            .collect::<Vec<_>>()
            .join(" ");
        offsets.push(out.len());
        out.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        offsets.push(out.len());
        out.extend_from_slice(
            format!("2 0 obj\n<< /Type /Pages /Kids [{kids}] /Count {page_count} >>\nendobj\n")
                .as_bytes(),
        );
        for id in 3..3 + page_count {
            offsets.push(out.len());
            out.extend_from_slice(
                format!(
                    "{id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n"
                )
                .as_bytes(),
            );
        }
        let xref_offset = out.len();
        out.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes(),
        );
        for off in &offsets[1..] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                offsets.len()
            )
            .as_bytes(),
        );
        out
    };
    let small_pdf = folder.path().join("brief.pdf");
    std::fs::write(&small_pdf, build_minimal_pdf(3)).unwrap();
    let big_pdf = folder.path().join("manual.pdf");
    std::fs::write(&big_pdf, build_minimal_pdf(99)).unwrap();
    let note_txt = folder.path().join("notes.txt");
    std::fs::write(&note_txt, "hello notes").unwrap();

    let staged_img = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "shot.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let staged_pdf = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: small_pdf.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let staged_txt = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: note_txt.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Drop,
            },
        )
        .await
        .unwrap();

    let to_meta = |s: &StagedAttachment| TurnAttachmentMeta {
        id: s.id.clone(),
        file_name: s.file_name.clone(),
        mime_type: s.mime_type.clone(),
        size_bytes: s.size_bytes,
        source: s.source,
        delivery: TurnAttachmentDelivery::PathReference,
        claimed_path: None,
        thumbnail_data_url: s.thumbnail_data_url.clone(),
    };

    // Turn 1: image + 3-page PDF inline; txt degrades to path; leading `/inspect-attachments` preserved.
    let turn1 = Uuid::new_v4();
    runtime
        .send_turn(
            thread,
            turn1,
            TurnInput {
                prompt: "/inspect-attachments check these".into(),
                attachments: vec![
                    to_meta(&staged_img),
                    to_meta(&staged_pdf),
                    to_meta(&staged_txt),
                ],
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();

    let t1 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(thread).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == turn1)
                && turn.status.is_terminal()
            {
                return turn.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(t1.status, TurnStatus::Completed, "{:?}", t1.error);
    let payload1: serde_json::Value = serde_json::from_str(&t1.response).unwrap();
    assert_eq!(payload1["isArray"], true);
    let blocks1 = payload1["blocks"].as_array().unwrap();
    assert_eq!(
        blocks1.len(),
        3,
        "expected image + pdf document + text blocks"
    );
    assert_eq!(blocks1[0]["type"], "image");
    assert_eq!(blocks1[0]["mediaType"], "image/png");
    assert_eq!(blocks1[1]["type"], "document");
    assert_eq!(blocks1[1]["mediaType"], "application/pdf");
    let text1 = blocks1[2]["text"].as_str().unwrap();
    assert!(
        text1.starts_with("/inspect-attachments check these"),
        "leading slash command must never be prefixed: {text1}"
    );
    assert!(text1.contains("shot.png"));
    assert!(text1.contains("brief.pdf"));
    assert!(text1.contains("notes.txt"));

    // Turn 2: 99-page PDF exceeds remaining 97-page session budget -> degrades cleanly to path-only.
    let staged_big_pdf = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: big_pdf.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(
            thread,
            turn2,
            TurnInput {
                prompt: "/inspect-attachments second".into(),
                attachments: vec![to_meta(&staged_big_pdf)],
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    let t2 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(thread).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == turn2)
                && turn.status.is_terminal()
            {
                return turn.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(t2.status, TurnStatus::Completed, "{:?}", t2.error);
    let payload2: serde_json::Value = serde_json::from_str(&t2.response).unwrap();
    assert_eq!(
        payload2["isArray"], false,
        "over-budget PDF must degrade to text path reference only"
    );
    let text2 = payload2["blocks"][0]["text"].as_str().unwrap();
    assert!(text2.starts_with("/inspect-attachments second"));
    assert!(text2.contains("manual.pdf"));

    runtime.shutdown().await;
}

#[tokio::test]
#[ignore = "uses the existing Claude Code installation and its model access"]
async fn claude_streams_and_restores_the_native_session() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let bridge = crate::claude_bridge_path();
    let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [claude.clone()])
        .build()
        .unwrap();
    let thread = new_thread(&runtime, folder.path(), "claude").await;
    let limit = Duration::from_secs(90);
    let first = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "Remember the test marker PAMU-4N7K. Return only that marker, using no tools.",
        limit,
    )
    .await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    assert!(first.response.contains("PAMU-4N7K"));
    let binding = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .thread
        .native_session_id;
    assert!(binding.is_some());
    runtime.shutdown().await;
    drop(runtime);

    let reopened = reopen_runtime(&database, claude).await;
    let second = send_complete(
        &reopened,
        thread,
        Uuid::new_v4(),
        "Return the marker from our previous exchange, using no tools.",
        limit,
    )
    .await;
    assert_eq!(second.status, TurnStatus::Completed, "{:?}", second.error);
    assert!(second.response.contains("PAMU-4N7K"));
    assert_eq!(
        reopened
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session_id,
        binding
    );
    reopened.shutdown().await;
}

/// Exercises real Claude Code tool approval (verbatim option ID) and live interruption during a pending approval.
#[tokio::test]
#[ignore = "uses the existing Claude Code installation and its model access"]
async fn claude_handles_real_tool_approval_and_interrupt() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let bridge = crate::claude_bridge_path();
    let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [claude])
        .build()
        .unwrap();
    let thread = new_thread(&runtime, folder.path(), "claude").await;
    let mut sub = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(90);

    // Turn 1: prompt a file write so Claude triggers canUseTool approval, then approve with the verbatim option ID.
    let approval_turn = Uuid::new_v4();
    runtime
        .send(
            thread,
            approval_turn,
            "Use the Write tool to create a file named pamu-approval-ok.txt containing exactly OK-08, then reply DONE.".into(),
        )
        .await
        .unwrap();

    let mut approved_once = false;
    timeout(limit, async {
        loop {
            let event = sub.events.recv().await.unwrap();
            match event.change {
                ThreadChange::InteractionOpened { request } => {
                    let Interaction::Approval { options, .. } = &request.interaction else {
                        panic!(
                            "Expected approval interaction, got {:?}",
                            request.interaction
                        );
                    };
                    let allow = options
                        .iter()
                        .find(|option| option.id == "allow")
                        .expect("Expected verbatim allow option");
                    runtime
                        .respond(
                            thread,
                            request.id,
                            InteractionReply::Choose {
                                option_id: allow.id.clone(),
                            },
                        )
                        .await
                        .unwrap();
                    // Immediate duplicate reply on the settled request must be rejected cleanly.
                    assert!(matches!(
                        runtime
                            .respond(thread, request.id, InteractionReply::Dismiss)
                            .await,
                        Err(RuntimeError::Core(
                            pamu_agent_runtime::RuntimeCoreError::RequestClosed
                        ))
                    ));
                    approved_once = true;
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == approval_turn && status.is_terminal() => {
                    assert_eq!(status, TurnStatus::Completed);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("Timed out waiting for approved Claude turn");
    assert!(approved_once, "Claude did not request tool approval");
    assert!(folder.path().join("pamu-approval-ok.txt").is_file());

    // Turn 2: prompt another write and interrupt as soon as approval opens, verifying clean settlement and closed request.
    let interrupt_turn = Uuid::new_v4();
    runtime
        .send(
            thread,
            interrupt_turn,
            "Use the Write tool to create a file named pamu-interrupt-stop.txt containing STOP-08."
                .into(),
        )
        .await
        .unwrap();

    let mut stale_request_id = None;
    timeout(limit, async {
        loop {
            let event = sub.events.recv().await.unwrap();
            match event.change {
                ThreadChange::InteractionOpened { request }
                    if request.turn_id == interrupt_turn =>
                {
                    stale_request_id = Some(request.id);
                    runtime.interrupt(thread, interrupt_turn).await.unwrap();
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == interrupt_turn && status.is_terminal() => {
                    assert_eq!(status, TurnStatus::Interrupted);
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("Timed out waiting for interrupted Claude turn");

    let snap = runtime.snapshot(thread).await.unwrap();
    assert!(snap.requests.is_empty());
    if let Some(request_id) = stale_request_id {
        assert!(matches!(
            runtime
                .respond(thread, request_id, InteractionReply::Dismiss)
                .await,
            Err(RuntimeError::Core(
                pamu_agent_runtime::RuntimeCoreError::RequestClosed
            ))
        ));
    }

    // Turn 3: follow-up turn after interrupt must still resume the same thread cleanly.
    let follow_up = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "Reply only RESUMED-08 using no tools.",
        limit,
    )
    .await;
    assert_eq!(
        follow_up.status,
        TurnStatus::Completed,
        "{:?}",
        follow_up.error
    );
    assert!(follow_up.response.contains("RESUMED-08"));
    runtime.shutdown().await;
}

/// Exercises safe-exit against real Claude Code: exit while awaiting tool approval, invalidate stale approval,
/// reclaim managed child processes, reopen SQLite, and resume the native session only after explicit follow-up.
#[tokio::test]
#[ignore = "uses the existing Claude Code installation and its model access"]
async fn claude_exit_while_pending_approval_reclaims_and_resumes_after_restart() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let bridge = crate::claude_bridge_path();
    let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let limit = Duration::from_secs(90);

    let (thread, stale_request_id, bound_session) = {
        let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [claude.clone()])
            .build()
            .unwrap();
        let thread = new_thread(&runtime, folder.path(), "claude").await;

        let setup = send_complete(
            &runtime,
            thread,
            Uuid::new_v4(),
            "Remember the recovery marker PAMU-EXIT-09. Reply ONLY OK using no tools.",
            limit,
        )
        .await;
        assert_eq!(setup.status, TurnStatus::Completed, "{:?}", setup.error);
        let bound_session = runtime
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session_id
            .expect("Expected Claude to bind a native session");

        let mut sub = runtime.subscribe(thread).await.unwrap();
        let blocked_turn = Uuid::new_v4();
        runtime
            .send(
                thread,
                blocked_turn,
                "Use the Write tool to create pamu-exit-unwritten.txt containing NEVER.".into(),
            )
            .await
            .unwrap();

        let request_id = timeout(limit, async {
            loop {
                let event = sub.events.recv().await.unwrap();
                if let ThreadChange::InteractionOpened { request } = event.change
                    && request.turn_id == blocked_turn
                {
                    return request.id;
                }
            }
        })
        .await
        .expect("Timed out waiting for Claude approval request before exit");

        let summary = runtime.exit_summary().await;
        assert!(summary.has_pending_work());
        assert_eq!(summary.active_turns.len(), 1);
        assert_eq!(summary.pending_interactions.len(), 1);
        assert_eq!(summary.pending_interactions[0].request_id, request_id);

        let outcome = runtime.shutdown().await;
        assert!(outcome.graceful, "Expected graceful Claude shutdown");
        let snap = runtime.snapshot(thread).await.unwrap();
        assert!(snap.requests.is_empty());
        assert_eq!(snap.turns.last().unwrap().status, TurnStatus::Interrupted);
        assert_eq!(
            snap.turns.last().unwrap().error.as_deref(),
            Some(INTERRUPTED_BY_EXIT_REASON)
        );
        assert!(!folder.path().join("pamu-exit-unwritten.txt").exists());
        (thread, request_id, bound_session)
    };

    // Reopen fresh runtime: stale approval fails and explicit follow-up resumes the preserved native session.
    let reopened = reopen_runtime(&database, claude).await;
    assert!(matches!(
        reopened
            .respond(
                thread,
                stale_request_id,
                InteractionReply::Choose {
                    option_id: "allow".into(),
                }
            )
            .await,
        Err(RuntimeError::Core(
            pamu_agent_runtime::RuntimeCoreError::RequestClosed
        ))
    ));
    assert_eq!(
        reopened
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session_id
            .as_deref(),
        Some(bound_session.as_str())
    );

    let resumed = send_complete(
        &reopened,
        thread,
        Uuid::new_v4(),
        "Reply ONLY with the recovery marker from earlier in this session, using no tools.",
        limit,
    )
    .await;
    assert_eq!(resumed.status, TurnStatus::Completed, "{:?}", resumed.error);
    assert!(resumed.response.contains("PAMU-EXIT-09"));
    reopened.shutdown().await;
}

/// Verifies live Claude SDK bridge sessions receive isolated `CLAUDE_CONFIG_DIR` and custom env
/// without overwriting global `HOME`/`USERPROFILE` and without leaking host Claude session vars.
#[tokio::test]
async fn claude_live_session_isolates_config_dir_and_env() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let folder = tempfile::tempdir().unwrap();
    let home_dir = folder.path().join("claude-isolated-home");
    let database = folder.path().join("runtime.sqlite3");

    let mut settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "claude".into(),
        instance_id: Some("claude-work".into()),
        provider_config: Some(pamu_provider_api::ProviderConfig::Claude(
            pamu_provider_api::ClaudeInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                home_path: Some(home_dir.to_string_lossy().into_owned()),
                custom_models: vec![],
            },
        )),
        ..ProviderLaunchSpec::default()
    });
    settings.runtime.environment.extend([
        ("PAMU_CLAUDE_CUSTOM_TAG".into(), "work-isolated".into()),
        ("ANTHROPIC_MODEL".into(), "deepseek-chat".into()),
        (
            "ANTHROPIC_DEFAULT_HAIKU_MODEL".into(),
            "deepseek-chat".into(),
        ),
        (
            "ANTHROPIC_DEFAULT_SONNET_MODEL".into(),
            "deepseek-chat".into(),
        ),
        (
            "ANTHROPIC_DEFAULT_OPUS_MODEL".into(),
            "deepseek-reasoner".into(),
        ),
        ("CLAUDE_CODE_SUBAGENT_MODEL".into(), "deepseek-chat".into()),
    ]);

    let resolver = Arc::new(pamu_runtime_testing::MapInstanceResolver::single(
        pamu_provider_api::ResolvedProviderInstance {
            instance_id: "claude-work".into(),
            display_name: "Claude Work".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: settings.spec.clone(),
            runtime_launch: settings,
        },
    ));

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .instance_resolver(resolver)
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude-work".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "inspect-env",
        Duration::from_secs(25),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    let observed: serde_json::Value = serde_json::from_str(&turn.response).unwrap();
    assert_eq!(
        observed["claudeConfigDir"].as_str(),
        Some(home_dir.to_string_lossy().as_ref())
    );
    assert_eq!(observed["customTag"].as_str(), Some("work-isolated"));
    assert_eq!(observed["hasHome"].as_bool(), Some(true));
    assert!(observed["leakedClaudeCode"].is_null());
    assert!(observed["leakedSessionId"].is_null());
    assert!(observed["leakedElectron"].is_null());
    assert_eq!(observed["anthropicModel"].as_str(), Some("deepseek-chat"));
    assert_eq!(
        observed["anthropicHaikuModel"].as_str(),
        Some("deepseek-chat")
    );
    assert_eq!(
        observed["anthropicSonnetModel"].as_str(),
        Some("deepseek-chat")
    );
    assert_eq!(
        observed["anthropicOpusModel"].as_str(),
        Some("deepseek-reasoner")
    );
    assert_eq!(
        observed["claudeSubagentModel"].as_str(),
        Some("deepseek-chat")
    );

    runtime.shutdown().await;
}

/// Verifies a cold-start or reconnected Claude connection whose very first command is `Compact`
/// receives `permissionMode`/`modelId`/`reasoningEffort` via `initSession` and surfaces bypass downgrade notices.
#[tokio::test]
async fn claude_cold_start_compact_uses_session_execution_settings_and_emits_downgrade_notice() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(workspace.path().join(".claude")).unwrap();
    std::fs::write(
        workspace.path().join(".claude/settings.json"),
        r#"{"permissions":{"disableBypassPermissionsMode":"disable"}}"#,
    )
    .unwrap();

    let adapter = ClaudeAdapter::new(bridge);
    let mut session = adapter
        .connect(SessionContext {
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture),
                ..ProviderLaunchSpec::default()
            }),
            workspace: workspace.path().to_path_buf(),
            native_session_id: Some("cold-sess-1".into()),
            permission_mode: PermissionMode::FullAccess,
            model_id: Some("claude-opus-4-6".into()),
            reasoning_effort: Some("high".into()),
            workspace_trust: SessionMcpPolicy::default(),
        })
        .await
        .expect("cold-start connect should succeed");

    let turn_id = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Compact {
            turn_id,
            custom_instructions: Some("inspect-policy".into()),
        })
        .await
        .unwrap();

    let mut summary_json = None;
    let mut notices = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let ev = timeout(
            deadline.saturating_duration_since(tokio::time::Instant::now()),
            session.events.recv(),
        )
        .await
        .expect("timed out waiting for cold-start Claude compact")
        .expect("Claude event stream ended unexpectedly");
        match ev {
            ProviderEvent::Notice {
                turn_id: notice_turn_id,
                notice,
            } => notices.push((notice_turn_id, notice)),
            ProviderEvent::CompactionCompleted { summary, .. } => summary_json = summary,
            ProviderEvent::TurnFinished { status, error, .. } => {
                assert_eq!(status, TurnStatus::Completed, "{error:?}");
                break;
            }
            _ => {}
        }
    }

    let policy: serde_json::Value = serde_json::from_str(
        summary_json
            .as_deref()
            .expect("expected compact policy JSON"),
    )
    .unwrap();
    assert_eq!(policy["permissionMode"], "acceptEdits");
    assert_eq!(policy["dangerouslySkipPermissions"], false);
    assert_eq!(policy["model"], "claude-opus-4-6");
    assert_eq!(policy["effort"], "high");
    assert_eq!(policy["resume"], "cold-sess-1");
    assert_eq!(
        notices,
        vec![(
            Some(turn_id),
            ProviderNotice::PermissionDowngraded {
                requested_mode: PermissionMode::FullAccess,
                effective_mode: PermissionMode::AutoEdit,
            }
        )]
    );

    let _ = session.commands.send(ProviderCommand::Shutdown).await;
}

/// Verifies `AgentRuntime::compact_thread` restarts an idle live Claude connection when execution
/// settings changed (so updated permission/model/effort and bypass downgrade apply to `/compact`),
/// and preserves persisted settings on cold reopen before any standard turn runs.
#[tokio::test]
async fn claude_idle_settings_change_and_reopen_apply_updated_policy_on_compact_and_emit_downgrade_notice()
 {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = crate::claude_bridge_path();
    let fixture = crate_root.join("tests/fixtures/claude-cli.js");
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(workspace.path().join(".claude")).unwrap();
    std::fs::write(
        workspace.path().join(".claude/settings.json"),
        r#"{"permissions":{"disableBypassPermissionsMode":"disable"}}"#,
    )
    .unwrap();
    let db_dir = tempfile::tempdir().unwrap();
    let db = db_dir.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone()])
        .build()
        .unwrap();
    let limit = Duration::from_secs(25);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "claude".into(),
                executable_path: Some(fixture),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("claude-sonnet-4-6".into()),
            reasoning_effort: Some("low".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    // 1. Run Turn 1 with read_only + sonnet + low so an active live bridge sits idle afterward.
    let initial = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(initial.status, TurnStatus::Completed, "{:?}", initial.error);
    let initial_policy: serde_json::Value = serde_json::from_str(&initial.response).unwrap();
    assert_eq!(initial_policy["model"], "claude-sonnet-4-6");
    assert_eq!(initial_policy["effort"], "low");

    // 2. Switch permission mode + model + effort while idle, then invoke compact_thread immediately.
    runtime
        .set_thread_permission_mode(thread, PermissionMode::FullAccess)
        .await
        .unwrap();
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("claude-opus-4-6".into())),
            Some(Some("high".into())),
        )
        .await
        .unwrap();

    let mut sub = runtime.subscribe(thread).await.unwrap();
    let compact_res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread,
            custom_instructions: Some("inspect-policy".into()),
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let compact_turn_id = compact_res
        .turn_id
        .expect("expected immediate compact turn_id");
    pamu_runtime_testing::next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState { turn_id, status, .. }
                if *turn_id == compact_turn_id && status.is_terminal()
        )
    })
    .await;

    let snap = runtime.snapshot(thread).await.unwrap();
    let summary_json = snap
        .turns
        .iter()
        .find(|t| t.id == compact_turn_id)
        .and_then(|t| {
            t.items.iter().find_map(|item| match item {
                TurnItem::Compaction { summary, .. } => summary.clone(),
                _ => None,
            })
        })
        .expect("expected Compaction item summary");
    let compact_policy: serde_json::Value = serde_json::from_str(&summary_json).unwrap();
    assert_eq!(compact_policy["permissionMode"], "acceptEdits");
    assert_eq!(compact_policy["dangerouslySkipPermissions"], false);
    assert_eq!(compact_policy["model"], "claude-opus-4-6");
    assert_eq!(compact_policy["effort"], "high");
    let expected_notice = ProviderNotice::PermissionDowngraded {
        requested_mode: PermissionMode::FullAccess,
        effective_mode: PermissionMode::AutoEdit,
    };
    assert!(
        snap.notices.contains(&expected_notice),
        "{:?}",
        snap.notices
    );

    // 3. Reopen runtime cold and call compact_thread first (no prior send_turn).
    runtime.shutdown().await;
    drop(runtime);
    let reopened = reopen_runtime(&db, adapter).await;
    let cold_res = reopened
        .compact_thread(CompactThreadRequest {
            thread_id: thread,
            custom_instructions: Some("inspect-policy".into()),
            trigger: CompactionTrigger::Manual,
        })
        .await
        .unwrap();
    let cold_turn_id = cold_res.turn_id.expect("expected cold compact turn_id");
    let mut cold_sub = reopened.subscribe(thread).await.unwrap();
    let deadline = tokio::time::Instant::now() + limit;
    while reopened
        .snapshot(thread)
        .await
        .unwrap()
        .turns
        .iter()
        .find(|t| t.id == cold_turn_id)
        .is_none_or(|t| !t.status.is_terminal())
    {
        pamu_runtime_testing::next_change(
            &mut cold_sub,
            deadline.saturating_duration_since(tokio::time::Instant::now()),
            |c| matches!(c, ThreadChange::TurnState { turn_id, .. } if *turn_id == cold_turn_id),
        )
        .await;
    }

    let cold_snap = reopened.snapshot(thread).await.unwrap();
    let cold_summary = cold_snap
        .turns
        .iter()
        .find(|t| t.id == cold_turn_id)
        .and_then(|t| {
            t.items.iter().find_map(|item| match item {
                TurnItem::Compaction { summary, .. } => summary.clone(),
                _ => None,
            })
        })
        .expect("expected cold Compaction summary");
    let cold_policy: serde_json::Value = serde_json::from_str(&cold_summary).unwrap();
    assert_eq!(cold_policy["permissionMode"], "acceptEdits");
    assert_eq!(cold_policy["model"], "claude-opus-4-6");
    assert_eq!(cold_policy["effort"], "high");
    assert!(cold_snap.notices.contains(&expected_notice));

    reopened.shutdown().await;
}
