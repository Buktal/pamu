//! Black-box integration tests for Pamu's internal MCP self-delegation, anti-recursion
//! (`is_subagent = true`, Pamu self-MCP stripping, depth <= 1), anti-deadlock (self/ancestor
//! ban across delegate/wait/control), parent stop/delete cascade cancellation preserving
//! completed child worktrees (`ON DELETE SET NULL`), and the 5 curated workbench tools.

use std::{
    collections::HashMap,
    fs,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::{
    RuntimeBuilder, RuntimeServices,
    host_contracts::LocalMcpSettings,
    mcp::{
        BrowserPreviewConsoleError, BrowserPreviewConsoleErrorsSnapshot, BrowserPreviewDomSummary,
        BrowserPreviewTabInfo, HostToolkitProvider, INTERNAL_PAMU_MCP_SERVER_ID,
        INTERNAL_PAMU_MCP_SERVER_NAME, InternalMcpBridge, MCP_INSPECT_MAX_BYTES, McpCore,
        McpCoreTiming, McpInvocationScope, StaticLocalMcpPolicyProvider,
        validate_antigravity_tool_schema,
    },
    model::{CreateThread, ThreadOrigin},
};
use pamu_provider_api::{
    ExternalMcpResolveError, ExternalMcpResolver, ExternalMcpServerConfig,
    ExternalMcpTransportConfig, HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
    ProviderSession, ProviderStatus, ResolvedExternalMcpServer, SessionContext, SessionMcpPolicy,
    TurnInput, TurnStatus,
};
use rmcp::{
    ClientHandler,
    model::{CallToolRequestParams, ClientCapabilities, ClientConfig, Implementation, JsonObject},
    service::{RoleClient, RunningService, serve_client, serve_server},
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, mpsc, oneshot};
use uuid::Uuid;

use crate::common;

/// Controllable per-turn behavior for `InternalFixtureAdapter`.
#[derive(Clone)]
enum TurnBehavior {
    Immediate {
        response: String,
        write_file: Option<(String, String)>,
    },
    HoldUntilRelease,
}

/// Recorded `SessionContext` policy snapshot captured on provider connection open.
#[derive(Clone, Debug)]
struct CapturedSession {
    policy: SessionMcpPolicy,
}

/// Map of held turn IDs to one-shot release channels.
type TurnGateMap = HashMap<Uuid, oneshot::Sender<(TurnStatus, String)>>;

/// Controllable in-memory provider adapter recording `SessionMcpPolicy` and holding turns on demand.
struct InternalFixtureAdapter {
    id: &'static str,
    name: &'static str,
    behavior: Arc<Mutex<TurnBehavior>>,
    captured_sessions: Arc<Mutex<Vec<CapturedSession>>>,
    gates: Arc<Mutex<TurnGateMap>>,
    started_notify: Arc<Notify>,
}

impl InternalFixtureAdapter {
    /// Creates a fixture adapter with immediate completion behavior.
    fn new(id: &'static str, name: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id,
            name,
            behavior: Arc::new(Mutex::new(TurnBehavior::Immediate {
                response: format!("{id}-ok"),
                write_file: None,
            })),
            captured_sessions: Arc::new(Mutex::new(Vec::new())),
            gates: Arc::new(Mutex::new(HashMap::new())),
            started_notify: Arc::new(Notify::new()),
        })
    }

    /// Updates subsequent turn execution behavior.
    async fn set_behavior(&self, next: TurnBehavior) {
        *self.behavior.lock().await = next;
    }

    /// Waits until `turn_id` is actively held inside `gates`.
    async fn wait_until_held(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if self.gates.lock().await.contains_key(&turn_id) {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for turn {turn_id} to start"
            );
            tokio::select! {
                _ = self.started_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
    }
}

impl ProviderAdapter for InternalFixtureAdapter {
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
                    label: Some("Fixture".to_string()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let behavior = Arc::clone(&self.behavior);
        let captured = Arc::clone(&self.captured_sessions);
        let gates = Arc::clone(&self.gates);
        let started_notify = Arc::clone(&self.started_notify);
        let workspace = context.workspace.clone();
        Box::pin(async move {
            captured.lock().await.push(CapturedSession {
                policy: context.workspace_trust.clone(),
            });
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(32);
            let (ev_tx, ev_rx) = mpsc::channel::<ProviderEvent>(64);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, .. } => {
                            let mode = behavior.lock().await.clone();
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            match mode {
                                TurnBehavior::Immediate {
                                    response,
                                    write_file,
                                } => {
                                    if let Some((rel, content)) = write_file {
                                        let _ = fs::write(workspace.join(rel), content);
                                    }
                                    let _ = ev_tx
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: response,
                                        })
                                        .await;
                                    let _ = ev_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                                TurnBehavior::HoldUntilRelease => {
                                    let (tx, mut rx) = oneshot::channel();
                                    gates.lock().await.insert(turn_id, tx);
                                    started_notify.notify_waiters();
                                    let (status, text) = loop {
                                        tokio::select! {
                                            res = &mut rx => match res {
                                                Ok(pair) => break pair,
                                                Err(_) => break (TurnStatus::Interrupted, String::new()),
                                            },
                                            next_cmd = cmd_rx.recv() => match next_cmd {
                                                Some(ProviderCommand::Interrupt { turn_id: id }) if id == turn_id => {
                                                    gates.lock().await.remove(&turn_id);
                                                    break (TurnStatus::Interrupted, String::new());
                                                }
                                                Some(ProviderCommand::Shutdown) | None => {
                                                    gates.lock().await.remove(&turn_id);
                                                    return;
                                                }
                                                _ => {}
                                            }
                                        }
                                    };
                                    if !text.is_empty() {
                                        let _ = ev_tx
                                            .send(ProviderEvent::TextDelta { turn_id, text })
                                            .await;
                                    }
                                    let _ = ev_tx
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                            }
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            if let Some(tx) = gates.lock().await.remove(&turn_id) {
                                let _ = tx.send((TurnStatus::Interrupted, String::new()));
                            }
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: ev_rx,
            })
        })
    }
}

/// Recording in-memory `InternalMcpBridge` spy verifying provisioning, reuse, and revocation.
struct SpyInternalMcpBridge {
    enabled: AtomicBool,
    provisioned_threads: StdMutex<Vec<Uuid>>,
    revoked_threads: StdMutex<Vec<Uuid>>,
    active_tokens: StdMutex<HashMap<Uuid, PermissionMode>>,
}

impl SpyInternalMcpBridge {
    /// Creates an enabled spy bridge tracking provisioned and revoked thread IDs.
    fn new(enabled: bool) -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(enabled),
            provisioned_threads: StdMutex::new(Vec::new()),
            revoked_threads: StdMutex::new(Vec::new()),
            active_tokens: StdMutex::new(HashMap::new()),
        })
    }

    /// Returns all thread IDs whose internal MCP tokens were revoked.
    fn revoked(&self) -> Vec<Uuid> {
        self.revoked_threads.lock().expect("lock poisoned").clone()
    }
}

impl InternalMcpBridge for SpyInternalMcpBridge {
    fn is_internal_bridge_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    fn has_active_token(&self, thread_id: Uuid, ceiling: PermissionMode) -> bool {
        self.active_tokens
            .lock()
            .expect("lock poisoned")
            .get(&thread_id)
            .is_some_and(|mode| *mode == ceiling)
    }

