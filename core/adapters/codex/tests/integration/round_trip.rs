//! Codex work package replay: app-server protocol approvals, cancellation, structured events,
//! and native session resume.

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use pamu_adapter_codex::CodexAdapter;
use pamu_agent_runtime::{
    attachments::{StageAttachmentInput, StagedAttachment},
    model::{CreateThread, TurnItem},
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, ExternalMcpResolveError, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, FailureCategory,
    HydratedExternalMcpTransport, PermissionMode, PlanStepStatus, ProviderAdapter, ProviderCommand,
    ProviderEvent, ProviderLaunchSpec, ProviderNotice, ResolvedExternalMcpServer,
    ResolvedProviderLaunch, SessionContext, SessionMcpPolicy, ToolCallStatus, ToolKind,
    TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnStatus,
};
use pamu_runtime_testing::{protocol_round_trip, send_complete};
use uuid::Uuid;

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn codex_round_trips_native_approvals_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    protocol_round_trip(Arc::new(CodexAdapter), &peer).await;
}

/// Verifies Codex structured events: reasoning, streaming command execution (success & non-zero exit),
/// fileChange, mcpToolCall, webSearch, turn/plan/updated, deduplication on turn/completed, and structured failure.
#[tokio::test]
async fn codex_replays_structured_events_plans_and_failures() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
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
                provider: "codex".into(),
                executable_path: Some(peer),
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

    let turn = send_complete(&runtime, thread, Uuid::new_v4(), "structured", limit).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    assert_eq!(turn.response, "All Codex items replayed.");

    // Reasoning item must be deduplicated across deltas, item/completed, and turn/completed.
    let reasonings: Vec<&str> = turn
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::Reasoning {
                text, completed_at, ..
            } => {
                assert!(completed_at.is_some());
                Some(text.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(reasonings, vec!["Checking workspace tests."]);

    let mut tools = HashMap::new();
    for item in &turn.items {
        if let TurnItem::ToolCall {
            call_id,
            tool_kind,
            title,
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
                            title.clone(),
                            *status,
                            command.clone(),
                            output.clone(),
                            result.clone(),
                            *exit_code,
                            error.clone(),
                        )
                    )
                    .is_none(),
                "Duplicate tool call item for {call_id}"
            );
        }
    }

    assert_eq!(tools["cmd-ok"].0, ToolKind::Command);
    assert_eq!(tools["cmd-ok"].2, ToolCallStatus::Completed);
    assert_eq!(tools["cmd-ok"].3.as_deref(), Some("cargo test --quiet"));
    assert_eq!(tools["cmd-ok"].4.as_deref(), Some("running 2 tests\nok\n"));
    assert_eq!(tools["cmd-ok"].6, Some(0));

    assert_eq!(tools["cmd-fail"].0, ToolKind::Command);
    assert_eq!(tools["cmd-fail"].2, ToolCallStatus::Failed);
    assert_eq!(tools["cmd-fail"].6, Some(101));
    assert_eq!(
        tools["cmd-fail"].4.as_deref(),
        Some("error: unused variable\n")
    );
    assert!(tools["cmd-fail"].7.is_some());

    assert_eq!(tools["fc-1"].0, ToolKind::FileChange);
    assert_eq!(tools["fc-1"].1, "src/main.rs (+1 files)");
    assert_eq!(tools["fc-1"].2, ToolCallStatus::Completed);
    assert_eq!(
        tools["fc-1"].4.as_deref(),
        Some("Applied patch to 2 files\n")
    );
    assert!(
        tools["fc-1"]
            .5
            .as_deref()
            .unwrap_or("")
            .contains("src/main.rs")
    );

    assert_eq!(tools["mcp-1"].0, ToolKind::Mcp);
    assert_eq!(tools["mcp-1"].1, "linear/list_issues");
    assert_eq!(tools["mcp-1"].2, ToolCallStatus::Completed);
    assert!(
        tools["mcp-1"]
            .5
            .as_deref()
            .unwrap_or("")
            .contains("\"count\": 4")
    );

    assert_eq!(tools["web-1"].0, ToolKind::Web);
    assert_eq!(tools["web-1"].1, "rust tokio select");
    assert_eq!(tools["web-1"].2, ToolCallStatus::Completed);

    // Plan update reflected on thread snapshot.
    let snap = runtime.snapshot(thread).await.unwrap();
    let plan = snap
        .plan
        .expect("Expected thread execution plan from turn/plan/updated");
    assert_eq!(
        plan.explanation.as_deref(),
        Some("Execute build and inspect changes")
    );
    assert_eq!(plan.steps.len(), 3);
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);
    assert_eq!(plan.steps[2].status, PlanStepStatus::Pending);

    // Structured failure mapping from codexErrorInfo HTTP 429.
    let failed = send_complete(&runtime, thread, Uuid::new_v4(), "fail", limit).await;
    assert_eq!(failed.status, TurnStatus::Failed);
    let failure = failed.failure.expect("Expected structured FailureDetail");
    assert_eq!(failure.category, FailureCategory::RateLimit);
    assert_eq!(
        failure.code.as_deref(),
        Some("responseTooManyFailedAttempts")
    );
    assert!(failure.retryable);
    assert!(failure.summary.contains("Too many requests"));

    runtime.shutdown().await;
}

