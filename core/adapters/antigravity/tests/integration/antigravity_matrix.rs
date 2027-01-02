//! End-to-end regression matrix for the Google Antigravity ACP adapter covering:
//! - All 4 `PermissionMode` tiers (`ReadOnly`, `Ask`, `AutoEdit`, `FullAccess`)
//! - Streaming tool progress lifecycle (`pending` -> `in_progress` -> `completed`)
//! - Structured single-choice and multi-field form Q&A (`Interaction::Question`)
//! - In-session model & `thought_level` hot-switching plus `None` reset fallback
//! - Mid-turn `session/cancel` interruption and clean follow-up recovery
//! - Inline PNG image attachment delivery and verbatim slash-command passthrough
//! - External MCP (stdio + Streamable HTTP) direct passthrough and `agy usage --json` CLI refresh

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_adapter_antigravity as antigravity;
use pamu_agent_runtime::{
    AgentRuntime, RuntimeServices, ThreadSubscription,
    attachments::StageAttachmentInput,
    model::{CreateThread, ThreadChange, Turn, TurnItem},
};
use pamu_provider_api::{
    AntigravityAuthMethod, AntigravityInstanceConfig, ExternalMcpAuthConfig,
    ExternalMcpRemoteTransportConfig, ExternalMcpResolveError, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, HydratedExternalMcpRemoteTransport,
    HydratedExternalMcpTransport, Interaction, InteractionReply, InteractionRequest,
    PermissionMode, ProviderAdapter, ProviderConfig, ProviderLaunchSpec, QuestionAnswer,
    ResolvedExternalMcpServer, ResolvedProviderInstance, ResolvedProviderLaunch,
    ResolvedRuntimeContext, ToolCallStatus, TurnAttachmentDelivery, TurnAttachmentMeta,
    TurnAttachmentSource, TurnInput, TurnStatus,
};
use pamu_runtime_testing::{MapInstanceResolver, next_change, send_complete};
use uuid::Uuid;

const TIMEOUT: Duration = Duration::from_secs(25);
const TINY_PNG_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

/// Copies the `agy.js` fixture into a per-test directory so runs stay isolated.
fn copy_agy_fixture(dir: &Path, name: &str) -> PathBuf {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/agy.js");
    let dst = dir.join(name);
    fs::copy(&src, &dst).unwrap();
    dst
}

/// Builds an isolated `ResolvedProviderLaunch` and `ResolvedProviderInstance` for Antigravity matrix runs.
fn make_antigravity_instance(
    data_dir: &Path,
    exe: &Path,
    instance_id: &str,
    extra_env: Vec<(String, String)>,
) -> (ResolvedProviderLaunch, ResolvedProviderInstance) {
    let settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "antigravity".into(),
            instance_id: Some(instance_id.into()),
            provider_config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                binary_path: Some(exe.to_string_lossy().into_owned()),
                auth_method: AntigravityAuthMethod::GeminiApiKey,
                ..AntigravityInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            data_dir: Some(data_dir.to_path_buf()),
            api_key: Some("AIza-matrix-fixture-key".into()),
            environment: extra_env,
            ..ResolvedRuntimeContext::default()
        },
    };
    let resolved = ResolvedProviderInstance {
        instance_id: instance_id.into(),
        display_name: "Antigravity Matrix".into(),
        accent_color: None,
        enabled: true,
        sanitized_spec: settings.spec.clone(),
        runtime_launch: settings.clone(),
    };
    (settings, resolved)
}

/// Opens `RuntimeServices` wired to `AntigravityAdapter` and a single resolved instance.
fn open_antigravity_services(
    dir: &Path,
    exe: &Path,
    instance_id: &str,
    extra_env: Vec<(String, String)>,
) -> (RuntimeServices, ResolvedProviderLaunch, PathBuf) {
    let data_dir = dir.join("data");
    let workspace = dir.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let (settings, resolved) = make_antigravity_instance(&data_dir, exe, instance_id, extra_env);
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.join("matrix.sqlite3"),
        [Arc::new(antigravity::adapter()) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(Arc::new(MapInstanceResolver::single(resolved)))
    .build_services()
    .unwrap();
    (services, settings, workspace)
}

/// Creates a thread bound to `instance_id` with `permission_mode`.
async fn create_antigravity_thread(
    runtime: &AgentRuntime,
    workspace: &Path,
    instance_id: &str,
    permission_mode: PermissionMode,
) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("antigravity"),
            instance_id: Some(instance_id.into()),
            permission_mode: Some(permission_mode),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id
}