    fn provision_for_thread<'a>(
        &'a self,
        scope: McpInvocationScope,
    ) -> Pin<Box<dyn Future<Output = Result<Option<ResolvedExternalMcpServer>, String>> + Send + 'a>>
    {
        Box::pin(async move {
            if !self.is_internal_bridge_enabled() || scope.is_external() || scope.is_subagent() {
                return Ok(None);
            }
            let thread_id = scope.caller_thread_id().expect("thread_id");
            self.provisioned_threads
                .lock()
                .expect("lock poisoned")
                .push(thread_id);
            self.active_tokens
                .lock()
                .expect("lock poisoned")
                .insert(thread_id, scope.scope_ceiling());
            let tok = format!("pamu_int_{}", thread_id.simple());
            Ok(Some(ResolvedExternalMcpServer {
                id: INTERNAL_PAMU_MCP_SERVER_ID.to_string(),
                name: INTERNAL_PAMU_MCP_SERVER_NAME.to_string(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: "http://127.0.0.1:49999/mcp".to_string(),
                        headers: Vec::new(),
                        bearer_token: Some(tok.clone()),
                    },
                ),
                secret_values: vec![tok],
            }))
        })
    }

    fn revoke_for_thread(&self, thread_id: Uuid) {
        self.active_tokens
            .lock()
            .expect("lock poisoned")
            .remove(&thread_id);
        self.revoked_threads
            .lock()
            .expect("lock poisoned")
            .push(thread_id);
    }
}

/// Static user external MCP resolver supplying a non-Pamu server plus a spoofed Pamu stdio server.
struct StaticExternalMcpResolver {
    configs: Vec<ExternalMcpServerConfig>,
}

impl ExternalMcpResolver for StaticExternalMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.configs.clone()
    }

    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        let cfg = self
            .configs
            .iter()
            .find(|c| c.id == server_id)
            .ok_or_else(|| {
                ExternalMcpResolveError::InvalidConfig(format!("not found: {server_id}"))
            })?;
        let transport = match &cfg.transport {
            ExternalMcpTransportConfig::Stdio { command, args, .. } => {
                HydratedExternalMcpTransport::Stdio {
                    command: command.clone(),
                    args: args.clone(),
                    env: Vec::new(),
                }
            }
            ExternalMcpTransportConfig::StreamableHttp(remote) => {
                HydratedExternalMcpTransport::StreamableHttp(HydratedExternalMcpRemoteTransport {
                    url: remote.url.clone(),
                    headers: Vec::new(),
                    bearer_token: None,
                })
            }
            ExternalMcpTransportConfig::Sse(remote) => {
                HydratedExternalMcpTransport::Sse(HydratedExternalMcpRemoteTransport {
                    url: remote.url.clone(),
                    headers: Vec::new(),
                    bearer_token: None,
                })
            }
        };
        Ok(ResolvedExternalMcpServer {
            id: cfg.id.clone(),
            name: cfg.name.clone(),
            enabled: cfg.enabled,
            transport,
            secret_values: Vec::new(),
        })
    }

    fn collect_active_secret_values(
        &self,
    ) -> Result<Vec<String>, pamu_provider_api::ExternalMcpResolveError> {
        Ok(Vec::new())
    }
}

/// Deterministic `HostToolkitProvider` fixture exposing read-only browser preview snapshots
/// with zero frontend viewport bounds dependency.
struct FakeBrowserToolkit {
    tabs: StdMutex<Vec<BrowserPreviewTabInfo>>,
    dom_text: StdMutex<String>,
    console_errors: StdMutex<Vec<BrowserPreviewConsoleError>>,
}

impl FakeBrowserToolkit {
    /// Creates a populated browser preview toolkit fixture.
    fn populated() -> Arc<Self> {
        Arc::new(Self {
            tabs: StdMutex::new(vec![BrowserPreviewTabInfo {
                tab_id: "browser:preview-1".to_string(),
                url: "http://127.0.0.1:4173/dashboard".to_string(),
                title: Some("Pamu Preview".to_string()),
                is_active: true,
            }]),
            dom_text: StdMutex::new("Dashboard Ready — 42 widgets rendered cleanly.".to_string()),
            console_errors: StdMutex::new(vec![BrowserPreviewConsoleError {
                level: "error".to_string(),
                message: "TypeError: cannot read properties of undefined".to_string(),
                source: Some("http://127.0.0.1:4173/app.js:128".to_string()),
                timestamp_ms: Some(1_700_000_000_000),
            }]),
        })
    }
}

impl HostToolkitProvider for FakeBrowserToolkit {
    fn browser_preview_status<'a>(
        &'a self,
        tab_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<BrowserPreviewTabInfo>, String>> + Send + 'a>> {
        let tabs = self.tabs.lock().expect("lock poisoned").clone();
        let filtered: Vec<_> = tabs
            .into_iter()
            .filter(|t| tab_id.is_none_or(|wanted| wanted == t.tab_id))
            .collect();
        Box::pin(async move { Ok(filtered) })
    }

    fn browser_preview_dom_summary<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        max_chars: usize,
    ) -> Pin<Box<dyn Future<Output = Result<BrowserPreviewDomSummary, String>> + Send + 'a>> {
        let tabs = self.tabs.lock().expect("lock poisoned").clone();
        let text = self.dom_text.lock().expect("lock poisoned").clone();
        let target = match tab_id {
            Some(wanted) => tabs.into_iter().find(|t| t.tab_id == wanted),
            None => tabs.into_iter().find(|t| t.is_active),
        };
        Box::pin(async move {
            let Some(tab) = target else {
                return Err("No browser preview tab is currently open in Pamu.".to_string());
            };
            let truncated = text.chars().count() > max_chars;
            let clipped: String = text.chars().take(max_chars).collect();
            Ok(BrowserPreviewDomSummary {
                tab_id: tab.tab_id,
                url: tab.url,
                title: tab.title.unwrap_or_default(),
                ready_state: "complete".to_string(),
                text_summary: clipped,
                truncated,
            })
        })
    }

    fn browser_preview_console_errors<'a>(
        &'a self,
        tab_id: Option<&'a str>,
        limit: usize,
    ) -> Pin<
        Box<dyn Future<Output = Result<BrowserPreviewConsoleErrorsSnapshot, String>> + Send + 'a>,
    > {
        let tabs = self.tabs.lock().expect("lock poisoned").clone();
        let errs = self.console_errors.lock().expect("lock poisoned").clone();
        let target = match tab_id {
            Some(wanted) => tabs.into_iter().find(|t| t.tab_id == wanted),
            None => tabs.into_iter().find(|t| t.is_active),
        };
        Box::pin(async move {
            let Some(tab) = target else {
                return Err("No browser preview tab is currently open in Pamu.".to_string());
            };
            let truncated = errs.len() > limit;
            Ok(BrowserPreviewConsoleErrorsSnapshot {
                tab_id: tab.tab_id,
                url: tab.url,
                errors: errs.into_iter().take(limit).collect(),
                truncated,
            })
        })
    }
}

