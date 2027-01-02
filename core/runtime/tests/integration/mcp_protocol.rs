//! Black-box integration tests for Pamu's host-independent inbound MCP protocol core over
//! in-memory duplex transport (`rmcp::serve_client` <-> `rmcp::serve_server`).

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    HEAVY_HISTORY_READ_MAX_CONCURRENCY, RuntimeBuilder, RuntimeServices,
    WorkspaceCommandRulesProvider,
    host_contracts::{CommandRuleEffect, LocalMcpSettings, WorkspaceCommandRule},
    mcp::{
        MCP_INSPECT_MAX_BYTES, MCP_PROGRESS_INTERVAL_MS, MCP_WAIT_MAX_MS, McpCore, McpCoreTiming,
        McpInvocationScope, StaticLocalMcpPolicyProvider, validate_antigravity_tool_schema,
    },
    model::{ThreadOrigin, TurnItem},
    resolve_canonical_repo_root_key,
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionOptionKind, InteractionReply, InteractionRequest,
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderSession,
    ProviderStatus, SessionContext, ToolCallStatus, ToolKind, TurnStatus,
};
use rmcp::{
    ClientHandler,
    model::{
        CallToolRequestParams, CallToolResult, ClientCapabilities, ClientConfig, Implementation,
        JsonObject, NumberOrString, ProgressNotificationParam, ProgressToken, RequestMetaObject,
    },
    service::{NotificationContext, RoleClient, RunningService, serve_client, serve_server},
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, mpsc, oneshot};
use uuid::Uuid;

use crate::common;

/// Behavior executed by `McpFixtureAdapter` for each turn based on prompt prefix or fixture mode.
#[derive(Clone)]
enum FixtureTurnBehavior {
    Immediate {
        response: String,
        write_file: Option<(String, String)>,
    },
    HoldUntilRelease,
    WithToolCalls {
        count: usize,
    },
    OpenCommandApproval {
        command: String,
    },
}

/// Recorded execution metadata observed by `McpFixtureAdapter`.
#[derive(Clone, Debug)]
struct ObservedTurn {
    turn_id: Uuid,
    workspace: PathBuf,
    permission_mode: PermissionMode,
    prompt: String,
    model_id: Option<String>,
}

/// Map of held turn IDs to one-shot release channels used by `McpFixtureAdapter`.
type TurnGateMap = HashMap<Uuid, oneshot::Sender<(TurnStatus, String)>>;

/// Controllable in-memory provider adapter for black-box MCP protocol testing.
struct McpFixtureAdapter {
    id: &'static str,
    name: &'static str,
    default_behavior: Arc<Mutex<FixtureTurnBehavior>>,
    observed: Arc<Mutex<Vec<ObservedTurn>>>,
    approval_replies: Arc<Mutex<Vec<InteractionReply>>>,
    gates: Arc<Mutex<TurnGateMap>>,
    started_notify: Arc<Notify>,
}