/// Waits for the next `ThreadChange::InteractionOpened` on `sub`.
async fn wait_for_interaction(sub: &mut ThreadSubscription) -> InteractionRequest {
    let ThreadChange::InteractionOpened { request } = next_change(sub, TIMEOUT, |change| {
        matches!(change, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    request
}

/// Waits for `turn_id` to reach a terminal status and returns its persisted `Turn`.
async fn wait_for_turn(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    sub: &mut ThreadSubscription,
    turn_id: Uuid,
) -> Turn {
    next_change(sub, TIMEOUT, |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                turn_id: id,
                status,
                ..
            } if *id == turn_id && status.is_terminal()
        )
    })
    .await;
    runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|turn| turn.id == turn_id)
        .unwrap()
}

/// Sends `prompt`, asserts an `Interaction::Approval` arrives, replies with `option_id`, and returns the JSON payload.
async fn send_and_reply_approval(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    sub: &mut ThreadSubscription,
    prompt: &str,
    option_id: &str,
) -> serde_json::Value {
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .unwrap();
    let req = wait_for_interaction(sub).await;
    assert!(matches!(req.interaction, Interaction::Approval { .. }));
    runtime
        .respond(
            thread_id,
            req.id,
            InteractionReply::Choose {
                option_id: option_id.into(),
            },
        )
        .await
        .unwrap();
    let turn = wait_for_turn(runtime, thread_id, sub, turn_id).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    serde_json::from_str(&turn.response).unwrap()
}

/// Verifies all 4 `PermissionMode` tiers (`ReadOnly`, `Ask`, `AutoEdit`, `FullAccess`) end-to-end
/// through Antigravity while ensuring ACP never receives unsupported `auto_edit` or `yolo` modes.
#[tokio::test]
async fn antigravity_enforces_all_four_permission_modes_without_invalid_acp_modes() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-perms.js");
    let outside_file = dir.path().join("outside-workspace.txt");
    fs::write(&outside_file, "outside").unwrap();

    let (services, _settings, workspace) = open_antigravity_services(
        dir.path(),
        &exe,
        "agy-perms",
        vec![(
            "AGY_OUTSIDE_FILE".into(),
            outside_file.to_string_lossy().into_owned(),
        )],
    );
    fs::write(workspace.join("inside.txt"), "inside").unwrap();
    let runtime = &services.runtime;

    // 1. ReadOnly: hard-rejects both in-workspace edit and shell execution with `read_only` mode.
    let t_ro =
        create_antigravity_thread(runtime, &workspace, "agy-perms", PermissionMode::ReadOnly).await;
    for prompt in ["perm-edit-in", "perm-exec"] {
        let turn = send_complete(runtime, t_ro, Uuid::new_v4(), prompt, TIMEOUT).await;
        assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
        let body: serde_json::Value = serde_json::from_str(&turn.response).unwrap();
        assert_eq!(body["mode"].as_str(), Some("read_only"));
        assert_eq!(body["outcome"]["optionId"].as_str(), Some("reject_once"));
    }

    // 2. Ask: prompts user for both edit and exec; respects both approve and reject replies.
    let t_ask =
        create_antigravity_thread(runtime, &workspace, "agy-perms", PermissionMode::Ask).await;
    let mut sub_ask = runtime.subscribe(t_ask).await.unwrap();

    let approved_json =
        send_and_reply_approval(runtime, t_ask, &mut sub_ask, "perm-edit-in", "allow_once").await;
    assert_eq!(approved_json["mode"].as_str(), Some("default"));
    assert_eq!(
        approved_json["outcome"]["optionId"].as_str(),
        Some("allow_once")
    );

    let rejected_json =
        send_and_reply_approval(runtime, t_ask, &mut sub_ask, "perm-exec", "reject_once").await;
    assert_eq!(
        rejected_json["outcome"]["optionId"].as_str(),
        Some("reject_once")
    );

    // 3. AutoEdit: auto-allows in-workspace edit, prompts for out-of-workspace edit and exec, keeps ACP `default`.
    let t_auto =
        create_antigravity_thread(runtime, &workspace, "agy-perms", PermissionMode::AutoEdit).await;
    let mut sub_auto = runtime.subscribe(t_auto).await.unwrap();

    let auto_in = send_complete(runtime, t_auto, Uuid::new_v4(), "perm-edit-in", TIMEOUT).await;
    let auto_in_json: serde_json::Value = serde_json::from_str(&auto_in.response).unwrap();
    assert_eq!(auto_in_json["mode"].as_str(), Some("default"));
    assert_eq!(
        auto_in_json["outcome"]["optionId"].as_str(),
        Some("allow_once")
    );

    let auto_out_json = send_and_reply_approval(
        runtime,
        t_auto,
        &mut sub_auto,
        "perm-edit-out",
        "reject_once",
    )
    .await;
    assert_eq!(auto_out_json["mode"].as_str(), Some("default"));
    assert_eq!(
        auto_out_json["outcome"]["optionId"].as_str(),
        Some("reject_once")
    );

    let auto_exec_json =
        send_and_reply_approval(runtime, t_auto, &mut sub_auto, "perm-exec", "allow_once").await;
    assert_eq!(auto_exec_json["mode"].as_str(), Some("default"));
    assert_eq!(
        auto_exec_json["outcome"]["optionId"].as_str(),
        Some("allow_once")
    );

    // 4. FullAccess: auto-allows out-of-workspace edit AND exec while keeping ACP `default` (never `yolo`).
    let t_full =
        create_antigravity_thread(runtime, &workspace, "agy-perms", PermissionMode::FullAccess)
            .await;
    for prompt in ["perm-edit-out", "perm-exec"] {
        let turn = send_complete(runtime, t_full, Uuid::new_v4(), prompt, TIMEOUT).await;
        assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
        let body: serde_json::Value = serde_json::from_str(&turn.response).unwrap();
        assert_eq!(body["mode"].as_str(), Some("default"));
        assert_eq!(body["outcome"]["optionId"].as_str(), Some("allow_once"));
    }

    runtime.shutdown().await;
}

