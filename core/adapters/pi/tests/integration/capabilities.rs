//! Integration tests for Pi adapter baseline capabilities, custom launch_args validation,
//! model catalog & hot-switching, slash commands, attachments, structured tool/reasoning events,
//! 4-tier permission enforcement via the real embedded extension, and native session file resume.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_adapter_pi::PiAdapter;
use pamu_agent_runtime::{AgentRuntime, model::CreateThread};
use pamu_provider_api::{
    PermissionMode, PiInstanceConfig, ProviderAdapter, ProviderConfig, ProviderLaunchSpec,
    ProviderStatus, ResolvedProviderLaunch, ResolvedRuntimeContext, TurnStatus,
};
use pamu_runtime_testing::{crash_scenarios, protocol_round_trip, reopen_runtime, send_complete};
use serde_json::Value;
use uuid::Uuid;

/// Returns the absolute path to the full-featured Pi RPC Node fixture script.
fn fixture_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pi-rpc.mjs")
}

/// Builds `ResolvedProviderLaunch` targeting the Pi fixture with optional `launch_args`,
/// `custom_models`, and hydrated runtime environment variables.
fn pi_settings(
    launch_args: Option<&str>,
    custom_models: Vec<pamu_provider_api::CustomModelConfig>,
    env_vars: Vec<(&str, &str)>,
) -> ResolvedProviderLaunch {
    let fixture = fixture_path();
    ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "pi".into(),
            instance_id: Some("pi-test".into()),
            executable_path: None,
            server_url: None,
            provider_config: Some(ProviderConfig::Pi(PiInstanceConfig {
                binary_path: Some(fixture.to_string_lossy().into_owned()),
                launch_args: launch_args.map(str::to_string),
                custom_models,
            })),
        },
        runtime: ResolvedRuntimeContext {
            environment: env_vars
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            ..ResolvedRuntimeContext::default()
        },
    }
}

