//! ACP work package replay: permission approval, cancellation, structured events, native session
//! resume, crash recovery, AND parallel generic ACP multi-instance local commands with honest
//! dynamic capability negotiation and environment injection.

use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::Arc,
    time::Duration,
};

use pamu_adapter_acp::AcpAdapter;
use pamu_agent_runtime::{
    attachments::{StageAttachmentInput, StagedAttachment},
    model::{CreateThread, ThreadChange, TurnItem},
};
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, FailureCategory, Interaction, InteractionReply,
    PermissionMode, PlanStepStatus, ProviderAccentColor, ProviderAdapter, ProviderConfig,
    ProviderLaunchSpec, QuestionAnswer, ResolvedProviderInstance, ResolvedProviderLaunch,
    ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource,
    TurnInput, TurnStatus,
};
use pamu_runtime_testing::{
    MapInstanceResolver, crash_scenarios, next_change, protocol_round_trip,
    reopen_runtime_with_resolver, send_complete,
};
use tokio::time::timeout;
use uuid::Uuid;

/// Builds a `ProviderLaunchSpec` targeting the generic ACP `local` fixture with literal `args`.
fn generic_acp_settings(peer: &Path, instance_id: &str, args: Vec<&str>) -> ProviderLaunchSpec {
    ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some(instance_id.into()),
        executable_path: Some(peer.to_path_buf()),
        server_url: None,
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Local,
            command_path: Some(peer.to_string_lossy().into_owned()),
            command_args: args.into_iter().map(str::to_string).collect(),
            ..AcpInstanceConfig::default()
        })),
    }
}

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn acp_round_trips_permissions_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    protocol_round_trip(Arc::new(AcpAdapter::generic()), &peer).await;
    crash_scenarios(Arc::new(AcpAdapter::generic()), &peer).await;
}

/// Verifies ACP structured events: thought chunks closing on transition, tool_call/tool_call_update
/// lifecycles with cumulative output diffing, plan updates, and JSON-RPC error failure classification.
#[tokio::test]
async fn acp_replays_structured_events_plans_and_failures() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-structured", vec![]),
            instance_id: Some("acp-structured".into()),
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
    assert_eq!(turn.response, "ACP structured done.");

    // Reasoning chunks must combine into one completed reasoning item.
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
    assert_eq!(reasonings, vec!["Planning ACP steps."]);

    let mut tools = HashMap::new();
    for item in &turn.items {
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
                            error.clone(),
                        )
                    )
                    .is_none(),
                "Duplicate tool call item for {call_id}"
            );
        }
    }

    assert_eq!(tools["acp-cmd-ok"].0, ToolKind::Command);
    assert_eq!(tools["acp-cmd-ok"].1, ToolCallStatus::Completed);
    assert_eq!(tools["acp-cmd-ok"].2.as_deref(), Some("bun test"));
    assert_eq!(tools["acp-cmd-ok"].3.as_deref(), Some("line 1\nline 2\n"));
    assert_eq!(tools["acp-cmd-ok"].5, Some(0));

    assert_eq!(tools["acp-cmd-fail"].0, ToolKind::Command);
    assert_eq!(tools["acp-cmd-fail"].1, ToolCallStatus::Failed);
    assert_eq!(tools["acp-cmd-fail"].5, Some(1));
    assert_eq!(tools["acp-cmd-fail"].6.as_deref(), Some("boom"));

    assert_eq!(tools["acp-read-1"].0, ToolKind::FileRead);
    assert_eq!(tools["acp-read-1"].4.as_deref(), Some("[workspace]"));

    assert_eq!(tools["acp-edit-1"].0, ToolKind::FileChange);
    assert!(
        tools["acp-edit-1"]
            .4
            .as_deref()
            .unwrap_or("")
            .contains("main.rs")
    );

    assert_eq!(tools["acp-search-1"].0, ToolKind::Search);
    assert_eq!(tools["acp-web-1"].0, ToolKind::Web);
    assert_eq!(tools["acp-web-1"].4.as_deref(), Some("Docs body"));
    assert_eq!(tools["acp-mcp-1"].0, ToolKind::Mcp);

    // Plan update persisted on thread snapshot, and negotiated `tool_progress` flipped to true.
    let snap = runtime.snapshot(thread).await.unwrap();
    assert_eq!(snap.capabilities.map(|c| c.tool_progress), Some(true));
    let plan = snap
        .plan
        .expect("Expected thread execution plan from ACP plan update");
    assert_eq!(plan.steps.len(), 3);
    assert_eq!(plan.steps[0].content, "Read config");
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].content, "Run tests");
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);
    assert_eq!(plan.steps[2].content, "Report status");
    assert_eq!(plan.steps[2].status, PlanStepStatus::Pending);

    // JSON-RPC AuthRequired (-32000) maps to Auth / non-retryable.
    let failed = send_complete(&runtime, thread, Uuid::new_v4(), "fail", limit).await;
    assert_eq!(failed.status, TurnStatus::Failed);
    let failure = failed.failure.expect("Expected structured FailureDetail");
    assert_eq!(failure.category, FailureCategory::Auth);
    assert_eq!(failure.code.as_deref(), Some("-32000"));
    assert!(!failure.retryable);
    assert!(failure.summary.contains("Authentication required"));

    runtime.shutdown().await;
}

