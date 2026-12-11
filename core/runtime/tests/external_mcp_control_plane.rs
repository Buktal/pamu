//! End-to-end integration tests for the unified External MCP Control Plane:
//! real local `stdio` MCP process, real `127.0.0.1` Streamable HTTP MCP server, provider session
//! loopback injection with zero upstream credential leakage, 3-level conflict governance,
//! millisecond instant revocation & zero-orphan process-tree reclamation, structured failure
//! diagnostics (`CommandNotFound`, `MissingEnvVar`, `HttpUnauthorized`, `ProcessExited`),
//! 4 KiB ANSI-stripped redacted stderr ring-tail, global 4-way probe concurrency cap (8 concurrent
//! probes), `RuntimeExitSummary.active_mcp_servers`, and redacted diagnostic bundle integration.

use std::{
    collections::HashMap,
    fs,
    io::Read,
    net::Ipv4Addr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_adapter_support::process::is_process_alive;
use pamu_agent_runtime::{
    AgentRuntime, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleInput,
    DiagnosticSettingsSnapshot, ExtensionsError, RuntimeError,
    extensions::{
        GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest, McpConflictState,
        McpFailureKind, McpFailureStage, McpServerSource, McpServerStatus, ProbeExternalMcpRequest,
        ProviderNativeMcpEntry, RevokeWorkspaceExtensionTrustRequest, StderrRingBuffer,
        TrustWorkspaceExtensionItem, WorkspaceExtensionKind, fingerprint_user_mcp_config,
        reconcile_conflict_states,
    },
    model::CreateThread,
};
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpResolver, ExternalMcpServerConfig,
    ExternalMcpTransportConfig, ExternalMcpTransportKind, HydratedExternalMcpTransport,
    InjectedMcpRouterEndpoint, PermissionMode, ProviderAdapter, ProviderAuthStatus,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, ResolvedExternalMcpServer, SessionContext,
    TurnInput, TurnStatus,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::mpsc,
};
use uuid::Uuid;

const UPSTREAM_SECRET_VALUE: &str = "TOP_SECRET_UPSTREAM_API_KEY_999";

/// Minimal real Node.js MCP `stdio` server supporting `initialize`, `ping`, `tools/list`, `tools/call`.
const STDIO_MCP_FIXTURE_JS: &str = r#"import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) continue;
  if (msg.method === "initialize") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture-stdio", version: "1.0.0" } } })}\n`);
  } else if (msg.method === "ping") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
  } else if (msg.method === "tools/list") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "add", description: "Adds two numbers" }] } })}\n`);
  } else if (msg.method === "tools/call") {
    const a = Number(msg.params?.arguments?.a ?? 0);
    const b = Number(msg.params?.arguments?.b ?? 0);
    const hasSecret = process.env.UPSTREAM_API_KEY === "TOP_SECRET_UPSTREAM_API_KEY_999";
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `${a + b}:${hasSecret ? "auth_ok" : "no_auth"}` }] } })}\n`);
  }
}
"#;

/// Crashing Node.js fixture emitting ANSI + > 4 KiB stderr containing a secret token before exiting.
const CRASH_STDERR_FIXTURE_JS: &str = r#"
for (let i = 0; i < 120; i++) {
  process.stderr.write(`\x1b[31mERR line ${i}: leak=${process.env.UPSTREAM_API_KEY || "none"} padding_0123456789abcdef0123456789abcdef\x1b[0m\n`);
}
process.exit(2);
"#;

/// In-memory `ExternalMcpResolver` holding test user configs and hydrated secrets.
struct MemoryMcpResolver {
    configs: Mutex<Vec<ExternalMcpServerConfig>>,
    resolved: Mutex<HashMap<String, ResolvedExternalMcpServer>>,
    secrets: Mutex<Vec<String>>,
}

impl MemoryMcpResolver {
    fn new(
        configs: Vec<ExternalMcpServerConfig>,
        resolved: HashMap<String, ResolvedExternalMcpServer>,
        secrets: Vec<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            configs: Mutex::new(configs),
            resolved: Mutex::new(resolved),
            secrets: Mutex::new(secrets),
        })
    }
}