/// Verifies valid custom `launch_args`, `PiInstanceConfig.binary_path`, and instance `environment`
/// are forwarded to both `probe()` and `connect()`, while reserved flags are rejected upfront.
#[tokio::test]
async fn validates_launch_args_and_forwards_custom_args_and_env() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);

    // 1. Valid launch_args + binary_path + environment succeed in probe().
    let valid_settings = pi_settings(
        Some("--provider openrouter --model=anthropic/claude-3.7-sonnet --thinking high --verbose"),
        vec![],
        vec![("PAMU_TEST_ENV_MARKER", "env-ok")],
    );
    let status = adapter.probe(valid_settings.clone()).await;
    match status {
        ProviderStatus::Available { version, .. } => {
            assert_eq!(version, "1.4.0-env-ok");
        }
        ProviderStatus::Unavailable { reason, .. } => {
            panic!("expected Pi probe to succeed, got unavailable: {reason}");
        }
    }

    // 2. Reserved and malformed launch_args are rejected in probe() with structured diagnostics
    //    and in connect() before spawning Pi.
    for bad_args in [
        "--mode text",
        "--mode=json",
        "--no-extensions",
        "-ne",
        "--session /tmp/other.jsonl",
        "--no-session",
        "--continue",
        "-c",
        "--resume",
        "-r",
        "--print",
        "-p",
        "--version",
        "-v",
        "--help",
        "-h",
        "--provider openrouter",
        "--model",
        "-- positional",
        "unexpected-prompt",
        "--system-prompt \"unterminated",
    ] {
        let bad_settings = pi_settings(Some(bad_args), vec![], vec![]);
        let probe_status = adapter.probe(bad_settings.clone()).await;
        match probe_status {
            ProviderStatus::Unavailable {
                kind: _,
                reason,
                diagnostics,
            } => {
                assert!(
                    !reason.is_empty(),
                    "expected clear error message for bad launch_args `{bad_args}`"
                );
                let items =
                    diagnostics.expect("expected structured diagnostic for bad launch_args");
                assert!(
                    items.iter().any(|item| item.code
                        == pamu_provider_api::ProviderDiagnosticCode::PiInvalidLaunchArgs),
                    "expected PiInvalidLaunchArgs diagnostic for `{bad_args}`, got {items:?}"
                );
            }
            ProviderStatus::Available { .. } => {
                panic!("expected probe to reject reserved/invalid launch_args `{bad_args}`");
            }
        }

        let connect_result = adapter
            .connect(pamu_provider_api::SessionContext {
                workspace: std::env::temp_dir(),
                launch: bad_settings,
                native_session_id: None,
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
                workspace_trust: Default::default(),
            })
            .await;
        assert!(
            connect_result.is_err(),
            "expected connect() to reject bad launch_args `{bad_args}`"
        );
    }

    // 3. Real AgentRuntime forwards validated launch_args and hydrated environment into spawned Pi.
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone()])
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: valid_settings.spec.clone(),
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Note: create_thread strips runtime.environment (since no resolver is attached), so also verify
    // launch_args forwarding through AgentRuntime AND environment forwarding through direct connect().
    let turn = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "inspect-launch",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    let parsed: Value = serde_json::from_str(&turn.response).unwrap();
    let spawned_args: Vec<&str> = parsed["args"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(spawned_args.windows(2).any(|w| w == ["--mode", "rpc"]));
    assert!(
        spawned_args
            .windows(2)
            .any(|w| w == ["--provider", "openrouter"])
    );
    assert!(
        spawned_args
            .windows(2)
            .any(|w| w == ["--model", "anthropic/claude-3.7-sonnet"])
    );
    assert!(spawned_args.windows(2).any(|w| w == ["--thinking", "high"]));
    assert!(spawned_args.contains(&"--verbose"));
    assert_eq!(parsed["permissionMode"].as_str(), Some("read_only"));

    runtime.shutdown().await;

    // Verify hydrated `runtime.environment` reaches the spawned Pi process on connect().
    let mut session = adapter
        .connect(pamu_provider_api::SessionContext {
            workspace: dir.path().into(),
            launch: valid_settings,
            native_session_id: None,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    session
        .commands
        .send(pamu_provider_api::ProviderCommand::Start {
            turn_id,
            input: pamu_provider_api::TurnInput {
                prompt: "inspect-launch".into(),
                permission_mode: PermissionMode::Ask,
                ..Default::default()
            },
        })
        .await
        .unwrap();
    let mut response_text = String::new();
    while let Some(event) = session.events.recv().await {
        match event {
            pamu_provider_api::ProviderEvent::TextDelta { text, .. } => {
                response_text.push_str(&text);
            }
            pamu_provider_api::ProviderEvent::TurnFinished { status, .. } => {
                assert_eq!(status, TurnStatus::Completed);
                break;
            }
            _ => {}
        }
    }
    let direct: Value = serde_json::from_str(&response_text).unwrap();
    assert_eq!(direct["envMarker"].as_str(), Some("env-ok"));
    assert_eq!(direct["permissionMode"].as_str(), Some("ask"));
    let _ = session
        .commands
        .send(pamu_provider_api::ProviderCommand::Shutdown)
        .await;
}

/// Verifies Pi advertises baseline capabilities, discovers models (including multi-slash
/// provider/model IDs, thinking levels, vision, and custom models) and non-skill slash commands
/// plus synthesized `/compact`, and hot-switches models/thinking levels and `/compact` in-session.
#[tokio::test]
async fn discovers_catalog_and_hot_switches_models_and_compact() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let caps = adapter.description().capabilities;
    assert!(caps.text_streaming);
    assert!(caps.tool_progress);
    assert!(caps.interrupt);
    assert!(caps.approval);
    assert!(caps.question);
    assert!(caps.resume);
    assert!(caps.image_inline);
    assert!(!caps.pdf_inline);
    assert!(caps.max_inline_attachment_bytes.is_some());
    assert!(caps.max_inline_total_bytes.is_some());
    assert!(caps.model_catalog);
    assert!(caps.slash_commands);
    assert!(caps.hot_switch_model);
    assert!(!caps.hot_switch_permission);

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone()])
        .build()
        .unwrap();
    let settings = pi_settings(
        None,
        vec![
            pamu_provider_api::CustomModelConfig {
                id: "custom/local-coder".into(),
                ..Default::default()
            },
            pamu_provider_api::CustomModelConfig {
                id: "anthropic/claude-sonnet-4".into(),
                ..Default::default()
            },
        ],
        vec![],
    );

    // 1. Discover catalog via AgentRuntime::list_provider_catalog.
    let snapshot = runtime
        .list_provider_catalog(settings.spec.clone(), dir.path().into(), true)
        .await
        .unwrap();
    assert!(snapshot.error.is_none(), "{:?}", snapshot.error);
    let model_ids: Vec<&str> = snapshot.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        model_ids,
        vec![
            "anthropic/claude-sonnet-4",
            "openrouter/anthropic/claude-3.7-sonnet",
            "corp/proxy/google/gemini-2.5-pro",
            "custom/local-coder",
        ]
    );
    let claude = &snapshot.models[0];
    assert!(claude.supports_vision);
    assert_eq!(
        claude.effort_levels,
        vec!["off", "minimal", "low", "medium", "high", "xhigh"]
    );
    assert_eq!(claude.default_effort.as_deref(), Some("medium"));

    let openrouter = &snapshot.models[1];
    assert_eq!(
        openrouter.effort_levels,
        vec!["off", "low", "medium", "high"]
    );

    let corp_gemini = &snapshot.models[2];
    assert!(!corp_gemini.supports_vision);
    assert!(corp_gemini.effort_levels.is_empty());

    let cmd_names: Vec<&str> = snapshot
        .slash_commands
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(cmd_names, vec!["compact", "review", "fix"]);

    // 2. Create thread and hot-switch across multi-slash models (including slash in provider!)
    //    and thinking levels on the same live Pi session without restarting.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings.spec,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("openrouter/anthropic/claude-3.7-sonnet".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let first = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "inspect-model",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    let first_json: Value = serde_json::from_str(&first.response).unwrap();
    assert_eq!(first_json["provider"].as_str(), Some("openrouter"));
    assert_eq!(
        first_json["modelId"].as_str(),
        Some("anthropic/claude-3.7-sonnet")
    );
    assert_eq!(first_json["thinking"].as_str(), Some("high"));

    // Hot-switch to a model whose provider ITSELF contains a slash (`corp/proxy` + `google/gemini-2.5-pro`).
    let second_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    runtime
        .send_turn(
            thread.id,
            second_id,
            pamu_provider_api::TurnInput {
                prompt: "inspect-model".into(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: Some("corp/proxy/google/gemini-2.5-pro".into()),
                reasoning_effort: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    pamu_runtime_testing::next_change(&mut sub, Duration::from_secs(15), |change| {
        matches!(
            change,
            pamu_agent_runtime::model::ThreadChange::TurnState {
                turn_id,
                status,
                ..
            } if *turn_id == second_id && status.is_terminal()
        )
    })
    .await;
    let second = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == second_id)
        .unwrap();
    assert_eq!(second.status, TurnStatus::Completed, "{:?}", second.error);
    let second_json: Value = serde_json::from_str(&second.response).unwrap();
    assert_eq!(second_json["provider"].as_str(), Some("corp/proxy"));
    assert_eq!(
        second_json["modelId"].as_str(),
        Some("google/gemini-2.5-pro")
    );

    // 3. Execute synthesized `/compact keep API notes` slash command -> Pi RPC `compact`.
    let compact_turn = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "/compact keep API notes",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(
        compact_turn.status,
        TurnStatus::Completed,
        "{:?}",
        compact_turn.error
    );
    assert!(
        compact_turn.response.is_empty(),
        "Pi compaction must emit structured events rather than plain text, got: {}",
        compact_turn.response
    );

    runtime.shutdown().await;
}

/// Verifies Pi streams structured reasoning blocks (deduplicated against `message_end`), tool calls
/// with incremental command output deltas and exit codes, inline image attachments with path-reference
/// degradation for non-images, and structured `FailureDetail` on model and RPC errors.
#[tokio::test]
async fn streams_reasoning_tool_calls_attachments_and_structured_failures() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let services = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter])
        .build_services()
        .unwrap();
    let runtime = services.runtime;
    let settings = pi_settings(None, vec![], vec![]);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings.spec,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // 1. Streaming reasoning + bash tool call with cumulative partialResult -> non-duplicated output.
    let rich_turn = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "stream-rich",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(
        rich_turn.status,
        TurnStatus::Completed,
        "{:?}",
        rich_turn.error
    );
    assert_eq!(rich_turn.response, "Done!");

    let reasoning_items: Vec<&str> = rich_turn
        .items
        .iter()
        .filter_map(|item| match item {
            pamu_agent_runtime::model::TurnItem::Reasoning { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        reasoning_items,
        vec!["First thought."],
        "expected 1 reasoning item, got {:?}",
        rich_turn.items
    );

    let tool_items: Vec<_> = rich_turn
        .items
        .iter()
        .filter_map(|item| match item {
            pamu_agent_runtime::model::TurnItem::ToolCall {
                tool_name,
                tool_kind,
                command,
                status,
                exit_code,
                output,
                ..
            } => Some((
                tool_name.as_str(),
                *tool_kind,
                command.as_deref(),
                *status,
                *exit_code,
                output.as_deref(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        tool_items.len(),
        1,
        "expected 1 tool call item, got {:?}",
        rich_turn.items
    );
    let (tool_name, tool_kind, command, status, exit_code, output) = tool_items[0];
    assert_eq!(tool_name, "bash");
    assert_eq!(tool_kind, pamu_provider_api::ToolKind::Command);
    assert_eq!(command, Some("echo hello"));
    assert_eq!(status, pamu_provider_api::ToolCallStatus::Completed);
    assert_eq!(exit_code, Some(0));
    assert_eq!(output, Some("line1\nline2\n"));

    // 2. Inline image attachment + non-image path reference attachment.
    let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let staged_img = services
        .attachments
        .stage(
            "pi-attach".into(),
            None,
            pamu_agent_runtime::attachments::StageAttachmentInput::InlineBytes {
                file_name: "pixel.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: tiny_png_b64.into(),
                source: pamu_provider_api::TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let txt_path = dir.path().join("notes.txt");
    std::fs::write(&txt_path, "hello text attachment").unwrap();
    let staged_txt = services
        .attachments
        .stage(
            "pi-attach".into(),
            None,
            pamu_agent_runtime::attachments::StageAttachmentInput::LocalFile {
                path: txt_path.to_string_lossy().into_owned(),
                source: pamu_provider_api::TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();

    let attach_turn_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    runtime
        .send_turn(
            thread.id,
            attach_turn_id,
            pamu_provider_api::TurnInput {
                prompt: "inspect-images".into(),
                attachments: vec![
                    pamu_provider_api::TurnAttachmentMeta {
                        id: staged_img.id,
                        file_name: staged_img.file_name,
                        mime_type: staged_img.mime_type,
                        size_bytes: staged_img.size_bytes,
                        source: staged_img.source,
                        delivery: pamu_provider_api::TurnAttachmentDelivery::InlineImage,
                        claimed_path: None,
                        thumbnail_data_url: None,
                    },
                    pamu_provider_api::TurnAttachmentMeta {
                        id: staged_txt.id,
                        file_name: staged_txt.file_name,
                        mime_type: staged_txt.mime_type,
                        size_bytes: staged_txt.size_bytes,
                        source: staged_txt.source,
                        delivery: pamu_provider_api::TurnAttachmentDelivery::PathReference,
                        claimed_path: None,
                        thumbnail_data_url: None,
                    },
                ],
                permission_mode: PermissionMode::ReadOnly,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    pamu_runtime_testing::next_change(&mut sub, Duration::from_secs(15), |change| {
        matches!(
            change,
            pamu_agent_runtime::model::ThreadChange::TurnState {
                turn_id,
                status,
                ..
            } if *turn_id == attach_turn_id && status.is_terminal()
        )
    })
    .await;
    let attach_turn = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == attach_turn_id)
        .unwrap();
    assert_eq!(
        attach_turn.status,
        TurnStatus::Completed,
        "{:?}",
        attach_turn.error
    );
    let attach_payload: Value = serde_json::from_str(&attach_turn.response).unwrap();
    let images = attach_payload["images"].as_array().unwrap();
    assert_eq!(images.len(), 1);
    assert_eq!(images[0]["type"].as_str(), Some("image"));
    assert_eq!(images[0]["mimeType"].as_str(), Some("image/png"));
    assert_eq!(images[0]["data"].as_str(), Some(tiny_png_b64));
    let message = attach_payload["message"].as_str().unwrap();
    assert!(message.contains("pixel.png"));
    assert!(message.contains("notes.txt"));
    assert!(message.contains("(path reference)"));

    // 3. Structured failure on assistant `stopReason: "error"` (401 -> Auth, non-retryable).
    let auth_fail = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "model-error",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(auth_fail.status, TurnStatus::Failed);
    let auth_detail = auth_fail
        .failure
        .expect("expected structured FailureDetail");
    assert_eq!(
        auth_detail.category,
        pamu_provider_api::FailureCategory::Auth
    );
    assert!(!auth_detail.retryable);

    // 4. Structured failure on RPC `prompt` rejection (429 -> RateLimit, retryable).
    let rate_fail = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "rpc-reject",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(rate_fail.status, TurnStatus::Failed);
    let rate_detail = rate_fail
        .failure
        .expect("expected structured FailureDetail");
    assert_eq!(
        rate_detail.category,
        pamu_provider_api::FailureCategory::RateLimit
    );
    assert!(rate_detail.retryable);

    runtime.shutdown().await;
}

/// Verifies Pi `ProviderCommand::Compact` passes `customInstructions` over RPC and translates
/// `compaction_start` / `compaction_end` into structured compaction + usage events without `TextDelta`.
#[tokio::test]
async fn pi_compact_emits_structured_lifecycle_and_supports_custom_instructions() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = PiAdapter;
    let mut session = adapter
        .connect(pamu_provider_api::SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: pi_settings(None, vec![], vec![]),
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
        .send(pamu_provider_api::ProviderCommand::Compact {
            turn_id,
            custom_instructions: Some("keep API notes".into()),
        })
        .await
        .unwrap();

    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let event = tokio::time::timeout(remaining, session.events.recv())
            .await
            .expect("pi compact timed out")
            .expect("pi session closed prematurely");
        let done = matches!(event, pamu_provider_api::ProviderEvent::TurnFinished { .. });
        events.push(event);
        if done {
            break;
        }
    }
    let _ = session
        .commands
        .send(pamu_provider_api::ProviderCommand::Shutdown)
        .await;

    assert!(
        events.iter().any(|e| matches!(
            e,
            pamu_provider_api::ProviderEvent::CompactionStarted {
                turn_id: id,
                trigger: pamu_provider_api::CompactionTrigger::Manual
            } if id == &turn_id
        )),
        "expected CompactionStarted, got {events:?}"
    );
    assert!(
        events.iter().any(|e| matches!(
            e,
            pamu_provider_api::ProviderEvent::CompactionCompleted {
                turn_id: id,
                summary: Some(summary),
                usage: Some(pamu_provider_api::ContextUsage {
                    used_tokens: 11_200,
                    max_tokens: Some(200_000),
                }),
            } if id == &turn_id && summary == "compacted:keep API notes"
        )),
        "expected CompactionCompleted with customInstructions summary & usage, got {events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, pamu_provider_api::ProviderEvent::TextDelta { .. })),
        "Pi compaction must not emit plain TextDelta"
    );
}

/// Sends a tool invocation through `pi-rpc.mjs`'s real loaded `extension.js`, auto-responding to
/// any `Interaction::Approval` with `allow_if_prompted`, and returns `(prompted, outcome_json)`.
async fn run_tool_turn(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    permission_mode: PermissionMode,
    tool_name: &str,
    input: Value,
    allow_if_prompted: bool,
) -> (bool, Value) {
    let turn_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    let prompt = format!(
        "tool:{}",
        serde_json::json!({
            "callId": format!("call-{turn_id}"),
            "toolName": tool_name,
            "input": input,
        })
    );
    runtime
        .send_turn(
            thread_id,
            turn_id,
            pamu_provider_api::TurnInput {
                prompt,
                permission_mode,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let mut prompted = false;
    let deadline = Duration::from_secs(15);
    loop {
        let change = pamu_runtime_testing::next_change(&mut sub, deadline, |c| {
            matches!(
                c,
                pamu_agent_runtime::model::ThreadChange::InteractionOpened { .. }
                    | pamu_agent_runtime::model::ThreadChange::TurnState { .. }
            )
        })
        .await;
        match change {
            pamu_agent_runtime::model::ThreadChange::InteractionOpened { request } => {
                prompted = true;
                let pamu_provider_api::Interaction::Approval { options, .. } = request.interaction
                else {
                    panic!("expected Approval interaction from Pi extension");
                };
                let chosen = if allow_if_prompted {
                    &options[0].id
                } else {
                    &options[1].id
                };
                runtime
                    .respond(
                        thread_id,
                        request.id,
                        pamu_provider_api::InteractionReply::Choose {
                            option_id: chosen.clone(),
                        },
                    )
                    .await
                    .unwrap();
            }
            pamu_agent_runtime::model::ThreadChange::TurnState {
                turn_id: id,
                status,
                ..
            } if id == turn_id && status.is_terminal() => {
                assert_eq!(status, TurnStatus::Completed);
                break;
            }
            _ => {}
        }
    }

    let turn = runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == turn_id)
        .unwrap();
    let outcome: Value = serde_json::from_str(&turn.response).unwrap();
    (prompted, outcome)
}

/// Creates a symlink or Windows directory junction inside `workspace` pointing to `outside_dir`.
fn create_escape_link(workspace: &Path, outside_dir: &Path) -> Option<PathBuf> {
    let link = workspace.join("escape-link");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside_dir, &link).ok()?;
        Some(link)
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(outside_dir, &link).is_ok() {
            return Some(link);
        }
        pamu_platform::process::create_windows_junction(&link, outside_dir)
            .ok()
            .map(|()| link)
    }
}

/// Verifies the embedded `extension.js` enforces all four `PermissionMode` tiers faithfully
/// (`read_only`, `ask`, `auto_edit`, `full_access`), including workspace boundary & symlink checks.
#[tokio::test]
async fn embedded_extension_enforces_all_four_permission_modes() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let outer = tempfile::tempdir().unwrap();
    let workspace = outer.path().join("workspace");
    let outside = outer.path().join("outside");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let escape_link = create_escape_link(&workspace, &outside)
        .expect("expected symlink or Windows junction to outside dir");

    let db = outer.path().join("runtime.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter])
        .build()
        .unwrap();
    let settings = pi_settings(None, vec![], vec![]);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings.spec,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // 1. ReadOnly: read tools allowed; write/edit/bash hard-blocked WITHOUT prompting.
    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::ReadOnly,
        "read",
        serde_json::json!({ "path": "README.md" }),
        false,
    )
    .await;
    assert!(!prompted);
    assert_eq!(out["blocked"], false);

    for (tool, input) in [
        (
            "write",
            serde_json::json!({ "path": "a.txt", "content": "x" }),
        ),
        ("edit", serde_json::json!({ "path": "a.txt" })),
        ("bash", serde_json::json!({ "command": "echo hi" })),
    ] {
        let (prompted, out) = run_tool_turn(
            &runtime,
            thread.id,
            PermissionMode::ReadOnly,
            tool,
            input,
            true,
        )
        .await;
        assert!(
            !prompted,
            "ReadOnly must hard-block {tool} without prompting"
        );
        assert_eq!(out["blocked"], true, "ReadOnly must block {tool}");
    }

    // 2. Ask: read allowed without prompt; write & bash prompt; allow succeeds, deny blocks.
    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::Ask,
        "grep",
        serde_json::json!({ "pattern": "foo" }),
        false,
    )
    .await;
    assert!(!prompted);
    assert_eq!(out["blocked"], false);

    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::Ask,
        "write",
        serde_json::json!({ "path": "inside.txt", "content": "ok" }),
        true,
    )
    .await;
    assert!(prompted);
    assert_eq!(out["blocked"], false);

    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::Ask,
        "bash",
        serde_json::json!({ "command": "rm -rf /tmp/x" }),
        false,
    )
    .await;
    assert!(prompted);
    assert_eq!(out["blocked"], true);

    // 3. AutoEdit: workspace-scoped write/edit auto-allowed; parent traversal, symlink escape, and bash prompt.
    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::AutoEdit,
        "write",
        serde_json::json!({ "path": "src/new_file.rs", "content": "fn main() {}" }),
        false,
    )
    .await;
    assert!(!prompted, "AutoEdit must auto-allow in-workspace write");
    assert_eq!(out["blocked"], false);

    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::AutoEdit,
        "edit",
        serde_json::json!({ "path": "../outside/secret.txt" }),
        false,
    )
    .await;
    assert!(
        prompted,
        "AutoEdit must prompt for outside-workspace traversal"
    );
    assert_eq!(out["blocked"], true);

    let escaped_target = escape_link.join("escaped.txt");
    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::AutoEdit,
        "write",
        serde_json::json!({ "path": escaped_target.to_string_lossy() }),
        false,
    )
    .await;
    assert!(
        prompted,
        "AutoEdit must prompt when symlink/junction escapes workspace"
    );
    assert_eq!(out["blocked"], true);

    let (prompted, out) = run_tool_turn(
        &runtime,
        thread.id,
        PermissionMode::AutoEdit,
        "bash",
        serde_json::json!({ "command": "ls" }),
        true,
    )
    .await;
    assert!(prompted, "AutoEdit must still prompt for bash commands");
    assert_eq!(out["blocked"], false);

    // 4. FullAccess: write, outside-workspace edit, and bash all run without prompting.
    for (tool, input) in [
        (
            "write",
            serde_json::json!({ "path": "../outside/ok.txt", "content": "x" }),
        ),
        ("bash", serde_json::json!({ "command": "echo full" })),
    ] {
        let (prompted, out) = run_tool_turn(
            &runtime,
            thread.id,
            PermissionMode::FullAccess,
            tool,
            input,
            false,
        )
        .await;
        assert!(!prompted, "FullAccess must allow {tool} without prompting");
        assert_eq!(out["blocked"], false);
    }

    runtime.shutdown().await;
}

/// Verifies native session file path persists across mode-switch restarts and full runtime restarts,
/// and fails clearly if the bound native session file was removed from disk.
#[tokio::test]
async fn preserves_native_session_file_across_restarts_and_fails_when_missing() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let settings = pi_settings(None, vec![], vec![]);

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone()])
        .build()
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: settings.spec,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Turn 1 in ReadOnly binds the native session file.
    let turn1 = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "inspect-launch",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(turn1.status, TurnStatus::Completed, "{:?}", turn1.error);
    let p1: Value = serde_json::from_str(&turn1.response).unwrap();
    assert_eq!(p1["permissionMode"].as_str(), Some("read_only"));
    assert_eq!(p1["historyCount"].as_u64(), Some(1));

    let bound_session_file = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .thread
        .native_session_id
        .expect("expected native_session_id file path to be persisted");
    assert!(Path::new(&bound_session_file).is_file());

    // Turn 2 switches permission mode -> runtime restarts Pi passing `--session <bound_session_file>`.
    let turn2_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    runtime
        .send_turn(
            thread.id,
            turn2_id,
            pamu_provider_api::TurnInput {
                prompt: "inspect-launch".into(),
                permission_mode: PermissionMode::FullAccess,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    pamu_runtime_testing::next_change(&mut sub, Duration::from_secs(15), |c| {
        matches!(
            c,
            pamu_agent_runtime::model::ThreadChange::TurnState { turn_id, status, .. }
                if *turn_id == turn2_id && status.is_terminal()
        )
    })
    .await;
    let turn2 = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == turn2_id)
        .unwrap();
    assert_eq!(turn2.status, TurnStatus::Completed, "{:?}", turn2.error);
    let p2: Value = serde_json::from_str(&turn2.response).unwrap();
    assert_eq!(p2["permissionMode"].as_str(), Some("full_access"));
    assert_eq!(p2["historyCount"].as_u64(), Some(2));
    runtime.shutdown().await;
    drop(runtime);

    // Turn 3 after full AgentRuntime restart resumes the same session file.
    let reopened = reopen_runtime(&db, adapter.clone()).await;
    let turn3 = send_complete(
        &reopened,
        thread.id,
        Uuid::new_v4(),
        "inspect-launch",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(turn3.status, TurnStatus::Completed, "{:?}", turn3.error);
    let p3: Value = serde_json::from_str(&turn3.response).unwrap();
    assert_eq!(p3["historyCount"].as_u64(), Some(3));
    reopened.shutdown().await;
    drop(reopened);

    // Delete the bound session file and verify reconnect fails cleanly instead of silently creating a new file.
    std::fs::remove_file(&bound_session_file).unwrap();
    let reopened_missing = reopen_runtime(&db, adapter).await;
    let turn4 = send_complete(
        &reopened_missing,
        thread.id,
        Uuid::new_v4(),
        "inspect-launch",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(turn4.status, TurnStatus::Failed);
    assert!(
        !Path::new(&bound_session_file).exists(),
        "missing session file must fail clearly instead of recreating an empty file"
    );
    reopened_missing.shutdown().await;
}

/// Verifies Pi RPC protocol round trip, approval extension, native session resume, and crash recovery.
#[tokio::test]
async fn pi_round_trips_rpc_and_resumes_the_session_file() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fixture = crate_root.join("tests/fixtures/pi.js");
    protocol_round_trip(Arc::new(PiAdapter), &fixture).await;
    crash_scenarios(Arc::new(PiAdapter), &fixture).await;
}

/// Verifies `/compact` prompts carrying attachments stay on the standard `prompt` RPC path
/// instead of silently dropping attachments onto a bare `compact` command.
#[tokio::test]
async fn pi_compact_with_attachment_sends_prompt_preserving_attachments() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let services = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter])
        .build_services()
        .unwrap();
    let runtime = services.runtime;

    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: pi_settings(None, vec![], vec![]).spec,
            instance_id: Some("pi-test".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let staged_img = services
        .attachments
        .stage(
            thread.id.to_string(),
            None,
            pamu_agent_runtime::attachments::StageAttachmentInput::InlineBytes {
                file_name: "pixel.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: tiny_png_b64.into(),
                source: pamu_provider_api::TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    runtime
        .send_turn(
            thread.id,
            turn_id,
            pamu_provider_api::TurnInput {
                prompt: "/compact inspect-images".into(),
                attachments: vec![pamu_provider_api::TurnAttachmentMeta {
                    id: staged_img.id,
                    file_name: staged_img.file_name,
                    mime_type: staged_img.mime_type,
                    size_bytes: staged_img.size_bytes,
                    source: staged_img.source,
                    delivery: pamu_provider_api::TurnAttachmentDelivery::InlineImage,
                    claimed_path: None,
                    thumbnail_data_url: None,
                }],
                permission_mode: PermissionMode::ReadOnly,
                ..Default::default()
            },
        )
        .await
        .unwrap();

    pamu_runtime_testing::next_change(&mut sub, Duration::from_secs(15), |change| {
        matches!(
            change,
            pamu_agent_runtime::model::ThreadChange::TurnState { turn_id: id, status, .. }
                if *id == turn_id && status.is_terminal()
        )
    })
    .await;

    let turn = runtime
        .snapshot(thread.id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == turn_id)
        .unwrap();
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    let payload: Value = serde_json::from_str(&turn.response).unwrap();
    assert_eq!(payload["rpcType"].as_str(), Some("prompt"));
    let msg = payload["message"].as_str().unwrap_or("");
    assert!(
        msg.starts_with("/compact inspect-images"),
        "expected /compact prompt prefix, got: {msg}"
    );
    assert!(
        msg.contains("pixel.png"),
        "expected attached file reference in message, got: {msg}"
    );
    assert_eq!(
        payload["images"].as_array().map(Vec::len),
        Some(1),
        "expected inline image attachment to stay attached on /compact prompt"
    );

    runtime.shutdown().await;
}

/// Verifies Pi emits `ModelCatalogRefreshFailed` when live `get_available_models` fails and
/// refuses ambiguous multi-slash model slugs instead of mis-splitting provider vs model ID.
#[tokio::test]
async fn pi_model_catalog_refresh_failure_emits_notice_and_rejects_ambiguous_multi_slash_slug() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let settings = pi_settings(None, vec![], vec![("PAMU_PI_FAIL_MODEL_CATALOG", "1")]);
    let resolver = Arc::new(pamu_runtime_testing::MapInstanceResolver::single(
        pamu_provider_api::ResolvedProviderInstance {
            instance_id: "pi-test".into(),
            display_name: "Pi Test".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: settings.spec.clone(),
            runtime_launch: settings,
        },
    ));
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter])
        .instance_resolver(resolver)
        .build()
        .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("pi"),
            instance_id: Some("pi-test".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("openrouter/anthropic/claude-3.7-sonnet".into()),
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    let turn_id = Uuid::new_v4();
    let turn = send_complete(
        &runtime,
        thread.id,
        turn_id,
        "hello",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Failed);
    let err = turn.error.as_deref().unwrap_or("");
    assert!(
        err.contains("multi-slash model"),
        "expected explicit unrefreshed multi-slash refusal, got: {err}"
    );

    let mut saw_notice_event = false;
    while let Ok(ev) = sub.events.try_recv() {
        if let pamu_agent_runtime::model::ThreadChange::ProviderNotice {
            notice: pamu_provider_api::ProviderNotice::ModelCatalogRefreshFailed { detail },
            ..
        } = ev.change
            && detail.contains("catalog RPC unavailable")
        {
            saw_notice_event = true;
        }
    }
    assert!(
        saw_notice_event,
        "expected ThreadChange::ProviderNotice(ModelCatalogRefreshFailed)"
    );
    let snap = runtime.snapshot(thread.id).await.unwrap();
    assert!(
        snap.notices.iter().any(|n| matches!(
            n,
            pamu_provider_api::ProviderNotice::ModelCatalogRefreshFailed { detail }
                if detail.contains("catalog RPC unavailable")
        )),
        "expected snapshot.notices to keep ModelCatalogRefreshFailed, got {:?}",
        snap.notices
    );

    runtime.shutdown().await;
}