/// Verifies Codex per-turn `sandboxPolicy` + `approvalPolicy` across all 4 permission modes
/// and verifies switching permission mode calls `thread/resume` to invalidate session approval caches.
#[tokio::test]
async fn codex_applies_per_turn_permission_policies_and_invalidates_cache_on_switch() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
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
                provider: "codex".into(),
                executable_path: Some(peer),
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

    let ro = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(ro.status, TurnStatus::Completed, "{:?}", ro.error);
    let ro_json: serde_json::Value = serde_json::from_str(&ro.response).unwrap();
    assert_eq!(ro_json["approvalPolicy"], "untrusted");
    assert_eq!(ro_json["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(ro_json["resumeCount"], 0);

    runtime
        .set_thread_permission_mode(thread, PermissionMode::Ask)
        .await
        .unwrap();
    let ask = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let ask_json: serde_json::Value = serde_json::from_str(&ask.response).unwrap();
    assert_eq!(ask_json["approvalPolicy"], "untrusted");
    assert_eq!(ask_json["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(ask_json["resumeCount"], 1);

    runtime
        .set_thread_permission_mode(thread, PermissionMode::AutoEdit)
        .await
        .unwrap();
    let auto = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let auto_json: serde_json::Value = serde_json::from_str(&auto.response).unwrap();
    assert_eq!(auto_json["approvalPolicy"], "on-request");
    assert_eq!(auto_json["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(auto_json["resumeCount"], 2);

    runtime
        .set_thread_permission_mode(thread, PermissionMode::FullAccess)
        .await
        .unwrap();
    let full = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let full_json: serde_json::Value = serde_json::from_str(&full.response).unwrap();
    assert_eq!(full_json["sandboxPolicy"]["type"], "dangerFullAccess");
    assert_eq!(
        full_json["approvalPolicy"]["granular"]["mcp_elicitations"],
        true
    );
    assert_eq!(
        full_json["approvalPolicy"]["granular"]["request_permissions"],
        false
    );
    assert_eq!(full_json["resumeCount"], 3);

    runtime.shutdown().await;
}

/// Verifies Codex paginated `model/list` catalog discovery (with effort levels and zero fabricated
/// slash commands) and per-turn `"model"` / `"effort"` passthrough on `turn/start`.
#[tokio::test]
async fn codex_discovers_paginated_models_and_passes_model_effort_per_turn() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
    let services = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build_services()
        .unwrap();
    let runtime = services.runtime;
    let limit = Duration::from_secs(25);
    let settings = ProviderLaunchSpec {
        provider: "codex".into(),
        executable_path: Some(peer),
        ..ProviderLaunchSpec::default()
    };

    let catalog = runtime
        .list_provider_catalog(settings.clone(), folder.path().into(), false)
        .await
        .unwrap();
    assert!(!catalog.stale);
    assert!(catalog.error.is_none());
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(model_ids, vec!["gpt-5.4", "gpt-5.4-mini"]);
    assert!(catalog.models[0].supports_vision);
    assert!(!catalog.models[1].supports_vision);
    assert_eq!(
        catalog.models[0].effort_levels,
        vec!["low", "medium", "high"]
    );
    assert_eq!(catalog.models[0].default_effort.as_deref(), Some("medium"));
    assert!(
        catalog.slash_commands.is_empty(),
        "Codex must not fabricate unimplemented native slash commands"
    );

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("gpt-5.4".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let first = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let first_json: serde_json::Value = serde_json::from_str(&first.response).unwrap();
    assert_eq!(first_json["model"], "gpt-5.4");
    assert_eq!(first_json["effort"], "high");

    // Switch model & effort for the next turn without restarting or losing the session.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gpt-5.4-mini".into())),
            Some(Some("low".into())),
        )
        .await
        .unwrap();
    let second = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    let second_json: serde_json::Value = serde_json::from_str(&second.response).unwrap();
    assert_eq!(second_json["model"], "gpt-5.4-mini");
    assert_eq!(second_json["effort"], "low");

    runtime.shutdown().await;
}

/// Verifies Codex `turn/start` input delivery: sends data URL image entries for raster images,
/// degrades non-images (PDF/text) to appended claimed paths, and preserves leading `/command` text.
#[tokio::test]
async fn codex_delivers_data_url_images_and_degrades_non_images_to_paths() {
    const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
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
                provider: "codex".into(),
                executable_path: Some(peer),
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

    let pdf_path = folder.path().join("spec.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n<< /Type /Page >>\n").unwrap();

    let staged_img = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "ui.png".into(),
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
                path: pdf_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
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

    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread,
            turn_id,
            TurnInput {
                prompt: "/inspect-attachments analyze".into(),
                attachments: vec![to_meta(&staged_img), to_meta(&staged_pdf)],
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

    let deadline = tokio::time::Instant::now() + limit;
    let completed = loop {
        let snap = runtime.snapshot(thread).await.unwrap();
        if let Some(turn) = snap.turns.iter().find(|t| t.id == turn_id)
            && turn.status.is_terminal()
        {
            break turn.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "codex attachment turn timed out"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(
        completed.status,
        TurnStatus::Completed,
        "{:?}",
        completed.error
    );
    let payload: serde_json::Value = serde_json::from_str(&completed.response).unwrap();
    let items = payload["input"].as_array().unwrap();
    assert_eq!(items.len(), 2, "expected 1 text item + 1 inline image item");
    let text = items[0]["text"].as_str().unwrap();
    assert!(text.starts_with("/inspect-attachments analyze"));
    assert!(text.contains("ui.png"));
    assert!(text.contains("spec.pdf"));
    assert_eq!(items[1]["type"], "image");
    assert_eq!(items[1]["urlPrefix"], "data:image/png;base64,iVBORw0KGg");

    runtime.shutdown().await;
}

/// Verifies Codex native `thread/compact/start` protocol: emits `CompactionStarted` ->
/// `CompactionCompleted` -> filtered `ContextUsageUpdated` -> `TurnFinished(Completed)`
/// while suppressing 0-token noise and never leaking plain `TextDelta`.
#[tokio::test]
async fn codex_compact_maps_context_compaction_and_filters_zero_token_noise() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let adapter = CodexAdapter;
    let mut session = adapter
        .connect(SessionContext {
            workspace: folder.path().into(),
            native_session_id: None,
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "codex".into(),
                executable_path: Some(peer),
                ..ProviderLaunchSpec::default()
            }),
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Compact {
            turn_id,
            custom_instructions: None,
        })
        .await
        .unwrap();

    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let event = tokio::time::timeout(remaining, session.events.recv())
            .await
            .expect("codex compact timed out")
            .expect("codex session closed prematurely");
        let done = matches!(event, ProviderEvent::TurnFinished { .. });
        events.push(event);
        if done {
            break;
        }
    }
    let _ = session.commands.send(ProviderCommand::Shutdown).await;

    assert!(
        events.iter().any(|e| matches!(
            e,
            ProviderEvent::CompactionStarted {
                turn_id: id,
                trigger: CompactionTrigger::Manual
            } if id == &turn_id
        )),
        "expected CompactionStarted, got {events:?}"
    );
    assert!(
        events.iter().any(|e| matches!(
            e,
            ProviderEvent::CompactionCompleted {
                turn_id: id,
                summary: Some(summary),
                ..
            } if id == &turn_id && summary == "Compacted Codex context."
        )),
        "expected CompactionCompleted with summary, got {events:?}"
    );
    let usages: Vec<ContextUsage> = events
        .iter()
        .filter_map(|e| match e {
            ProviderEvent::ContextUsageUpdated { usage, .. } => Some(*usage),
            _ => None,
        })
        .collect();
    assert_eq!(
        usages,
        vec![ContextUsage {
            used_tokens: 14_200,
            max_tokens: Some(258_400),
        }],
        "0-token noise must be filtered out"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, ProviderEvent::TextDelta { .. })),
        "compaction must not leak TextDelta"
    );
}

/// Verifies `account/rateLimits/updated` without `threadId` emits `QuotaWindowsUpdated`, and
/// pre-`turn/started` interrupts still dispatch `turn/interrupt` while ignoring late RPC errors.
#[tokio::test]
async fn codex_handles_threadless_rate_limits_and_early_interrupt_with_late_rpc_error() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let adapter = CodexAdapter;
    let mut session = adapter
        .connect(SessionContext {
            workspace: folder.path().into(),
            native_session_id: None,
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "codex".into(),
                executable_path: Some(peer),
                ..ProviderLaunchSpec::default()
            }),
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();

    // 1. Threadless `account/rateLimits/updated` notification must still reach `QuotaWindowsUpdated`.
    let rate_turn = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Start {
            turn_id: rate_turn,
            input: pamu_provider_api::TurnInput {
                prompt: "rate-limits".into(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                attachments: vec![],
                references: vec![],
                skills: vec![],
                handoff_context: None,
            },
        })
        .await
        .unwrap();
    let mut saw_quota = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let ev = tokio::time::timeout(remaining, session.events.recv())
            .await
            .expect("rate-limits timed out")
            .expect("codex session closed unexpectedly");
        if matches!(ev, ProviderEvent::QuotaWindowsUpdated { ref windows } if !windows.is_empty()) {
            saw_quota = true;
        }
        if matches!(ev, ProviderEvent::TurnFinished { turn_id, .. } if turn_id == rate_turn) {
            break;
        }
    }
    assert!(
        saw_quota,
        "expected QuotaWindowsUpdated from threadless notification"
    );

    // 2. Interrupt sent before `turn/started` arrives must still send `turn/interrupt` and survive a late RPC error.
    let cancel_turn = Uuid::new_v4();
    session
        .commands
        .send(ProviderCommand::Start {
            turn_id: cancel_turn,
            input: pamu_provider_api::TurnInput {
                prompt: "early-interrupt".into(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                attachments: vec![],
                references: vec![],
                skills: vec![],
                handoff_context: None,
            },
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;
    session
        .commands
        .send(ProviderCommand::Interrupt {
            turn_id: cancel_turn,
        })
        .await
        .unwrap();

    let mut events = Vec::new();
    let cancel_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let remaining = cancel_deadline.saturating_duration_since(tokio::time::Instant::now());
        let ev = tokio::time::timeout(remaining, session.events.recv())
            .await
            .expect("early-interrupt timed out")
            .expect("codex session disconnected on late interrupt RPC error");
        let done =
            matches!(ev, ProviderEvent::TurnFinished { turn_id, .. } if turn_id == cancel_turn);
        events.push(ev);
        if done {
            break;
        }
    }
    let _ = session.commands.send(ProviderCommand::Shutdown).await;
    assert!(
        events.iter().any(|e| matches!(
            e,
            ProviderEvent::TurnFinished {
                turn_id,
                status: TurnStatus::Interrupted,
                ..
            } if *turn_id == cancel_turn
        )),
        "expected Cancelled TurnFinished, got {events:?}"
    );
}

/// Verifies Codex invokes `thread/resume` whenever explicit `model_id` or `reasoning_effort`
/// resets back to `None` (`Default`) so prior per-turn overrides never stay sticky across turns.
#[tokio::test]
async fn codex_resumes_session_when_explicit_model_or_effort_resets_to_none() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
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
                provider: "codex".into(),
                executable_path: Some(peer),
                ..ProviderLaunchSpec::default()
            },
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("gpt-5.4".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let first = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    let first_json: serde_json::Value = serde_json::from_str(&first.response).unwrap();
    assert_eq!(first_json["model"], "gpt-5.4");
    assert_eq!(first_json["effort"], "high");
    assert_eq!(first_json["resumeCount"], 0);

    // Clear explicit model back to default (`None`) -> must resume to drop sticky session override.
    runtime
        .set_thread_execution_settings(thread, None, Some(None), None)
        .await
        .unwrap();
    let second = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(second.status, TurnStatus::Completed, "{:?}", second.error);
    let second_json: serde_json::Value = serde_json::from_str(&second.response).unwrap();
    assert!(second_json["model"].is_null());
    assert_eq!(second_json["effort"], "high");
    assert_eq!(second_json["resumeCount"], 1);

    // Updating effort to another explicit value does not force an unnecessary extra resume.
    runtime
        .set_thread_execution_settings(thread, None, None, Some(Some("low".into())))
        .await
        .unwrap();
    let third = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(third.status, TurnStatus::Completed, "{:?}", third.error);
    let third_json: serde_json::Value = serde_json::from_str(&third.response).unwrap();
    assert!(third_json["model"].is_null());
    assert_eq!(third_json["effort"], "low");
    assert_eq!(third_json["resumeCount"], 1);

    // Clearing explicit reasoning effort back to `None` must also resume to drop sticky effort.
    runtime
        .set_thread_execution_settings(thread, None, None, Some(None))
        .await
        .unwrap();
    let fourth = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-policy", limit).await;
    assert_eq!(fourth.status, TurnStatus::Completed, "{:?}", fourth.error);
    let fourth_json: serde_json::Value = serde_json::from_str(&fourth.response).unwrap();
    assert!(fourth_json["model"].is_null());
    assert!(fourth_json["effort"].is_null());
    assert_eq!(fourth_json["resumeCount"], 2);

    runtime.shutdown().await;
}

/// Verifies Codex emits structured `ExternalMcpEnvCollision` notices (redacting secret values)
/// when external stdio MCP servers attempt to set protected runtime vars or collide on env keys.
#[tokio::test]
async fn codex_emits_external_mcp_env_collision_notices_without_leaking_secrets() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let workspace = tempfile::tempdir().unwrap();
    let trust = SessionMcpPolicy {
        external_mcp_servers: vec![
            ResolvedExternalMcpServer {
                id: "srv-a".into(),
                name: "server_a".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec!["a.js".into()],
                    env: vec![
                        pamu_provider_api::HydratedMcpEnvEntry::secret(
                            "CODEX_HOME",
                            "hijack-home-secret",
                        ),
                        pamu_provider_api::HydratedMcpEnvEntry::secret(
                            "SHARED_SECRET",
                            "secret-alpha",
                        ),
                    ],
                },
                secret_values: vec!["hijack-home-secret".into(), "secret-alpha".into()],
            },
            ResolvedExternalMcpServer {
                id: "srv-b".into(),
                name: "server_b".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec!["b.js".into()],
                    env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                        "SHARED_SECRET",
                        "secret-beta",
                    )],
                },
                secret_values: vec!["secret-beta".into()],
            },
        ],
        ..SessionMcpPolicy::default()
    };

    let mut session = CodexAdapter
        .connect(SessionContext {
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "codex".into(),
                executable_path: Some(peer),
                ..ProviderLaunchSpec::default()
            }),
            workspace: workspace.path().to_path_buf(),
            native_session_id: None,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: trust,
        })
        .await
        .expect("Codex connect with colliding MCP env vars should succeed");

    let mut collected = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while collected.len() < 2 {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let ev = tokio::time::timeout(remaining, session.events.recv())
            .await
            .expect("timed out waiting for Codex MCP collision notices")
            .expect("Codex event channel closed unexpectedly");
        if let ProviderEvent::Notice { turn_id, notice } = ev {
            collected.push((turn_id, notice));
        }
    }

    assert_eq!(
        collected,
        vec![
            (
                None,
                ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_a".into(),
                    env_name: "CODEX_HOME".into(),
                    protected_var: true,
                }
            ),
            (
                None,
                ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_b".into(),
                    env_name: "SHARED_SECRET".into(),
                    protected_var: false,
                }
            ),
        ]
    );
    let serialized = serde_json::to_string(&collected).unwrap();
    assert!(!serialized.contains("hijack-home-secret"));
    assert!(!serialized.contains("secret-alpha"));
    assert!(!serialized.contains("secret-beta"));

    let _ = session.commands.send(ProviderCommand::Shutdown).await;
}