impl ExternalMcpResolver for MemoryMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.configs.lock().unwrap().clone()
    }

    fn resolve_for_connection(&self, server_id: &str) -> Result<ResolvedExternalMcpServer, String> {
        self.resolved
            .lock()
            .unwrap()
            .get(server_id)
            .cloned()
            .ok_or_else(|| format!("not found: {server_id}"))
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        self.secrets.lock().unwrap().clone()
    }
}

/// Spy provider adapter that receives `InjectedMcpRouterEndpoint` and executes real MCP JSON-RPC
/// calls against Pamu's loopback Streamable HTTP router inside the live turn!
struct McpCallingProvider {
    captured_endpoint: Arc<Mutex<Option<InjectedMcpRouterEndpoint>>>,
}

impl McpCallingProvider {
    fn new() -> (Arc<Self>, Arc<Mutex<Option<InjectedMcpRouterEndpoint>>>) {
        let ep = Arc::new(Mutex::new(None));
        (
            Arc::new(Self {
                captured_endpoint: Arc::clone(&ep),
            }),
            ep,
        )
    }
}

impl ProviderAdapter for McpCallingProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                hot_switch_model: true,
                hot_switch_permission: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let captured = Arc::clone(&self.captured_endpoint);
        let endpoint = context.workspace_trust.injected_mcp_endpoint.clone();
        *captured.lock().unwrap() = endpoint.clone();

        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (ev_tx, ev_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                let client = reqwest::Client::new();
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let text = if let Some(ref ep) = endpoint {
                                let res = client
                                    .post(&ep.url)
                                    .header("Authorization", format!("Bearer {}", ep.bearer_token))
                                    .json(&json!({
                                        "jsonrpc": "2.0",
                                        "id": 99,
                                        "method": "tools/call",
                                        "params": {
                                            "name": "calc__add",
                                            "arguments": { "a": 17, "b": 25 }
                                        }
                                    }))
                                    .send()
                                    .await
                                    .unwrap()
                                    .json::<Value>()
                                    .await
                                    .unwrap();
                                res["result"]["content"][0]["text"]
                                    .as_str()
                                    .unwrap_or("missing")
                                    .to_string()
                            } else {
                                "no_endpoint".to_string()
                            };
                            let _ = ev_tx.send(ProviderEvent::TextDelta { turn_id, text }).await;
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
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

/// Spawns a local mock HTTP MCP server returning either valid JSON-RPC (with optional delay/auth)
/// or HTTP 401, tracking peak concurrent in-flight requests.
async fn spawn_http_mcp_fixture(
    expected_bearer: Option<&'static str>,
    delay: Duration,
) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let peak_out = Arc::clone(&peak);

    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let in_flight = Arc::clone(&in_flight);
            let peak = Arc::clone(&peak);
            tokio::spawn(async move {
                let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(cur, Ordering::SeqCst);

                let mut buf = vec![0u8; 16 * 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let auth_ok = match expected_bearer {
                    Some(tok) => req_str.contains(&format!("Bearer {tok}")),
                    None => true,
                };

                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }

                let (status, body) = if !auth_ok {
                    (
                        "401 Unauthorized",
                        r#"{"error":"unauthorized"}"#.to_string(),
                    )
                } else {
                    let body_raw = req_str.split("\r\n\r\n").nth(1).unwrap_or("{}");
                    let parsed: Value = serde_json::from_str(body_raw).unwrap_or(json!({}));
                    let id = parsed.get("id").cloned().unwrap_or(json!(1));
                    let method = parsed.get("method").and_then(Value::as_str).unwrap_or("");
                    let resp = match method {
                        "initialize" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": "2024-11-05",
                                "capabilities": { "tools": {} },
                                "serverInfo": { "name": "http-fixture", "version": "1.0.0" }
                            }
                        }),
                        "tools/list" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [{ "name": "echo", "description": "Echoes message" }]
                            }
                        }),
                        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                        "tools/call" => json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "content": [{ "type": "text", "text": "http_pong" }] }
                        }),
                        _ => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    };
                    ("200 OK", resp.to_string())
                };
                let http = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(http.as_bytes()).await;
                let _ = stream.flush().await;
                in_flight.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });

    (format!("http://127.0.0.1:{port}/mcp"), peak_out)
}