/// Verifies Antigravity streams tool call progress (`pending` -> `in_progress` -> `completed`)
/// and surfaces both single-choice and multi-field form `Interaction::Question` prompts (even in `ReadOnly`).
#[tokio::test]
async fn antigravity_streams_tool_progress_and_handles_question_interaction() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-tools-q.js");
    let (services, _settings, workspace) =
        open_antigravity_services(dir.path(), &exe, "agy-tools", Vec::new());
    let runtime = &services.runtime;

    let thread =
        create_antigravity_thread(runtime, &workspace, "agy-tools", PermissionMode::ReadOnly).await;
    let mut sub = runtime.subscribe(thread).await.unwrap();

    // 1. Streaming tool progress emits intermediate Running updates before transitioning to Completed.
    let tool_turn_id = Uuid::new_v4();
    runtime
        .send(thread, tool_turn_id, "tool-progress".into())
        .await
        .unwrap();
    let mut streamed_statuses = Vec::new();
    loop {
        let change = next_change(&mut sub, TIMEOUT, |change| {
            matches!(
                change,
                ThreadChange::TurnItemUpserted { turn_id, .. }
                    | ThreadChange::TurnState { turn_id, .. }
                    if *turn_id == tool_turn_id
            )
        })
        .await;
        match change {
            ThreadChange::TurnItemUpserted {
                item: TurnItem::ToolCall { title, status, .. },
                ..
            } if title == "Read Cargo.toml" => streamed_statuses.push(status),
            ThreadChange::TurnState { status, .. } if status.is_terminal() => break,
            _ => {}
        }
    }
    assert!(
        streamed_statuses.len() >= 2,
        "expected streamed Running -> Completed updates, got {streamed_statuses:?}"
    );
    assert_eq!(streamed_statuses.first(), Some(&ToolCallStatus::Running));
    assert_eq!(streamed_statuses.last(), Some(&ToolCallStatus::Completed));
    let tool_turn = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|turn| turn.id == tool_turn_id)
        .unwrap();
    assert_eq!(tool_turn.status, TurnStatus::Completed);
    assert_eq!(tool_turn.response, "tool-done");
    let tool_items: Vec<_> = tool_turn
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::ToolCall { title, status, .. } => Some((title.as_str(), *status)),
            _ => None,
        })
        .collect();
    assert_eq!(
        tool_items,
        vec![("Read Cargo.toml", ToolCallStatus::Completed)]
    );

    // 2. Non-mutating single-choice question prompts even in `ReadOnly` mode and forwards chosen option.
    let q_turn_id = Uuid::new_v4();
    runtime
        .send(thread, q_turn_id, "ask-choice".into())
        .await
        .unwrap();
    let pending = wait_for_interaction(&mut sub).await;
    match pending.interaction {
        Interaction::Question { questions } => {
            assert_eq!(questions.len(), 1);
            assert_eq!(questions[0].id, "choice");
            assert_eq!(questions[0].prompt, "Which target framework?");
            assert!(!questions[0].multiple);
            assert!(!questions[0].allows_text);
            let opt_ids: Vec<&str> = questions[0]
                .options
                .iter()
                .map(|opt| opt.id.as_str())
                .collect();
            assert_eq!(opt_ids, vec!["opt-react", "opt-vue"]);
        }
        other => panic!("expected Interaction::Question, got {other:?}"),
    }

    let mut answers = BTreeMap::new();
    answers.insert(
        "choice".into(),
        QuestionAnswer::Choices {
            option_ids: vec!["opt-vue".into()],
        },
    );
    runtime
        .respond(thread, pending.id, InteractionReply::Answer { answers })
        .await
        .unwrap();
    let q_turn = wait_for_turn(runtime, thread, &mut sub, q_turn_id).await;
    assert_eq!(q_turn.status, TurnStatus::Completed);
    let q_json: serde_json::Value = serde_json::from_str(&q_turn.response).unwrap();
    assert_eq!(q_json["chosenOption"].as_str(), Some("opt-vue"));

    // 3. Multi-field `elicitation/create` form Q&A surfaces both enum selection and free-text fields.
    let form_turn_id = Uuid::new_v4();
    runtime
        .send(thread, form_turn_id, "ask-form".into())
        .await
        .unwrap();
    let form_pending = wait_for_interaction(&mut sub).await;
    match form_pending.interaction {
        Interaction::Question { questions } => {
            assert_eq!(questions.len(), 2);
            assert_eq!(questions[0].id, "target_env");
            assert!(!questions[0].allows_text);
            assert_eq!(questions[1].id, "notes");
            assert!(questions[1].allows_text);
        }
        other => panic!("expected form Interaction::Question, got {other:?}"),
    }

    let mut form_answers = BTreeMap::new();
    form_answers.insert(
        "target_env".into(),
        QuestionAnswer::Choices {
            option_ids: vec!["prod".into()],
        },
    );
    form_answers.insert(
        "notes".into(),
        QuestionAnswer::Text {
            text: "ship it".into(),
        },
    );
    runtime
        .respond(
            thread,
            form_pending.id,
            InteractionReply::Answer {
                answers: form_answers,
            },
        )
        .await
        .unwrap();
    let form_turn = wait_for_turn(runtime, thread, &mut sub, form_turn_id).await;
    assert_eq!(form_turn.status, TurnStatus::Completed);
    let form_json: serde_json::Value = serde_json::from_str(&form_turn.response).unwrap();
    assert_eq!(form_json["action"].as_str(), Some("accept"));
    assert_eq!(form_json["content"]["target_env"].as_str(), Some("prod"));
    assert_eq!(form_json["content"]["notes"].as_str(), Some("ship it"));

    runtime.shutdown().await;
}