/// Verifies `AgentRuntime` propagates Codex `ExternalMcpEnvCollision` startup warnings end-to-end
/// into `ThreadChange::ProviderNotice` and `ThreadSnapshot.notices` without leaking secret values.
#[tokio::test]
async fn codex_runtime_propagates_external_mcp_env_collision_notices_into_thread_snapshot() {
    struct TestMcpResolver {
        resolved: HashMap<String, ResolvedExternalMcpServer>,
    }

    impl ExternalMcpResolver for TestMcpResolver {
        fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
            let mut ids: Vec<_> = self.resolved.keys().cloned().collect();
            ids.sort();
            ids.into_iter()
                .map(|id| {
                    let srv = &self.resolved[&id];
                    ExternalMcpServerConfig {
                        id: srv.id.clone(),
                        name: srv.name.clone(),
                        enabled: srv.enabled,
                        transport: ExternalMcpTransportConfig::Stdio {
                            command: "node".into(),
                            args: vec![],
                            env: vec![],
                        },
                    }
                })
                .collect()
        }

        fn resolve_for_connection(
            &self,
            server_id: &str,
        ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
            self.resolved.get(server_id).cloned().ok_or_else(|| {
                ExternalMcpResolveError::InvalidConfig(format!("missing server {server_id}"))
            })
        }

        fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
            Ok(vec![
                "hijack-home-secret".into(),
                "secret-alpha".into(),
                "secret-beta".into(),
            ])
        }
    }

    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let mut resolved = HashMap::new();
    resolved.insert(
        "srv-a".into(),
        ResolvedExternalMcpServer {
            id: "srv-a".into(),
            name: "server_a".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec!["a.js".into()],
                env: vec![
                    pamu_provider_api::HydratedMcpEnvEntry::secret(
                        "CODEX_HOME",
                        "hijack-home-secret",
                    ),
                    pamu_provider_api::HydratedMcpEnvEntry::secret("SHARED_SECRET", "secret-alpha"),
                ],
            },
            secret_values: vec!["hijack-home-secret".into(), "secret-alpha".into()],
        },
    );
    resolved.insert(
        "srv-b".into(),
        ResolvedExternalMcpServer {
            id: "srv-b".into(),
            name: "server_b".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec!["b.js".into()],
                env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                    "SHARED_SECRET",
                    "secret-beta",
                )],
            },
            secret_values: vec!["secret-beta".into()],
        },
    );

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .external_mcp_resolver(Arc::new(TestMcpResolver { resolved }))
        .build()
        .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "codex".into(),
                executable_path: Some(peer),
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
    let turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "inspect-policy",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);

    let mut broadcasted = Vec::new();
    while let Ok(ev) = sub.events.try_recv() {
        if let pamu_agent_runtime::model::ThreadChange::ProviderNotice { notice, .. } = ev.change {
            broadcasted.push(notice);
        }
    }
    let expected = vec![
        ProviderNotice::ExternalMcpEnvCollision {
            server_name: "server_a".into(),
            env_name: "CODEX_HOME".into(),
            protected_var: true,
        },
        ProviderNotice::ExternalMcpEnvCollision {
            server_name: "server_b".into(),
            env_name: "SHARED_SECRET".into(),
            protected_var: false,
        },
    ];
    assert_eq!(broadcasted, expected);
    let snap = runtime.snapshot(thread).await.unwrap();
    assert_eq!(snap.notices, expected);

    runtime.shutdown().await;
}