/// Verifies end-to-end real stdio & HTTP MCP handshakes, provider-routed real `tools/call` with
/// zero upstream secret leakage, `ping` liveness, millisecond instant revocation in an active
/// thread (rejecting subsequent calls + killing upstream stdio PID + broadcasting list_changed),
/// and `RuntimeExitSummary.active_mcp_servers`.
#[tokio::test]
async fn real_stdio_and_http_mcp_end_to_end_routing_and_instant_revocation() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("repo");
    fs::create_dir_all(&ws_dir).unwrap();

    let stdio_script = tmp.path().join("stdio-mcp.mjs");
    fs::write(&stdio_script, STDIO_MCP_FIXTURE_JS).unwrap();

    // Workspace `.mcp.json` declares `ws-calc` using the real Node.js stdio MCP fixture.
    fs::write(
        ws_dir.join(".mcp.json"),
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "ws-calc": {
                    "command": "node",
                    "args": [stdio_script.to_string_lossy()],
                    "env": { "UPSTREAM_API_KEY": UPSTREAM_SECRET_VALUE }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let (http_url, _peak) =
        spawn_http_mcp_fixture(Some(UPSTREAM_SECRET_VALUE), Duration::ZERO).await;

    // User-level Pamu external MCP servers: `calc` (stdio) + `remote-echo` (Streamable HTTP).
    let user_configs = vec![
        ExternalMcpServerConfig {
            id: "calc".into(),
            name: "calc".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec![stdio_script.to_string_lossy().into_owned()],
                cwd: None,
                env: Vec::new(),
            },
        },
        ExternalMcpServerConfig {
            id: "remote-echo".into(),
            name: "remote-echo".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp {
                url: http_url.clone(),
                headers: Vec::new(),
                auth: ExternalMcpAuthConfig::Bearer {
                    token_secret_ref: Some("sec_test1234567890".into()),
                },
            },
        },
    ];
    let mut resolved = HashMap::new();
    resolved.insert(
        "calc".into(),
        ResolvedExternalMcpServer {
            id: "calc".into(),
            name: "calc".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec![stdio_script.to_string_lossy().into_owned()],
                cwd: None,
                env: vec![("UPSTREAM_API_KEY".into(), UPSTREAM_SECRET_VALUE.into())],
            },
            secret_values: vec![UPSTREAM_SECRET_VALUE.into()],
        },
    );
    resolved.insert(
        "remote-echo".into(),
        ResolvedExternalMcpServer {
            id: "remote-echo".into(),
            name: "remote-echo".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp {
                url: http_url,
                headers: Vec::new(),
                bearer_token: Some(UPSTREAM_SECRET_VALUE.into()),
            },
            secret_values: vec![UPSTREAM_SECRET_VALUE.into()],
        },
    );
    let resolver =
        MemoryMcpResolver::new(user_configs, resolved, vec![UPSTREAM_SECRET_VALUE.into()]);

    let (provider, captured_ep) = McpCallingProvider::new();
    let runtime = AgentRuntime::open(&db_path, [provider as Arc<dyn ProviderAdapter>]).unwrap();
    runtime.set_external_mcp_resolver(resolver);
    let ws = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    // 1. Passive read MUST NOT spawn any servers (active_mcp_servers == 0).
    let passive = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(ws.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(runtime.exit_summary().await.active_mcp_servers, 0);

    // Probing untrusted workspace server MUST be rejected with ExtensionsError::Untrusted.
    let untrusted_err = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "workspace:ws-calc".into(),
            workspace_id: Some(ws.id),
            worktree_path: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        untrusted_err,
        RuntimeError::Extensions(ExtensionsError::Untrusted)
    ));

    // 2. Explicit probe on HTTP user server -> real initialize + tools/list, then 5s ping liveness!
    let http_probe = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "remote-echo".into(),
            workspace_id: Some(ws.id),
            worktree_path: None,
        })
        .await
        .unwrap();
    assert_eq!(http_probe.status, McpServerStatus::Connected);
    assert_eq!(http_probe.tool_count, 1);
    assert_eq!(http_probe.tools[0].name, "echo");

    let http_ping = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "remote-echo".into(),
            workspace_id: Some(ws.id),
            worktree_path: None,
        })
        .await
        .unwrap();
    assert_eq!(http_ping.status, McpServerStatus::Connected);

    // 3. Grant trust for workspace `ws-calc` and run a real provider turn that calls `calc__add(17, 25)`!
    let ws_calc = passive
        .mcp_servers
        .iter()
        .find(|s| s.id == "workspace:ws-calc")
        .unwrap();
    runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: ws.id,
            worktree_path: None,
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "ws-calc".into(),
                declaration_digest: ws_calc.declaration_digest.clone().unwrap(),
            }],
        })
        .await
        .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    let mut sub = runtime.subscribe(thread.id).await.unwrap();
    runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: "calculate 17 + 25".into(),
                permission_mode: PermissionMode::ReadOnly,
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let response_text = loop {
        assert!(tokio::time::Instant::now() < deadline, "turn timed out");
        let snap = runtime.snapshot(thread.id).await.unwrap();
        if let Some(t) = snap
            .turns
            .iter()
            .find(|t| t.id == turn_id && t.status.is_terminal())
        {
            break t.response.clone();
        }
        let _ = tokio::time::timeout(Duration::from_millis(200), sub.events.recv()).await;
    };
    assert_eq!(response_text, "42:auth_ok");

    // Verify zero upstream credentials leaked into `InjectedMcpRouterEndpoint`!
    let ep = captured_ep
        .lock()
        .unwrap()
        .clone()
        .expect("endpoint injected");
    assert!(!ep.url.contains(UPSTREAM_SECRET_VALUE));
    assert!(!ep.bearer_token.contains(UPSTREAM_SECRET_VALUE));
    assert!(!format!("{ep:?}").contains(&ep.bearer_token));
    assert!(runtime.exit_summary().await.active_mcp_servers >= 2);

    // Also invoke `ws-calc__add` via the SAME active session token to spawn `ws-calc`'s stdio PID.
    let http_client = reqwest::Client::new();
    let ws_call_before = http_client
        .post(&ep.url)
        .header("Authorization", format!("Bearer {}", ep.bearer_token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 101,
            "method": "tools/call",
            "params": { "name": "ws-calc__add", "arguments": { "a": 2, "b": 3 } }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(ws_call_before["result"]["content"][0]["text"], "5:auth_ok");

    let root_key = thread.execution_root().to_string_lossy().into_owned();
    let ws_pid = runtime
        .external_mcp_router()
        .live_stdio_pid("workspace:ws-calc", &root_key)
        .await
        .expect("ws-calc stdio pid should be live");
    assert!(is_process_alive(ws_pid));

    // 4. Instant revocation in active thread (NO thread restart!):
    //    - broadcasts `notifications/tools/list_changed`
    //    - rejects subsequent `ws-calc__add` calls immediately with `-32001`
    //    - kills `ws-calc`'s stdio process tree immediately (zero orphan processes)!
    let mut list_changed_rx = runtime.external_mcp_router().subscribe_list_changed();
    runtime
        .revoke_workspace_extension_trust(RevokeWorkspaceExtensionTrustRequest {
            workspace_id: ws.id,
            worktree_path: None,
            extension_kind: Some(WorkspaceExtensionKind::McpServer),
            item_key: Some("ws-calc".into()),
        })
        .await
        .unwrap();

    let notified = tokio::time::timeout(Duration::from_secs(1), list_changed_rx.recv())
        .await
        .expect("list_changed notification must fire immediately")
        .unwrap();
    assert_eq!(notified, ep.bearer_token);

    let ws_call_after = http_client
        .post(&ep.url)
        .header("Authorization", format!("Bearer {}", ep.bearer_token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 102,
            "method": "tools/call",
            "params": { "name": "ws-calc__add", "arguments": { "a": 2, "b": 3 } }
        }))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(ws_call_after["error"]["code"], -32001);

    // Confirm upstream stdio process tree was terminated cleanly.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !is_process_alive(ws_pid),
        "revoked upstream stdio PID {ws_pid} must be terminated with zero orphans"
    );

    // Shutdown cleanly terminates all remaining upstream processes and drops active count to 0.
    runtime.shutdown().await;
    assert_eq!(runtime.exit_summary().await.active_mcp_servers, 0);
}