/// Verifies hot-switching model and `thought_level` on a live Antigravity session without reconnect,
/// switching to a no-thinking model, and cleanly falling back to defaults when reset to `None`.
#[tokio::test]
async fn antigravity_hot_switches_model_and_thought_level_and_falls_back_to_default() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-hotswitch.js");
    let (services, _settings, workspace) =
        open_antigravity_services(dir.path(), &exe, "agy-hotswitch", Vec::new());
    let runtime = &services.runtime;

    let thread = create_antigravity_thread(
        runtime,
        &workspace,
        "agy-hotswitch",
        PermissionMode::AutoEdit,
    )
    .await;

    // 1. Default session state.
    let t1 = send_complete(runtime, thread, Uuid::new_v4(), "inspect-state", TIMEOUT).await;
    assert_eq!(t1.status, TurnStatus::Completed, "{:?}", t1.error);
    let s1: serde_json::Value = serde_json::from_str(&t1.response).unwrap();
    let initial_session_id = s1["sessionId"].as_str().unwrap().to_string();
    assert_eq!(s1["model"].as_str(), Some("gemini-2.5-pro"));
    assert_eq!(s1["thought"].as_str(), Some("medium"));

    // 2. Hot-switch to `gemini-2.5-flash` + `minimal` on the SAME ACP session.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.5-flash".into())),
            Some(Some("minimal".into())),
        )
        .await
        .unwrap();
    let t2 = send_complete(runtime, thread, Uuid::new_v4(), "inspect-state", TIMEOUT).await;
    assert_eq!(t2.status, TurnStatus::Completed, "{:?}", t2.error);
    let s2: serde_json::Value = serde_json::from_str(&t2.response).unwrap();
    assert_eq!(
        s2["sessionId"].as_str(),
        Some(initial_session_id.as_str()),
        "hot-switch must keep the live ACP session open"
    );
    assert_eq!(s2["model"].as_str(), Some("gemini-2.5-flash"));
    assert_eq!(s2["thought"].as_str(), Some("minimal"));

    // 3. Switch to `gemini-2.0-flash-lite` (no `thought_level` option) with effort cleared to `None`.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.0-flash-lite".into())),
            Some(None),
        )
        .await
        .unwrap();
    let t3 = send_complete(runtime, thread, Uuid::new_v4(), "inspect-state", TIMEOUT).await;
    assert_eq!(t3.status, TurnStatus::Completed, "{:?}", t3.error);
    let s3: serde_json::Value = serde_json::from_str(&t3.response).unwrap();
    assert_eq!(s3["model"].as_str(), Some("gemini-2.0-flash-lite"));
    assert!(s3["thought"].is_null());

    // 4. Reset both model and thought_level back to `None` -> falls back cleanly to defaults.
    runtime
        .set_thread_execution_settings(thread, None, Some(None), Some(None))
        .await
        .unwrap();
    let t4 = send_complete(runtime, thread, Uuid::new_v4(), "inspect-state", TIMEOUT).await;
    assert_eq!(t4.status, TurnStatus::Completed, "{:?}", t4.error);
    let s4: serde_json::Value = serde_json::from_str(&t4.response).unwrap();
    assert_eq!(s4["model"].as_str(), Some("gemini-2.5-pro"));
    assert_eq!(s4["thought"].as_str(), Some("medium"));

    runtime.shutdown().await;
}