/// Verifies Codex `connect()` cancels promptly on `Interrupt` and `Shutdown` when `initialize` stalls.
#[tokio::test]
async fn codex_connect_open_cancels_promptly_on_interrupt_and_shutdown() {
    use pamu_provider_api::{
        ProviderCommand, ProviderEvent, ResolvedProviderLaunch, SessionContext, TurnInput,
    };

    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let adapter = CodexAdapter;

    let make_launch = || {
        let mut launch = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(peer.clone()),
            ..ProviderLaunchSpec::default()
        });
        launch
            .runtime
            .environment
            .push(("CODEX_TEST_HANG_INIT".into(), "1".into()));
        launch
    };

    // Case A: Interrupt cancels stalled connect/open handshake promptly and emits TurnFinished(Interrupted) + Disconnected.
    let mut sess_a = adapter
        .connect(SessionContext {
            workspace: folder.path().into(),
            native_session_id: None,
            launch: make_launch(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    sess_a
        .commands
        .send(ProviderCommand::Start {
            turn_id,
            input: TurnInput {
                prompt: "hello".into(),
                ..Default::default()
            },
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let started = std::time::Instant::now();
    sess_a
        .commands
        .send(ProviderCommand::Interrupt { turn_id })
        .await
        .unwrap();

    let mut saw_interrupted = false;
    let mut saw_disconnected = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, sess_a.events.recv()).await {
        match ev {
            ProviderEvent::TurnFinished {
                turn_id: tid,
                status: TurnStatus::Interrupted,
                ..
            } if tid == turn_id => saw_interrupted = true,
            ProviderEvent::Disconnected { .. } => {
                saw_disconnected = true;
                break;
            }
            _ => {}
        }
    }
    assert!(
        saw_interrupted,
        "expected TurnFinished(Interrupted) on connect cancel"
    );
    assert!(saw_disconnected, "expected Disconnected on connect cancel");
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "connect interrupt took too long: {:?}",
        started.elapsed()
    );

    // Case B: Shutdown cancels stalled connect/open handshake promptly without waiting 20 s.
    let mut sess_b = adapter
        .connect(SessionContext {
            workspace: folder.path().into(),
            native_session_id: None,
            launch: make_launch(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let shut_started = std::time::Instant::now();
    sess_b
        .commands
        .send(ProviderCommand::Shutdown)
        .await
        .unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(4), sess_b.events.recv())
        .await
        .expect("shutdown during connect must not wait 20 s")
        .expect("expected Disconnected event");
    assert!(
        matches!(ev, ProviderEvent::Disconnected { .. }),
        "expected Disconnected on connect shutdown, got: {ev:?}"
    );
    assert!(shut_started.elapsed() < Duration::from_secs(4));
}

/// Verifies Codex mid-session 20 s `thread/resume` cancels promptly on `Interrupt` and `Shutdown`.
#[tokio::test]
async fn codex_mid_session_thread_resume_cancels_promptly_on_interrupt_and_shutdown() {
    use pamu_provider_api::{
        ProviderCommand, ProviderEvent, ResolvedProviderLaunch, SessionContext, TurnInput,
    };

    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let adapter = CodexAdapter;

    let make_launch = || {
        let mut launch = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "codex".into(),
            executable_path: Some(peer.clone()),
            ..ProviderLaunchSpec::default()
        });
        launch
            .runtime
            .environment
            .push(("CODEX_TEST_HANG_RESUME".into(), "1".into()));
        launch
    };

    // Helper: open a session and finish Turn 1 in Ask mode so Turn 2 in AutoEdit triggers `thread/resume`.
    let mut sess = adapter
        .connect(SessionContext {
            workspace: folder.path().into(),
            native_session_id: None,
            launch: make_launch(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let turn1 = Uuid::new_v4();
    sess.commands
        .send(ProviderCommand::Start {
            turn_id: turn1,
            input: TurnInput {
                prompt: "hello".into(),
                ..Default::default()
            },
        })
        .await
        .unwrap();
    let t1_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while let Ok(Some(ev)) = tokio::time::timeout_at(t1_deadline, sess.events.recv()).await {
        if matches!(
            ev,
            ProviderEvent::TurnFinished {
                turn_id,
                status: TurnStatus::Completed,
                ..
            } if turn_id == turn1
        ) {
            break;
        }
    }

    // Turn 2 switches permission mode (Ask -> AutoEdit) triggering hanging `thread/resume`.
    let turn2 = Uuid::new_v4();
    let input2 = TurnInput {
        prompt: "second".into(),
        permission_mode: PermissionMode::AutoEdit,
        ..Default::default()
    };
    sess.commands
        .send(ProviderCommand::Start {
            turn_id: turn2,
            input: input2,
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let started = std::time::Instant::now();
    sess.commands
        .send(ProviderCommand::Interrupt { turn_id: turn2 })
        .await
        .unwrap();

    let mut saw_interrupted = false;
    let mut saw_disconnected = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, sess.events.recv()).await {
        match ev {
            ProviderEvent::TurnFinished {
                turn_id,
                status: TurnStatus::Interrupted,
                ..
            } if turn_id == turn2 => saw_interrupted = true,
            ProviderEvent::Disconnected { .. } => {
                saw_disconnected = true;
                break;
            }
            _ => {}
        }
    }
    assert!(
        saw_interrupted,
        "expected TurnFinished(Interrupted) during thread/resume"
    );
    assert!(
        saw_disconnected,
        "expected Disconnected after cancelling hung thread/resume"
    );
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "thread/resume interrupt took too long: {:?}",
        started.elapsed()
    );
}