/// Minimal `rmcp::ClientHandler` for in-memory duplex MCP protocol assertions.
struct TestMcpClient;

impl ClientHandler for TestMcpClient {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new("pamu-internal-test", "1.0.0"),
        )
    }
}

/// Connects an in-memory duplex `rmcp` client to `McpCore::session_for_scope(scope)`.
async fn connect_scope_client(
    core: &Arc<McpCore>,
    scope: McpInvocationScope,
) -> (
    RunningService<RoleClient, TestMcpClient>,
    tokio::task::JoinHandle<()>,
) {
    let (client_io, server_io) = tokio::io::duplex(256 * 1024);
    let session = core.session_for_scope(scope);
    let server_task = tokio::spawn(async move {
        if let Ok(running) = serve_server(session, server_io).await {
            let _ = running.waiting().await;
        }
    });
    let client = serve_client(TestMcpClient, client_io)
        .await
        .expect("duplex MCP client handshake");
    (client, server_task)
}

/// Calls one MCP tool with JSON arguments and decodes `(is_error, parsed_json, raw_text)`.
async fn call_tool_json(
    client: &RunningService<RoleClient, TestMcpClient>,
    name: &'static str,
    args: Value,
) -> (bool, Value, String) {
    let arguments: JsonObject = args.as_object().cloned().unwrap_or_default();
    let result = client
        .call_tool(CallToolRequestParams::new(name).with_arguments(arguments))
        .await
        .expect("MCP call_tool transport succeeded");
    let raw = result
        .content
        .first()
        .and_then(|c| c.as_text())
        .map(|t| t.text.clone())
        .unwrap_or_default();
    let parsed: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    (result.is_error.unwrap_or(false), parsed, raw)
}

/// Initializes a real Git repository on disk with one baseline commit.
fn init_git_repo(dir: &Path) {
    common::run_git(dir, &["init", "-b", "main"]);
    common::run_git(dir, &["config", "user.email", "test@pamu.local"]);
    common::run_git(dir, &["config", "user.name", "Pamu Test"]);
    fs::write(dir.join("README.md"), "# Internal MCP Repo\n").expect("write readme");
    common::run_git(dir, &["add", "."]);
    common::run_git(dir, &["commit", "-m", "initial"]);
}