/// Verifies a prior successful catalog refresh never masks a later refresh failure on an
/// unlisted multi-slash slug, while still allowing safe single-slash custom fallbacks.
#[tokio::test]
async fn pi_turn2_catalog_failure_refuses_unlisted_multi_slash_even_after_prior_success_and_allows_single_slash()
 {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("runtime.sqlite3");
    let settings = pi_settings(
        None,
        vec![],
        vec![("PAMU_PI_FAIL_MODEL_CATALOG_AFTER", "1")],
    );
    let resolver = Arc::new(pamu_runtime_testing::MapInstanceResolver::single(
        pamu_provider_api::ResolvedProviderInstance {
            instance_id: "pi-test".into(),
            display_name: "Pi Test".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: settings.spec.clone(),
            runtime_launch: settings,
        },
    ));
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter])
        .instance_resolver(resolver)
        .build()
        .unwrap();

    // Turn 1: live catalog refresh succeeds for a known multi-slash model.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("pi"),
            instance_id: Some("pi-test".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("openrouter/anthropic/claude-3.7-sonnet".into()),
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    let t1 = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "inspect-model",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(t1.status, TurnStatus::Completed, "{:?}", t1.error);

    // Turn 2: switching to an unlisted multi-slash slug triggers a fresh lookup that fails -> must refuse.
    runtime
        .set_thread_execution_settings(
            thread.id,
            None,
            Some(Some("unlisted/proxy/model-x".into())),
            None,
        )
        .await
        .unwrap();
    let t2 = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "hello",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(t2.status, TurnStatus::Failed);
    assert!(
        t2.error
            .as_deref()
            .unwrap_or("")
            .contains("multi-slash model"),
        "expected unrefreshed multi-slash refusal on Turn 2, got: {:?}",
        t2.error
    );

    // Turn 3: switching to a single-slash custom slug still fails catalog refresh (notice) but falls back safely.
    runtime
        .set_thread_execution_settings(
            thread.id,
            None,
            Some(Some("custom/local-coder".into())),
            None,
        )
        .await
        .unwrap();
    let t3 = send_complete(
        &runtime,
        thread.id,
        Uuid::new_v4(),
        "inspect-model",
        Duration::from_secs(15),
    )
    .await;
    assert_eq!(t3.status, TurnStatus::Completed, "{:?}", t3.error);
    let m3: Value = serde_json::from_str(&t3.response).unwrap();
    assert_eq!(m3["provider"].as_str(), Some("custom"));
    assert_eq!(m3["modelId"].as_str(), Some("local-coder"));

    let snap = runtime.snapshot(thread.id).await.unwrap();
    assert!(
        snap.notices.iter().any(|n| matches!(
            n,
            pamu_provider_api::ProviderNotice::ModelCatalogRefreshFailed { .. }
        )),
        "expected ModelCatalogRefreshFailed notice on snapshot"
    );

    runtime.shutdown().await;
}

