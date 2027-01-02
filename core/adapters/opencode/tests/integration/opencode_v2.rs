//! End-to-end integration tests for OpenCode 2.x exclusive adapter behavior through both the
//! `ProviderAdapter` seam and the real `AgentRuntime` + `ProviderInstanceResolver` seam:
//! - Deterministic OpenCode 1.x rejection (CLI and remote server) with structured diagnostics
//! - Remote server Basic Auth (UTF-8 password, secret-free 401, Remote workspace binding)
//! - Single local server multi-thread reuse, custom env injection, legacy env stripping, and cleanup
//! - Structured reasoning blocks, tool calls/progress, non-zero exit failure, MCP failure, plan updates
//! - Structured turn failure classification and secret redaction
//! - Model catalog + custom models merge, native slash commands, and model hot-switching
//! - Inline image attachments (data URI) + path reference degradation
//! - Four-tier `PermissionMode` (`read_only` / `ask` / `auto_edit` / `full_access`) + hot-switching

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_agent_runtime::{
    AgentRuntime,
    attachments::StageAttachmentInput,
    model::{CreateThread, ThreadChange, TurnItem},
};
use pamu_platform::process;
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, FailureCategory, HydratedExternalMcpTransport,
    InstanceResolveError, Interaction, InteractionReply, OpenCodeInstanceConfig, PermissionMode,
    PlanStepStatus, ProviderAccentColor, ProviderAdapter, ProviderCommand, ProviderConfig,
    ProviderDiagnosticSeverity, ProviderEvent, ProviderInstanceResolver, ProviderLaunchSpec,
    ProviderNotice, ProviderStatus, ResolvedExternalMcpServer, ResolvedProviderInstance,
    ResolvedProviderLaunch, ResolvedRuntimeContext, SessionContext, SessionMcpPolicy,
    SlashCommandSource, ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta,
    TurnAttachmentSource, TurnInput, TurnStatus,
};
use pamu_runtime_testing::{crash_scenarios, next_change, protocol_round_trip, send_complete};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};
use uuid::Uuid;

/// Minimal valid 1x1 transparent PNG encoded as base64.
const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/// Returns the path to the pure OpenCode 2.x fixture server script.
fn v2_fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js")
}

/// In-memory `ProviderInstanceResolver` hydrating OpenCode `runtime.environment` and `server_password`.
struct TestResolver {
    instances: Mutex<HashMap<String, ResolvedProviderInstance>>,
}

impl TestResolver {
    /// Builds an empty test resolver.
    fn new() -> Arc<Self> {
        Arc::new(Self {
            instances: Mutex::new(HashMap::new()),
        })
    }

    /// Registers one OpenCode instance with hydrated runtime environment, password, and secret values.
    fn insert(
        &self,
        instance_id: &str,
        config: OpenCodeInstanceConfig,
        environment: Vec<(String, String)>,
        server_password: Option<String>,
        secret_values: Vec<String>,
    ) {
        let sanitized = ProviderLaunchSpec {
            provider: "opencode".into(),
            instance_id: Some(instance_id.into()),
            executable_path: config.binary_path.as_deref().map(PathBuf::from),
            server_url: config.server_url.clone(),
            provider_config: Some(ProviderConfig::OpenCode(config)),
        };
        let runtime_launch = ResolvedProviderLaunch {
            spec: sanitized.clone(),
            runtime: ResolvedRuntimeContext {
                environment,
                server_password,
                api_key: None,
                data_dir: None,
                config_fingerprint: Some(format!("fp-{instance_id}")),
                secret_values,
                acp_registry_launch: None,
            },
        };
        self.instances.lock().unwrap().insert(
            instance_id.into(),
            ResolvedProviderInstance {
                instance_id: instance_id.into(),
                display_name: instance_id.into(),
                accent_color: Some(ProviderAccentColor::Violet),
                enabled: true,
                sanitized_spec: sanitized,
                runtime_launch,
            },
        );
    }
}

impl ProviderInstanceResolver for TestResolver {
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, InstanceResolveError> {
        self.instances
            .lock()
            .unwrap()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| {
                InstanceResolveError::NotFound(format!("unknown instance {instance_id}"))
            })
    }
}

/// Spawns a minimal scripted HTTP server for 1.x detection and 401 Basic Auth probe verification.
async fn spawn_http_stub(
    handler: impl Fn(String, String) -> (u16, &'static str, String) + Send + Sync + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let handler = handler.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or_default();
                let path = first_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                let auth = raw
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("authorization")
                            .then(|| v.trim().to_string())
                    })
                    .unwrap_or_default();
                let (status, content_type, body) = handler(path, auth);
                let reason = match status {
                    200 => "OK",
                    401 => "Unauthorized",
                    404 => "Not Found",
                    _ => "Error",
                };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), task)
}

/// Spawns `opencode-v2.js` as an external standalone HTTP/SSE server protected by `password`.
async fn spawn_external_v2_server(password: &str) -> (String, process::ManagedChild) {
    let mut cmd = process::cli_command(&v2_fixture()).unwrap();
    cmd.args(["serve", "--port=0", "--print-url"])
        .env_remove("OPENCODE_SERVER_PASSWORD")
        .env("OPENCODE_PASSWORD", password)
        .env("PAMU_TEST_CUSTOM_ENV", "external-server")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = process::ManagedChild::spawn(cmd).unwrap();
    let stdout = child.take_stdout().unwrap();
    let mut lines = BufReader::new(stdout).lines();
    let url = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("timed out waiting for external OpenCode 2.x fixture URL")
        .unwrap()
        .expect("external OpenCode 2.x fixture exited without printing URL");
    (url.trim().to_string(), child)
}

/// Sends a full `TurnInput` through `AgentRuntime`, waits for terminal state, and returns the turn.
async fn send_turn_complete(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    input: TurnInput,
) -> pamu_agent_runtime::model::Turn {
    let turn_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    runtime.send_turn(thread_id, turn_id, input).await.unwrap();
    next_change(
        &mut sub,
        Duration::from_secs(20),
        |event| matches!(event, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;
    runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == turn_id)
        .unwrap()
}

/// Extracts `key=value` fields from the fixture's `whoami` response string.
fn parse_whoami(response: &str) -> HashMap<String, String> {
    response
        .split(';')
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            Some((k.to_string(), v.to_string()))
        })
        .collect()
}