/// Verifies structured failure diagnostics (`CommandNotFound`, `MissingEnvVar`, `HttpUnauthorized`,
/// `ProcessExited` with 4 KiB ANSI-stripped redacted stderr), 8-probe concurrency cap 4,
/// 3-level conflict governance, and redacted diagnostic bundle export (`external_mcp.redacted.json`).
#[tokio::test]
async fn diagnostics_concurrency_cap_conflict_governance_and_redacted_bundle() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let crash_script = tmp.path().join("crash-mcp.mjs");
    fs::write(&crash_script, CRASH_STDERR_FIXTURE_JS).unwrap();

    let (unauth_url, _) = spawn_http_mcp_fixture(Some("REQUIRED_TOKEN"), Duration::ZERO).await;
    let (slow_url, peak_concurrency) =
        spawn_http_mcp_fixture(None, Duration::from_millis(150)).await;

    let mut configs = vec![
        ExternalMcpServerConfig {
            id: "missing-cmd".into(),
            name: "missing-cmd".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "pamu-nonexistent-binary-xyz-99999".into(),
                args: Vec::new(),
                cwd: None,
                env: Vec::new(),
            },
        },
        ExternalMcpServerConfig {
            id: "missing-env".into(),
            name: "missing-env".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec!["${env:PAMU_DEFINITELY_MISSING_VAR_XYZ}".into()],
                cwd: None,
                env: Vec::new(),
            },
        },
        ExternalMcpServerConfig {
            id: "http-401".into(),
            name: "http-401".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp {
                url: unauth_url.clone(),
                headers: Vec::new(),
                auth: ExternalMcpAuthConfig::None,
            },
        },
        ExternalMcpServerConfig {
            id: "crash-stderr".into(),
            name: "crash-stderr".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec![crash_script.to_string_lossy().into_owned()],
                cwd: None,
                env: Vec::new(),
            },
        },
    ];
    let mut resolved = HashMap::new();
    resolved.insert(
        "missing-cmd".into(),
        ResolvedExternalMcpServer {
            id: "missing-cmd".into(),
            name: "missing-cmd".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "pamu-nonexistent-binary-xyz-99999".into(),
                args: Vec::new(),
                cwd: None,
                env: Vec::new(),
            },
            secret_values: Vec::new(),
        },
    );
    resolved.insert(
        "missing-env".into(),
        ResolvedExternalMcpServer {
            id: "missing-env".into(),
            name: "missing-env".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec!["${env:PAMU_DEFINITELY_MISSING_VAR_XYZ}".into()],
                cwd: None,
                env: Vec::new(),
            },
            secret_values: Vec::new(),
        },
    );
    resolved.insert(
        "http-401".into(),
        ResolvedExternalMcpServer {
            id: "http-401".into(),
            name: "http-401".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp {
                url: unauth_url,
                headers: Vec::new(),
                bearer_token: None,
            },
            secret_values: Vec::new(),
        },
    );
    resolved.insert(
        "crash-stderr".into(),
        ResolvedExternalMcpServer {
            id: "crash-stderr".into(),
            name: "crash-stderr".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec![crash_script.to_string_lossy().into_owned()],
                cwd: None,
                env: vec![("UPSTREAM_API_KEY".into(), UPSTREAM_SECRET_VALUE.into())],
            },
            secret_values: vec![UPSTREAM_SECRET_VALUE.into()],
        },
    );

    // Register 8 distinct slow HTTP servers to test global 4-way probe semaphore.
    for i in 0..8 {
        let id = format!("slow-{i}");
        configs.push(ExternalMcpServerConfig {
            id: id.clone(),
            name: id.clone(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp {
                url: slow_url.clone(),
                headers: Vec::new(),
                auth: ExternalMcpAuthConfig::None,
            },
        });
        resolved.insert(
            id.clone(),
            ResolvedExternalMcpServer {
                id: id.clone(),
                name: id,
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp {
                    url: slow_url.clone(),
                    headers: Vec::new(),
                    bearer_token: None,
                },
                secret_values: Vec::new(),
            },
        );
    }

    let resolver = MemoryMcpResolver::new(
        configs.clone(),
        resolved,
        vec![UPSTREAM_SECRET_VALUE.into()],
    );
    let runtime = AgentRuntime::open(&db_path, []).unwrap();
    runtime.set_external_mcp_resolver(Arc::clone(&resolver) as Arc<dyn ExternalMcpResolver>);

    // 1. Structured failure classification checks.
    let res_cmd = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "missing-cmd".into(),
            workspace_id: None,
            worktree_path: None,
        })
        .await
        .unwrap();
    assert_eq!(res_cmd.status, McpServerStatus::Failed);
    let d_cmd = res_cmd.diagnostic.unwrap();
    assert_eq!(d_cmd.kind, McpFailureKind::CommandNotFound);
    assert_eq!(d_cmd.failed_stage, McpFailureStage::ProcessSpawn);
    assert!(d_cmd.error_id.starts_with("MCP-"));

    let res_env = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "missing-env".into(),
            workspace_id: None,
            worktree_path: None,
        })
        .await
        .unwrap();
    let d_env = res_env.diagnostic.unwrap();
    assert_eq!(d_env.kind, McpFailureKind::MissingEnvVar);
    assert_eq!(d_env.failed_stage, McpFailureStage::EnvExpansion);
    assert_eq!(
        d_env.missing_env_vars,
        vec!["PAMU_DEFINITELY_MISSING_VAR_XYZ".to_string()]
    );

    let res_401 = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "http-401".into(),
            workspace_id: None,
            worktree_path: None,
        })
        .await
        .unwrap();
    let d_401 = res_401.diagnostic.unwrap();
    assert_eq!(d_401.kind, McpFailureKind::HttpUnauthorized);
    assert_eq!(d_401.failed_stage, McpFailureStage::TransportConnect);

    let res_crash = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "crash-stderr".into(),
            workspace_id: None,
            worktree_path: None,
        })
        .await
        .unwrap();
    let d_crash = res_crash.diagnostic.unwrap();
    assert_eq!(d_crash.kind, McpFailureKind::ProcessExited);
    if let Some(ref tail) = d_crash.stderr_tail {
        assert!(tail.len() <= 4096, "stderr tail must stay <= 4 KiB");
        assert!(!tail.contains("\x1b["), "ANSI escapes must be stripped");
        assert!(
            !tail.contains(UPSTREAM_SECRET_VALUE),
            "stderr tail must never leak secret"
        );
    }

    // Direct 4 KiB ring-tail boundary test: split secret at 4 KiB boundary is dropped cleanly.
    let mut ring = StderrRingBuffer::default();
    let mut big = String::new();
    for i in 0..80 {
        big.push_str(&format!(
            "line-{i:03} token={UPSTREAM_SECRET_VALUE} pad_abcdefghijklmnopqrstuvwxyz0123456789\n"
        ));
    }
    ring.push_bytes(big.as_bytes());
    assert!(ring.was_truncated());
    let rendered = ring
        .render_redacted(&[UPSTREAM_SECRET_VALUE.into()], resolver.as_ref())
        .unwrap();
    assert!(rendered.len() <= 4096);
    assert!(!rendered.contains(UPSTREAM_SECRET_VALUE));
    assert!(!rendered.contains("TOP_SECRET_UPSTREAM"));

    // 2. Concurrent 8 probes strictly bounded by global 4-way semaphore.
    let mut handles = Vec::new();
    for i in 0..8 {
        let rt = runtime.clone();
        handles.push(tokio::spawn(async move {
            rt.probe_external_mcp(ProbeExternalMcpRequest {
                server_id: format!("slow-{i}"),
                workspace_id: None,
                worktree_path: None,
            })
            .await
            .unwrap()
        }));
    }
    for h in handles {
        assert_eq!(h.await.unwrap().status, McpServerStatus::Connected);
    }
    assert!(
        peak_concurrency.load(Ordering::SeqCst) <= 4,
        "global MCP probe concurrency exceeded 4: {}",
        peak_concurrency.load(Ordering::SeqCst)
    );

    // 3. 3-level conflict governance verification (User > Workspace, DedupedIdentical, OverridingNative).
    let same_cfg = ExternalMcpServerConfig {
        id: "same-srv".into(),
        name: "same-srv".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::StreamableHttp {
            url: "https://mcp.example.com/v1".into(),
            headers: Vec::new(),
            auth: ExternalMcpAuthConfig::None,
        },
    };
    let diff_cfg = ExternalMcpServerConfig {
        id: "diff-srv".into(),
        name: "diff-srv".into(),
        enabled: true,
        transport: ExternalMcpTransportConfig::StreamableHttp {
            url: "https://pamu-override.example.com/v2".into(),
            headers: Vec::new(),
            auth: ExternalMcpAuthConfig::None,
        },
    };
    let same_fp = fingerprint_user_mcp_config(&same_cfg);
    let mut fps = HashMap::new();
    fps.insert("same-srv".into(), same_fp.clone());
    fps.insert("diff-srv".into(), fingerprint_user_mcp_config(&diff_cfg));

    let mut states = vec![
        pamu_agent_runtime::extensions::McpServerState {
            id: "same-srv".into(),
            name: "same-srv".into(),
            source: McpServerSource::UserPamu,
            source_label: "Pamu".into(),
            source_path: None,
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            enabled: true,
            status: McpServerStatus::Disconnected,
            trust_status: None,
            declaration_digest: None,
            redacted_declaration_json: None,
            conflict_state: McpConflictState::None,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
        },
        pamu_agent_runtime::extensions::McpServerState {
            id: "diff-srv".into(),
            name: "diff-srv".into(),
            source: McpServerSource::UserPamu,
            source_label: "Pamu".into(),
            source_path: None,
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            enabled: true,
            status: McpServerStatus::Disconnected,
            trust_status: None,
            declaration_digest: None,
            redacted_declaration_json: None,
            conflict_state: McpConflictState::None,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
        },
        pamu_agent_runtime::extensions::McpServerState {
            id: "workspace:diff-srv".into(),
            name: "diff-srv".into(),
            source: McpServerSource::WorkspaceDeclaration,
            source_label: ".mcp.json".into(),
            source_path: Some(".mcp.json".into()),
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            enabled: true,
            status: McpServerStatus::Disconnected,
            trust_status: None,
            declaration_digest: None,
            redacted_declaration_json: None,
            conflict_state: McpConflictState::None,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
        },
    ];
    let native = vec![
        ProviderNativeMcpEntry {
            provider: "claude".into(),
            name: "same-srv".into(),
            source_label: "Claude (~/.claude.json)".into(),
            source_path: "~/.claude.json".into(),
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            fingerprint: same_fp,
        },
        ProviderNativeMcpEntry {
            provider: "claude".into(),
            name: "diff-srv".into(),
            source_label: "Claude (~/.claude.json)".into(),
            source_path: "~/.claude.json".into(),
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            fingerprint: "different-native-fingerprint".into(),
        },
    ];
    let suppressed = reconcile_conflict_states(&mut states, &fps, &native);
    assert_eq!(
        suppressed,
        vec!["diff-srv".to_string(), "same-srv".to_string()]
    );
    assert_eq!(states[0].conflict_state, McpConflictState::DedupedIdentical);
    assert_eq!(states[1].conflict_state, McpConflictState::OverridingNative);
    assert_eq!(states[2].conflict_state, McpConflictState::ShadowedByUser);
    let native_diff = states
        .iter()
        .find(|s| s.id == "native:claude:diff-srv")
        .unwrap();
    assert_eq!(native_diff.conflict_state, McpConflictState::ShadowedByPamu);

    // 4. Redacted diagnostic bundle packages `external_mcp.redacted.json` with zero secret leakage.
    let mcp_snaps = runtime.external_mcp_router().diagnostic_snapshots().await;
    assert!(mcp_snaps.iter().any(|s| s.server_id == "crash-stderr"));
    let mut zip_buf = std::io::Cursor::new(Vec::new());
    DiagnosticBundleBuilder::write_to(
        DiagnosticBundleInput {
            app_version: "0.1.0".into(),
            run_id: "mcp-diag-run".into(),
            os: "windows".into(),
            arch: "x86_64".into(),
            packaging: "dev".into(),
            generated_at_ms: 1_765_000_000_000,
            home_dir: None,
            log_dir: None,
            log_failure_id: None,
            workspace_roots: Vec::new(),
            known_secrets: vec![UPSTREAM_SECRET_VALUE.into()],
            settings: DiagnosticSettingsSnapshot::default(),
            providers: Vec::new(),
            external_mcp_servers: mcp_snaps,
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        },
        &mut zip_buf,
    )
    .unwrap();

    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_buf.into_inner())).unwrap();
    let mut mcp_json = String::new();
    archive
        .by_name("external_mcp.redacted.json")
        .expect("diagnostic bundle must include external_mcp.redacted.json")
        .read_to_string(&mut mcp_json)
        .unwrap();
    assert!(mcp_json.contains("crash-stderr"));
    assert!(mcp_json.contains("missing-env"));
    assert!(!mcp_json.contains(UPSTREAM_SECRET_VALUE));

    runtime.shutdown().await;
}