/// Starts a minimal Streamable HTTP MCP test server verifying Bearer auth and serving one
/// read-only tool (`pamu_list_agents`) and one mutating tool (`pamu_delegate`).
async fn spawn_mock_internal_mcp_http_server(
    expected_bearer: String,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let expected = expected_bearer.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16384];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let Some((head, body)) = raw.split_once("\r\n\r\n") else {
                    return;
                };
                let auth_ok = head.lines().any(|line| {
                    line.to_ascii_lowercase().starts_with("authorization:")
                        && line.contains(&format!("Bearer {expected}"))
                });
                if !auth_ok {
                    let _ = stream
                        .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                }
                let Ok(rpc) = serde_json::from_str::<Value>(body.trim()) else {
                    return;
                };
                let method = rpc["method"].as_str().unwrap_or("");
                let id = rpc.get("id").cloned();
                let resp_body = match method {
                    "initialize" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "pamu", "version": "1.0.0" }
                        }
                    })
                    .to_string(),
                    "notifications/initialized" => String::new(),
                    "tools/list" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [
                                {
                                    "name": "pamu_list_agents",
                                    "description": "List ready Pamu agents",
                                    "inputSchema": { "type": "object", "properties": {} },
                                    "annotations": { "readOnlyHint": true, "destructiveHint": false }
                                },
                                {
                                    "name": "pamu_delegate",
                                    "description": "Delegate a write task",
                                    "inputSchema": {
                                        "type": "object",
                                        "properties": { "prompt": { "type": "string" } }
                                    },
                                    "annotations": { "readOnlyHint": false, "destructiveHint": true }
                                }
                            ]
                        }
                    })
                    .to_string(),
                    "tools/call" => {
                        let tool = rpc["params"]["name"].as_str().unwrap_or("");
                        serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": format!("ok:{tool}") }],
                                "isError": false
                            }
                        })
                        .to_string()
                    }
                    _ => String::new(),
                };
                let resp = if resp_body.is_empty() {
                    "HTTP/1.1 202 Accepted\r\nMcp-Session-Id: pi-sess-1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: pi-sess-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    )
                };
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    (url, handle)
}