/// Verifies local OpenCode 1.x CLI is explicitly rejected in `probe` and `connect` with upgrade guidance.
#[tokio::test]
async fn rejects_local_opencode_v1_cli_with_upgrade_diagnostic() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-opencode-v1.js");
    fs::write(&script, "console.log('1.15.13');\n").unwrap();

    let adapter = OpenCodeAdapter::default();
    let mut settings = ResolvedProviderLaunch::new("opencode");
    settings.spec.executable_path = Some(script);

    let status = adapter.probe(settings.clone()).await;
    match status {
        ProviderStatus::Unavailable {
            kind: _,
            reason,
            diagnostics,
        } => {
            assert!(
                reason.contains("2.x") && reason.contains("1.15.13"),
                "expected upgrade-to-2.x message mentioning detected 1.x version, got: {reason}"
            );
            let items = diagnostics.expect("expected structured diagnostic for 1.x CLI");
            assert!(items.iter().any(|item| {
                item.code == pamu_provider_api::ProviderDiagnosticCode::OpenCodeV1Unsupported
                    && item.severity == ProviderDiagnosticSeverity::Error
            }));
        }
        other => panic!("expected Unavailable for OpenCode 1.x CLI, got {other:?}"),
    }

    let mut session = adapter
        .connect(SessionContext {
            workspace: dir.path().to_path_buf(),
            launch: settings,
            native_session_id: None,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let event = session.events.recv().await.expect("disconnect event");
    match event {
        ProviderEvent::Disconnected { reason } => {
            assert!(
                reason.contains("2.x") && reason.contains("1.15.13"),
                "expected clear 2.x upgrade error on connect, got: {reason}"
            );
        }
        other => panic!("expected Disconnected event on 1.x connect, got {other:?}"),
    }
}

/// Verifies remote OpenCode 1.x server (HTML `/api/info` + JSON `/global/health`) is explicitly rejected.
#[tokio::test]
async fn rejects_remote_opencode_v1_server_with_upgrade_diagnostic() {
    let (url, server) = spawn_http_stub(|path, _auth| match path.as_str() {
        "/api/info" => (
            200,
            "text/html",
            "<!doctype html><html><title>OpenCode</title></html>".into(),
        ),
        "/global/health" => (
            200,
            "application/json",
            r#"{"healthy":true,"version":"1.18.32"}"#.into(),
        ),
        _ => (404, "text/plain", "not found".into()),
    })
    .await;

    let adapter = OpenCodeAdapter::default();
    let mut settings = ResolvedProviderLaunch::new("opencode");
    settings.spec.server_url = Some(url);

    let status = adapter.probe(settings).await;
    server.abort();

    match status {
        ProviderStatus::Unavailable {
            kind: _,
            reason,
            diagnostics,
        } => {
            assert!(
                reason.contains("2.x") && reason.contains("1.18.32"),
                "expected remote 1.x upgrade message, got: {reason}"
            );
            let items = diagnostics.expect("expected structured diagnostic for remote 1.x");
            assert!(items.iter().any(|item| {
                item.code == pamu_provider_api::ProviderDiagnosticCode::OpenCodeV1Unsupported
                    && item.severity == ProviderDiagnosticSeverity::Error
            }));
        }
        other => panic!("expected Unavailable for remote OpenCode 1.x server, got {other:?}"),
    }
}

/// Verifies remote 2.x probe sends UTF-8 Basic auth from `runtime.server_password` and never leaks secrets on 401.
#[tokio::test]
async fn probes_remote_v2_with_utf8_basic_auth_and_redacts_401() {
    let secret = "pässwörd-€-super-secret";
    let expected_auth = format!(
        "Basic {}",
        pamu_provider_api::util::encode_base64(format!("opencode:{secret}").as_bytes())
    );
    let expected_clone = expected_auth.clone();
    let (url, server) = spawn_http_stub(move |path, auth| {
        if auth != expected_clone {
            return (
                401,
                "application/json",
                r#"{"_tag":"UnauthorizedError","message":"Authentication required"}"#.into(),
            );
        }
        if path == "/api/info" {
            return (
                200,
                "application/json",
                r#"{"version":"2.2.5","pid":4242}"#.into(),
            );
        }
        (404, "application/json", "{}".into())
    })
    .await;

    let adapter = OpenCodeAdapter::default();

    let mut good = ResolvedProviderLaunch::new("opencode");
    good.spec.server_url = Some(url.clone());
    good.runtime.server_password = Some(secret.into());
    match adapter.probe(good).await {
        ProviderStatus::Available { version, .. } => assert_eq!(version, "2.2.5"),
        other => panic!("expected Available for authenticated remote 2.x server, got {other:?}"),
    }

    let mut bad = ResolvedProviderLaunch::new("opencode");
    bad.spec.server_url = Some(url);
    bad.runtime.server_password = Some("wrong-secret-value-xyz".into());
    match adapter.probe(bad).await {
        ProviderStatus::Unavailable { reason, .. } => {
            assert!(
                !reason.contains("wrong-secret-value-xyz"),
                "401 error leaked password: {reason}"
            );
            assert!(
                !reason.contains("127.0.0.1"),
                "401 error should not echo raw server URL: {reason}"
            );
        }
        other => panic!("expected Unavailable on 401, got {other:?}"),
    }

    server.abort();
}

/// Verifies local OpenCode 2.x shares one server process across concurrent threads of the same instance,
/// isolates separate instances/environments, strips legacy `OPENCODE_SERVER_PASSWORD`, and cleans up on shutdown.
#[tokio::test]
async fn shares_single_local_server_across_threads_and_isolates_instances() {
    let dir = tempfile::tempdir().unwrap();
    let resolver = TestResolver::new();
    let fixture = v2_fixture().to_string_lossy().into_owned();

    resolver.insert(
        "opencode-local-a",
        OpenCodeInstanceConfig {
            binary_path: Some(fixture.clone()),
            server_url: None,
            server_password_secret_ref: None,
            custom_models: Vec::new(),
        },
        vec![
            ("PAMU_TEST_CUSTOM_ENV".into(), "alpha".into()),
            // Even if a user mistakenly configures the legacy 1.x var, the adapter must strip it.
            (
                "OPENCODE_SERVER_PASSWORD".into(),
                "legacy-must-be-stripped".into(),
            ),
        ],
        None,
        Vec::new(),
    );
    resolver.insert(
        "opencode-local-b",
        OpenCodeInstanceConfig {
            binary_path: Some(fixture),
            server_url: None,
            server_password_secret_ref: None,
            custom_models: Vec::new(),
        },
        vec![("PAMU_TEST_CUSTOM_ENV".into(), "beta".into())],
        None,
        Vec::new(),
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [Arc::new(OpenCodeAdapter::default()) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    let thread_a1 = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-local-a".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let thread_a2 = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-local-a".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;
    let thread_b = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-local-b".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let limit = Duration::from_secs(20);
    let (turn_a1, turn_a2, turn_b) = tokio::join!(
        send_complete(&runtime, thread_a1, Uuid::new_v4(), "whoami", limit),
        send_complete(&runtime, thread_a2, Uuid::new_v4(), "whoami", limit),
        send_complete(&runtime, thread_b, Uuid::new_v4(), "whoami", limit),
    );

    let info_a1 = parse_whoami(&turn_a1.response);
    let info_a2 = parse_whoami(&turn_a2.response);
    let info_b = parse_whoami(&turn_b.response);

    assert_eq!(info_a1.get("env").map(String::as_str), Some("alpha"));
    assert_eq!(info_a2.get("env").map(String::as_str), Some("alpha"));
    assert_eq!(info_b.get("env").map(String::as_str), Some("beta"));
    assert_eq!(
        info_a1.get("pid"),
        info_a2.get("pid"),
        "concurrent threads on the same local instance must share a single OpenCode 2.x server"
    );
    assert_ne!(
        info_a1.get("pid"),
        info_b.get("pid"),
        "distinct instances must run isolated OpenCode 2.x servers"
    );

    runtime.shutdown().await;
}

/// Verifies remote `serverUrl` + `serverPassword` works end-to-end through `AgentRuntime`
/// with Remote workspace binding and authenticated catalog discovery.
#[tokio::test]
async fn connects_to_remote_v2_server_with_basic_auth_and_remote_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let password = "remote-utf8-password-€";
    let (url, _external_child) = spawn_external_v2_server(password).await;

    let resolver = TestResolver::new();
    resolver.insert(
        "opencode-remote",
        OpenCodeInstanceConfig {
            binary_path: None,
            server_url: Some(url),
            server_password_secret_ref: Some("sec_remote_pw_test01".into()),
            custom_models: vec![pamu_provider_api::CustomModelConfig {
                id: "custom-org/remote-model".into(),
                ..Default::default()
            }],
        },
        Vec::new(),
        Some(password.into()),
        vec![password.into()],
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [Arc::new(OpenCodeAdapter::default()) as Arc<dyn ProviderAdapter>],
    )
    .instance_resolver(resolver)
    .build()
    .unwrap();

    // Non-existent local path must be accepted because OpenCode remote uses Remote workspace binding.
    let remote_workspace = PathBuf::from("/remote/nonexistent/project");
    let catalog = runtime
        .list_instance_catalog("opencode-remote", remote_workspace.clone(), true)
        .await
        .unwrap();
    assert!(
        catalog
            .models
            .iter()
            .any(|m| m.id == "anthropic/claude-sonnet-4" && m.supports_vision)
    );
    assert!(
        catalog
            .models
            .iter()
            .any(|m| m.id == "custom-org/remote-model")
    );
    assert!(
        catalog
            .slash_commands
            .iter()
            .any(|c| c.name == "review" && c.source == SlashCommandSource::Native)
    );

    let thread_id = runtime
        .create_thread(CreateThread {
            workspace: remote_workspace,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("opencode"),
            instance_id: Some("opencode-remote".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: Some("anthropic/claude-sonnet-4".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let turn = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "whoami",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed);
    let info = parse_whoami(&turn.response);
    assert_eq!(info.get("env").map(String::as_str), Some("external-server"));
    assert_eq!(
        info.get("model").map(String::as_str),
        Some("anthropic/claude-sonnet-4:high")
    );

    runtime.shutdown().await;
}

/// Verifies OpenCode 2.x streams reasoning blocks, structured tool calls & progress, non-zero exit failures,
/// MCP tool errors, `todowrite` plans, and classified/redacted turn-level failure details.
#[tokio::test]
async fn streams_reasoning_tools_plan_and_structured_failures() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [Arc::new(OpenCodeAdapter::default()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let mut provider = ProviderLaunchSpec::new("opencode");
    provider.executable_path = Some(v2_fixture());
    let thread_id = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider,
            instance_id: None,
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let turn = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "reasoning-and-tools",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed);
    assert_eq!(turn.response, "all tools completed");

    let has_reasoning = turn.items.iter().any(|item| {
        matches!(
            item,
            TurnItem::Reasoning {
                text,
                completed_at: Some(_),
                ..
            } if text == "Inspecting workspace and running checks."
        )
    });
    assert!(
        has_reasoning,
        "expected completed reasoning block: {:?}",
        turn.items
    );

    let sh_ok = turn
        .items
        .iter()
        .find(|item| matches!(item, TurnItem::ToolCall { call_id, .. } if call_id == "call_sh_ok"));
    assert!(
        matches!(
            sh_ok,
            Some(TurnItem::ToolCall {
                tool_kind: ToolKind::Command,
                status: ToolCallStatus::Completed,
                command: Some(cmd),
                output: Some(out),
                exit_code: Some(0),
                ..
            }) if cmd == "echo ok" && out.contains("ok")
        ),
        "unexpected shell success tool item: {sh_ok:?}"
    );

    let sh_fail = turn.items.iter().find(
        |item| matches!(item, TurnItem::ToolCall { call_id, .. } if call_id == "call_sh_fail"),
    );
    assert!(
        matches!(
            sh_fail,
            Some(TurnItem::ToolCall {
                tool_kind: ToolKind::Command,
                status: ToolCallStatus::Failed,
                exit_code: Some(2),
                error: Some(_),
                ..
            })
        ),
        "non-zero exit shell must map to Failed: {sh_fail:?}"
    );

    let mcp_fail = turn
        .items
        .iter()
        .find(|item| matches!(item, TurnItem::ToolCall { call_id, .. } if call_id == "call_mcp"));
    assert!(
        matches!(
            mcp_fail,
            Some(TurnItem::ToolCall {
                tool_kind: ToolKind::Mcp,
                status: ToolCallStatus::Failed,
                error: Some(err),
                ..
            }) if err == "issue not found"
        ),
        "unexpected MCP failed tool item: {mcp_fail:?}"
    );

    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    let plan = snapshot.plan.expect("expected todowrite execution plan");
    assert_eq!(plan.steps.len(), 2);
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);

    // Structured turn failure #1: rate limit + secret redaction.
    let rate_limit_turn = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "fail-rate-limit",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(rate_limit_turn.status, TurnStatus::Failed);
    let detail = rate_limit_turn
        .failure
        .expect("expected structured FailureDetail for 429");
    assert_eq!(detail.category, FailureCategory::RateLimit);
    assert!(detail.retryable);
    assert!(
        !detail.summary.contains("sk-ant-secret1234567890"),
        "secret leaked into failure summary: {}",
        detail.summary
    );

    // Structured turn failure #2: `<none>` message recovered from HTML `<title>`.
    let html_fail_turn = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "fail-html-none",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(html_fail_turn.status, TurnStatus::Failed);
    let html_detail = html_fail_turn
        .failure
        .expect("expected structured FailureDetail for 502");
    assert_eq!(html_detail.category, FailureCategory::Network);
    assert!(html_detail.retryable);
    assert!(
        html_detail.summary.contains("502 Bad Gateway") && !html_detail.summary.contains("<none>"),
        "expected readable HTML title summary, got: {}",
        html_detail.summary
    );

    runtime.shutdown().await;
}

/// Verifies model hot-switching, native slash commands (`/review`, `/compact`), and inline/path attachments.
#[tokio::test]
async fn supports_model_hot_switch_slash_commands_and_attachments() {
    let dir = tempfile::tempdir().unwrap();
    let services = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [Arc::new(OpenCodeAdapter::default()) as Arc<dyn ProviderAdapter>],
    )
    .build_services()
    .unwrap();
    let runtime = services.runtime;

    let mut provider = ProviderLaunchSpec::new("opencode");
    provider.executable_path = Some(v2_fixture());

    let catalog = runtime
        .list_provider_catalog(provider.clone(), dir.path().to_path_buf(), true)
        .await
        .unwrap();
    assert_eq!(catalog.models.len(), 2);
    assert_eq!(
        catalog.models[0].effort_levels,
        vec!["low", "medium", "high"]
    );
    assert_eq!(catalog.models[0].default_effort.as_deref(), Some("medium"));
    assert_eq!(catalog.slash_commands.len(), 2);

    let thread_id = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider,
            instance_id: None,
            permission_mode: Some(PermissionMode::Ask),
            model_id: Some("anthropic/claude-sonnet-4".into()),
            reasoning_effort: Some("medium".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    // Turn 1: initial model.
    let t1 = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "whoami",
        Duration::from_secs(20),
    )
    .await;
    let info1 = parse_whoami(&t1.response);
    assert_eq!(
        info1.get("model").map(String::as_str),
        Some("anthropic/claude-sonnet-4:medium")
    );

    // Hot-switch model and reasoning effort without reconnecting.
    runtime
        .set_thread_execution_settings(
            thread_id,
            None,
            Some(Some("openai/gpt-5".into())),
            Some(Some("high".into())),
        )
        .await
        .unwrap();
    let t2 = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "whoami",
        Duration::from_secs(20),
    )
    .await;
    let info2 = parse_whoami(&t2.response);
    assert_eq!(info2.get("pid"), info1.get("pid"));
    assert_eq!(
        info2.get("model").map(String::as_str),
        Some("openai/gpt-5:high")
    );

    // Native slash commands (`/review` and `/compact`).
    let review = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "/review src/lib.rs",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(review.response, "cmd:review:src/lib.rs");

    let compact = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "/compact",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(compact.status, TurnStatus::Completed);
    assert!(
        compact.response.is_empty(),
        "OpenCode /compact must not emit plain assistant text, got {:?}",
        compact.response
    );

    // Attachments: inline PNG + non-image text file (degrades to path reference).
    let staged_png = services
        .attachments
        .stage(
            thread_id.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "pixel.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let staged_txt = services
        .attachments
        .stage(
            thread_id.to_string(),
            None,
            StageAttachmentInput::Text {
                file_name: Some("notes.txt".into()),
                text: "hello attachment".into(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();

    let att_turn = send_turn_complete(
        &runtime,
        thread_id,
        TurnInput {
            prompt: "inspect-attachments".into(),
            attachments: vec![
                TurnAttachmentMeta {
                    id: staged_png.id,
                    file_name: staged_png.file_name,
                    mime_type: staged_png.mime_type,
                    size_bytes: staged_png.size_bytes,
                    source: staged_png.source,
                    delivery: TurnAttachmentDelivery::InlineImage,
                    claimed_path: None,
                    thumbnail_data_url: staged_png.thumbnail_data_url,
                },
                TurnAttachmentMeta {
                    id: staged_txt.id,
                    file_name: staged_txt.file_name,
                    mime_type: staged_txt.mime_type,
                    size_bytes: staged_txt.size_bytes,
                    source: staged_txt.source,
                    delivery: TurnAttachmentDelivery::PathReference,
                    claimed_path: None,
                    thumbnail_data_url: None,
                },
            ],
            references: Vec::new(),
            skills: Vec::new(),
            handoff_context: None,
            permission_mode: PermissionMode::Ask,
            model_id: Some("openai/gpt-5".into()),
            reasoning_effort: Some("high".into()),
        },
    )
    .await;
    assert_eq!(att_turn.status, TurnStatus::Completed);
    let parsed: serde_json::Value = serde_json::from_str(&att_turn.response).unwrap();
    assert_eq!(parsed["filesCount"], 1);
    assert_eq!(parsed["firstUriPrefix"], "data:image/png;base64,");
    assert_eq!(parsed["firstName"], "pixel.png");
    assert!(parsed["text"].as_str().unwrap().contains("notes.txt"));

    runtime.shutdown().await;
}

/// Verifies all 4 `PermissionMode` tiers (`ReadOnly`, `AutoEdit`, `Ask`, `FullAccess`) and hot-switching
/// both server permission rules (`PATCH /api/session/{id}`) and client-side `permission.asked` gating.
#[tokio::test]
async fn enforces_four_tier_permission_modes_and_hot_switching() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("src")).unwrap();
    fs::write(
        dir.path().join("src").join("app.ts"),
        "export const x = 1;\n",
    )
    .unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        dir.path().join("runtime.sqlite3"),
        [Arc::new(OpenCodeAdapter::default()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();

    let mut provider = ProviderLaunchSpec::new("opencode");
    provider.executable_path = Some(v2_fixture());
    let thread_id = runtime
        .create_thread(CreateThread {
            workspace: dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider,
            instance_id: None,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let limit = Duration::from_secs(20);

    // 1. ReadOnly: hard-rejects edits and shell without opening an approval prompt.
    let ro_edit = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "perm-edit-inside",
        limit,
    )
    .await;
    assert!(
        ro_edit.response.starts_with("decision=reject;"),
        "ReadOnly must auto-reject file edits: {}",
        ro_edit.response
    );
    let ro_shell = send_complete(&runtime, thread_id, Uuid::new_v4(), "perm-shell", limit).await;
    assert!(
        ro_shell.response.starts_with("decision=reject;"),
        "ReadOnly must auto-reject shell: {}",
        ro_shell.response
    );

    // 2. Hot-switch to AutoEdit: edits inside workspace auto-allow; outside workspace and shell prompt user.
    runtime
        .set_thread_permission_mode(thread_id, PermissionMode::AutoEdit)
        .await
        .unwrap();
    let ae_rules = send_complete(&runtime, thread_id, Uuid::new_v4(), "whoami", limit).await;
    assert!(
        ae_rules.response.contains("edit=allow") && ae_rules.response.contains("shell=ask"),
        "expected AutoEdit session rules patched: {}",
        ae_rules.response
    );
    let ae_inside = send_complete(
        &runtime,
        thread_id,
        Uuid::new_v4(),
        "perm-edit-inside",
        limit,
    )
    .await;
    assert_eq!(ae_inside.response, "decision=once;msg=");

    // Outside-workspace path in AutoEdit must prompt user!
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    let out_turn = Uuid::new_v4();
    runtime
        .send(thread_id, out_turn, "perm-edit-outside".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    assert!(matches!(request.interaction, Interaction::Approval { .. }));
    runtime
        .respond(
            thread_id,
            request.id,
            InteractionReply::Choose {
                option_id: "reject".into(),
            },
        )
        .await
        .unwrap();
    next_change(
        &mut sub,
        limit,
        |c| matches!(c, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;
    let out_result = runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|t| t.id == out_turn)
        .unwrap();
    assert!(out_result.response.starts_with("decision=reject;"));

    // 3. Hot-switch to Ask: even inside-workspace edits must prompt user.
    runtime
        .set_thread_permission_mode(thread_id, PermissionMode::Ask)
        .await
        .unwrap();
    let ask_turn = Uuid::new_v4();
    runtime
        .send(thread_id, ask_turn, "perm-edit-inside".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |c| {
        matches!(c, ThreadChange::InteractionOpened { .. })
    })
    .await
    else {
        unreachable!()
    };
    runtime
        .respond(
            thread_id,
            request.id,
            InteractionReply::Choose {
                option_id: "once".into(),
            },
        )
        .await
        .unwrap();
    next_change(
        &mut sub,
        limit,
        |c| matches!(c, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;

    // 4. Hot-switch to FullAccess: shell auto-allows without prompting.
    runtime
        .set_thread_permission_mode(thread_id, PermissionMode::FullAccess)
        .await
        .unwrap();
    let fa_rules = send_complete(&runtime, thread_id, Uuid::new_v4(), "whoami", limit).await;
    assert!(
        fa_rules.response.contains("*=allow"),
        "expected FullAccess rules patched: {}",
        fa_rules.response
    );
    let fa_shell = send_complete(&runtime, thread_id, Uuid::new_v4(), "perm-shell", limit).await;
    assert_eq!(fa_shell.response, "decision=once;msg=");

    runtime.shutdown().await;
}

/// Verifies full protocol round trip against the OpenCode 2.x fixture server.
#[tokio::test]
async fn opencode_v2_round_trips_http_and_sse_protocol() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js");
    protocol_round_trip(Arc::new(OpenCodeAdapter::default()), &fixture).await;
}

/// Verifies OpenCode 2.x `ProviderCommand::Compact` upgrades `/api/session/{id}/compact`
/// into structured `CompactionStarted` -> `CompactionCompleted` without leaking plain `TextDelta`.
#[tokio::test]
async fn opencode_v2_compact_emits_structured_lifecycle_without_text_delta() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = OpenCodeAdapter::default();
    let mut session = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
                provider: "opencode".into(),
                executable_path: Some(v2_fixture()),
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
            .expect("opencode compact timed out")
            .expect("opencode session closed prematurely");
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
                usage: Some(ContextUsage {
                    used_tokens: 9_600,
                    max_tokens: Some(128_000),
                }),
            } if id == &turn_id && summary == "compacted"
        )),
        "expected CompactionCompleted with summary and usage, got {events:?}"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, ProviderEvent::TextDelta { .. })),
        "OpenCode compaction must not emit plain TextDelta"
    );
}

/// Verifies process death mid-turn and during approval fails cleanly and resumes after restart.
#[tokio::test]
async fn opencode_v2_recovers_from_crash_scenarios() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js");
    crash_scenarios(Arc::new(OpenCodeAdapter::default()), &fixture).await;
}

/// Configurable HTTP/SSE test server state for testing OpenCode resume failures,
/// MCP errors/remote isolation, permission auto-reply errors, corrupt SSE, and idle EOF backoff.
#[derive(Clone, Default)]
struct MockV2Config {
    patch_session_status: u16,
    post_model_status: u16,
    fail_mcp_names: Vec<String>,
    disconnect_mcp_status: u16,
    perm_reply_status: u16,
    sse_immediate_eof: bool,
    corrupt_frame_on_prompt: bool,
    prompt_perm_action: Option<(String, Vec<String>)>,
}

/// Captures HTTP requests and `/api/event` connection count against a mock OpenCode 2.x server.
struct MockV2State {
    config: MockV2Config,
    event_hits: std::sync::atomic::AtomicUsize,
    requests: Mutex<Vec<(String, String)>>,
    sse_tx: tokio::sync::broadcast::Sender<String>,
}

/// Spawns a local HTTP/SSE OpenCode 2.x test server driven by `config`.
async fn spawn_mock_v2_server(
    config: MockV2Config,
) -> (String, Arc<MockV2State>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (sse_tx, _) = tokio::sync::broadcast::channel(64);
    let state = Arc::new(MockV2State {
        config,
        event_hits: std::sync::atomic::AtomicUsize::new(0),
        requests: Mutex::new(Vec::new()),
        sse_tx,
    });
    let state_clone = Arc::clone(&state);
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let state = Arc::clone(&state_clone);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                    if raw.len() > 64 * 1024 {
                        return;
                    }
                };
                let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let mut lines = head.lines();
                let first_line = lines.next().unwrap_or_default();
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts
                    .next()
                    .unwrap_or("/")
                    .split('?')
                    .next()
                    .unwrap_or("/")
                    .to_string();
                let content_len: usize = lines
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                let body_start = header_end + 4;
                while raw.len() < body_start + content_len {
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let body_bytes = &raw[body_start..(body_start + content_len).min(raw.len())];
                let body_json: serde_json::Value =
                    serde_json::from_slice(body_bytes).unwrap_or(serde_json::Value::Null);

                state
                    .requests
                    .lock()
                    .unwrap()
                    .push((method.clone(), path.clone()));

                if method == "GET" && path == "/api/event" {
                    state
                        .event_hits
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if state.config.sse_immediate_eof {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: ready\r\n\r\n",
                            )
                            .await;
                        let _ = stream.shutdown().await;
                        return;
                    }
                    let mut rx = state.sse_tx.subscribe();
                    if stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n: ready\r\n\r\n",
                        )
                        .await
                        .is_err()
                    {
                        return;
                    }
                    while let Ok(frame) = rx.recv().await {
                        if stream.write_all(frame.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    return;
                }

                let (status, payload): (u16, serde_json::Value) = match (
                    method.as_str(),
                    path.as_str(),
                ) {
                    ("GET", "/api/info") => {
                        (200, serde_json::json!({ "version": "2.2.5", "pid": 1234 }))
                    }
                    ("POST", "/api/session") => (200, serde_json::json!({ "id": "ses_mock" })),
                    ("GET", p) if p.starts_with("/api/session/") => (
                        200,
                        serde_json::json!({ "id": p.trim_start_matches("/api/session/"), "directory": "/tmp" }),
                    ),
                    ("PATCH", p) if p.starts_with("/api/session/") => {
                        let code = if state.config.patch_session_status == 0 {
                            200
                        } else {
                            state.config.patch_session_status
                        };
                        (
                            code,
                            serde_json::json!({ "id": p.trim_start_matches("/api/session/") }),
                        )
                    }
                    ("POST", p) if p.ends_with("/model") => {
                        let code = if state.config.post_model_status == 0 {
                            200
                        } else {
                            state.config.post_model_status
                        };
                        (code, serde_json::json!({ "ok": code == 200 }))
                    }
                    ("POST", "/api/mcp") => {
                        let name = body_json["name"].as_str().unwrap_or("");
                        if state.config.fail_mcp_names.iter().any(|n| n == name) {
                            (
                                500,
                                serde_json::json!({ "message": format!("failed {name}") }),
                            )
                        } else {
                            (200, serde_json::json!({ "ok": true }))
                        }
                    }
                    ("POST", p) if p.starts_with("/api/mcp/") && p.ends_with("/disconnect") => {
                        let code = if state.config.disconnect_mcp_status == 0 {
                            200
                        } else {
                            state.config.disconnect_mcp_status
                        };
                        (code, serde_json::json!({ "ok": code == 200 }))
                    }
                    ("POST", p) if p.ends_with("/prompt") => {
                        let sess_id = p
                            .trim_start_matches("/api/session/")
                            .trim_end_matches("/prompt");
                        let _ = state.sse_tx.send(format!(
                            "data: {}\r\n\r\n",
                            serde_json::json!({ "type": "session.execution.started", "data": { "sessionID": sess_id } })
                        ));
                        if state.config.corrupt_frame_on_prompt {
                            let _ = state.sse_tx.send(
                                "data: {corrupt-json Authorization: Bearer top-secret-sse-val}\r\n\r\n".into(),
                            );
                        }
                        if let Some((action, resources)) = state.config.prompt_perm_action.clone() {
                            let _ = state.sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({
                                    "type": "permission.asked",
                                    "data": {
                                        "id": "req_perm_1",
                                        "sessionID": sess_id,
                                        "action": action,
                                        "resources": resources,
                                    }
                                })
                            ));
                        } else {
                            let msg_id = "msg_mock_1";
                            let _ = state.sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({
                                    "type": "session.text.delta",
                                    "data": { "sessionID": sess_id, "assistantMessageID": msg_id, "ordinal": 0, "delta": "recovered-after-corrupt" }
                                })
                            ));
                            let _ = state.sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({ "type": "session.execution.succeeded", "data": { "sessionID": sess_id } })
                            ));
                        }
                        (200, serde_json::json!({ "id": "prompt_1" }))
                    }
                    ("POST", p) if p.contains("/permission/") && p.ends_with("/reply") => {
                        let code = if state.config.perm_reply_status == 0 {
                            200
                        } else {
                            state.config.perm_reply_status
                        };
                        (code, serde_json::json!({ "ok": code == 200 }))
                    }
                    _ => (404, serde_json::json!({ "message": "not found" })),
                };
                let body_str = serde_json::to_string(&payload).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                    body_str.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), state, task)
}