/// Verifies ACP client-side permission gate across all 4 permission modes:
/// `read_only` switches to advertised `plan` mode, auto-allows `read`, and hard-rejects `edit`/`execute`;
/// `auto_edit` auto-allows in-workspace `edit` while prompting out-of-workspace `edit` and `execute`;
/// `full_access` auto-allows writes and `execute`.
#[tokio::test]
async fn acp_enforces_client_permission_gate_and_workspace_realpath_boundary() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let workspace = folder.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(25);

    // 1. ReadOnly: switches session mode to `plan`, auto-allows `read`, hard-rejects `edit` and `execute`.
    let ro_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-ro", vec![]),
            instance_id: Some("acp-ro".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let ro_read = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-read", limit).await;
    let ro_read_json: serde_json::Value = serde_json::from_str(&ro_read.response).unwrap();
    assert_eq!(ro_read_json["mode"], "plan");
    assert_eq!(ro_read_json["outcome"]["optionId"], "allow_once");

    let ro_edit = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-edit-in", limit).await;
    let ro_edit_json: serde_json::Value = serde_json::from_str(&ro_edit.response).unwrap();
    assert_eq!(ro_edit_json["outcome"]["optionId"], "reject_once");

    let ro_exec = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-exec", limit).await;
    let ro_exec_json: serde_json::Value = serde_json::from_str(&ro_exec.response).unwrap();
    assert_eq!(ro_exec_json["outcome"]["optionId"], "reject_once");

    // 2. AutoEdit: auto-allows in-workspace `edit`, prompts for out-of-workspace `edit` and `execute`.
    let auto_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-auto", vec![]),
            instance_id: Some("acp-auto".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let auto_in = send_complete(&runtime, auto_thread, Uuid::new_v4(), "perm-edit-in", limit).await;
    let auto_in_json: serde_json::Value = serde_json::from_str(&auto_in.response).unwrap();
    assert_eq!(auto_in_json["outcome"]["optionId"], "allow_once");

    // Out-of-workspace edit must open an InteractionOpened prompt for explicit user decision.
    let mut sub = runtime.subscribe(auto_thread).await.unwrap();
    let out_turn = Uuid::new_v4();
    runtime
        .send(auto_thread, out_turn, "perm-edit-out".into())
        .await
        .unwrap();
    let mut prompted_out = false;
    timeout(limit, async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            match ev.change {
                ThreadChange::InteractionOpened { request } if request.turn_id == out_turn => {
                    prompted_out = true;
                    runtime
                        .respond(
                            auto_thread,
                            request.id,
                            InteractionReply::Choose {
                                option_id: "reject_once".into(),
                            },
                        )
                        .await
                        .unwrap();
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == out_turn && status.is_terminal() => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(
        prompted_out,
        "AutoEdit must prompt for out-of-workspace edit"
    );

    // Execute in AutoEdit must also prompt the user.
    let exec_turn = Uuid::new_v4();
    runtime
        .send(auto_thread, exec_turn, "perm-exec".into())
        .await
        .unwrap();
    let mut prompted_exec = false;
    timeout(limit, async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            match ev.change {
                ThreadChange::InteractionOpened { request } if request.turn_id == exec_turn => {
                    prompted_exec = true;
                    runtime
                        .respond(
                            auto_thread,
                            request.id,
                            InteractionReply::Choose {
                                option_id: "allow_once".into(),
                            },
                        )
                        .await
                        .unwrap();
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == exec_turn && status.is_terminal() => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(prompted_exec, "AutoEdit must prompt for execute tool calls");

    // 3. FullAccess: auto-allows both out-of-workspace edit and execute without prompting.
    let full_thread = runtime
        .create_thread(CreateThread {
            workspace,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-full", vec![]),
            instance_id: Some("acp-full".into()),
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let full_exec = send_complete(&runtime, full_thread, Uuid::new_v4(), "perm-exec", limit).await;
    let full_exec_json: serde_json::Value = serde_json::from_str(&full_exec.response).unwrap();
    assert_eq!(full_exec_json["outcome"]["optionId"], "allow_once");

    runtime.shutdown().await;
}

/// Verifies ACP on-demand catalog discovery (models, thought levels, and `available_commands_update`),
/// `session/set_config_option` model/effort switching, and verbatim `/<cmd> [args]` passthrough.
#[tokio::test]
async fn acp_discovers_catalog_switches_config_options_and_passes_slash_commands_verbatim() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(25);
    let settings = generic_acp_settings(&peer, "acp-catalog", vec!["--image-cap"]);

    // 1. On-demand catalog probe reads models/efforts from `configOptions` + `available_commands_update`.
    let catalog = runtime
        .list_provider_catalog(settings.clone(), folder.path().into(), false)
        .await
        .unwrap();
    assert!(!catalog.stale);
    assert!(catalog.error.is_none());
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(model_ids, vec!["gemini-2.5-pro", "gemini-2.5-flash"]);
    assert!(catalog.models[0].supports_vision);
    assert_eq!(
        catalog.models[0].effort_levels,
        vec!["low", "medium", "high"]
    );
    let cmd_names: Vec<&str> = catalog
        .slash_commands
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(cmd_names, vec!["plan", "review"]);
    assert_eq!(
        catalog.slash_commands[0].argument_hint.as_deref(),
        Some("<goal>")
    );

    // 2. Session applies model + reasoning effort via `session/set_config_option` and passes `/plan` verbatim.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings,
            instance_id: Some("acp-catalog".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("gemini-2.5-flash".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let configured = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(
        configured.status,
        TurnStatus::Completed,
        "{:?}",
        configured.error
    );
    let config_json: serde_json::Value = serde_json::from_str(&configured.response).unwrap();
    assert_eq!(config_json["model"], "gemini-2.5-flash");
    assert_eq!(config_json["thought"], "high");

    // 3. Switching model and reasoning effort back to Default (`None`) restores the session's initial defaults.
    runtime
        .set_thread_execution_settings(thread, None, Some(None), Some(None))
        .await
        .unwrap();
    let reset = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(reset.status, TurnStatus::Completed, "{:?}", reset.error);
    let reset_json: serde_json::Value = serde_json::from_str(&reset.response).unwrap();
    assert_eq!(reset_json["model"], "gemini-2.5-pro");
    assert_eq!(reset_json["thought"], "medium");

    // 4. Switching back to an explicit non-default model/effort continues to work on the same live session.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.5-flash".into())),
            Some(Some("low".into())),
        )
        .await
        .unwrap();
    let switched_again =
        send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(
        switched_again.status,
        TurnStatus::Completed,
        "{:?}",
        switched_again.error
    );
    let again_json: serde_json::Value = serde_json::from_str(&switched_again.response).unwrap();
    assert_eq!(again_json["model"], "gemini-2.5-flash");
    assert_eq!(again_json["thought"], "low");

    let slash_turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "/plan refactor auth",
        limit,
    )
    .await;
    assert_eq!(slash_turn.status, TurnStatus::Completed);
    assert_eq!(slash_turn.response, "VERBATIM:/plan refactor auth");

    runtime.shutdown().await;
}

/// Verifies ACP attachment delivery under both `promptCapabilities.image = true` and `false`
/// using two distinct generic ACP `local` instances configured via literal `commandArgs`.
#[tokio::test]
async fn acp_negotiates_image_capability_and_degrades_when_unsupported() {
    const TINY_PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();
    let runtime = services.runtime;
    let limit = Duration::from_secs(25);

    let pdf_path = folder.path().join("doc.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n<< /Type /Page >>\n").unwrap();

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

    // Case 1: Agent advertises `promptCapabilities.image = true` -> sends Text + Image, PDF stays path-only.
    let img_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-img", vec!["--image-cap"]),
            instance_id: Some("acp-img".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let s_img1 = services
        .attachments
        .stage(
            img_thread.to_string(),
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
    let s_pdf1 = services
        .attachments
        .stage(
            img_thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: pdf_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let turn1 = Uuid::new_v4();
    runtime
        .send_turn(
            img_thread,
            turn1,
            TurnInput {
                prompt: "/inspect-attachments acp-with-img".into(),
                attachments: vec![to_meta(&s_img1), to_meta(&s_pdf1)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    let res1 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(img_thread).await.unwrap();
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
    assert_eq!(res1.status, TurnStatus::Completed, "{:?}", res1.error);
    let json1: serde_json::Value = serde_json::from_str(&res1.response).unwrap();
    let blocks1 = json1["blocks"].as_array().unwrap();
    assert_eq!(
        blocks1.len(),
        2,
        "expected Text + Image blocks when image cap is true"
    );
    let text1 = blocks1[0]["text"].as_str().unwrap();
    assert!(text1.starts_with("/inspect-attachments acp-with-img"));
    assert!(text1.contains("shot.png"));
    assert!(text1.contains("doc.pdf"));
    assert_eq!(blocks1[1]["type"], "image");
    assert_eq!(blocks1[1]["mimeType"], "image/png");
    assert!(blocks1[1]["dataLen"].as_u64().unwrap() > 0);

    // Case 2: Agent advertises `promptCapabilities.image = false` -> image degrades to path-only Text block.
    let no_img_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-no-img", vec![]),
            instance_id: Some("acp-no-img".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let s_img2 = services
        .attachments
        .stage(
            no_img_thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "shot2.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(
            no_img_thread,
            turn2,
            TurnInput {
                prompt: "/inspect-attachments acp-no-img".into(),
                attachments: vec![to_meta(&s_img2)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    let res2 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(no_img_thread).await.unwrap();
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
    assert_eq!(res2.status, TurnStatus::Completed, "{:?}", res2.error);
    let json2: serde_json::Value = serde_json::from_str(&res2.response).unwrap();
    let blocks2 = json2["blocks"].as_array().unwrap();
    assert_eq!(
        blocks2.len(),
        1,
        "expected text-only block when image cap is false"
    );
    let text2 = blocks2[0]["text"].as_str().unwrap();
    assert!(text2.starts_with("/inspect-attachments acp-no-img"));
    assert!(text2.contains("shot2.png"));

    runtime.shutdown().await;
}

/// End-to-end acceptance test running TWO parallel generic ACP `local` instances under the single
/// `acp` driver with distinct literal args and injected env vars, verifying honest dynamic capability
/// negotiation (minimal instance never fakes unsupported caps; rich instance reports real caps),
/// streaming, approval, interrupt, and restart resume.
#[tokio::test]
async fn generic_acp_supports_parallel_local_instances_with_dynamic_capabilities_and_env() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let limit = Duration::from_secs(25);

    let mut minimal_runtime_settings = ResolvedProviderLaunch::from_spec(generic_acp_settings(
        &peer,
        "acp-alpha",
        vec!["--no-resume", "--no-config", "--no-modes", "--no-commands"],
    ));
    minimal_runtime_settings
        .runtime
        .environment
        .push(("ACP_TEST_TAG".into(), "alpha-isolated".into()));
    minimal_runtime_settings.runtime.config_fingerprint = Some("fp-alpha".into());

    let mut rich_runtime_settings = ResolvedProviderLaunch::from_spec(generic_acp_settings(
        &peer,
        "acp-beta",
        vec!["--image-cap", "--custom-arg with space"],
    ));
    rich_runtime_settings
        .runtime
        .environment
        .push(("ACP_TEST_TAG".into(), "beta-isolated".into()));
    rich_runtime_settings.runtime.config_fingerprint = Some("fp-beta".into());

    let resolver = Arc::new(MapInstanceResolver::new(vec![
        ResolvedProviderInstance {
            instance_id: "acp-alpha".into(),
            display_name: "Alpha Minimal ACP".into(),
            accent_color: Some(ProviderAccentColor::Slate),
            enabled: true,
            sanitized_spec: minimal_runtime_settings.spec.clone(),
            runtime_launch: minimal_runtime_settings,
        },
        ResolvedProviderInstance {
            instance_id: "acp-beta".into(),
            display_name: "Beta Rich ACP".into(),
            accent_color: Some(ProviderAccentColor::Cyan),
            enabled: true,
            sanitized_spec: rich_runtime_settings.spec.clone(),
            runtime_launch: rich_runtime_settings,
        },
    ]));

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter.clone()])
        .instance_resolver(resolver.clone())
        .build()
        .unwrap();

    // 1. Create two threads bound to two distinct generic ACP local instances in parallel.
    let alpha_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("acp"),
            instance_id: Some("acp-alpha".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let beta_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("acp"),
            instance_id: Some("acp-beta".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    assert_eq!(alpha_thread.instance_id, "acp-alpha");
    assert_eq!(
        alpha_thread.instance_display_name.as_deref(),
        Some("Alpha Minimal ACP")
    );
    assert_eq!(beta_thread.instance_id, "acp-beta");
    assert_eq!(
        beta_thread.instance_display_name.as_deref(),
        Some("Beta Rich ACP")
    );

    // 2. Alpha runs `inspect-env` -> verifies env injection AND minimal negotiated capabilities (no fake caps!).
    let alpha_turn = send_complete(
        &runtime,
        alpha_thread.id,
        Uuid::new_v4(),
        "inspect-env",
        limit,
    )
    .await;
    assert_eq!(
        alpha_turn.status,
        TurnStatus::Completed,
        "{:?}",
        alpha_turn.error
    );
    let alpha_env: serde_json::Value = serde_json::from_str(&alpha_turn.response).unwrap();
    assert_eq!(alpha_env["tag"], "alpha-isolated");
    let alpha_caps = runtime
        .snapshot(alpha_thread.id)
        .await
        .unwrap()
        .capabilities
        .expect("expected negotiated capabilities on alpha snapshot");
    assert!(alpha_caps.text_streaming);
    assert!(alpha_caps.approval);
    assert!(alpha_caps.interrupt);
    assert!(!alpha_caps.resume, "alpha must not fake resume");
    assert!(!alpha_caps.image_inline, "alpha must not fake image_inline");
    assert!(
        !alpha_caps.model_catalog,
        "alpha must not fake model_catalog"
    );
    assert!(
        !alpha_caps.slash_commands,
        "alpha must not fake slash_commands"
    );
    assert!(
        !alpha_caps.hot_switch_model,
        "alpha must not fake hot_switch_model"
    );
    assert!(
        !alpha_caps.hot_switch_permission,
        "alpha must not fake hot_switch_permission"
    );
    assert!(
        !alpha_caps.tool_progress,
        "alpha must not fake tool_progress"
    );

    // 3. Beta runs `inspect-env` -> verifies literal arg with spaces preserved + isolated env + rich negotiated caps!
    let beta_turn = send_complete(
        &runtime,
        beta_thread.id,
        Uuid::new_v4(),
        "inspect-env",
        limit,
    )
    .await;
    assert_eq!(
        beta_turn.status,
        TurnStatus::Completed,
        "{:?}",
        beta_turn.error
    );
    let beta_env: serde_json::Value = serde_json::from_str(&beta_turn.response).unwrap();
    assert_eq!(beta_env["tag"], "beta-isolated");
    let beta_argv: Vec<&str> = beta_env["argv"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        beta_argv.contains(&"--custom-arg with space"),
        "literal commandArgs with spaces must not be shell-split: {beta_argv:?}"
    );
    let beta_caps = runtime
        .snapshot(beta_thread.id)
        .await
        .unwrap()
        .capabilities
        .expect("expected negotiated capabilities on beta snapshot");
    assert!(beta_caps.resume);
    assert!(beta_caps.image_inline);
    assert!(beta_caps.model_catalog);
    assert!(beta_caps.slash_commands);
    assert!(beta_caps.hot_switch_model);
    assert!(beta_caps.hot_switch_permission);

    // 4. Beta completes approval, interrupt, and restart resume cleanly.
    let mut sub = runtime.subscribe(beta_thread.id).await.unwrap();
    let approve_turn = Uuid::new_v4();
    runtime
        .send(beta_thread.id, approve_turn, "approve".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |ev| {
        matches!(ev, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    runtime
        .respond(
            beta_thread.id,
            request.id,
            InteractionReply::Choose {
                option_id: "allow_once".into(),
            },
        )
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request: choice } = next_change(&mut sub, limit, |ev| {
        matches!(ev, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    let Interaction::Question { questions } = choice.interaction else {
        panic!("expected user-choice ACP prompt to surface as Interaction::Question");
    };
    assert_eq!(questions.len(), 1);
    assert_eq!(questions[0].prompt, "Which fixture?");
    runtime
        .respond(
            beta_thread.id,
            choice.id,
            InteractionReply::Answer {
                answers: BTreeMap::from([(
                    questions[0].id.clone(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["blue".into()],
                    },
                )]),
            },
        )
        .await
        .unwrap();
    next_change(&mut sub, limit, |ev| {
        matches!(
            ev,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;

    let interrupted = Uuid::new_v4();
    runtime
        .send(beta_thread.id, interrupted, "interrupt".into())
        .await
        .unwrap();
    runtime
        .interrupt(beta_thread.id, interrupted)
        .await
        .unwrap();
    next_change(&mut sub, limit, |ev| {
        matches!(
            ev,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;

    runtime.shutdown().await;
    drop(runtime);

    // Restart runtime and resume beta's native session.
    let reopened = reopen_runtime_with_resolver(&database, adapter, resolver).await;
    let resumed = send_complete(&reopened, beta_thread.id, Uuid::new_v4(), "resume", limit).await;
    assert_eq!(resumed.status, TurnStatus::Completed);
    assert_eq!(resumed.response, "resumed");
    reopened.shutdown().await;
}

/// Verifies generic ACP sends `authenticate` after `initialize` when `authMethodId` is configured
/// and merges deduplicated `customModels` into the discovered model catalog.
#[tokio::test]
async fn acp_wires_authenticate_method_id_and_merges_custom_models() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());

    let settings = ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some("acp-auth".into()),
        executable_path: Some(peer.to_path_buf()),
        server_url: None,
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Local,
            command_path: Some(peer.to_string_lossy().into_owned()),
            command_args: vec![],
            auth_method_id: Some("oauth-token".into()),
            custom_models: vec![
                pamu_provider_api::CustomModelConfig {
                    id: "gemini-2.5-pro".into(),
                    ..Default::default()
                },
                pamu_provider_api::CustomModelConfig {
                    id: "custom-local-llm".into(),
                    ..Default::default()
                },
            ],
            ..AcpInstanceConfig::default()
        })),
    };

    // 1. Verify `list_catalog` authenticates cleanly and merges custom models deduplicated.
    let catalog = adapter
        .list_catalog(
            folder.path().into(),
            ResolvedProviderLaunch::from_spec(settings.clone()),
        )
        .await
        .expect("expected ACP catalog probe to succeed");
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert!(model_ids.contains(&"gemini-2.5-pro"), "{model_ids:?}");
    assert!(model_ids.contains(&"custom-local-llm"), "{model_ids:?}");
    assert_eq!(
        model_ids
            .iter()
            .filter(|id| id.eq_ignore_ascii_case("gemini-2.5-pro"))
            .count(),
        1
    );

    // 2. Verify live session handshake sends `authenticate` with the configured `authMethodId`.
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings,
            instance_id: Some("acp-auth".into()),
            permission_mode: None,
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
        "inspect-auth",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    let payload: serde_json::Value = serde_json::from_str(&turn.response).unwrap();
    assert_eq!(payload["authMethodId"], "oauth-token");
    runtime.shutdown().await;
}

/// Verifies ACP child stderr crashes surface a 4 KiB redacted snippet and oversized > 4 MiB stdout lines
/// fail cleanly without buffering unboundedly.
#[tokio::test]
async fn acp_rejects_oversized_line_and_captures_redacted_crash_stderr() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(20);

    // 1. Subprocess crash writing stderr containing secrets captures redacted stderr tail.
    let crash_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-stderr-crash", vec![]),
            instance_id: Some("acp-stderr-crash".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let crash_turn = send_complete(
        &runtime,
        crash_thread,
        Uuid::new_v4(),
        "crash-stderr-secret",
        limit,
    )
    .await;
    assert_eq!(crash_turn.status, TurnStatus::Failed);
    let crash_error = crash_turn.error.unwrap_or_default();
    assert!(
        crash_error.contains("stderr") && crash_error.contains("acp-crash-marker"),
        "expected redacted stderr snippet in turn failure, got: {crash_error}"
    );
    assert!(
        !crash_error.contains("tok-acp-secret-999")
            && !crash_error.contains("sk-ant-api03-abcdefghijklmnop123456"),
        "ACP crash error leaked stderr secrets: {crash_error}"
    );

    // 2. Subprocess emitting > 4 MiB single JSON line disconnects cleanly with line-limit error.
    let oversized_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: generic_acp_settings(&peer, "acp-oversized", vec![]),
            instance_id: Some("acp-oversized".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let oversized_turn = send_complete(
        &runtime,
        oversized_thread,
        Uuid::new_v4(),
        "oversized-line",
        limit,
    )
    .await;
    assert_eq!(oversized_turn.status, TurnStatus::Failed);
    let oversized_error = oversized_turn.error.unwrap_or_default();
    assert!(
        oversized_error.contains("4194304") || oversized_error.contains("output line exceeded"),
        "expected 4 MiB single-line rejection error, got: {oversized_error}"
    );

    runtime.shutdown().await;
}