/// Verifies Pi advertises `external_mcp: true`, dynamically discovers and registers Pamu internal
/// MCP tools via `extension.js`, executes HTTP MCP tool calls, and enforces 4-tier permissions.
#[tokio::test]
async fn pi_extension_dynamically_registers_mcp_tools_and_enforces_four_tier_permissions() {
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
    assert!(
        adapter.description().capabilities.external_mcp,
        "Pi baseline capabilities must advertise external_mcp: true"
    );

    let token = "pamu_int_pi_test_token_1234567890".to_string();
    let (mcp_url, server_handle) = spawn_mock_internal_mcp_http_server(token.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let launch = pi_settings(None, vec![], vec![]);

    let policy = pamu_provider_api::SessionMcpPolicy {
        external_mcp_servers: vec![pamu_provider_api::ResolvedExternalMcpServer {
            id: "internal:pamu".into(),
            name: "pamu".into(),
            enabled: true,
            transport: pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(
                pamu_provider_api::HydratedExternalMcpRemoteTransport {
                    url: mcp_url,
                    headers: Vec::new(),
                    bearer_token: Some(token.clone()),
                },
            ),
            secret_values: vec![token],
        }],
        ..Default::default()
    };

    // Helper running one prompt on a fresh Pi connection under `mode`, returning `(prompted, response_text)`.
    let run_pi_prompt = |mode: PermissionMode,
                         prompt: String,
                         allow_if_prompted: bool,
                         launch: ResolvedProviderLaunch,
                         policy: pamu_provider_api::SessionMcpPolicy,
                         workspace: PathBuf| {
        let adapter = Arc::clone(&adapter);
        async move {
            let mut session = adapter
                .connect(pamu_provider_api::SessionContext {
                    workspace,
                    launch,
                    native_session_id: None,
                    permission_mode: mode,
                    model_id: None,
                    reasoning_effort: None,
                    workspace_trust: policy,
                })
                .await
                .unwrap();
            let turn_id = Uuid::new_v4();
            session
                .commands
                .send(pamu_provider_api::ProviderCommand::Start {
                    turn_id,
                    input: pamu_provider_api::TurnInput {
                        prompt,
                        permission_mode: mode,
                        ..Default::default()
                    },
                })
                .await
                .unwrap();
            let mut text = String::new();
            let mut prompted = false;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                let event = tokio::time::timeout(remaining, session.events.recv())
                    .await
                    .expect("pi mcp turn timed out")
                    .expect("pi session closed");
                match event {
                    pamu_provider_api::ProviderEvent::TextDelta { text: chunk, .. } => {
                        text.push_str(&chunk);
                    }
                    pamu_provider_api::ProviderEvent::InteractionOpened { request } => {
                        prompted = true;
                        let option_id = if allow_if_prompted { "allow" } else { "deny" };
                        session
                            .commands
                            .send(pamu_provider_api::ProviderCommand::Respond {
                                request_id: request.id,
                                reply: pamu_provider_api::InteractionReply::Choose {
                                    option_id: option_id.into(),
                                },
                            })
                            .await
                            .unwrap();
                    }
                    pamu_provider_api::ProviderEvent::TurnFinished { status, error, .. } => {
                        assert_eq!(status, TurnStatus::Completed, "{error:?}");
                        break;
                    }
                    _ => {}
                }
            }
            let _ = session
                .commands
                .send(pamu_provider_api::ProviderCommand::Shutdown)
                .await;
            (prompted, text)
        }
    };

    // 1. Dynamically registered tools appear in `list-registered-tools`.
    let (_, list_raw) = run_pi_prompt(
        PermissionMode::ReadOnly,
        "list-registered-tools".into(),
        false,
        launch.clone(),
        policy.clone(),
        dir.path().to_path_buf(),
    )
    .await;
    let listed: Value = serde_json::from_str(&list_raw).unwrap();
    let names: Vec<&str> = listed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"mcp__pamu__pamu_list_agents"), "{names:?}");
    assert!(names.contains(&"mcp__pamu__pamu_delegate"), "{names:?}");

    // 2. ReadOnly allows read-only internal MCP tool (`pamu_list_agents`) without prompt,
    //    and blocks mutating MCP tool (`pamu_delegate`) without prompt.
    let (ro_read_prompted, ro_read_raw) = run_pi_prompt(
        PermissionMode::ReadOnly,
        format!(
            "tool:{}",
            serde_json::json!({ "toolName": "mcp__pamu__pamu_list_agents", "input": {} })
        ),
        false,
        launch.clone(),
        policy.clone(),
        dir.path().to_path_buf(),
    )
    .await;
    let ro_read: Value = serde_json::from_str(&ro_read_raw).unwrap();
    assert!(!ro_read_prompted);
    assert_eq!(ro_read["blocked"], false);
    assert_eq!(ro_read["output"], "ok:pamu_list_agents");

    let (ro_write_prompted, ro_write_raw) = run_pi_prompt(
        PermissionMode::ReadOnly,
        format!(
            "tool:{}",
            serde_json::json!({ "toolName": "mcp__pamu__pamu_delegate", "input": { "prompt": "edit" } })
        ),
        false,
        launch.clone(),
        policy.clone(),
        dir.path().to_path_buf(),
    )
    .await;
    let ro_write: Value = serde_json::from_str(&ro_write_raw).unwrap();
    assert!(!ro_write_prompted);
    assert_eq!(ro_write["blocked"], true);

    // 3. Ask mode prompts for mutating MCP tool; allowing executes against Listener A.
    let (ask_prompted, ask_raw) = run_pi_prompt(
        PermissionMode::Ask,
        format!(
            "tool:{}",
            serde_json::json!({ "toolName": "mcp__pamu__pamu_delegate", "input": { "prompt": "edit" } })
        ),
        true,
        launch.clone(),
        policy.clone(),
        dir.path().to_path_buf(),
    )
    .await;
    let ask_out: Value = serde_json::from_str(&ask_raw).unwrap();
    assert!(ask_prompted);
    assert_eq!(ask_out["blocked"], false);
    assert_eq!(ask_out["output"], "ok:pamu_delegate");

    // 4. FullAccess executes mutating MCP tool without prompting.
    let (full_prompted, full_raw) = run_pi_prompt(
        PermissionMode::FullAccess,
        format!(
            "tool:{}",
            serde_json::json!({ "toolName": "mcp__pamu__pamu_delegate", "input": { "prompt": "edit" } })
        ),
        false,
        launch,
        policy,
        dir.path().to_path_buf(),
    )
    .await;
    let full_out: Value = serde_json::from_str(&full_raw).unwrap();
    assert!(!full_prompted);
    assert_eq!(full_out["blocked"], false);
    assert_eq!(full_out["output"], "ok:pamu_delegate");

    server_handle.abort();
}