impl McpFixtureAdapter {
    /// Creates a new fixture provider with immediate completion behavior.
    fn new(id: &'static str, name: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id,
            name,
            default_behavior: Arc::new(Mutex::new(FixtureTurnBehavior::Immediate {
                response: "fixture-ok".to_string(),
                write_file: None,
            })),
            observed: Arc::new(Mutex::new(Vec::new())),
            approval_replies: Arc::new(Mutex::new(Vec::new())),
            gates: Arc::new(Mutex::new(HashMap::new())),
            started_notify: Arc::new(Notify::new()),
        })
    }

    /// Configures how subsequent turns execute on this adapter.
    async fn set_behavior(&self, behavior: FixtureTurnBehavior) {
        *self.default_behavior.lock().await = behavior;
    }

    /// Releases a held turn with `status` and final `response` text.
    async fn release(&self, turn_id: Uuid, status: TurnStatus, response: impl Into<String>) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let text = response.into();
        loop {
            if let Some(tx) = self.gates.lock().await.remove(&turn_id) {
                let _ = tx.send((status, text));
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for fixture gate for turn {turn_id}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Waits until at least `expected` turns have reached the provider adapter.
    async fn wait_observed_count(&self, expected: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if self.observed.lock().await.len() >= expected {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {expected} observed turns"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for McpFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.name,
            supports_server_url: false,
            capabilities: ProviderCapabilities::default(),
        }
    }

    fn probe(
        &self,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let observed = Arc::clone(&self.observed);
        let approval_replies = Arc::clone(&self.approval_replies);
        let gates = Arc::clone(&self.gates);
        let started_notify = Arc::clone(&self.started_notify);
        let default_behavior = Arc::clone(&self.default_behavior);
        let workspace = context.workspace;
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(32);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(64);
            tokio::spawn(async move {
                let mut current_turn: Option<Uuid> = None;
                let mut pending_approval_turn: Option<Uuid> = None;
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            current_turn = Some(turn_id);
                            observed.lock().await.push(ObservedTurn {
                                turn_id,
                                workspace: workspace.clone(),
                                permission_mode: input.permission_mode,
                                prompt: input.prompt.clone(),
                                model_id: input.model_id.clone(),
                            });
                            started_notify.notify_waiters();
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let turn_behavior = default_behavior.lock().await.clone();
                            match &turn_behavior {
                                FixtureTurnBehavior::Immediate {
                                    response,
                                    write_file,
                                } => {
                                    if let Some((rel, content)) = write_file {
                                        let _ = fs::write(workspace.join(rel), content);
                                    }
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: response.clone(),
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    current_turn = None;
                                }
                                FixtureTurnBehavior::WithToolCalls { count } => {
                                    for idx in 0..*count {
                                        let call_id = format!("call-{idx}");
                                        let _ = evt_tx
                                            .send(ProviderEvent::ToolCallStarted {
                                                turn_id,
                                                call_id: call_id.clone(),
                                                kind: ToolKind::FileRead,
                                                tool_name: format!("tool_{idx}"),
                                                title: format!("Tool {idx}"),
                                                command: None,
                                                input: None,
                                            })
                                            .await;
                                        let _ = evt_tx
                                            .send(ProviderEvent::ToolCallCompleted {
                                                turn_id,
                                                call_id,
                                                status: ToolCallStatus::Completed,
                                                output: None,
                                                result: Some("ok".to_string()),
                                                exit_code: None,
                                                error: None,
                                            })
                                            .await;
                                    }
                                    let _ = evt_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "done".to_string(),
                                        })
                                        .await;
                                    let _ = evt_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                    current_turn = None;
                                }
                                FixtureTurnBehavior::HoldUntilRelease => {
                                    let (tx, rx) = oneshot::channel();
                                    gates.lock().await.insert(turn_id, tx);
                                    let evt_clone = evt_tx.clone();
                                    tokio::spawn(async move {
                                        if let Ok((status, text)) = rx.await {
                                            if !text.is_empty() {
                                                let _ = evt_clone
                                                    .send(ProviderEvent::TextDelta {
                                                        turn_id,
                                                        text,
                                                    })
                                                    .await;
                                            }
                                            let _ = evt_clone
                                                .send(ProviderEvent::TurnFinished {
                                                    turn_id,
                                                    status,
                                                    error: None,
                                                    failure: None,
                                                })
                                                .await;
                                        }
                                    });
                                }
                                FixtureTurnBehavior::OpenCommandApproval { command } => {
                                    pending_approval_turn = Some(turn_id);
                                    let request = InteractionRequest {
                                        id: Uuid::new_v4(),
                                        turn_id,
                                        subagent_origin: None,
                                        generation_id: None,
                                        action_id: None,
                                        interaction: Interaction::Approval {
                                            title: "Run command".to_string(),
                                            detail: json!({ "command": command }).to_string(),
                                            command: Some(command.clone()),
                                            url: None,
                                            redacted_field_count: 0,
                                            options: vec![
                                                InteractionOption {
                                                    id: "allow_once".to_string(),
                                                    label: "Allow once".to_string(),
                                                    description: None,
                                                    kind: Some(InteractionOptionKind::AllowOnce),
                                                },
                                                InteractionOption {
                                                    id: "deny_once".to_string(),
                                                    label: "Deny".to_string(),
                                                    description: None,
                                                    kind: Some(InteractionOptionKind::DenyOnce),
                                                },
                                            ],
                                        },
                                    };
                                    let _ = evt_tx
                                        .send(ProviderEvent::InteractionOpened { request })
                                        .await;
                                }
                            }
                        }
                        ProviderCommand::Respond { reply, .. } => {
                            approval_replies.lock().await.push(reply.clone());
                            if let Some(turn_id) = pending_approval_turn.take() {
                                let _ = evt_tx
                                    .send(ProviderEvent::TextDelta {
                                        turn_id,
                                        text: format!("approval-handled:{reply:?}"),
                                    })
                                    .await;
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                                current_turn = None;
                            }
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            if current_turn == Some(turn_id)
                                || pending_approval_turn == Some(turn_id)
                            {
                                gates.lock().await.remove(&turn_id);
                                pending_approval_turn = None;
                                current_turn = None;
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Interrupted,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Static command rules provider for testing external `ask` vs `auto_edit` and `Deny` rules.
struct TestCommandRules {
    rules: HashMap<String, Vec<WorkspaceCommandRule>>,
}

impl WorkspaceCommandRulesProvider for TestCommandRules {
    fn command_rules_for_repo(&self, repo_root_key: &str) -> Vec<WorkspaceCommandRule> {
        self.rules.get(repo_root_key).cloned().unwrap_or_default()
    }
}

/// Minimal MCP client handler capturing `notifications/progress` frames over in-memory transport.
#[derive(Clone)]
struct RecordingClient {
    name: String,
    progress_events: Arc<Mutex<Vec<ProgressNotificationParam>>>,
}

impl RecordingClient {
    fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            progress_events: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl ClientHandler for RecordingClient {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new(self.name.clone(), "1.0.0"),
        )
    }

    async fn on_progress(
        &self,
        params: ProgressNotificationParam,
        _context: NotificationContext<RoleClient>,
    ) {
        self.progress_events.lock().await.push(params);
    }
}

/// Spawns an in-memory duplex MCP client/server pair bound to `core` and `scope`.
async fn connect_in_memory(
    core: &Arc<McpCore>,
    scope: McpInvocationScope,
    client_name: &str,
) -> (
    RunningService<RoleClient, RecordingClient>,
    Arc<Mutex<Vec<ProgressNotificationParam>>>,
    tokio::task::JoinHandle<()>,
) {
    let (client_stream, server_stream) = tokio::io::duplex(256 * 1024);
    let session = core.session_for_scope(scope);
    let server_task = tokio::spawn(async move {
        if let Ok(running) = serve_server(session, server_stream).await {
            let _ = running.waiting().await;
        }
    });
    let client_handler = RecordingClient::new(client_name);
    let progress = Arc::clone(&client_handler.progress_events);
    let client = serve_client(client_handler, client_stream)
        .await
        .expect("in-memory MCP handshake should succeed");
    (client, progress, server_task)
}

/// Calls an MCP tool and parses its primary JSON text block alongside `is_error`.
async fn call_tool_json(
    client: &RunningService<RoleClient, RecordingClient>,
    name: &'static str,
    arguments: Value,
) -> (bool, Value, String) {
    let map = arguments.as_object().cloned().unwrap_or_default();
    let result = client
        .call_tool(CallToolRequestParams::new(name).with_arguments(map))
        .await
        .expect("MCP tools/call should return a CallToolResult");
    parse_tool_result(result)
}

/// Calls an MCP tool attaching a `_meta.progressToken` so the server emits `notifications/progress`.
async fn call_tool_json_with_progress(
    client: &RunningService<RoleClient, RecordingClient>,
    name: &'static str,
    arguments: Value,
    progress_token: &str,
) -> (bool, Value, String) {
    let map: JsonObject = arguments.as_object().cloned().unwrap_or_default();
    let mut meta = RequestMetaObject::new();
    meta.set_progress_token(ProgressToken(NumberOrString::String(Arc::from(
        progress_token,
    ))));
    let mut params = CallToolRequestParams::new(name).with_arguments(map);
    params.meta = Some(meta);
    let result = client
        .call_tool(params)
        .await
        .expect("MCP tools/call with progress token should return CallToolResult");
    parse_tool_result(result)
}

/// Extracts `(is_error, parsed_json, raw_text)` from a `CallToolResult`.
fn parse_tool_result(result: CallToolResult) -> (bool, Value, String) {
    let is_error = result.is_error.unwrap_or(false);
    let raw = result
        .content
        .first()
        .and_then(|block| block.as_text())
        .map(|text| text.text.clone())
        .unwrap_or_default();
    let parsed = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
    (is_error, parsed, raw)
}

/// Builds a fresh `RuntimeServices` + `McpCore` backed by temp SQLite and `McpFixtureAdapter`.
fn build_test_harness(
    temp: &Path,
    adapters: Vec<Arc<dyn ProviderAdapter>>,
    rules: Option<Arc<dyn WorkspaceCommandRulesProvider>>,
    settings: LocalMcpSettings,
    timing: McpCoreTiming,
) -> (
    RuntimeServices,
    Arc<StaticLocalMcpPolicyProvider>,
    Arc<McpCore>,
) {
    let db_path = temp.join("agent.sqlite3");
    let mut builder = RuntimeBuilder::new(&db_path, adapters);
    if let Some(rules_provider) = rules {
        builder = builder.workspace_command_rules_provider(rules_provider);
    }
    let services = builder.build_services().expect("build RuntimeServices");
    let policy = Arc::new(StaticLocalMcpPolicyProvider::new(settings));
    let core = McpCore::with_timing(services.clone(), temp.to_path_buf(), policy.clone(), timing);
    (services, policy, core)
}

fn enabled_external_settings() -> LocalMcpSettings {
    LocalMcpSettings {
        enabled: true,
        internal_agent_bridge_enabled: true,
        ..LocalMcpSettings::default()
    }
}

#[tokio::test]
async fn mcp_handshake_lists_five_antigravity_safe_tools_and_unwraps_quoted_keys() {
    let temp = tempfile::tempdir().unwrap();
    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (_services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );

    let (client, _progress, server_task) = connect_in_memory(
        &core,
        McpInvocationScope::external(None),
        "google-antigravity",
    )
    .await;

    let peer_info = client.peer_info().expect("server peer info present");
    let instructions = peer_info
        .instructions
        .as_deref()
        .expect("ServerInfo::instructions must be populated");
    assert!(instructions.contains("pamu_list_agents"));
    assert!(instructions.contains("pamu_delegate"));
    assert!(instructions.contains("auto_edit"));

    let tools = client.list_all_tools().await.expect("list_all_tools");
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(
        names,
        vec![
            "pamu_ask",
            "pamu_delegate",
            "pamu_list_agents",
            "pamu_task_control",
            "pamu_wait_tasks",
        ]
    );
    for tool in &tools {
        validate_antigravity_tool_schema(&tool.input_schema).unwrap_or_else(|err| {
            panic!(
                "tool '{}' schema failed Antigravity validation: {err}",
                tool.name
            )
        });
    }

    // Send double-quoted argument keys as emitted by certain clients and confirm lossless unwrapping.
    let (is_error, payload, raw) = call_tool_json(
        &client,
        "pamu_ask",
        json!({
            "\"prompt\"": "quoted key test",
            "\"wait_ms\"": 5000
        }),
    )
    .await;
    assert!(!is_error, "quoted-key call failed: {raw}");
    assert_eq!(payload["status"], "completed");
    assert_eq!(payload["response"], "fixture-ok");
    let ask_tid = Uuid::parse_str(payload["thread_id"].as_str().unwrap()).unwrap();
    let ask_link = payload["deep_link"].as_str().expect("pamu_ask deep_link");
    assert_eq!(ask_link, format!("pamu://thread/{ask_tid}"));
    assert_eq!(
        pamu_agent_runtime::parse_deep_link_url(
            ask_link,
            pamu_agent_runtime::DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(pamu_agent_runtime::DeepLinkRoute::Thread { thread_id: ask_tid })
    );

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_list_agents_and_pamu_ask_scratch_isolation_and_auto_archive() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);
    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    let (client, _progress, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "test-client").await;

    // 1. pamu_list_agents reports ready instances and registered workspaces.
    let (is_error, listed, raw) = call_tool_json(&client, "pamu_list_agents", json!({})).await;
    assert!(!is_error, "pamu_list_agents failed: {raw}");
    assert_eq!(listed["agents"].as_array().unwrap().len(), 1);
    assert_eq!(listed["agents"][0]["instance_id"], "claude");
    assert_eq!(listed["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(listed["workspaces"][0]["workspace_id"], ws.id.to_string());

    // 2. pamu_ask rejects thread_id (strictly single-shot stateless).
    let (is_err, err_val, _) = call_tool_json(
        &client,
        "pamu_ask",
        json!({ "prompt": "continue?", "thread_id": Uuid::new_v4().to_string() }),
    )
    .await;
    assert!(is_err);
    assert_eq!(err_val["error_code"], "invalid_request");

    // 3. pamu_ask without workspace locks to empty <data_dir>/mcp-scratch/, ReadOnly, auto-archives,
    //    and never registers mcp-scratch as a Pamu workspace.
    let (is_err, ask_res, ask_raw) = call_tool_json(
        &client,
        "pamu_ask",
        json!({ "prompt": "give second opinion", "wait_ms": 5000 }),
    )
    .await;
    assert!(!is_err, "pamu_ask failed: {ask_raw}");
    assert_eq!(ask_res["status"], "completed");
    assert_eq!(ask_res["permission_mode"], "read_only");
    assert_eq!(ask_res["scratch_isolated"], true);
    assert_eq!(ask_res["archived"], true);
    let scratch_tid = Uuid::parse_str(ask_res["thread_id"].as_str().unwrap()).unwrap();
    let scratch_link = ask_res["deep_link"].as_str().expect("pamu_ask deep_link");
    assert_eq!(scratch_link, format!("pamu://thread/{scratch_tid}"));
    assert_eq!(
        pamu_agent_runtime::parse_deep_link_url(
            scratch_link,
            pamu_agent_runtime::DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(pamu_agent_runtime::DeepLinkRoute::Thread {
            thread_id: scratch_tid,
        })
    );

    let observed = adapter.observed.lock().await.clone();
    assert_eq!(observed.len(), 1);
    assert_eq!(observed[0].permission_mode, PermissionMode::ReadOnly);
    assert_eq!(observed[0].prompt, "give second opinion");
    assert_eq!(
        observed[0].turn_id.to_string(),
        ask_res["turn_id"].as_str().unwrap()
    );
    assert_eq!(observed[0].model_id, None);
    let expected_scratch = dunce::canonicalize(temp.path().join("mcp-scratch")).unwrap();
    assert_eq!(
        dunce::canonicalize(&observed[0].workspace).unwrap(),
        expected_scratch
    );
    assert_eq!(fs::read_dir(&expected_scratch).unwrap().count(), 0);
    // Registered workspace list must still contain only `repo`, never `mcp-scratch`.
    assert_eq!(services.runtime.workspaces().await.unwrap().len(), 1);
    // Active thread list must be empty because `pamu_ask` auto-archived on completion.
    assert!(services.runtime.threads().await.unwrap().is_empty());

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_delegate_fail_closed_unregistered_non_git_clamping_idempotency_and_reclamation() {
    let temp = tempfile::tempdir().unwrap();
    let git_repo = temp.path().join("git-repo");
    common::clone_template_git_repo(&git_repo);
    let non_git_dir = temp.path().join("plain-dir");
    fs::create_dir_all(&non_git_dir).unwrap();
    let unregistered_dir = temp.path().join("unregistered-dir");
    fs::create_dir_all(&unregistered_dir).unwrap();

    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let git_ws = services
        .runtime
        .register_workspace(git_repo.clone())
        .await
        .unwrap();
    let plain_ws = services
        .runtime
        .register_workspace(non_git_dir.clone())
        .await
        .unwrap();

    let (client, _progress, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "external-ide").await;

    // 1. Fail-Closed on unregistered directory.
    let (is_err, unreg, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": unregistered_dir.to_string_lossy(),
            "prompt": "do work"
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(unreg["error_code"], "workspace_not_registered");

    // 2. Non-Git workspace with explicit use_worktree = true -> invalid_request.
    let (is_err, explicit_wt, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": plain_ws.id.to_string(),
            "prompt": "modify plain dir",
            "use_worktree": true
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(explicit_wt["error_code"], "invalid_request");

    // 3. Non-Git workspace with default isolation -> succeeds without worktree & clamps ceiling to ask.
    let (is_err, non_git_ok, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": plain_ws.id.to_string(),
            "prompt": "edit plain dir",
            "permission_mode": "auto_edit",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "non-git default delegate failed: {raw}");
    assert_eq!(non_git_ok["worktree_isolated"], false);
    assert_eq!(non_git_ok["permission_mode"], "ask");
    assert_eq!(non_git_ok["permission_clamped"], true);
    assert!(
        non_git_ok["isolation_note"]
            .as_str()
            .unwrap_or_default()
            .contains("without managed worktree isolation")
    );

    // 4. Git workspace default isolation -> creates managed worktree, clamps full_access -> auto_edit,
    //    and automatically reclaims clean untouched ephemeral worktree after completion!
    let (is_err, git_res, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": git_ws.id.to_string(),
            "prompt": "inspect and make no edits",
            "permission_mode": "full_access",
            "idempotency_key": "idem-clean-1",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "git delegate failed: {raw}");
    assert_eq!(git_res["status"], "completed");
    assert_eq!(git_res["permission_mode"], "auto_edit");
    assert_eq!(git_res["permission_clamped"], true);
    assert_eq!(git_res["worktree_isolated"], true);
    let created_wt_path = PathBuf::from(git_res["worktree_path"].as_str().unwrap());

    // Wait briefly for clean ephemeral worktree reclamation to complete.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while created_wt_path.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "clean ephemeral worktree was not auto-reclaimed: {}",
            created_wt_path.display()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 5. Idempotency key deduplication returns original thread/turn without launching another turn.
    let count_before_retry = adapter.observed.lock().await.len();
    let (is_err, dedup, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": git_ws.id.to_string(),
            "prompt": "inspect and make no edits",
            "permission_mode": "full_access",
            "idempotency_key": "idem-clean-1"
        }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(dedup["deduplicated"], true);
    assert_eq!(dedup["thread_id"], git_res["thread_id"]);
    assert_eq!(dedup["turn_id"], git_res["turn_id"]);
    assert_eq!(adapter.observed.lock().await.len(), count_before_retry);

    // 6. Reusing the same idempotency key with different prompt fails with idempotency_key_conflict.
    let (is_err, conflict, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": git_ws.id.to_string(),
            "prompt": "different prompt",
            "idempotency_key": "idem-clean-1"
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(conflict["error_code"], "idempotency_key_conflict");

    // 7. Dirty ephemeral worktree is preserved (NOT reclaimed).
    adapter
        .set_behavior(FixtureTurnBehavior::Immediate {
            response: "wrote file".to_string(),
            write_file: Some(("NEW_FILE.txt".to_string(), "hello\n".to_string())),
        })
        .await;
    let (is_err, dirty_res, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": git_ws.id.to_string(),
            "prompt": "write NEW_FILE.txt",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "dirty delegate failed: {raw}");
    let dirty_wt_path = PathBuf::from(dirty_res["worktree_path"].as_str().unwrap());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(dirty_wt_path.join("NEW_FILE.txt").is_file());

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_delegate_thread_busy_wait_tasks_cursor_clamp_progress_and_task_control_8kib() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);

    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    adapter
        .set_behavior(FixtureTurnBehavior::HoldUntilRelease)
        .await;
    assert_eq!(MCP_WAIT_MAX_MS, 150_000);
    assert_eq!(MCP_PROGRESS_INTERVAL_MS, 15_000);
    assert_eq!(MCP_INSPECT_MAX_BYTES, 8 * 1024);

    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming {
            progress_interval: Duration::from_millis(40),
        },
    );
    let ws = services.runtime.register_workspace(repo).await.unwrap();

    let (client, progress_events, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "claude-code").await;

    // 1. Dispatch with wait_ms = 0 for immediate async fan-out.
    let (is_err, d1, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "long task 1",
            "use_worktree": false,
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!is_err, "delegate failed: {raw}");
    let thread_id = d1["thread_id"].as_str().unwrap().to_string();
    let turn_id = Uuid::parse_str(d1["turn_id"].as_str().unwrap()).unwrap();
    let initial_cursor = d1["cursor"].as_u64().unwrap();
    adapter.wait_observed_count(1).await;

    // 2. Continuing busy thread returns structured thread_busy.
    let (is_err, busy, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "thread_id": thread_id,
            "prompt": "interrupting prompt"
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(busy["error_code"], "thread_busy");

    // 3. pamu_wait_tasks sends periodic notifications/progress while waiting and clamps wait_ms > 150_000.
    let adapter_for_release = Arc::clone(&adapter);
    let huge_response = "A".repeat(24 * 1024);
    let huge_clone = huge_response.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(130)).await;
        adapter_for_release
            .release(turn_id, TurnStatus::Completed, huge_clone)
            .await;
    });

    let (is_err, waited, wait_raw) = call_tool_json_with_progress(
        &client,
        "pamu_wait_tasks",
        json!({
            "task_ids": [thread_id],
            "mode": "all",
            "wait_ms": 999_999
        }),
        "tok-progress-1",
    )
    .await;
    assert!(!is_err, "wait failed: {wait_raw}");
    assert_eq!(waited["completed"], true);
    assert_eq!(waited["effective_wait_ms"], MCP_WAIT_MAX_MS);
    assert_eq!(waited["wait_ms_clamped"], true);
    assert!(
        !progress_events.lock().await.is_empty(),
        "expected >= 1 notifications/progress heartbeat while waiting"
    );

    // 4. since_cursor older than the completed transition returns IMMEDIATELY without waiting.
    let started = tokio::time::Instant::now();
    let (is_err, fast_wait, _) = call_tool_json(
        &client,
        "pamu_wait_tasks",
        json!({
            "task_ids": [thread_id],
            "mode": "any",
            "since_cursor": initial_cursor,
            "wait_ms": 10_000
        }),
    )
    .await;
    assert!(!is_err);
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(fast_wait["tasks"][0]["changed_since_cursor"], true);

    // 5. pamu_task_control(inspect) strictly stays <= 8 KiB, paginates, includes structured IDs,
    //    and returns a validated pamu://thread/<id> deep_link that parses cleanly.
    let (is_err, inspected, inspect_raw) = call_tool_json(
        &client,
        "pamu_task_control",
        json!({
            "action": "inspect",
            "thread_id": thread_id,
            "page": 1,
            "page_size": 10
        }),
    )
    .await;
    assert!(!is_err, "inspect failed: {inspect_raw}");
    assert!(
        inspect_raw.len() <= MCP_INSPECT_MAX_BYTES,
        "inspect receipt exceeded 8 KiB: {} bytes",
        inspect_raw.len()
    );
    let inspect_tid = Uuid::parse_str(&thread_id).unwrap();
    let inspect_link = inspected["deep_link"]
        .as_str()
        .expect("pamu_task_control inspect must include validated deep_link");
    assert_eq!(inspect_link, format!("pamu://thread/{inspect_tid}"));
    assert_eq!(
        pamu_agent_runtime::parse_deep_link_url(
            inspect_link,
            pamu_agent_runtime::DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(pamu_agent_runtime::DeepLinkRoute::Thread {
            thread_id: inspect_tid,
        })
    );
    assert_eq!(inspected["thread_id"], thread_id);
    assert_eq!(inspected["workspace_id"], ws.id.to_string());
    assert_eq!(inspected["truncated"], true);

    // 6. pamu_task_control(cancel) interrupts an active turn cleanly and returns its deep_link.
    let (is_err, d2, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "cancellable task",
            "use_worktree": false,
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!is_err);
    let thread2 = d2["thread_id"].as_str().unwrap().to_string();
    assert_eq!(
        d2["deep_link"].as_str(),
        Some(format!("pamu://thread/{thread2}").as_str())
    );
    adapter.wait_observed_count(2).await;

    let (is_err, cancel_res, cancel_raw) = call_tool_json(
        &client,
        "pamu_task_control",
        json!({
            "action": "cancel",
            "thread_id": thread2
        }),
    )
    .await;
    assert!(!is_err, "cancel failed: {cancel_raw}");
    assert_eq!(cancel_res["cancelled"], true);
    let cancel_tid = Uuid::parse_str(&thread2).unwrap();
    let cancel_link = cancel_res["deep_link"]
        .as_str()
        .expect("pamu_task_control cancel must include deep_link");
    assert_eq!(cancel_link, format!("pamu://thread/{cancel_tid}"));
    assert_eq!(
        pamu_agent_runtime::parse_deep_link_url(
            cancel_link,
            pamu_agent_runtime::DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(pamu_agent_runtime::DeepLinkRoute::Thread {
            thread_id: cancel_tid,
        })
    );
    let (is_err, after_cancel, _) = call_tool_json(
        &client,
        "pamu_wait_tasks",
        json!({
            "task_ids": [thread2],
            "mode": "all",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(after_cancel["tasks"][0]["status"], "interrupted");
    assert_eq!(
        after_cancel["tasks"][0]["deep_link"].as_str(),
        Some(format!("pamu://thread/{cancel_tid}").as_str())
    );

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_external_ask_bypasses_allow_rules_honors_deny_and_auto_edit_audits_allow() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);
    let repo_key = resolve_canonical_repo_root_key(&repo);

    let rules = Arc::new(TestCommandRules {
        rules: HashMap::from([(
            repo_key,
            vec![
                WorkspaceCommandRule {
                    id: "allow-cargo".to_string(),
                    effect: CommandRuleEffect::Allow,
                    pattern: "cargo test".to_string(),
                    created_at: 1,
                },
                WorkspaceCommandRule {
                    id: "deny-rm".to_string(),
                    effect: CommandRuleEffect::Deny,
                    pattern: "rm -rf *".to_string(),
                    created_at: 2,
                },
            ],
        )]),
    });

    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        Some(rules),
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let ws = services.runtime.register_workspace(repo).await.unwrap();
    let (client, _progress, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "external-ide").await;

    // 1. External MCP in `ask` mode MUST bypass `Allow` rule ("cargo test") and leave approval pending!
    adapter
        .set_behavior(FixtureTurnBehavior::OpenCommandApproval {
            command: "cargo test".to_string(),
        })
        .await;
    let (is_err, ask_allow, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "run cargo test under ask",
            "permission_mode": "ask",
            "use_worktree": false,
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!is_err, "delegate ask failed: {raw}");
    let ask_thread = Uuid::parse_str(ask_allow["thread_id"].as_str().unwrap()).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let snap = services.runtime.snapshot(ask_thread).await.unwrap();
        if !snap.requests.is_empty() {
            assert_eq!(snap.thread.origin, ThreadOrigin::McpExternal);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "external ask mode should have surfaced approval instead of auto-allowing"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    // Also verify continuing a thread waiting for human approval returns structured `thread_busy`.
    let (is_err, waiting_busy, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "thread_id": ask_thread.to_string(),
            "prompt": "try to cut in while approval pending"
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(waiting_busy["error_code"], "thread_busy");

    // 2. External MCP in `ask` mode STILL enforces `Deny` rules ("rm -rf /tmp/x") automatically.
    adapter
        .set_behavior(FixtureTurnBehavior::OpenCommandApproval {
            command: "rm -rf /tmp/x".to_string(),
        })
        .await;
    let (is_err, ask_deny, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "run forbidden rm under ask",
            "permission_mode": "ask",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "delegate deny test failed: {raw}");
    assert_eq!(ask_deny["status"], "completed");
    let deny_thread = Uuid::parse_str(ask_deny["thread_id"].as_str().unwrap()).unwrap();
    let deny_snap = services.runtime.snapshot(deny_thread).await.unwrap();
    assert!(
        deny_snap.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::PermissionRuleAudit {
                effect: CommandRuleEffect::Deny,
                ..
            }
        )),
        "expected Deny PermissionRuleAudit item in ask mode"
    );

    // 3. External MCP in `auto_edit` mode HONORS `Allow` rule ("cargo test") and records audit item.
    adapter
        .set_behavior(FixtureTurnBehavior::OpenCommandApproval {
            command: "cargo test".to_string(),
        })
        .await;
    let (is_err, auto_allow, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "run cargo test under auto_edit",
            "permission_mode": "auto_edit",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "delegate auto_edit failed: {raw}");
    assert_eq!(auto_allow["status"], "completed");
    let allow_thread = Uuid::parse_str(auto_allow["thread_id"].as_str().unwrap()).unwrap();
    let allow_snap = services.runtime.snapshot(allow_thread).await.unwrap();
    assert!(
        allow_snap.turns[0].items.iter().any(|item| matches!(
            item,
            TurnItem::PermissionRuleAudit {
                effect: CommandRuleEffect::Allow,
                ..
            }
        )),
        "expected Allow PermissionRuleAudit item in auto_edit mode"
    );

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_history_read_semaphore_bounds_concurrency_and_internal_scope_guards() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);
    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (services, policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let ws = services
        .runtime
        .register_workspace(repo.clone())
        .await
        .unwrap();

    // Verify Semaphore(2) constant and active permit upper bound.
    assert_eq!(HEAVY_HISTORY_READ_MAX_CONCURRENCY, 2);
    let sem = core.history_read_semaphore();
    assert_eq!(sem.available_permits(), 2);

    let max_concurrent = Arc::new(AtomicUsize::new(0));
    let active = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..6 {
        let sem_clone = Arc::clone(&sem);
        let active_clone = Arc::clone(&active);
        let max_clone = Arc::clone(&max_concurrent);
        handles.push(tokio::spawn(async move {
            let _permit = sem_clone.acquire_owned().await.unwrap();
            let now = active_clone.fetch_add(1, Ordering::SeqCst) + 1;
            max_clone.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            active_clone.fetch_sub(1, Ordering::SeqCst);
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }
    assert!(
        max_concurrent.load(Ordering::SeqCst) <= 2,
        "heavy history reads must never exceed Semaphore(2)"
    );

    // Internal subagent cannot recursively delegate.
    let parent_thread = common::new_thread(&services.runtime, &repo, "claude").await;
    let subagent_scope = McpInvocationScope::InternalSubagent {
        parent_thread_id: parent_thread,
        thread_id: Uuid::new_v4(),
        caller_label: Some("subagent-worker".to_string()),
        ceiling: PermissionMode::AutoEdit,
    };
    let (sub_client, _, sub_task) = connect_in_memory(&core, subagent_scope, "pamu-internal").await;
    let (is_err, rec_err, _) = call_tool_json(
        &sub_client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "recursive call"
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(rec_err["error_code"], "recursion_depth_exceeded");

    // Internal primary thread cannot target itself via pamu_task_control or pamu_delegate.
    let internal_scope = McpInvocationScope::InternalThread {
        thread_id: parent_thread,
        caller_label: Some("main-thread".to_string()),
        ceiling: PermissionMode::AutoEdit,
    };
    let (int_client, _, int_task) = connect_in_memory(&core, internal_scope, "pamu-internal").await;
    let (is_err, self_err, _) = call_tool_json(
        &int_client,
        "pamu_task_control",
        json!({
            "action": "cancel",
            "thread_id": parent_thread.to_string()
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(self_err["error_code"], "forbidden_target_thread");

    // Live policy ceiling drop is honored immediately on next dispatch (TOCTOU protection).
    policy.update(|s| s.max_permission_mode = PermissionMode::Ask);
    let (ext_client, _, ext_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "external-ide").await;
    let (is_err, clamped, _) = call_tool_json(
        &ext_client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "respect lowered ceiling",
            "permission_mode": "auto_edit",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(clamped["permission_mode"], "ask");
    assert_eq!(clamped["permission_clamped"], true);

    // Model override is rejected while allow_model_override == false, then honored when enabled.
    let (is_err, override_denied, _) = call_tool_json(
        &ext_client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "try model override while disabled",
            "model_id": "custom-model-v1",
            "use_worktree": false
        }),
    )
    .await;
    assert!(is_err);
    assert_eq!(override_denied["error_code"], "model_override_disabled");

    policy.update(|s| s.allow_model_override = true);
    let (is_err, override_ok, _) = call_tool_json(
        &ext_client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "try model override while enabled",
            "model_id": "custom-model-v1",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(override_ok["status"], "completed");
    assert_eq!(
        adapter
            .observed
            .lock()
            .await
            .last()
            .and_then(|o| o.model_id.as_deref()),
        Some("custom-model-v1")
    );

    // Deleting a parent thread interrupts active MCP child turns while preserving the child record (`ON DELETE SET NULL`).
    adapter
        .set_behavior(FixtureTurnBehavior::HoldUntilRelease)
        .await;
    let (is_err, child_delegated, _) = call_tool_json(
        &int_client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "child task under parent",
            "use_worktree": false,
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!is_err);
    let child_thread_id = Uuid::parse_str(child_delegated["thread_id"].as_str().unwrap()).unwrap();
    let expected_count = adapter.observed.lock().await.len();
    adapter.wait_observed_count(expected_count).await;

    services.runtime.delete_thread(parent_thread).await.unwrap();
    let (is_err, child_after_parent_del, _) = call_tool_json(
        &ext_client,
        "pamu_wait_tasks",
        json!({
            "task_ids": [child_thread_id.to_string()],
            "mode": "all",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(child_after_parent_del["tasks"][0]["status"], "interrupted");
    let preserved_child = services.runtime.snapshot(child_thread_id).await.unwrap();
    assert_eq!(preserved_child.thread.mcp_parent_thread_id, None);

    drop(sub_client);
    drop(int_client);
    drop(ext_client);
    let _ = sub_task.await;
    let _ = int_task.await;
    let _ = ext_task.await;
}

#[tokio::test]
async fn mcp_wait_tasks_mode_any_wakes_on_first_settled_parallel_task() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);
    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    adapter
        .set_behavior(FixtureTurnBehavior::HoldUntilRelease)
        .await;
    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let ws = services.runtime.register_workspace(repo).await.unwrap();
    let (client, _, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "parallel-client").await;

    let (_, t1, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({ "workspace": ws.id.to_string(), "prompt": "p1", "use_worktree": false, "wait_ms": 0 }),
    )
    .await;
    let (_, t2, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({ "workspace": ws.id.to_string(), "prompt": "p2", "use_worktree": false, "wait_ms": 0 }),
    )
    .await;
    adapter.wait_observed_count(2).await;

    let id1 = t1["thread_id"].as_str().unwrap().to_string();
    let id2 = t2["thread_id"].as_str().unwrap().to_string();
    let turn1 = Uuid::parse_str(t1["turn_id"].as_str().unwrap()).unwrap();
    let turn2 = Uuid::parse_str(t2["turn_id"].as_str().unwrap()).unwrap();

    let adapter_bg = Arc::clone(&adapter);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        adapter_bg
            .release(turn1, TurnStatus::Completed, "first-done")
            .await;
    });

    let (is_err, any_res, raw) = call_tool_json(
        &client,
        "pamu_wait_tasks",
        json!({
            "task_ids": [id1, id2],
            "mode": "any",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "wait any failed: {raw}");
    assert_eq!(any_res["completed"], true);
    assert_eq!(any_res["tasks"][0]["status"], "completed");
    assert_eq!(any_res["tasks"][1]["status"], "running");

    // Clean up second turn before dropping runtime.
    adapter
        .release(turn2, TurnStatus::Completed, "second-done")
        .await;

    drop(client);
    let _ = server_task.await;
}

#[tokio::test]
async fn mcp_task_control_inspect_recomputes_pagination_after_budget_trim_and_marks_tool_truncation()
 {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    common::clone_template_git_repo(&repo);
    let adapter = McpFixtureAdapter::new("claude", "Claude Fixture");
    let (services, _policy, core) = build_test_harness(
        temp.path(),
        vec![adapter.clone()],
        None,
        enabled_external_settings(),
        McpCoreTiming::default(),
    );
    let ws = services.runtime.register_workspace(repo).await.unwrap();
    let (client, _, server_task) =
        connect_in_memory(&core, McpInvocationScope::external(None), "inspect-client").await;

    // 1. Create a thread with 32 turns so requesting `page=1, page_size=32` exceeds the 8 KiB
    //    budget and pops trailing turns; pagination must advance cleanly without skipping any turn.
    adapter
        .set_behavior(FixtureTurnBehavior::Immediate {
            response: "resp-".repeat(80),
            write_file: None,
        })
        .await;
    let (is_err, first, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "turn-1",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "first delegate failed: {raw}");
    let thread_id = first["thread_id"].as_str().unwrap().to_string();
    for idx in 2..=32 {
        let (is_err, _, raw) = call_tool_json(
            &client,
            "pamu_delegate",
            json!({
                "thread_id": thread_id,
                "prompt": format!("turn-{idx}"),
                "wait_ms": 5000
            }),
        )
        .await;
        assert!(!is_err, "delegate turn {idx} failed: {raw}");
    }

    let mut page = 1u64;
    let mut page_size = 32u64;
    let mut seen_ordinals: Vec<u64> = Vec::new();
    let mut saw_budget_split = false;
    for _ in 0..40 {
        let (is_err, inspected, inspect_raw) = call_tool_json(
            &client,
            "pamu_task_control",
            json!({
                "action": "inspect",
                "thread_id": thread_id,
                "page": page,
                "page_size": page_size
            }),
        )
        .await;
        assert!(!is_err, "inspect page {page} failed: {inspect_raw}");
        assert!(
            inspect_raw.len() <= MCP_INSPECT_MAX_BYTES,
            "inspect receipt exceeded 8 KiB: {} bytes",
            inspect_raw.len()
        );
        let items = inspected["items"].as_array().unwrap();
        assert!(!items.is_empty(), "expected non-empty page");
        for item in items {
            seen_ordinals.push(item["ordinal"].as_u64().unwrap());
        }
        if page == 1 && (items.len() as u64) < 32 {
            saw_budget_split = true;
            assert_eq!(inspected["truncated"], true);
            assert_eq!(inspected["has_next_page"], true);
            assert!(inspected["next_page"].as_u64().is_some());
        }
        if inspected["has_next_page"] == false {
            assert!(inspected["next_page"].is_null());
            assert!(inspected["next_page_size"].is_null());
            break;
        }
        page = inspected["next_page"].as_u64().unwrap();
        page_size = inspected["next_page_size"].as_u64().unwrap();
    }
    assert!(
        saw_budget_split,
        "expected page=1, page_size=32 to trigger 8 KiB trimming"
    );
    let expected_ordinals: Vec<u64> = (1..=32).collect();
    assert_eq!(
        seen_ordinals, expected_ordinals,
        "every turn must be visited in exact order with zero skipped or duplicated turns"
    );

    // 2. Verify mid-thread pagination (`page > 1`) also reaches every remaining turn cleanly.
    let mut mid_page = 2u64;
    let mut mid_page_size = 15u64;
    let mut mid_ordinals: Vec<u64> = Vec::new();
    for _ in 0..25 {
        let (is_err, inspected, raw) = call_tool_json(
            &client,
            "pamu_task_control",
            json!({
                "action": "inspect",
                "thread_id": thread_id,
                "page": mid_page,
                "page_size": mid_page_size
            }),
        )
        .await;
        assert!(!is_err, "mid-thread inspect failed: {raw}");
        assert!(raw.len() <= MCP_INSPECT_MAX_BYTES);
        for item in inspected["items"].as_array().unwrap() {
            mid_ordinals.push(item["ordinal"].as_u64().unwrap());
        }
        if inspected["has_next_page"] == false {
            break;
        }
        mid_page = inspected["next_page"].as_u64().unwrap();
        mid_page_size = inspected["next_page_size"].as_u64().unwrap();
    }
    let expected_mid: Vec<u64> = (16..=32).collect();
    assert_eq!(mid_ordinals, expected_mid);

    // 3. Verify a single turn with 20 tool calls (> 16 summary cap) marks `truncated: true`.
    adapter
        .set_behavior(FixtureTurnBehavior::WithToolCalls { count: 20 })
        .await;
    let (is_err, tools_del, raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "workspace": ws.id.to_string(),
            "prompt": "many tools",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "many-tools delegate failed: {raw}");
    let tools_thread_id = tools_del["thread_id"].as_str().unwrap();

    let (is_err, tools_inspected, tools_raw) = call_tool_json(
        &client,
        "pamu_task_control",
        json!({
            "action": "inspect",
            "thread_id": tools_thread_id,
            "page": 1,
            "page_size": 10
        }),
    )
    .await;
    assert!(!is_err, "many-tools inspect failed: {tools_raw}");
    assert!(tools_raw.len() <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(tools_inspected["truncated"], true);
    assert_eq!(tools_inspected["items"][0]["truncated"], true);
    assert_eq!(
        tools_inspected["items"][0]["items"]
            .as_array()
            .unwrap()
            .len(),
        16
    );

    drop(client);
    let _ = server_task.await;
}