/// Verifies `session/cancel` interrupts an in-flight Antigravity turn cleanly and allows the next turn to complete.
#[tokio::test]
async fn antigravity_interrupts_inflight_turn_and_recovers_on_next_turn() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-interrupt.js");
    let (services, _settings, workspace) =
        open_antigravity_services(dir.path(), &exe, "agy-interrupt", Vec::new());
    let runtime = &services.runtime;

    let thread = create_antigravity_thread(
        runtime,
        &workspace,
        "agy-interrupt",
        PermissionMode::AutoEdit,
    )
    .await;
    let mut sub = runtime.subscribe(thread).await.unwrap();

    let hang_id = Uuid::new_v4();
    runtime
        .send(thread, hang_id, "hang-turn".into())
        .await
        .unwrap();

    // Wait until streaming output arrives before issuing interrupt.
    next_change(
        &mut sub,
        TIMEOUT,
        |change| matches!(change, ThreadChange::TextDelta { turn_id, .. } if *turn_id == hang_id),
    )
    .await;

    runtime.interrupt(thread, hang_id).await.unwrap();
    let interrupted = wait_for_turn(runtime, thread, &mut sub, hang_id).await;
    assert_eq!(interrupted.status, TurnStatus::Interrupted);
    assert!(interrupted.response.contains("working..."));

    // Subsequent turn on the same thread recovers cleanly.
    let recovered = send_complete(runtime, thread, Uuid::new_v4(), "after-cancel", TIMEOUT).await;
    assert_eq!(
        recovered.status,
        TurnStatus::Completed,
        "{:?}",
        recovered.error
    );
    assert_eq!(recovered.response, "agy:after-cancel");

    runtime.shutdown().await;
}