/// Verifies resuming a native OpenCode session disconnects with explicit error when `PATCH /api/session/{id}`
/// or `POST /api/session/{id}/model` fails, rather than swallowing errors and running with mismatched cache.
#[tokio::test]
async fn opencode_resume_sync_failures_disconnect_instead_of_silently_continuing() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = OpenCodeAdapter::default();

    // Case A: permission PATCH failure during resume.
    let (url_perm, _st_a, task_a) = spawn_mock_v2_server(MockV2Config {
        patch_session_status: 500,
        ..Default::default()
    })
    .await;
    let mut settings_a = ResolvedProviderLaunch::new("opencode");
    settings_a.spec.server_url = Some(url_perm);
    let mut sess_a = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: Some("ses_resume".into()),
            launch: settings_a,
            permission_mode: PermissionMode::ReadOnly,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let ev_a = tokio::time::timeout(Duration::from_secs(5), sess_a.events.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(ev_a, ProviderEvent::Disconnected { ref reason } if reason.contains("Failed to restore OpenCode session permissions")),
        "expected permission sync failure disconnect, got: {ev_a:?}"
    );
    task_a.abort();

    // Case B: model sync POST failure during resume.
    let (url_model, _st_b, task_b) = spawn_mock_v2_server(MockV2Config {
        patch_session_status: 200,
        post_model_status: 500,
        ..Default::default()
    })
    .await;
    let mut settings_b = ResolvedProviderLaunch::new("opencode");
    settings_b.spec.server_url = Some(url_model);
    let mut sess_b = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: Some("ses_resume".into()),
            launch: settings_b,
            permission_mode: PermissionMode::Ask,
            model_id: Some("openai/gpt-5".into()),
            reasoning_effort: Some("high".into()),
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let ev_b = tokio::time::timeout(Duration::from_secs(5), sess_b.events.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(ev_b, ProviderEvent::Disconnected { ref reason } if reason.contains("Failed to restore OpenCode session model")),
        "expected model sync failure disconnect, got: {ev_b:?}"
    );
    task_b.abort();
}