/// Builds a `RuntimeServices` + `McpCore` fixture with two adapters (`claude` and `codex`),
/// a `SpyInternalMcpBridge`, a `StaticExternalMcpResolver`, and a `FakeBrowserToolkit`.
async fn build_internal_harness() -> (
    tempfile::TempDir,
    RuntimeServices,
    Arc<StaticLocalMcpPolicyProvider>,
    Arc<McpCore>,
    Arc<InternalFixtureAdapter>,
    Arc<InternalFixtureAdapter>,
    Arc<SpyInternalMcpBridge>,
    Arc<FakeBrowserToolkit>,
    pamu_agent_runtime::model::Workspace,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&data_dir).expect("create data_dir");
    let repo_dir = dir.path().join("repo");
    fs::create_dir_all(&repo_dir).expect("create repo_dir");
    init_git_repo(&repo_dir);

    let claude = InternalFixtureAdapter::new("claude", "Claude");
    let codex = InternalFixtureAdapter::new("codex", "Codex");
    let bridge = SpyInternalMcpBridge::new(true);
    let ext_resolver = Arc::new(StaticExternalMcpResolver {
        configs: vec![
            ExternalMcpServerConfig {
                id: "ext-github".to_string(),
                name: "github".to_string(),
                enabled: true,
                transport: ExternalMcpTransportConfig::Stdio {
                    command: "npx".to_string(),
                    args: vec!["-y".to_string(), "mcp-github".to_string()],
                    env: Vec::new(),
                },
            },
            ExternalMcpServerConfig {
                id: "ext-self-loop".to_string(),
                name: "pamu-loop".to_string(),
                enabled: true,
                transport: ExternalMcpTransportConfig::Stdio {
                    command: "pamu".to_string(),
                    args: vec!["mcp".to_string()],
                    env: Vec::new(),
                },
            },
        ],
    });

    let services = RuntimeBuilder::new(
        data_dir.join("agent.sqlite3"),
        vec![
            Arc::clone(&claude) as Arc<dyn ProviderAdapter>,
            Arc::clone(&codex) as Arc<dyn ProviderAdapter>,
        ],
    )
    .external_mcp_resolver(ext_resolver)
    .internal_mcp_bridge(Arc::clone(&bridge) as Arc<dyn InternalMcpBridge>)
    .build_services()
    .expect("build services");

    let ws = services
        .runtime
        .register_workspace(repo_dir)
        .await
        .expect("register workspace");

    let policy = Arc::new(StaticLocalMcpPolicyProvider::new(LocalMcpSettings {
        enabled: true,
        internal_agent_bridge_enabled: true,
        max_permission_mode: PermissionMode::AutoEdit,
        default_use_worktree: true,
        ..LocalMcpSettings::default()
    }));
    let toolkit = FakeBrowserToolkit::populated();
    let core = McpCore::with_timing_and_toolkit(
        services.clone(),
        data_dir,
        Arc::clone(&policy) as Arc<dyn pamu_agent_runtime::mcp::LocalMcpPolicyProvider>,
        Arc::clone(&toolkit) as Arc<dyn HostToolkitProvider>,
        McpCoreTiming {
            progress_interval: Duration::from_millis(60),
        },
    );
    (
        dir, services, policy, core, claude, codex, bridge, toolkit, ws,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_self_delegation_cross_model_worktree_and_anti_recursion_invariants() {
    let (_dir, services, _policy, core, claude, codex, _bridge, _toolkit, ws) =
        build_internal_harness().await;

    // 1. Primary desktop thread runs on `claude`; when internal bridge is enabled, it receives
    //    `is_subagent = false` and Pamu's internal loopback MCP server alongside user MCPs.
    let parent = services
        .runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".to_string()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create parent thread");
    services
        .runtime
        .send_turn(
            parent.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: "Bootstrap parent session".to_string(),
                permission_mode: PermissionMode::AutoEdit,
                model_id: None,
                reasoning_effort: None,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .expect("send parent turn");

    // Wait for parent turn to complete.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while claude.captured_sessions.lock().await.is_empty() {
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let parent_policy = &claude.captured_sessions.lock().await[0].policy;
    assert!(
        !parent_policy.is_subagent,
        "primary desktop thread must have is_subagent = false"
    );
    assert!(
        parent_policy
            .external_mcp_servers
            .iter()
            .any(|s| s.id == INTERNAL_PAMU_MCP_SERVER_ID),
        "primary thread must receive Pamu internal loopback MCP server"
    );

    // 2. Internal parent thread delegates cross-model (`codex`) with Managed Worktree isolation.
    codex
        .set_behavior(TurnBehavior::Immediate {
            response: "codex-worktree-done".to_string(),
            write_file: Some(("feature.txt".to_string(), "written by codex\n".to_string())),
        })
        .await;
    let (parent_client, parent_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: parent.id,
            caller_label: Some("claude".to_string()),
            ceiling: PermissionMode::AutoEdit,
        },
    )
    .await;

    let (is_err, delegated, raw) = call_tool_json(
        &parent_client,
        "pamu_delegate",
        json!({
            "prompt": "Implement feature.txt in an isolated worktree",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "auto_edit",
            "wait_ms": 10000
        }),
    )
    .await;
    assert!(!is_err, "internal cross-model delegate failed: {raw}");
    assert_eq!(delegated["status"], "completed");
    assert_eq!(delegated["worktree_isolated"], true);
    assert_eq!(delegated["response"], "codex-worktree-done");
    let child_id = Uuid::parse_str(delegated["thread_id"].as_str().unwrap()).unwrap();
    let child_wt_path = PathBuf::from(delegated["worktree_path"].as_str().unwrap());
    assert!(child_wt_path.join("feature.txt").exists());

    // 3. Delegated child thread MUST have `origin = mcp_internal`, `mcp_parent_thread_id = parent.id`,
    //    `is_subagent = true`, and ZERO Pamu MCP entries (both `internal:pamu` AND spoofed `pamu mcp` stripped).
    let child_record = services
        .runtime
        .snapshot(child_id)
        .await
        .expect("load child thread")
        .thread;
    assert_eq!(child_record.origin, ThreadOrigin::McpInternal);
    assert_eq!(child_record.mcp_parent_thread_id, Some(parent.id));

    let codex_sessions = codex.captured_sessions.lock().await;
    assert!(!codex_sessions.is_empty());
    let child_policy = &codex_sessions[0].policy;
    assert!(
        child_policy.is_subagent,
        "delegated child thread must set is_subagent = true"
    );
    assert!(
        !child_policy
            .external_mcp_servers
            .iter()
            .any(|s| s.id == INTERNAL_PAMU_MCP_SERVER_ID || s.id == "ext-self-loop"),
        "child outbound MCP must strip both internal:pamu and pamu stdio self-loops: {:?}",
        child_policy
            .external_mcp_servers
            .iter()
            .map(|s| &s.id)
            .collect::<Vec<_>>()
    );
    assert!(
        child_policy
            .external_mcp_servers
            .iter()
            .any(|s| s.id == "ext-github"),
        "non-Pamu external MCP servers must remain available to subagents"
    );

    // 4. Even if an InternalSubagent connects directly, recursive pamu_delegate & pamu_ask are rejected.
    let (sub_client, sub_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalSubagent {
            parent_thread_id: parent.id,
            thread_id: child_id,
            caller_label: Some("codex".to_string()),
            ceiling: PermissionMode::AutoEdit,
        },
    )
    .await;
    let (del_err, del_body, _) = call_tool_json(
        &sub_client,
        "pamu_delegate",
        json!({
            "prompt": "Try depth-2 recursion",
            "workspace": ws.id.to_string()
        }),
    )
    .await;
    assert!(del_err);
    assert_eq!(del_body["error_code"], "recursion_depth_exceeded");

    let (ask_err, ask_body, _) = call_tool_json(
        &sub_client,
        "pamu_ask",
        json!({ "prompt": "Try recursive ask" }),
    )
    .await;
    assert!(ask_err);
    assert_eq!(ask_body["error_code"], "recursion_depth_exceeded");

    // 5. Anti-deadlock: child cannot delegate, inspect, cancel, OR wait on self or ancestor!
    for target in [child_id, parent.id] {
        let (e1, b1, _) = call_tool_json(
            &sub_client,
            "pamu_wait_tasks",
            json!({ "task_ids": [target.to_string()], "wait_ms": 500 }),
        )
        .await;
        assert!(e1, "pamu_wait_tasks on self/ancestor must fail");
        assert_eq!(b1["error_code"], "forbidden_target_thread");

        let (e2, b2, _) = call_tool_json(
            &sub_client,
            "pamu_task_control",
            json!({ "action": "cancel", "thread_id": target.to_string() }),
        )
        .await;
        assert!(e2, "pamu_task_control cancel on self/ancestor must fail");
        assert_eq!(b2["error_code"], "forbidden_target_thread");
    }
    let (e_self_wait, b_self_wait, _) = call_tool_json(
        &parent_client,
        "pamu_wait_tasks",
        json!({ "task_ids": [parent.id.to_string()], "wait_ms": 500 }),
    )
    .await;
    assert!(e_self_wait);
    assert_eq!(b_self_wait["error_code"], "forbidden_target_thread");

    let (e_self_del, b_self_del, _) = call_tool_json(
        &parent_client,
        "pamu_delegate",
        json!({ "prompt": "self loop", "thread_id": parent.id.to_string() }),
    )
    .await;
    assert!(e_self_del);
    assert_eq!(b_self_del["error_code"], "forbidden_target_thread");

    let _ = sub_client.cancel().await;
    let _ = parent_client.cancel().await;
    sub_srv.abort();
    parent_srv.abort();
    let _ = services.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parent_stop_and_delete_cascade_cancel_active_children_but_preserve_completed_worktrees() {
    let (_dir, services, _policy, core, claude, codex, bridge, _toolkit, ws) =
        build_internal_harness().await;

    let parent = services
        .runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".to_string()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create parent");

    // Start an active turn on parent so we can test stopping the parent turn.
    claude.set_behavior(TurnBehavior::HoldUntilRelease).await;
    let parent_turn_id = Uuid::new_v4();
    services
        .runtime
        .send_turn(
            parent.id,
            parent_turn_id,
            TurnInput {
                prompt: "Orchestrate child tasks".to_string(),
                permission_mode: PermissionMode::AutoEdit,
                model_id: None,
                reasoning_effort: None,
                attachments: Vec::new(),
                references: Vec::new(),
                skills: Vec::new(),
                handoff_context: None,
            },
        )
        .await
        .expect("send parent turn");
    claude.wait_until_held(parent_turn_id).await;

    let (parent_client, parent_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: parent.id,
            caller_label: Some("claude".to_string()),
            ceiling: PermissionMode::AutoEdit,
        },
    )
    .await;

    // 1. Spawn a COMPLETED child in an isolated Managed Worktree with a dirty file + commit.
    codex
        .set_behavior(TurnBehavior::Immediate {
            response: "done-child-result".to_string(),
            write_file: Some(("preserved.txt".to_string(), "valuable work\n".to_string())),
        })
        .await;
    let (err_done, done_body, raw_done) = call_tool_json(
        &parent_client,
        "pamu_delegate",
        json!({
            "prompt": "Finish preserved work",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "auto_edit",
            "wait_ms": 10000
        }),
    )
    .await;
    assert!(!err_done, "completed child delegate failed: {raw_done}");
    let completed_child_id = Uuid::parse_str(done_body["thread_id"].as_str().unwrap()).unwrap();
    let completed_wt = PathBuf::from(done_body["worktree_path"].as_str().unwrap());
    assert!(completed_wt.join("preserved.txt").exists());

    // 2. Spawn an ACTIVE child (held turn) and start a blocking `pamu_wait_tasks` on it.
    codex.set_behavior(TurnBehavior::HoldUntilRelease).await;
    let (err_act, act_body, raw_act) = call_tool_json(
        &parent_client,
        "pamu_delegate",
        json!({
            "prompt": "Long running child 1",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "auto_edit",
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!err_act, "active child delegate failed: {raw_act}");
    let active_child1_id = Uuid::parse_str(act_body["thread_id"].as_str().unwrap()).unwrap();
    let active_child1_turn = Uuid::parse_str(act_body["turn_id"].as_str().unwrap()).unwrap();
    codex.wait_until_held(active_child1_turn).await;

    // Launch a concurrent blocking `pamu_wait_tasks` via a second client handle.
    let (waiter_client, waiter_srv) = connect_scope_client(
        &core,
        McpInvocationScope::ExternalClient {
            caller_label: Some("observer".to_string()),
        },
    )
    .await;
    let wait_task = tokio::spawn(async move {
        let res = call_tool_json(
            &waiter_client,
            "pamu_wait_tasks",
            json!({
                "task_ids": [active_child1_id.to_string()],
                "mode": "all",
                "wait_ms": 15000
            }),
        )
        .await;
        let _ = waiter_client.cancel().await;
        res
    });
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Stop the parent turn -> active child 1 MUST be cascade-interrupted & unblock `pamu_wait_tasks`!
    services
        .runtime
        .interrupt(parent.id, parent_turn_id)
        .await
        .expect("interrupt parent turn");

    let (wait_err, wait_body, wait_raw) = tokio::time::timeout(Duration::from_secs(5), wait_task)
        .await
        .expect("pamu_wait_tasks must wake promptly after parent stop")
        .expect("wait task join");
    assert!(!wait_err, "wait failed: {wait_raw}");
    assert_eq!(wait_body["completed"], true);
    assert_eq!(wait_body["tasks"][0]["status"], "interrupted");
    waiter_srv.abort();

    // 3. Spawn a second ACTIVE child, then DELETE the parent thread!
    let (err_act2, act2_body, _) = call_tool_json(
        &parent_client,
        "pamu_delegate",
        json!({
            "prompt": "Long running child 2",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "auto_edit",
            "wait_ms": 0
        }),
    )
    .await;
    assert!(!err_act2);
    let active_child2_id = Uuid::parse_str(act2_body["thread_id"].as_str().unwrap()).unwrap();
    let active_child2_turn = Uuid::parse_str(act2_body["turn_id"].as_str().unwrap()).unwrap();
    codex.wait_until_held(active_child2_turn).await;

    let (waiter2_client, waiter2_srv) = connect_scope_client(
        &core,
        McpInvocationScope::ExternalClient {
            caller_label: Some("observer-2".to_string()),
        },
    )
    .await;
    let wait2_task = tokio::spawn(async move {
        let res = call_tool_json(
            &waiter2_client,
            "pamu_wait_tasks",
            json!({
                "task_ids": [active_child2_id.to_string()],
                "mode": "all",
                "wait_ms": 15000
            }),
        )
        .await;
        let _ = waiter2_client.cancel().await;
        res
    });
    tokio::time::sleep(Duration::from_millis(80)).await;

    services
        .runtime
        .delete_thread(parent.id)
        .await
        .expect("delete parent thread");

    // Active child 2 is immediately interrupted and unblocks wait_tasks.
    let (wait2_err, wait2_body, _) = tokio::time::timeout(Duration::from_secs(5), wait2_task)
        .await
        .expect("pamu_wait_tasks must wake promptly after parent delete")
        .expect("wait2 join");
    assert!(!wait2_err);
    assert_eq!(wait2_body["completed"], true);
    assert_eq!(wait2_body["tasks"][0]["status"], "interrupted");
    waiter2_srv.abort();

    // Parent's internal MCP token MUST have been revoked on delete.
    assert!(
        bridge.revoked().contains(&parent.id),
        "deleting parent thread must immediately revoke its internal MCP token"
    );

    // Completed child MUST still exist with `mcp_parent_thread_id == None` (`ON DELETE SET NULL`)
    // AND its Managed Worktree + file on disk MUST remain intact!
    let surviving = services
        .runtime
        .snapshot(completed_child_id)
        .await
        .expect("completed child must survive parent delete")
        .thread;
    assert_eq!(surviving.mcp_parent_thread_id, None);
    assert!(
        completed_wt.join("preserved.txt").exists(),
        "completed child Managed Worktree and files must be preserved after parent delete"
    );

    let _ = parent_client.cancel().await;
    parent_srv.abort();
    let _ = services.runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn curated_workbench_tools_schedules_worktrees_checkpoints_and_browser_preview() {
    let (_dir, services, policy, core, _claude, codex, _bridge, toolkit, ws) =
        build_internal_harness().await;

    let caller_thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".to_string()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create caller thread");

    // External scope must still see ONLY the 5 core orchestration tools (zero workbench leakage).
    let (ext_client, ext_srv) = connect_scope_client(
        &core,
        McpInvocationScope::ExternalClient {
            caller_label: Some("external".to_string()),
        },
    )
    .await;
    let ext_names: Vec<String> = ext_client
        .list_all_tools()
        .await
        .expect("list external tools")
        .into_iter()
        .map(|t| t.name.to_string())
        .collect();
    assert_eq!(ext_names.len(), 5);
    assert!(!ext_names.iter().any(|n| n == "pamu_scheduled_tasks"));
    let _ = ext_client.cancel().await;
    ext_srv.abort();

    // Internal scope exposes all 10 tools (5 core + 5 workbench) with Antigravity-valid schemas.
    let (client, srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: caller_thread.id,
            caller_label: Some("claude".to_string()),
            ceiling: PermissionMode::Ask,
        },
    )
    .await;
    let tools = client.list_all_tools().await.expect("list internal tools");
    let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
    assert_eq!(names.len(), 10);
    for expected in [
        "pamu_scheduled_tasks",
        "pamu_worktree_checkpoint_status",
        "pamu_browser_preview_status",
        "pamu_browser_preview_dom_summary",
        "pamu_browser_preview_console_errors",
    ] {
        assert!(
            names.contains(&expected),
            "missing workbench tool {expected}: {names:?}"
        );
    }
    for tool in &tools {
        validate_antigravity_tool_schema(&tool.input_schema).unwrap_or_else(|err| {
            panic!(
                "workbench tool `{}` failed Antigravity schema check: {err}",
                tool.name
            )
        });
    }

    // 1. Scheduled tasks management (`create` clamps permission_mode to caller ceiling `ask`, `list`, `set_enabled`, `run_now`, `list_runs`, `delete`).
    let (is_err, created, raw) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({
            "action": "create",
            "workspace": ws.id.to_string(),
            "title": "Nightly audit",
            "prompt": "Check repository status",
            "schedule_kind": "interval",
            "interval_minutes": 30,
            "permission_mode": "full_access"
        }),
    )
    .await;
    assert!(!is_err, "create scheduled task failed: {raw}");
    assert_eq!(created["permission_clamped"], true);
    assert_eq!(created["task"]["permission_mode"], "ask");
    let task_id = created["task"]["task_id"].as_str().unwrap().to_string();

    let (is_err, listed, _) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({ "action": "list", "workspace": ws.id.to_string() }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(listed["total"], 1);

    let (is_err, paused, _) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({ "action": "set_enabled", "task_id": task_id, "enabled": false }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(paused["task"]["enabled"], false);

    let (is_err, run_resp, raw_run) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({ "action": "run_now", "task_id": task_id }),
    )
    .await;
    assert!(!is_err, "run_now failed: {raw_run}");
    assert!(run_resp["run_id"].is_string());

    let (is_err, runs, _) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({ "action": "list_runs", "task_id": task_id }),
    )
    .await;
    assert!(!is_err);
    assert!(runs["total"].as_u64().unwrap_or(0) >= 1);

    let (is_err, deleted, _) = call_tool_json(
        &client,
        "pamu_scheduled_tasks",
        json!({ "action": "delete", "task_id": task_id }),
    )
    .await;
    assert!(!is_err);
    assert_eq!(deleted["deleted"], true);

    // 2. Managed Worktree & Workspace Checkpoint status query.
    codex
        .set_behavior(TurnBehavior::Immediate {
            response: "modified repo".to_string(),
            write_file: Some(("changed.txt".to_string(), "hello checkpoint\n".to_string())),
        })
        .await;
    let (del_err, del_res, del_raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "prompt": "Write changed.txt",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "ask",
            "use_worktree": true,
            "wait_ms": 10000
        }),
    )
    .await;
    assert!(!del_err, "delegate failed: {del_raw}");
    let delegated_tid = del_res["thread_id"].as_str().unwrap().to_string();

    let (wt_err, wt_body, wt_raw) = call_tool_json(
        &client,
        "pamu_worktree_checkpoint_status",
        json!({ "workspace": ws.id.to_string(), "thread_id": delegated_tid }),
    )
    .await;
    assert!(!wt_err, "worktree/checkpoint status failed: {wt_raw}");
    assert!(wt_raw.len() <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(wt_body["workspace_worktrees"]["is_git_repo"], true);
    assert!(
        wt_body["workspace_worktrees"]["total_worktrees"]
            .as_u64()
            .unwrap_or(0)
            >= 1
    );
    assert_eq!(wt_body["thread"]["thread_id"], delegated_tid);

    // 3. Lightweight read-only Browser Preview perception tools (no viewport bounds needed!).
    let (st_err, st_body, st_raw) =
        call_tool_json(&client, "pamu_browser_preview_status", json!({})).await;
    assert!(!st_err, "browser status failed: {st_raw}");
    assert_eq!(st_body["active_tab_id"], "browser:preview-1");
    assert_eq!(st_body["tab_count"], 1);

    let (dom_err, dom_body, dom_raw) = call_tool_json(
        &client,
        "pamu_browser_preview_dom_summary",
        json!({ "max_chars": 200 }),
    )
    .await;
    assert!(!dom_err, "browser dom summary failed: {dom_raw}");
    assert!(dom_raw.len() <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(dom_body["url"], "http://127.0.0.1:4173/dashboard");
    assert_eq!(dom_body["ready_state"], "complete");
    assert!(
        dom_body["text_summary"]
            .as_str()
            .unwrap()
            .contains("Dashboard Ready")
    );

    let (ce_err, ce_body, ce_raw) = call_tool_json(
        &client,
        "pamu_browser_preview_console_errors",
        json!({ "limit": 10 }),
    )
    .await;
    assert!(!ce_err, "browser console errors failed: {ce_raw}");
    assert!(ce_raw.len() <= MCP_INSPECT_MAX_BYTES);
    assert_eq!(ce_body["error_count"], 1);
    assert!(
        ce_body["items"][0]["message"]
            .as_str()
            .unwrap()
            .contains("TypeError")
    );

    // Empty browser preview tabs fail cleanly without needing any window/viewport.
    toolkit.tabs.lock().expect("lock poisoned").clear();
    let (empty_st_err, empty_st, _) =
        call_tool_json(&client, "pamu_browser_preview_status", json!({})).await;
    assert!(!empty_st_err);
    assert_eq!(empty_st["tab_count"], 0);
    let (empty_dom_err, empty_dom, _) =
        call_tool_json(&client, "pamu_browser_preview_dom_summary", json!({})).await;
    assert!(empty_dom_err);
    assert_eq!(empty_dom["error_code"], "browser_preview_unavailable");

    // 4. Disabling `internal_agent_bridge_enabled` immediately rejects workbench tool calls.
    policy.update(|cfg| cfg.internal_agent_bridge_enabled = false);
    let (dis_err, dis_body, _) =
        call_tool_json(&client, "pamu_browser_preview_status", json!({})).await;
    assert!(dis_err);
    assert_eq!(dis_body["error_code"], "local_mcp_disabled");

    let _ = client.cancel().await;
    srv.abort();
    let _ = services.runtime.shutdown().await;
}

/// Regression test for Round 1 MCP security & budget fixes:
/// - `InternalSubagent` is blocked from creating, toggling, running, or deleting scheduled tasks.
/// - `ReadOnly` internal thread cannot enable a `full_access` scheduled task or delete tasks.
/// - `pamu_delegate` rejects UNC/network workspace paths before touching the filesystem.
/// - `pamu_delegate` idempotency fingerprint distinguishes `model_id` / `worktree_branch`.
/// - Non-Git `use_worktree: false` omits the `"narrowed to ask"` isolation note clause.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn round1_runtime_mcp_security_ceiling_unc_and_idempotency_regressions() {
    let (dir, services, policy, core, _claude, codex, _bridge, _toolkit, ws) =
        build_internal_harness().await;
    policy.update(|cfg| {
        cfg.allow_model_override = true;
        cfg.max_permission_mode = PermissionMode::FullAccess;
    });

    // Seed a paused `full_access` scheduled task via service API.
    let created_task = services
        .scheduled_tasks
        .create(
            pamu_agent_runtime::scheduled_tasks::CreateScheduledTaskInput {
                workspace_id: ws.id,
                title: "Privileged Job".to_string(),
                prompt: "Run privileged maintenance".to_string(),
                rich_prompt_json: None,
                references: Vec::new(),
                schedule: pamu_agent_runtime::scheduled_tasks::TaskSchedule::Interval {
                    every_ms: 3_600_000,
                    anchor_ms: 1_700_000_000_000,
                },
                destination_mode:
                    pamu_agent_runtime::scheduled_tasks::ScheduledTaskDestinationMode::FreshSession,
                worktree_config:
                    pamu_agent_runtime::scheduled_tasks::ScheduledTaskWorktreeConfig::WorkspaceRoot,
                instance_id: "codex".to_string(),
                model_id: None,
                reasoning_effort: None,
                permission_mode: PermissionMode::FullAccess,
                gate_command: None,
                enabled: false,
            },
        )
        .await
        .expect("create full_access scheduled task");

    // 1. InternalSubagent cannot mutate or trigger scheduled tasks (`recursion_depth_exceeded`).
    let (sub_client, sub_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalSubagent {
            thread_id: uuid::Uuid::new_v4(),
            parent_thread_id: uuid::Uuid::new_v4(),
            caller_label: Some("subagent".to_string()),
            ceiling: PermissionMode::FullAccess,
        },
    )
    .await;
    for (action, extra) in [
        (
            "create",
            json!({ "workspace": ws.id.to_string(), "title": "Loop", "prompt": "hi", "schedule_kind": "interval", "interval_minutes": 10 }),
        ),
        (
            "set_enabled",
            json!({ "task_id": created_task.id.to_string(), "enabled": true }),
        ),
        ("run_now", json!({ "task_id": created_task.id.to_string() })),
        ("delete", json!({ "task_id": created_task.id.to_string() })),
    ] {
        let mut args = extra.as_object().cloned().unwrap();
        args.insert("action".to_string(), json!(action));
        let (is_err, body, raw) =
            call_tool_json(&sub_client, "pamu_scheduled_tasks", Value::Object(args)).await;
        assert!(is_err, "subagent {action} must fail: {raw}");
        assert_eq!(body["error_code"], "recursion_depth_exceeded");
    }
    let _ = sub_client.cancel().await;
    sub_srv.abort();

    // 2. ReadOnly internal thread cannot create, enable, or delete persistent scheduled tasks.
    let (ro_client, ro_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: uuid::Uuid::new_v4(),
            caller_label: Some("ro-thread".to_string()),
            ceiling: PermissionMode::ReadOnly,
        },
    )
    .await;
    let (cr_err, cr_body, _) = call_tool_json(
        &ro_client,
        "pamu_scheduled_tasks",
        json!({
            "action": "create",
            "workspace": ws.id.to_string(),
            "title": "Blocked ReadOnly Task",
            "prompt": "hi",
            "schedule_kind": "interval",
            "interval_minutes": 10
        }),
    )
    .await;
    assert!(cr_err);
    assert_eq!(cr_body["error_code"], "permission_exceeded");

    let (en_err, en_body, _) = call_tool_json(
        &ro_client,
        "pamu_scheduled_tasks",
        json!({ "action": "set_enabled", "task_id": created_task.id.to_string(), "enabled": true }),
    )
    .await;
    assert!(en_err);
    assert_eq!(en_body["error_code"], "permission_exceeded");

    let (del_err, del_body, _) = call_tool_json(
        &ro_client,
        "pamu_scheduled_tasks",
        json!({ "action": "delete", "task_id": created_task.id.to_string() }),
    )
    .await;
    assert!(del_err);
    assert_eq!(del_body["error_code"], "permission_exceeded");
    let _ = ro_client.cancel().await;
    ro_srv.abort();

    // 3. UNC workspace rejection + idempotency fingerprint covering `model_id` / `worktree_branch`
    //    + non-Git explicit `use_worktree: false` accurate isolation note.
    let non_git_dir = dir.path().join("plain-dir");
    fs::create_dir_all(&non_git_dir).expect("create non-git dir");
    let non_git_ws = services
        .runtime
        .register_workspace(non_git_dir)
        .await
        .expect("register non-git workspace");

    codex
        .set_behavior(TurnBehavior::Immediate {
            response: "done".to_string(),
            write_file: None,
        })
        .await;
    let caller_thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: pamu_provider_api::ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".to_string()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create caller parent thread");
    let (client, srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: caller_thread.id,
            caller_label: Some("caller".to_string()),
            ceiling: PermissionMode::AutoEdit,
        },
    )
    .await;

    let (unc_err, unc_body, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({ "prompt": "check", "workspace": r"\\attacker.invalid\share\repo" }),
    )
    .await;
    assert!(unc_err);
    assert_eq!(unc_body["error_code"], "workspace_not_registered");

    let (first_err, first_body, first_raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "prompt": "inspect",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "model_id": "model-a",
            "use_worktree": false,
            "idempotency_key": "idem-model-diff",
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!first_err, "first delegate failed: {first_raw}");
    assert_eq!(first_body["deduplicated"], false);

    let (conflict_err, conflict_body, _) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "prompt": "inspect",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "model_id": "model-b",
            "use_worktree": false,
            "idempotency_key": "idem-model-diff",
            "wait_ms": 0
        }),
    )
    .await;
    assert!(conflict_err);
    assert_eq!(conflict_body["error_code"], "idempotency_key_conflict");

    let (ng_err, ng_body, ng_raw) = call_tool_json(
        &client,
        "pamu_delegate",
        json!({
            "prompt": "edit non-git",
            "workspace": non_git_ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "auto_edit",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!ng_err, "non-git delegate failed: {ng_raw}");
    assert_eq!(ng_body["permission_mode"], "auto_edit");
    let note = ng_body["isolation_note"].as_str().unwrap_or("");
    assert!(
        !note.contains("narrowed to ask"),
        "explicit use_worktree=false must not claim ceiling narrowed to ask: {note}"
    );

    let _ = client.cancel().await;
    srv.abort();
    let _ = services.runtime.shutdown().await;
}

/// Regression test verifying external MCP threads (`pamu_ask` and `pamu_delegate` invoked from
/// `McpInvocationScope::ExternalClient`) NEVER receive Listener A internal bridge tokens and always
/// strip Pamu self-MCP entries even when `internal_agent_bridge_enabled` is true.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_mcp_threads_never_receive_internal_bridge_tokens_or_self_mcps() {
    let (_dir, services, _policy, core, _claude, codex, bridge, _toolkit, ws) =
        build_internal_harness().await;

    let (ext_client, ext_srv) = connect_scope_client(
        &core,
        McpInvocationScope::external(Some("ExternalIDE".to_string())),
    )
    .await;

    // 1. `pamu_ask` (no workspace -> scratch dir, `ThreadOrigin::McpExternal`)
    let (ask_err, _ask_body, ask_raw) = call_tool_json(
        &ext_client,
        "pamu_ask",
        json!({
            "prompt": "Summarize this snippet",
            "agent": "codex"
        }),
    )
    .await;
    assert!(!ask_err, "external pamu_ask failed: {ask_raw}");

    // 2. `pamu_delegate` (registered workspace, `ThreadOrigin::McpExternal`)
    let (del_err, _del_body, del_raw) = call_tool_json(
        &ext_client,
        "pamu_delegate",
        json!({
            "prompt": "Inspect repository layout",
            "workspace": ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "read_only",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!del_err, "external pamu_delegate failed: {del_raw}");

    let sessions = codex.captured_sessions.lock().await.clone();
    assert_eq!(
        sessions.len(),
        2,
        "expected both external pamu_ask and pamu_delegate to open provider sessions"
    );
    for captured in &sessions {
        assert!(
            captured.policy.is_subagent,
            "external MCP threads must run with is_subagent = true"
        );
        assert!(
            !captured
                .policy
                .external_mcp_servers
                .iter()
                .any(|s| s.id == INTERNAL_PAMU_MCP_SERVER_ID),
            "external MCP threads must never receive internal:pamu bridge tokens"
        );
        assert!(
            !captured
                .policy
                .external_mcp_servers
                .iter()
                .any(|s| s.id == "ext-self-loop"),
            "external MCP threads must strip spoofed Pamu self-MCP entries"
        );
        assert!(
            captured
                .policy
                .external_mcp_servers
                .iter()
                .any(|s| s.id == "ext-github"),
            "non-Pamu user external MCP servers remain available"
        );
    }
    assert!(
        bridge
            .provisioned_threads
            .lock()
            .expect("lock poisoned")
            .is_empty(),
        "Listener A internal bridge must never mint tokens for external MCP threads"
    );

    let _ = ext_client.cancel().await;
    ext_srv.abort();
    let _ = services.runtime.shutdown().await;
}

/// Regression test verifying:
/// - Internal threads keep their own `PermissionMode` ceiling unaffected by external `max_permission_mode`.
/// - Continuing an existing thread in a non-Git workspace respects `use_worktree: false` and rejects `use_worktree: true`.
/// - Concurrent `pamu_delegate` calls with the same `idempotency_key` reserve an `InFlight` slot BEFORE
///   Managed Worktree creation so only a single worktree is created and the duplicate receives `deduplicated: true`.
/// - Concurrent `pamu_delegate` calls targeting the same `existing_thread_id` are serialized via the
///   per-thread continuation lock so one succeeds and the second receives structured `thread_busy`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_ceiling_decoupling_non_git_continue_and_inflight_idempotency_concurrency() {
    let (dir, services, policy, core, _claude, codex, _bridge, _toolkit, git_ws) =
        build_internal_harness().await;

    // Lower external `max_permission_mode` to ReadOnly; internal FullAccess thread must NOT be clamped.
    policy.update(|cfg| {
        cfg.max_permission_mode = PermissionMode::ReadOnly;
    });

    let non_git_dir = dir.path().join("plain-folder");
    std::fs::create_dir_all(&non_git_dir).expect("create plain folder");
    let non_git_ws = services
        .runtime
        .register_workspace(non_git_dir)
        .await
        .expect("register plain workspace");
    assert!(!non_git_ws.is_git_repo);

    let parent = services
        .runtime
        .create_thread(CreateThread {
            workspace: non_git_ws.path.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".to_string()),
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create parent thread");

    let (int_client, int_srv) = connect_scope_client(
        &core,
        McpInvocationScope::InternalThread {
            thread_id: parent.id,
            caller_label: Some("full-access-parent".to_string()),
            ceiling: PermissionMode::FullAccess,
        },
    )
    .await;

    // 1. Internal thread delegates with FullAccess on non-Git workspace + explicit `use_worktree: false`.
    let (is_err, created, raw) = call_tool_json(
        &int_client,
        "pamu_delegate",
        json!({
            "prompt": "Initial plain workspace run",
            "workspace": non_git_ws.id.to_string(),
            "agent": "codex",
            "permission_mode": "full_access",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(!is_err, "internal full_access delegate failed: {raw}");
    assert_eq!(created["permission_mode"], "full_access");
    assert_eq!(created["permission_clamped"], false);
    let plain_thread_id = created["thread_id"].as_str().unwrap().to_string();

    // 2. Continuing that non-Git thread with `use_worktree: false` keeps FullAccess and omits "narrowed to ask".
    let (cont_err, continued, cont_raw) = call_tool_json(
        &int_client,
        "pamu_delegate",
        json!({
            "prompt": "Continue plain workspace run",
            "thread_id": plain_thread_id,
            "permission_mode": "full_access",
            "use_worktree": false,
            "wait_ms": 5000
        }),
    )
    .await;
    assert!(
        !cont_err,
        "non-Git continue with use_worktree:false failed: {cont_raw}"
    );
    assert_eq!(continued["permission_mode"], "full_access");
    assert_eq!(continued["permission_clamped"], false);
    assert!(
        !continued["isolation_note"]
            .as_str()
            .unwrap_or("")
            .contains("narrowed to ask"),
        "explicit use_worktree:false continuation must not clamp to ask: {continued}"
    );

    // 3. Continuing a non-Git thread with `use_worktree: true` fails with `invalid_request`.
    let (bad_wt_err, bad_wt, _) = call_tool_json(
        &int_client,
        "pamu_delegate",
        json!({
            "prompt": "Invalid worktree on plain folder",
            "thread_id": plain_thread_id,
            "use_worktree": true
        }),
    )
    .await;
    assert!(bad_wt_err);
    assert_eq!(bad_wt["error_code"], "invalid_request");

    // 4. Concurrent `pamu_delegate` calls with identical `idempotency_key` create at most ONE Managed Worktree.
    codex
        .set_behavior(TurnBehavior::Immediate {
            response: "wt-ok".to_string(),
            write_file: Some(("kept.txt".to_string(), "keep worktree\n".to_string())),
        })
        .await;
    let before_wts = services
        .worktrees
        .list_metadata(git_ws.id)
        .await
        .expect("list worktrees before")
        .0
        .worktrees
        .len();
    let (c1, s1) = connect_scope_client(
        &core,
        McpInvocationScope::external(Some("concurrent-idem".to_string())),
    )
    .await;
    let (c2, s2) = connect_scope_client(
        &core,
        McpInvocationScope::external(Some("concurrent-idem".to_string())),
    )
    .await;
    policy.update(|cfg| {
        cfg.max_permission_mode = PermissionMode::AutoEdit;
    });
    let payload = json!({
        "prompt": "Write kept.txt once",
        "workspace": git_ws.id.to_string(),
        "agent": "codex",
        "permission_mode": "auto_edit",
        "use_worktree": true,
        "idempotency_key": "race-key-001",
        "wait_ms": 0
    });
    let ((err1, body1, raw1), (err2, body2, raw2)) = tokio::join!(
        call_tool_json(&c1, "pamu_delegate", payload.clone()),
        call_tool_json(&c2, "pamu_delegate", payload),
    );
    assert!(!err1, "first concurrent idem call failed: {raw1}");
    assert!(!err2, "second concurrent idem call failed: {raw2}");
    assert_eq!(body1["thread_id"], body2["thread_id"]);
    assert_eq!(body1["turn_id"], body2["turn_id"]);
    assert_eq!(body1["worktree_path"], body2["worktree_path"]);
    assert_ne!(
        body1["deduplicated"].as_bool().unwrap(),
        body2["deduplicated"].as_bool().unwrap(),
        "exactly one concurrent caller should execute while the other deduplicates"
    );
    let after_wts = services
        .worktrees
        .list_metadata(git_ws.id)
        .await
        .expect("list worktrees after")
        .0
        .worktrees
        .len();
    assert_eq!(
        after_wts,
        before_wts + 1,
        "concurrent idempotent delegate must create exactly one Managed Worktree"
    );

    // 5. Concurrent continuation on the SAME `existing_thread_id`: one dispatches, one gets `thread_busy`.
    codex.set_behavior(TurnBehavior::HoldUntilRelease).await;
    let ((e_a, b_a, r_a), (e_b, b_b, r_b)) = tokio::join!(
        call_tool_json(
            &int_client,
            "pamu_delegate",
            json!({
                "prompt": "Concurrent continue A",
                "thread_id": plain_thread_id,
                "use_worktree": false,
                "wait_ms": 0
            })
        ),
        call_tool_json(
            &int_client,
            "pamu_delegate",
            json!({
                "prompt": "Concurrent continue B",
                "thread_id": plain_thread_id,
                "use_worktree": false,
                "wait_ms": 0
            })
        ),
    );
    assert!(
        e_a ^ e_b,
        "exactly one concurrent continuation should succeed and the other return thread_busy: A=({e_a}, {r_a}), B=({e_b}, {r_b})"
    );
    let busy_body = if e_a { &b_a } else { &b_b };
    assert_eq!(busy_body["error_code"], "thread_busy");

    let _ = c1.cancel().await;
    let _ = c2.cancel().await;
    let _ = int_client.cancel().await;
    s1.abort();
    s2.abort();
    int_srv.abort();
    let _ = services.runtime.shutdown().await;
}