/// Verifies inline PNG image attachment delivery (`ContentBlock::Image`) and verbatim slash-command passthrough.
#[tokio::test]
async fn antigravity_delivers_inline_image_and_passes_slash_commands_verbatim() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-media.js");
    let (services, _settings, workspace) =
        open_antigravity_services(dir.path(), &exe, "agy-media", Vec::new());
    let runtime = &services.runtime;

    let thread =
        create_antigravity_thread(runtime, &workspace, "agy-media", PermissionMode::AutoEdit).await;
    let mut sub = runtime.subscribe(thread).await.unwrap();

    // 1. Stage a real 1x1 PNG attachment and send it on a turn.
    let staged = services
        .attachments
        .stage(
            thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "dot.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_B64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();

    let img_turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread,
            img_turn_id,
            TurnInput {
                prompt: "inspect-image".into(),
                references: Vec::new(),
                permission_mode: PermissionMode::AutoEdit,
                model_id: None,
                reasoning_effort: None,
                attachments: vec![TurnAttachmentMeta {
                    id: staged.id,
                    file_name: staged.file_name,
                    mime_type: staged.mime_type,
                    size_bytes: staged.size_bytes,
                    source: staged.source,
                    delivery: TurnAttachmentDelivery::InlineImage,
                    claimed_path: None,
                    thumbnail_data_url: staged.thumbnail_data_url,
                }],
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .unwrap();
    let img_turn = wait_for_turn(runtime, thread, &mut sub, img_turn_id).await;
    assert_eq!(
        img_turn.status,
        TurnStatus::Completed,
        "{:?}",
        img_turn.error
    );
    let img_json: serde_json::Value = serde_json::from_str(&img_turn.response).unwrap();
    let images = img_json["images"].as_array().expect("images array");
    assert_eq!(images.len(), 1);
    assert_eq!(images[0]["mimeType"].as_str(), Some("image/png"));
    assert!(images[0]["base64Len"].as_u64().unwrap_or(0) > 20);

    // 2. Slash command passes through verbatim to Antigravity ACP.
    let slash_turn = send_complete(
        runtime,
        thread,
        Uuid::new_v4(),
        "/plan inspect architecture",
        TIMEOUT,
    )
    .await;
    assert_eq!(
        slash_turn.status,
        TurnStatus::Completed,
        "{:?}",
        slash_turn.error
    );
    assert_eq!(slash_turn.response, "agy:/plan inspect architecture");

    runtime.shutdown().await;
}

/// Static test `ExternalMcpResolver` supplying one stdio server and one authenticated HTTP server.
struct StaticExternalMcpResolver {
    configs: Vec<ExternalMcpServerConfig>,
    resolved: Vec<ResolvedExternalMcpServer>,
}

impl ExternalMcpResolver for StaticExternalMcpResolver {
    /// Returns the static test external MCP server configurations.
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.configs.clone()
    }

    /// Resolves one configured external MCP server by ID for live session injection.
    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        self.resolved
            .iter()
            .find(|item| item.id == server_id)
            .cloned()
            .ok_or_else(|| ExternalMcpResolveError::InvalidConfig(format!("missing {server_id}")))
    }

    /// Returns static test bearer secret values for redaction checks.
    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
        Ok(vec!["mcp-bearer-secret-999".into()])
    }
}