/// Verifies OpenCode external MCP registration failures emit `ExternalMcpRegistrationFailed`,
/// and remote endpoints attempt MCP disconnect sync while surfacing `RemoteMcpIsolationNotice`.
#[tokio::test]
async fn opencode_mcp_failure_and_remote_isolation_notices_and_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = OpenCodeAdapter::default();

    // 1. Failing MCP server emits ExternalMcpRegistrationFailed + remote server emits RemoteMcpIsolationNotice.
    let (url_1, _st_1, task_1) = spawn_mock_v2_server(MockV2Config {
        fail_mcp_names: vec!["broken_srv".into()],
        ..Default::default()
    })
    .await;
    let make_mcp = |name: &str| ResolvedExternalMcpServer {
        id: format!("id-{name}"),
        name: name.into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::Stdio {
            command: "node".into(),
            args: vec!["-v".into()],
            env: Vec::new(),
        },
        secret_values: Vec::new(),
    };

    let mut settings = ResolvedProviderLaunch::new("opencode");
    settings.spec.server_url = Some(url_1.clone());
    let mut s1 = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: settings.clone(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: Vec::new(),
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: vec![make_mcp("github"), make_mcp("broken_srv")],
                external_mcp_fingerprint: "fp-1".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();

    let ev1 = tokio::time::timeout(Duration::from_secs(5), s1.events.recv())
        .await
        .unwrap()
        .unwrap();
    let ev2 = tokio::time::timeout(Duration::from_secs(5), s1.events.recv())
        .await
        .unwrap()
        .unwrap();
    let _ = s1.commands.send(ProviderCommand::Shutdown).await;
    assert!(matches!(
        ev1,
        ProviderEvent::Notice {
            notice: ProviderNotice::ExternalMcpRegistrationFailed { ref server_name, .. },
            ..
        } if server_name == "broken_srv"
    ));
    assert!(matches!(
        ev2,
        ProviderEvent::Notice {
            notice: ProviderNotice::RemoteMcpIsolationNotice { ref server_url, ref unsynced_servers },
            ..
        } if server_url == &url_1 && unsynced_servers.is_empty()
    ));
    task_1.abort();

    // 2. Reconnecting to the SAME remote URL tests:
    //    - failed POST /api/mcp for a still-configured server does NOT trigger disconnect;
    //    - disabling `github` while remote disconnect fails (500) surfaces `unsyncedServers = ["github"]`;
    //    - retrying once disconnect returns 200 clears `unsyncedServers`.
    let fail_mcp_post = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_disconnect = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let recorded_paths = Arc::new(Mutex::new(Vec::<String>::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dyn_url = format!("http://{}", listener.local_addr().unwrap());
    let fail_mcp_flag = Arc::clone(&fail_mcp_post);
    let fail_flag = Arc::clone(&fail_disconnect);
    let paths_log = Arc::clone(&recorded_paths);
    let dyn_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let fail_mcp_flag = Arc::clone(&fail_mcp_flag);
            let fail_flag = Arc::clone(&fail_flag);
            let paths_log = Arc::clone(&paths_log);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let head = String::from_utf8_lossy(&buf[..n]);
                let first = head.lines().next().unwrap_or_default();
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                paths_log.lock().unwrap().push(format!("{method} {path}"));
                if method == "GET" && path == "/api/event" {
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: ready\r\n\r\n")
                        .await;
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    return;
                }
                let (code, body) = match (method, path) {
                    ("GET", "/api/info") => (200, r#"{"version":"2.2.5"}"#.to_string()),
                    ("POST", "/api/session") => (200, r#"{"id":"ses_dyn"}"#.to_string()),
                    ("POST", "/api/mcp") => {
                        if fail_mcp_flag.load(std::sync::atomic::Ordering::SeqCst) {
                            (
                                500,
                                r#"{"message":"mcp update temporarily failed"}"#.to_string(),
                            )
                        } else {
                            (200, r#"{"ok":true}"#.to_string())
                        }
                    }
                    ("POST", "/api/mcp/github/disconnect") => {
                        if fail_flag.load(std::sync::atomic::Ordering::SeqCst) {
                            (
                                500,
                                r#"{"message":"cannot disable shared remote mcp"}"#.to_string(),
                            )
                        } else {
                            (200, r#"{"ok":true}"#.to_string())
                        }
                    }
                    _ => (404, r#"{"message":"not found"}"#.to_string()),
                };
                let resp = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mut dyn_settings = ResolvedProviderLaunch::new("opencode");
    dyn_settings.spec.server_url = Some(dyn_url.clone());

    // Session A registers `github`.
    let mut sa = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: dyn_settings.clone(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: Vec::new(),
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: vec![make_mcp("github")],
                external_mcp_fingerprint: "fp-a".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), sa.events.recv()).await;
    let _ = sa.commands.send(ProviderCommand::Shutdown).await;

    // Session A2 keeps `github` configured while `POST /api/mcp` fails -> must NOT call `/disconnect`.
    fail_mcp_post.store(true, std::sync::atomic::Ordering::SeqCst);
    let mut sa2 = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: dyn_settings.clone(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: Vec::new(),
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: vec![make_mcp("github")],
                external_mcp_fingerprint: "fp-a2".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();
    let ev_a2_1 = tokio::time::timeout(Duration::from_secs(5), sa2.events.recv())
        .await
        .unwrap()
        .unwrap();
    let ev_a2_2 = tokio::time::timeout(Duration::from_secs(5), sa2.events.recv())
        .await
        .unwrap()
        .unwrap();
    let _ = sa2.commands.send(ProviderCommand::Shutdown).await;
    assert!(matches!(
        ev_a2_1,
        ProviderEvent::Notice {
            notice: ProviderNotice::ExternalMcpRegistrationFailed { ref server_name, .. },
            ..
        } if server_name == "github"
    ));
    assert!(matches!(
        ev_a2_2,
        ProviderEvent::Notice {
            notice: ProviderNotice::RemoteMcpIsolationNotice { ref unsynced_servers, .. },
            ..
        } if unsynced_servers.is_empty()
    ));
    assert!(
        !recorded_paths
            .lock()
            .unwrap()
            .iter()
            .any(|p| p == "POST /api/mcp/github/disconnect"),
        "failed POST /api/mcp for active server must not trigger disconnect"
    );

    // Re-seed `github` with POST succeeding, then Session B disables `github` while disconnect returns 500 -> unsyncedServers = ["github"].
    fail_mcp_post.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut sa3 = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: dyn_settings.clone(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: Vec::new(),
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: vec![make_mcp("github")],
                external_mcp_fingerprint: "fp-a3".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), sa3.events.recv()).await;
    let _ = sa3.commands.send(ProviderCommand::Shutdown).await;

    let mut sb = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: dyn_settings.clone(),
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: vec!["github".into()],
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: Vec::new(),
                external_mcp_fingerprint: "fp-b".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();
    let ev_b = tokio::time::timeout(Duration::from_secs(5), sb.events.recv())
        .await
        .unwrap()
        .unwrap();
    let _ = sb.commands.send(ProviderCommand::Shutdown).await;
    assert!(matches!(
        ev_b,
        ProviderEvent::Notice {
            notice: ProviderNotice::RemoteMcpIsolationNotice {
                ref server_url,
                ref unsynced_servers,
            },
            ..
        } if server_url == &dyn_url && unsynced_servers == &vec!["github".to_string()]
    ));
    assert!(
        recorded_paths
            .lock()
            .unwrap()
            .iter()
            .any(|p| p == "POST /api/mcp/github/disconnect")
    );

    // Session C retries with remote disconnect now succeeding (200); `github` stays reported
    // because remote servers still cannot honor per-session `disabled_workspace_mcp_names`.
    fail_disconnect.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut sc = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: dyn_settings,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: SessionMcpPolicy {
                disabled_workspace_mcp_names: vec!["github".into()],
                native_mcp_json_names: Vec::new(),
                external_mcp_servers: Vec::new(),
                external_mcp_fingerprint: "fp-c".into(),
                is_subagent: false,
            },
        })
        .await
        .unwrap();
    let ev_c = tokio::time::timeout(Duration::from_secs(5), sc.events.recv())
        .await
        .unwrap()
        .unwrap();
    let _ = sc.commands.send(ProviderCommand::Shutdown).await;
    assert!(matches!(
        ev_c,
        ProviderEvent::Notice {
            notice: ProviderNotice::RemoteMcpIsolationNotice {
                ref server_url,
                ref unsynced_servers,
            },
            ..
        } if server_url == &dyn_url && unsynced_servers == &vec!["github".to_string()]
    ));
    dyn_task.abort();
}

/// Verifies client-side `AutoAllow` and `HardReject` permission reply HTTP failures propagate
/// error/disconnect instead of silently hanging with `let _ =`.
#[tokio::test]
async fn opencode_auto_permission_reply_failures_propagate_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = OpenCodeAdapter::default();

    for (mode, action, resources, expected_snippet) in [
        (
            PermissionMode::FullAccess,
            "edit",
            vec!["src/main.rs".to_string()],
            "Failed to auto-allow OpenCode permission request",
        ),
        (
            PermissionMode::ReadOnly,
            "shell",
            vec!["rm -rf tmp".to_string()],
            "Failed to auto-reject OpenCode permission request",
        ),
    ] {
        let (url, _st, task) = spawn_mock_v2_server(MockV2Config {
            perm_reply_status: 500,
            prompt_perm_action: Some((action.into(), resources)),
            ..Default::default()
        })
        .await;
        let mut settings = ResolvedProviderLaunch::new("opencode");
        settings.spec.server_url = Some(url);
        let mut sess = adapter
            .connect(SessionContext {
                workspace: dir.path().into(),
                native_session_id: None,
                launch: settings,
                permission_mode: mode,
                model_id: None,
                reasoning_effort: None,
                workspace_trust: Default::default(),
            })
            .await
            .unwrap();
        sess.commands
            .send(ProviderCommand::Start {
                turn_id: Uuid::new_v4(),
                input: TurnInput {
                    prompt: "trigger-perm".into(),
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: mode,
                    model_id: None,
                    reasoning_effort: None,
                },
            })
            .await
            .unwrap();

        let disconnect = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = sess.events.recv().await {
                if let ProviderEvent::Disconnected { reason } = ev {
                    return reason;
                }
            }
            String::new()
        })
        .await
        .unwrap();
        assert!(
            disconnect.contains(expected_snippet),
            "expected '{expected_snippet}', got: {disconnect}"
        );
        task.abort();
    }
}

/// Verifies corrupt SSE JSON payloads do not stall valid trailing events and idle SSE EOFs
/// reconnect with exponential backoff before tripping the short-connection circuit breaker.
#[tokio::test]
async fn opencode_corrupt_sse_skipped_and_idle_eof_backoff_circuit_breaker() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = OpenCodeAdapter::default();

    // 1. Corrupt SSE frame skipped cleanly without dropping subsequent valid turn completion.
    let (url_corrupt, _st_c, task_c) = spawn_mock_v2_server(MockV2Config {
        corrupt_frame_on_prompt: true,
        ..Default::default()
    })
    .await;
    let mut settings_c = ResolvedProviderLaunch::new("opencode");
    settings_c.spec.server_url = Some(url_corrupt);
    let mut sess_c = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: settings_c,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    sess_c
        .commands
        .send(ProviderCommand::Start {
            turn_id: Uuid::new_v4(),
            input: TurnInput {
                prompt: "corrupt-then-ok".into(),
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
                permission_mode: PermissionMode::Ask,
                model_id: None,
                reasoning_effort: None,
            },
        })
        .await
        .unwrap();
    let mut text = String::new();
    let status = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = sess_c.events.recv().await {
            match ev {
                ProviderEvent::TextDelta { text: delta, .. } => text.push_str(&delta),
                ProviderEvent::TurnFinished { status, .. } => return status,
                _ => {}
            }
        }
        panic!("closed without TurnFinished");
    })
    .await
    .unwrap();
    let _ = sess_c.commands.send(ProviderCommand::Shutdown).await;
    assert_eq!(status, TurnStatus::Completed);
    assert_eq!(text, "recovered-after-corrupt");
    task_c.abort();

    // 2. Repeated immediate idle SSE EOF backs off (250ms + 500ms + 1000ms + 2000ms) and trips circuit breaker on 5th EOF.
    let (url_eof, state_eof, task_eof) = spawn_mock_v2_server(MockV2Config {
        sse_immediate_eof: true,
        ..Default::default()
    })
    .await;
    let mut settings_eof = ResolvedProviderLaunch::new("opencode");
    settings_eof.spec.server_url = Some(url_eof);
    let started = std::time::Instant::now();
    let mut sess_eof = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
            native_session_id: None,
            launch: settings_eof,
            permission_mode: PermissionMode::Ask,
            model_id: None,
            reasoning_effort: None,
            workspace_trust: Default::default(),
        })
        .await
        .unwrap();
    let reason = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(ev) = sess_eof.events.recv().await {
            if let ProviderEvent::Disconnected { reason } = ev {
                return reason;
            }
        }
        panic!("closed without Disconnected");
    })
    .await
    .unwrap();
    let elapsed = started.elapsed();
    let hits = state_eof
        .event_hits
        .load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        hits, 5,
        "expected initial connect + 4 backoff retries before 5th short EOF circuit break"
    );
    assert!(
        elapsed >= Duration::from_millis(3_200),
        "expected exponential backoff total delay >= 3.2s, elapsed: {elapsed:?}"
    );
    assert!(
        reason.contains("circuit breaker"),
        "expected circuit breaker disconnect reason, got: {reason}"
    );
    task_eof.abort();
}