/// Verifies a failing external MCP server during Pi startup degrades cleanly by emitting
/// `ProviderNotice::ExternalMcpRegistrationFailed` while healthy servers still register and execute.
#[tokio::test]
async fn pi_external_mcp_failure_emits_registration_failed_notice_without_blocking_session() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                if path == "/broken" {
                    let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 17\r\nConnection: close\r\n\r\nupstream exploded";
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }
                let body = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                let msg: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                let id = msg.get("id").cloned().unwrap_or(Value::Null);
                let reply = match msg["method"].as_str().unwrap_or("") {
                    "initialize" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": "healthy", "version": "1.0.0" }
                        }
                    }),
                    "tools/list" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "ping",
                                "description": "Healthy ping tool",
                                "inputSchema": { "type": "object", "properties": {} }
                            }]
                        }
                    }),
                    _ => serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                };
                let payload = serde_json::to_string(&reply).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let launch = pi_settings(None, vec![], vec![]);
    let policy = pamu_provider_api::SessionMcpPolicy {
        external_mcp_servers: vec![
            pamu_provider_api::ResolvedExternalMcpServer {
                id: "broken-1".into(),
                name: "broken_mcp".into(),
                enabled: true,
                transport: pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(
                    pamu_provider_api::HydratedExternalMcpRemoteTransport {
                        url: format!("http://{addr}/broken"),
                        headers: Vec::new(),
                        bearer_token: None,
                    },
                ),
                secret_values: Vec::new(),
            },
            pamu_provider_api::ResolvedExternalMcpServer {
                id: "healthy-1".into(),
                name: "healthy_mcp".into(),
                enabled: true,
                transport: pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(
                    pamu_provider_api::HydratedExternalMcpRemoteTransport {
                        url: format!("http://{addr}/healthy"),
                        headers: Vec::new(),
                        bearer_token: None,
                    },
                ),
                secret_values: Vec::new(),
            },
        ],
        ..Default::default()
    };

    let adapter = PiAdapter;
    let mut session = adapter
        .connect(pamu_provider_api::SessionContext {
            workspace: dir.path().to_path_buf(),
            launch,
            native_session_id: None,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: policy,
        })
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    session
        .commands
        .send(pamu_provider_api::ProviderCommand::Start {
            turn_id,
            input: pamu_provider_api::TurnInput {
                prompt: "list-registered-tools".into(),
                permission_mode: PermissionMode::ReadOnly,
                ..Default::default()
            },
        })
        .await
        .unwrap();

    let mut notices = Vec::new();
    let mut text = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, session.events.recv()).await {
        match ev {
            pamu_provider_api::ProviderEvent::Notice { notice, .. } => notices.push(notice),
            pamu_provider_api::ProviderEvent::TextDelta { text: chunk, .. } => {
                text.push_str(&chunk)
            }
            pamu_provider_api::ProviderEvent::TurnFinished { status, error, .. } => {
                assert_eq!(status, TurnStatus::Completed, "{error:?}");
                break;
            }
            _ => {}
        }
    }
    let _ = session
        .commands
        .send(pamu_provider_api::ProviderCommand::Shutdown)
        .await;
    server_handle.abort();

    assert!(
        notices.iter().any(|n| matches!(
            n,
            pamu_provider_api::ProviderNotice::ExternalMcpRegistrationFailed { server_name, detail }
                if server_name == "broken_mcp" && detail.contains("500")
        )),
        "expected ExternalMcpRegistrationFailed notice for broken_mcp, got: {notices:?}"
    );
    let listed: Value = serde_json::from_str(&text).unwrap();
    let names: Vec<&str> = listed["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"mcp__healthy_mcp__ping"), "{names:?}");
}