/// Verifies Antigravity passes authorized external MCP servers (stdio + HTTP) directly in `session/new`
/// and invokes `agy usage --json --gemini-dir <profile>` end-to-end on manual quota refresh.
#[tokio::test]
async fn antigravity_passes_external_mcp_servers_and_runs_usage_cli_quota_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let exe = copy_agy_fixture(dir.path(), "agy-mcp-quota.js");
    let data_dir = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let (settings, resolved_instance) =
        make_antigravity_instance(&data_dir, &exe, "agy-mcp", Vec::new());

    let stdio_cfg = ExternalMcpServerConfig {
        id: "local-tools".into(),
        name: "Local Tools".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::Stdio {
            command: "node".into(),
            args: vec!["server.js".into()],
            env: Vec::new(),
        },
    };
    let http_cfg = ExternalMcpServerConfig {
        id: "remote-docs".into(),
        name: "Remote Docs".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::StreamableHttp(ExternalMcpRemoteTransportConfig {
            url: "https://mcp.example.com/v1".into(),
            headers: Vec::new(),
            auth: ExternalMcpAuthConfig::Bearer {
                token_secret_ref: Some("sec_0123456789abcdef0123456789abcdef".into()),
            },
        }),
    };
    let mcp_resolver = Arc::new(StaticExternalMcpResolver {
        configs: vec![stdio_cfg, http_cfg],
        resolved: vec![
            ResolvedExternalMcpServer {
                id: "local-tools".into(),
                name: "Local Tools".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec!["server.js".into()],
                    env: vec![pamu_provider_api::HydratedMcpEnvEntry::plain(
                        "MCP_MODE", "test",
                    )],
                },
                secret_values: Vec::new(),
            },
            ResolvedExternalMcpServer {
                id: "remote-docs".into(),
                name: "Remote Docs".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: "https://mcp.example.com/v1".into(),
                        headers: vec![("X-Custom".into(), "1".into())],
                        bearer_token: Some("mcp-bearer-secret-999".into()),
                    },
                ),
                secret_values: vec!["mcp-bearer-secret-999".into()],
            },
        ],
    });
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("matrix.sqlite3"),
        [Arc::new(antigravity::adapter()) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(Arc::new(MapInstanceResolver::single(resolved_instance)))
    .external_mcp_resolver(mcp_resolver)
    .build_services()
    .unwrap();

    // 1. Direct external MCP passthrough on `session/new`.
    let thread = create_antigravity_thread(
        &services.runtime,
        &workspace,
        "agy-mcp",
        PermissionMode::AutoEdit,
    )
    .await;
    let state_turn = send_complete(
        &services.runtime,
        thread,
        Uuid::new_v4(),
        "inspect-state",
        TIMEOUT,
    )
    .await;
    assert_eq!(
        state_turn.status,
        TurnStatus::Completed,
        "{:?}",
        state_turn.error
    );
    let state_json: serde_json::Value = serde_json::from_str(&state_turn.response).unwrap();
    let mcp_servers = state_json["mcpServers"]
        .as_array()
        .expect("mcpServers array in session/new");
    assert_eq!(mcp_servers.len(), 2, "got mcpServers: {mcp_servers:?}");
    assert!(
        mcp_servers
            .iter()
            .any(|srv| srv["name"] == "Local Tools" && srv["command"] == "node"),
        "expected stdio MCP server in {mcp_servers:?}"
    );
    assert!(
        mcp_servers
            .iter()
            .any(|srv| srv["name"] == "Remote Docs" && srv["url"] == "https://mcp.example.com/v1"),
        "expected HTTP MCP server in {mcp_servers:?}"
    );

    // 2. Manual `agy usage --json` CLI invocation via `ProviderAdapter::refresh_quota_windows`.
    let adapter = antigravity::adapter();
    let windows = adapter
        .refresh_quota_windows(settings.clone())
        .await
        .expect("usage CLI fixture returns normalized windows");
    assert_eq!(windows.len(), 2);
    assert_eq!(windows[0].window_id, "gemini-2.5-pro");
    assert_eq!(windows[0].used_percent, Some(42.5));
    assert!(windows[0].reset_at_ms.is_some());
    assert_eq!(windows[1].window_id, "gemini-2.5-flash");
    assert_eq!(windows[1].used_percent, Some(75.0));

    // Failing `agy usage --json` degrades honestly to `None` instead of crashing.
    let mut failing = settings;
    failing
        .runtime
        .environment
        .push(("AGY_USAGE_FAIL".into(), "1".into()));
    let none_windows = adapter.refresh_quota_windows(failing).await;
    assert!(none_windows.is_none());

    services.runtime.shutdown().await;
}