/// Verifies OpenCode `connect()` cancels promptly on `Interrupt` and `Shutdown` when remote bootstrap stalls.
#[tokio::test]
async fn opencode_connect_cancels_promptly_on_interrupt_and_shutdown() {
    use tokio::net::TcpListener;

    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hang_server = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            // Keep accepted TCP streams open without writing any HTTP response so `GET /api/info` stalls.
            held.push(stream);
        }
    });

    let adapter = OpenCodeAdapter::default();
    let make_launch = || {
        let mut launch = ResolvedProviderLaunch::new("opencode");
        launch.spec.server_url = Some(format!("http://{addr}"));
        launch
    };

    // Case A: Interrupt cancels stalled connect promptly with TurnFinished(Interrupted) + Disconnected.
    let mut sess_a = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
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
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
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
        "expected TurnFinished(Interrupted) on OpenCode connect cancel"
    );
    assert!(
        saw_disconnected,
        "expected Disconnected on OpenCode connect cancel"
    );
    assert!(started.elapsed() < Duration::from_secs(3));

    // Case B: Shutdown cancels stalled connect promptly without waiting for probe timeout.
    let mut sess_b = adapter
        .connect(SessionContext {
            workspace: dir.path().into(),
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
    let ev = tokio::time::timeout(Duration::from_secs(3), sess_b.events.recv())
        .await
        .expect("shutdown during OpenCode connect must not wait for HTTP timeout")
        .expect("expected Disconnected");
    assert!(matches!(ev, ProviderEvent::Disconnected { .. }));
    assert!(shut_started.elapsed() < Duration::from_secs(3));

    hang_server.abort();
}

/// Verifies OpenCode switching back to Default model (`model_id: None`) resolves a valid default
/// `ModelRef` from server config/catalog and never sends `{"model": null}` (which triggers HTTP 400).
#[tokio::test]
async fn opencode_switching_back_to_default_model_resolves_valid_model_ref_instead_of_null() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::broadcast;

    async fn run_case(
        config_response: Option<serde_json::Value>,
        model_list_response: serde_json::Value,
        expected_reset_model: Option<serde_json::Value>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (sse_tx, _) = broadcast::channel::<String>(32);
        let recorded_models = Arc::new(tokio::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let saw_null_model = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let recorded_bg = Arc::clone(&recorded_models);
        let saw_null_bg = Arc::clone(&saw_null_model);
        let sse_bg = sse_tx.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let sse_tx = sse_bg.clone();
                let recorded = Arc::clone(&recorded_bg);
                let saw_null = Arc::clone(&saw_null_bg);
                let cfg_resp = config_response.clone();
                let models_resp = model_list_response.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16384];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let raw = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let Some(first_line) = raw.lines().next() else {
                        return;
                    };
                    let parts: Vec<&str> = first_line.split_whitespace().collect();
                    let method = parts.first().copied().unwrap_or("");
                    let path_only = parts
                        .get(1)
                        .copied()
                        .unwrap_or("")
                        .split('?')
                        .next()
                        .unwrap_or("");
                    let body_str = raw.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                    let body_json: serde_json::Value =
                        serde_json::from_str(body_str).unwrap_or(serde_json::Value::Null);

                    if method == "GET" && path_only == "/api/event" {
                        let mut rx = sse_tx.subscribe();
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n: ready\r\n\r\n",
                            )
                            .await;
                        while let Ok(frame) = rx.recv().await {
                            if stream.write_all(frame.as_bytes()).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }

                    let (status, payload) = match (method, path_only) {
                        ("GET", "/api/info") => (200u16, serde_json::json!({ "version": "2.2.5" })),
                        ("POST", "/api/session") => (200, serde_json::json!({ "id": "ses_def" })),
                        ("GET", "/api/config") => match cfg_resp {
                            Some(val) => (200, val),
                            None => (404, serde_json::json!({ "message": "not found" })),
                        },
                        ("GET", "/api/provider") => (200, serde_json::json!({ "data": [] })),
                        ("GET", "/api/model") => (200, models_resp),
                        ("POST", "/api/session/ses_def/model") => {
                            let model = body_json
                                .get("model")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null);
                            recorded.lock().await.push(model.clone());
                            if model.is_null() {
                                saw_null.store(true, std::sync::atomic::Ordering::SeqCst);
                                (
                                    400,
                                    serde_json::json!({ "message": "model must be an object, not null" }),
                                )
                            } else {
                                (200, serde_json::json!({ "ok": true }))
                            }
                        }
                        ("POST", "/api/session/ses_def/prompt") => {
                            let _ = sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({ "type": "session.execution.started", "data": { "sessionID": "ses_def" } })
                            ));
                            let _ = sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({ "type": "session.text.delta", "data": { "sessionID": "ses_def", "assistantMessageID": "m1", "ordinal": 0, "delta": "ok" } })
                            ));
                            let _ = sse_tx.send(format!(
                                "data: {}\r\n\r\n",
                                serde_json::json!({ "type": "session.execution.succeeded", "data": { "sessionID": "ses_def" } })
                            ));
                            (200, serde_json::json!({ "id": "p1" }))
                        }
                        _ => (404, serde_json::json!({ "message": "not found" })),
                    };
                    let body = serde_json::to_string(&payload).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let adapter = OpenCodeAdapter::default();
        let mut launch = ResolvedProviderLaunch::new("opencode");
        launch.spec.server_url = Some(format!("http://{addr}"));
        let mut sess = adapter
            .connect(SessionContext {
                workspace: dir.path().into(),
                native_session_id: None,
                launch,
                permission_mode: PermissionMode::Ask,
                model_id: Some("anthropic/claude-sonnet-4".into()),
                reasoning_effort: Some("high".into()),
                workspace_trust: Default::default(),
            })
            .await
            .unwrap();

        // Turn 1 with explicit model.
        let t1 = Uuid::new_v4();
        sess.commands
            .send(ProviderCommand::Start {
                turn_id: t1,
                input: TurnInput {
                    prompt: "first".into(),
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: PermissionMode::Ask,
                    model_id: Some("anthropic/claude-sonnet-4".into()),
                    reasoning_effort: Some("high".into()),
                },
            })
            .await
            .unwrap();
        let s1 = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = sess.events.recv().await {
                if let ProviderEvent::TurnFinished { status, .. } = ev {
                    return status;
                }
            }
            panic!("closed before turn 1 finished");
        })
        .await
        .unwrap();
        assert_eq!(s1, TurnStatus::Completed);

        // Turn 2 switches back to Default model (`model_id: None, reasoning_effort: None`).
        let t2 = Uuid::new_v4();
        sess.commands
            .send(ProviderCommand::Start {
                turn_id: t2,
                input: TurnInput {
                    prompt: "second".into(),
                    attachments: Vec::new(),
                    references: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                    permission_mode: PermissionMode::Ask,
                    model_id: None,
                    reasoning_effort: None,
                },
            })
            .await
            .unwrap();
        let s2 = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = sess.events.recv().await {
                if let ProviderEvent::TurnFinished { status, .. } = ev {
                    return status;
                }
                if let ProviderEvent::Disconnected { reason } = ev {
                    panic!("unexpected disconnect during default model switch: {reason}");
                }
            }
            panic!("closed before turn 2 finished");
        })
        .await
        .unwrap();
        assert_eq!(s2, TurnStatus::Completed);
        assert!(
            !saw_null_model.load(std::sync::atomic::Ordering::SeqCst),
            "must never send null model to OpenCode /model endpoint"
        );
        let calls = recorded_models.lock().await;
        match expected_reset_model {
            Some(expected) => assert_eq!(calls.last(), Some(&expected)),
            None => assert!(
                calls.is_empty(),
                "expected no /model call when default cannot be resolved, got: {calls:?}"
            ),
        }

        let _ = sess.commands.send(ProviderCommand::Shutdown).await;
        server.abort();
    }

    // Case A: resolves default model from `GET /api/config`.
    run_case(
        Some(serde_json::json!({ "model": "openai/gpt-5" })),
        serde_json::json!({ "data": [] }),
        Some(serde_json::json!({ "providerID": "openai", "id": "gpt-5" })),
    )
    .await;

    // Case B: falls back to `GET /api/model` default entry when `/api/config` is absent.
    run_case(
        None,
        serde_json::json!({
            "data": [
                { "id": "gpt-5", "providerID": "openai", "name": "GPT-5" },
                { "id": "claude-sonnet-4", "providerID": "anthropic", "name": "Claude Sonnet 4", "default": true }
            ]
        }),
        Some(serde_json::json!({ "providerID": "anthropic", "id": "claude-sonnet-4" })),
    )
    .await;

    // Case C: no default model advertised anywhere -> never sends `{"model": null}` and still completes turn.
    run_case(None, serde_json::json!({ "data": [] }), None).await;
}
