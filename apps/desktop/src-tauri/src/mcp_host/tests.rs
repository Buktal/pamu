//! End-to-end black-box tests for Pamu's local MCP host transports:
//! - Windowless NDJSON line-aware reconnect bridge (`pamu mcp`) over real `LocalIpcListener`
//! - Auto-launch `--background` backoff, in-flight `-32000` disconnect error & handshake replay
//! - Degraded headless startup error responder over local IPC
//! - External optional HTTP Listener B default-off, LAN fail-closed high-entropy auth, port conflicts
//! - `SessionAuthGuard`: cross-token `Mcp-Session-Id` (`403`), `MAX_LOCAL_MCP_HTTP_SESSIONS = 64`
//!   oldest-idle eviction & all-active `503`, 30 min idle eviction, immediate SSE + stateless
//!   `2026-07-28` cancellation on token rotation & `reset_credentials_vault_with_hook`, `Origin`
//!   and `Host` validation, `4 MiB` body cap (Content-Length + chunked), loopback `NO_PROXY`,
//!   and `ExitCoordinator` graceful drain.

use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use pamu_agent_runtime::{
    CommandFailureCode, RuntimeBuilder,
    host_contracts::{LocalMcpHttpBindMode, LocalMcpSettings, MAX_LOCAL_MCP_HTTP_SESSIONS},
    mcp::{McpCore, StaticLocalMcpPolicyProvider},
};
use pamu_platform::local_ipc::{
    LocalIpcEndpoint, LocalIpcListener, LocalIpcStream, derive_local_ipc_endpoint,
};
use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderSession,
    ProviderStatus, SessionContext, TurnStatus,
};
use rmcp::model::{ClientCapabilities, Implementation, ProtocolVersion, RequestMetaObject};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    host_store::{
        data_reset::reset_credentials_vault_with_hook,
        secrets::{InstanceSecretStore, MasterKeyProvider, SecretBatchPatch, SecretStoreError},
        settings::{PendingSettings, SettingsStore},
    },
    lifecycle::{
        exit::ExitCoordinator,
        startup::{HostStartupError, Startup},
    },
    mcp_host::{
        BridgeConnectConfig, DegradedLocalPipeServer, ExternalHttpError, ExternalHttpServer,
        HostAllowlistPolicy, JSONRPC_DISCONNECTED_CODE, LOCAL_MCP_SESSION_IDLE_TIMEOUT,
        LocalMcpHost, LocalPipeServer, MAX_EXTERNAL_HTTP_BODY_BYTES, SessionAuthGuardConfig,
        auth_policy::{
            CredentialVerifier, constant_time_digest_eq, credential_id_for_token, hash_token,
        },
        format_external_mcp_url, generate_high_entropy_token, is_high_entropy_token,
        run_ndjson_bridge,
    },
};

/// Test-only multi-credential verifier supporting concurrent distinct Bearer tokens.
#[derive(Default)]
struct MultiCredentialVerifier {
    entries: std::sync::RwLock<Vec<(String, [u8; 32])>>,
}

impl MultiCredentialVerifier {
    /// Registers a valid token and returns its derived opaque `credential_id`.
    fn insert_token(&self, token: &str) -> String {
        let cred_id = credential_id_for_token(token);
        let digest = hash_token(token);
        let mut guard = self.entries.write().expect("lock poisoned");
        guard.retain(|(existing_id, _)| existing_id != &cred_id);
        guard.push((cred_id.clone(), digest));
        cred_id
    }
}

impl CredentialVerifier for MultiCredentialVerifier {
    /// Matches `bearer_token` across registered digests in constant time per entry.
    fn verify(&self, bearer_token: Option<&str>) -> Option<String> {
        let presented = bearer_token?;
        let presented_hash = hash_token(presented);
        let guard = self.entries.read().expect("lock poisoned");
        let mut matched = None;
        for (cred_id, expected_hash) in guard.iter() {
            if constant_time_digest_eq(&presented_hash, expected_hash) {
                matched = Some(cred_id.clone());
            }
        }
        matched
    }
}

/// In-memory `MasterKeyProvider` test seam avoiding host OS keyring mutation.
#[derive(Default)]
struct MemoryMasterKeyProvider {
    key: Mutex<Option<[u8; 32]>>,
}

impl MasterKeyProvider for MemoryMasterKeyProvider {
    fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
        Ok(*self.key.lock().expect("lock poisoned"))
    }

    fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
        *self.key.lock().expect("lock poisoned") = Some(*key);
        Ok(())
    }

    fn delete_key(&self) -> Result<(), SecretStoreError> {
        *self.key.lock().expect("lock poisoned") = None;
        Ok(())
    }
}

/// Minimal in-memory `ProviderAdapter` holding turns until released or cancelled for wait tests.
struct HoldTurnAdapter {
    id: &'static str,
    started_tx: Mutex<Option<oneshot::Sender<Uuid>>>,
}

impl HoldTurnAdapter {
    fn new(id: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id,
            started_tx: Mutex::new(None),
        })
    }
}

impl ProviderAdapter for HoldTurnAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: "Fixture Agent",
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
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let started_tx = self.started_tx.lock().expect("lock poisoned").take();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(32);
            tokio::spawn(async move {
                let mut started_tx = started_tx;
                let mut active_turn: Option<Uuid> = None;
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, .. } => {
                            active_turn = Some(turn_id);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if let Some(tx) = started_tx.take() {
                                let _ = tx.send(turn_id);
                            }
                        }
                        ProviderCommand::Interrupt { .. } => {
                            if let Some(turn_id) = active_turn.take() {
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

/// Builds an isolated temp `SettingsStore`, `InstanceSecretStore`, `McpCore`, and `LocalMcpHost`.
struct TestMcpFixture {
    _dir: tempfile::TempDir,
    data_dir: std::path::PathBuf,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    startup: Startup,
    exit: ExitCoordinator,
    host: Arc<LocalMcpHost>,
}

impl TestMcpFixture {
    fn new(enabled: bool) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().to_path_buf();
        let pending = PendingSettings::inspect(&data_dir).expect("inspect settings");
        let (settings, commit) = pending.into_uncommitted_store();
        commit.commit().expect("commit settings");
        let settings = Arc::new(settings);
        settings
            .update(|cfg| {
                cfg.local_mcp.enabled = enabled;
                cfg.local_mcp.max_permission_mode = PermissionMode::AutoEdit;
            })
            .expect("update initial settings");

        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            &data_dir,
            Arc::new(MemoryMasterKeyProvider::default()),
        ));

        let adapters: Vec<Arc<dyn ProviderAdapter>> = vec![HoldTurnAdapter::new("claude")];
        let services = RuntimeBuilder::new(data_dir.join("agent.sqlite3"), adapters)
            .build_services()
            .expect("build runtime services");

        let startup = Startup::default();
        let exit = ExitCoordinator::default();
        let host = LocalMcpHost::new(
            services,
            data_dir.clone(),
            Arc::clone(&settings),
            Arc::clone(&secrets),
            Some(startup.local_ipc_tracker()),
            exit.shutdown_token(),
        );
        Self {
            _dir: dir,
            data_dir,
            settings,
            secrets,
            startup,
            exit,
            host,
        }
    }

    fn endpoint(&self, label: &str) -> LocalIpcEndpoint {
        derive_local_ipc_endpoint(&format!("win.buktal.pamu.test.{label}"), &self.data_dir)
            .expect("derive local IPC endpoint")
    }

    fn store_secret_token(&self, token: &str) -> String {
        let mut batch = SecretBatchPatch::default();
        let secret_ref = batch.stage_put(token).expect("stage token");
        self.secrets.apply_batch(batch).expect("apply secret batch");
        secret_ref
    }
}

/// Builds a fresh isolated `McpCore` backed by static enabled policy for standalone guard tests.
fn standalone_mcp_core(dir: &Path) -> Arc<McpCore> {
    let adapters: Vec<Arc<dyn ProviderAdapter>> = vec![HoldTurnAdapter::new("claude")];
    let services = RuntimeBuilder::new(dir.join("agent.sqlite3"), adapters)
        .build_services()
        .expect("build runtime services");
    let policy = Arc::new(StaticLocalMcpPolicyProvider::new(LocalMcpSettings {
        enabled: true,
        ..LocalMcpSettings::default()
    }));
    McpCore::new(services, dir.to_path_buf(), policy)
}

/// Builds a standard MCP `initialize` JSON-RPC request value.
fn initialize_json(id: u64) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "1.0.0" }
        }
    })
}

/// Builds a standard MCP `notifications/initialized` JSON-RPC notification value.
fn initialized_json() -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    })
}

/// Builds a `2026-07-28` stateless `tools/call` for `pamu_ask` blocking on `HoldTurnAdapter`.
fn stateless_2026_blocking_ask_json(id: u64, wait_ms: u64) -> Value {
    let meta = RequestMetaObject::with_client_context(
        ProtocolVersion::V_2026_07_28,
        Implementation::new("stateless-client", "1.0.0"),
        ClientCapabilities::default(),
    );
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "_meta": meta,
            "name": "pamu_ask",
            "arguments": {
                "prompt": "hold turn until cancelled",
                "agent": "claude",
                "wait_ms": wait_ms
            }
        }
    })
}

/// Sends a legacy HTTP MCP `initialize` POST and returns `(status, Option<session_id>, body)`.
async fn http_initialize_session(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> (reqwest::StatusCode, Option<String>, String) {
    let mut req = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .json(&initialize_json(1));
    if let Some(bearer) = token {
        req = req.bearer_auth(bearer);
    }
    let resp = req.send().await.expect("send initialize");
    let status = resp.status();
    let session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp.text().await.expect("read initialize SSE body");
    (status, session_id, body)
}

/// Sends `notifications/initialized` on an existing stateful HTTP MCP session.
async fn http_send_initialized(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    session_id: &str,
) -> reqwest::StatusCode {
    let mut req = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", session_id)
        .json(&initialized_json());
    if let Some(bearer) = token {
        req = req.bearer_auth(bearer);
    }
    req.send().await.expect("send initialized").status()
}

/// Reads one NDJSON JSON object line from `reader` within a bounded timeout.
async fn read_json_line<R: AsyncBufReadExt + Unpin>(reader: &mut R) -> Value {
    let mut line = String::new();
    let read = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
        .await
        .expect("timed out reading NDJSON line")
        .expect("read NDJSON line");
    assert!(read > 0, "unexpected EOF while reading NDJSON line");
    serde_json::from_str(line.trim()).expect("valid JSON-RPC NDJSON line")
}

/// Writes one JSON-RPC NDJSON line to `writer` and flushes immediately.
async fn write_json_line<W: AsyncWriteExt + Unpin>(writer: &mut W, value: &Value) {
    let encoded = serde_json::to_string(value).expect("serialize JSON-RPC");
    writer
        .write_all(encoded.as_bytes())
        .await
        .expect("write line");
    writer.write_all(b"\n").await.expect("write newline");
    writer.flush().await.expect("flush line");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_ipc_bridge_completes_handshake_and_tool_call() {
    let fixture = TestMcpFixture::new(true);
    let endpoint = fixture.endpoint("bridge-ok");
    fixture
        .host
        .start_local_pipe(endpoint.clone())
        .expect("start local pipe");

    let (mut client_write, bridge_read) = tokio::io::duplex(64 * 1024);
    let (bridge_write, client_read) = tokio::io::duplex(64 * 1024);
    let mut client_reader = BufReader::new(client_read);

    let bridge_endpoint = endpoint.clone();
    let bridge_task = tokio::spawn(async move {
        run_ndjson_bridge(
            bridge_read,
            bridge_write,
            bridge_endpoint,
            BridgeConnectConfig::default(),
            || Ok(()),
        )
        .await
    });

    write_json_line(&mut client_write, &initialize_json(1)).await;
    let init_resp = read_json_line(&mut client_reader).await;
    assert_eq!(init_resp["id"], json!(1));
    assert_eq!(init_resp["result"]["serverInfo"]["name"], json!("pamu"));
    assert_eq!(fixture.startup.local_ipc_connection_count(), 1);

    write_json_line(&mut client_write, &initialized_json()).await;
    write_json_line(
        &mut client_write,
        &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    )
    .await;
    let list_resp = read_json_line(&mut client_reader).await;
    assert_eq!(list_resp["id"], json!(2));
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    assert!(tools.iter().any(|t| t["name"] == "pamu_list_agents"));

    write_json_line(
        &mut client_write,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "pamu_list_agents", "arguments": {} }
        }),
    )
    .await;
    let call_resp = read_json_line(&mut client_reader).await;
    assert_eq!(call_resp["id"], json!(3));
    assert!(call_resp.get("result").is_some());

    drop(client_write);
    bridge_task
        .await
        .expect("bridge task join")
        .expect("bridge clean EOF");

    let deadline = Instant::now() + Duration::from_secs(3);
    while fixture.startup.local_ipc_connection_count() != 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fixture.startup.local_ipc_connection_count(), 0);
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bridge_autostarts_background_host_with_backoff_within_15s() {
    let fixture = TestMcpFixture::new(true);
    let endpoint = fixture.endpoint("bridge-autostart");
    let launch_count = Arc::new(AtomicUsize::new(0));
    let launch_count_clone = Arc::clone(&launch_count);
    let delayed_host = Arc::clone(&fixture.host);
    let delayed_endpoint = endpoint.clone();

    let (mut client_write, bridge_read) = tokio::io::duplex(64 * 1024);
    let (bridge_write, client_read) = tokio::io::duplex(64 * 1024);
    let mut client_reader = BufReader::new(client_read);

    let rt_handle = tokio::runtime::Handle::current();
    let bridge_endpoint = endpoint.clone();
    let bridge_task = tokio::spawn(async move {
        run_ndjson_bridge(
            bridge_read,
            bridge_write,
            bridge_endpoint,
            BridgeConnectConfig::default(),
            move || {
                launch_count_clone.fetch_add(1, Ordering::AcqRel);
                let host = Arc::clone(&delayed_host);
                let ep = delayed_endpoint.clone();
                rt_handle.spawn(async move {
                    tokio::time::sleep(Duration::from_millis(160)).await;
                    host.start_local_pipe(ep).expect("delayed local pipe start");
                });
                Ok(())
            },
        )
        .await
    });

    write_json_line(&mut client_write, &initialize_json(10)).await;
    let init_resp = read_json_line(&mut client_reader).await;
    assert_eq!(init_resp["id"], json!(10));
    assert_eq!(launch_count.load(Ordering::Acquire), 1);

    drop(client_write);
    bridge_task
        .await
        .expect("bridge join")
        .expect("bridge clean exit");
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

/// Spawns a mock local IPC server that completes one MCP handshake, receives request `42`,
/// and immediately drops the stream and listener to simulate a desktop host restart.
fn spawn_disconnecting_mock_server(
    mut mock_listener: LocalIpcListener,
) -> (
    oneshot::Receiver<()>,
    oneshot::Receiver<()>,
    tokio::task::JoinHandle<()>,
) {
    let (inflight_tx, inflight_rx) = oneshot::channel::<()>();
    let (dropped_tx, dropped_rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let stream = mock_listener.accept().await.expect("accept server 1");
        let (r, mut w) = tokio::io::split(stream);
        let mut reader = BufReader::new(r);

        let init_req = read_json_line(&mut reader).await;
        assert_eq!(init_req["method"], json!("initialize"));
        write_json_line(
            &mut w,
            &json!({
                "jsonrpc": "2.0",
                "id": init_req["id"],
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "pamu", "version": "0.6.0" }
                }
            }),
        )
        .await;
        let initialized_note = read_json_line(&mut reader).await;
        assert_eq!(
            initialized_note["method"],
            json!("notifications/initialized")
        );

        let inflight_req = read_json_line(&mut reader).await;
        assert_eq!(inflight_req["id"], json!(42));
        let _ = inflight_tx.send(());
        drop(reader);
        drop(w);
        drop(mock_listener);
        let _ = dropped_tx.send(());
    });
    (inflight_rx, dropped_rx, task)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bridge_fails_inflight_with_minus_32000_on_disconnect_and_replays_handshake() {
    let dir = tempfile::tempdir().expect("tempdir");
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.test.reconnect", dir.path())
        .expect("derive endpoint");
    let mock_listener = LocalIpcListener::bind(&endpoint).expect("bind server 1");
    let (inflight_received_rx, server1_dropped_rx, server1_task) =
        spawn_disconnecting_mock_server(mock_listener);

    let (mut client_write, bridge_read) = tokio::io::duplex(64 * 1024);
    let (bridge_write, client_read) = tokio::io::duplex(64 * 1024);
    let mut client_reader = BufReader::new(client_read);

    let bridge_endpoint = endpoint.clone();
    let bridge_task = tokio::spawn(async move {
        run_ndjson_bridge(
            bridge_read,
            bridge_write,
            bridge_endpoint,
            BridgeConnectConfig {
                connect_timeout: Duration::from_secs(5),
                backoff_initial: Duration::from_millis(30),
                backoff_max: Duration::from_millis(100),
            },
            || Ok(()),
        )
        .await
    });

    // Complete initial handshake via bridge.
    write_json_line(&mut client_write, &initialize_json(1)).await;
    let init_resp = read_json_line(&mut client_reader).await;
    assert_eq!(init_resp["id"], json!(1));
    write_json_line(&mut client_write, &initialized_json()).await;

    // Send side-effecting request id=42 that will be in-flight when server 1 crashes.
    write_json_line(
        &mut client_write,
        &json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": { "name": "pamu_delegate", "arguments": {} }
        }),
    )
    .await;

    inflight_received_rx.await.expect("server 1 got id=42");
    server1_dropped_rx.await.expect("server 1 dropped");
    server1_task.await.expect("server 1 join");

    // Client must immediately receive JSON-RPC -32000 for id=42 (never silently replayed).
    let disconnect_err = read_json_line(&mut client_reader).await;
    assert_eq!(disconnect_err["id"], json!(42));
    assert_eq!(
        disconnect_err["error"]["code"],
        json!(JSONRPC_DISCONNECTED_CODE)
    );

    // Bring up real Server #2 (backed by real McpCore) on the same LocalIpc endpoint.
    let core2 = standalone_mcp_core(dir.path());
    let server2_ct = CancellationToken::new();
    let server2 = LocalPipeServer::start(endpoint.clone(), core2, None, server2_ct.clone())
        .expect("start server 2");

    // Without re-initializing, send a brand-new tools/list id=43; replayed handshake must work
    // and no duplicate initialize response (id=1) may leak to client stdout.
    write_json_line(
        &mut client_write,
        &json!({"jsonrpc": "2.0", "id": 43, "method": "tools/list"}),
    )
    .await;
    let after_reconnect = read_json_line(&mut client_reader).await;
    assert_eq!(
        after_reconnect["id"],
        json!(43),
        "duplicate initialize response must be swallowed; got {after_reconnect}"
    );
    assert!(after_reconnect["result"]["tools"].is_array());

    drop(client_write);
    bridge_task
        .await
        .expect("bridge join")
        .expect("bridge clean exit");
    server2.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn degraded_local_ipc_surfaces_controlled_startup_error() {
    let dir = tempfile::tempdir().expect("tempdir");
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.test.degraded", dir.path())
        .expect("derive endpoint");
    let err_id = Uuid::new_v4();
    let startup_err =
        HostStartupError::from_secret_store_error(&SecretStoreError::KeyringUnavailable, err_id);
    let ct = CancellationToken::new();
    let server = DegradedLocalPipeServer::start(endpoint.clone(), startup_err, ct.clone())
        .expect("start degraded server");

    let stream = LocalIpcStream::connect(&endpoint)
        .await
        .expect("connect degraded");
    let (r, mut w) = tokio::io::split(stream);
    let mut reader = BufReader::new(r);
    write_json_line(&mut w, &initialize_json(7)).await;
    let resp = read_json_line(&mut reader).await;
    assert_eq!(resp["id"], json!(7));
    assert_eq!(resp["error"]["code"], json!(JSONRPC_DISCONNECTED_CODE));
    assert_eq!(resp["error"]["data"]["errorId"], json!(err_id.to_string()));
    assert_eq!(
        resp["error"]["data"]["code"],
        json!(CommandFailureCode::KeyringUnavailable.as_str())
    );

    server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_http_default_off_binds_no_port_and_emits_explicit_127_0_0_1_url() {
    let fixture = TestMcpFixture::new(false);
    let initial = fixture
        .host
        .sync_external_http()
        .await
        .expect("sync default off");
    assert!(initial.is_none());
    assert!(!fixture.startup.is_external_http_active());

    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.enabled = true;
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_port = None;
        })
        .expect("enable loopback http");

    let status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start loopback http")
        .expect("running status");
    assert!(status.port >= 1024);
    assert_eq!(status.url, format_external_mcp_url(status.port));
    assert!(status.url.starts_with("http://127.0.0.1:"));
    assert!(status.url.ends_with("/mcp"));
    assert_eq!(
        fixture.settings.current().local_mcp.http_port,
        Some(status.port)
    );
    assert!(fixture.startup.is_external_http_active());

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    // Listener B mounts ONLY `/mcp` and never exposes internal `/mcp/up/<id>`.
    let up_status = client
        .get(format!(
            "http://127.0.0.1:{}/mcp/up/test-server",
            status.port
        ))
        .send()
        .await
        .expect("probe /mcp/up")
        .status();
    assert_eq!(up_status, reqwest::StatusCode::NOT_FOUND);
    let root_status = client
        .get(format!("http://127.0.0.1:{}/", status.port))
        .send()
        .await
        .expect("probe /")
        .status();
    assert_eq!(root_status, reqwest::StatusCode::NOT_FOUND);

    let (init_status, session_id, _) = http_initialize_session(&client, &status.url, None).await;
    assert_eq!(init_status, reqwest::StatusCode::OK);
    assert!(session_id.is_some());

    fixture.host.shutdown(Duration::from_secs(2)).await;
    assert!(!fixture.startup.is_external_http_active());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_http_lan_refuses_without_high_entropy_token_and_enforces_bearer() {
    let fixture = TestMcpFixture::new(true);

    // 1) LAN without any token in secrets.enc must refuse to start.
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Lan;
            cfg.local_mcp.http_enabled = false;
            cfg.local_mcp.http_auth_token_secret_ref = None;
        })
        .expect("configure lan without token");
    // Bypass settings validation via direct low-entropy secret ref check first:
    assert!(!is_high_entropy_token("short"));
    assert!(!is_high_entropy_token(&"a".repeat(64)));

    // Store a low-entropy token in secrets.enc and point settings at it.
    let weak_ref = fixture.store_secret_token(&"a".repeat(48));
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Lan;
            cfg.local_mcp.http_auth_token_secret_ref = Some(weak_ref);
        })
        .expect("persist lan weak ref");
    let weak_err = fixture
        .host
        .sync_external_http()
        .await
        .expect_err("LAN must reject low-entropy token");
    assert_eq!(weak_err, ExternalHttpError::AuthTokenLowEntropy);

    // Missing secret entry for configured sec_* ref must also fail closed.
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_auth_token_secret_ref =
                Some("sec_00000000000000000000000000000001".to_string());
        })
        .expect("persist dangling ref");
    let missing_err = fixture
        .host
        .sync_external_http()
        .await
        .expect_err("LAN must fail closed when secret ref missing");
    assert_eq!(missing_err, ExternalHttpError::AuthTokenUnavailable);

    // Direct LAN config without token ref fails settings validation AND host guard.
    let direct_check = LocalMcpSettings {
        enabled: true,
        http_enabled: true,
        http_bind_mode: LocalMcpHttpBindMode::Lan,
        http_auth_token_secret_ref: None,
        ..LocalMcpSettings::default()
    }
    .normalize_and_validate();
    assert!(direct_check.is_err());

    // Valid high-entropy token starts LAN listener cleanly and enforces Bearer auth.
    let strong_token = generate_high_entropy_token();
    assert!(is_high_entropy_token(&strong_token));
    let strong_ref = fixture.store_secret_token(&strong_token);
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_auth_token_secret_ref = Some(strong_ref);
        })
        .expect("persist strong token ref");

    let status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start LAN http")
        .expect("running status");
    assert_eq!(status.url, format_external_mcp_url(status.port));

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let (no_auth, _, _) = http_initialize_session(&client, &status.url, None).await;
    assert_eq!(no_auth, reqwest::StatusCode::UNAUTHORIZED);
    let (wrong_auth, _, _) =
        http_initialize_session(&client, &status.url, Some("wrong-token-value")).await;
    assert_eq!(wrong_auth, reqwest::StatusCode::UNAUTHORIZED);
    let (ok_auth, session_id, _) =
        http_initialize_session(&client, &status.url, Some(&strong_token)).await;
    assert_eq!(ok_auth, reqwest::StatusCode::OK);
    assert!(session_id.is_some());

    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_http_port_conflict_reports_port_in_use_and_rebind_free_port_recovers() {
    let fixture = TestMcpFixture::new(true);
    let blocker = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind blocker");
    let busy_port = blocker.local_addr().unwrap().port();

    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_port = Some(busy_port);
        })
        .expect("set conflicting port");

    let err = fixture
        .host
        .sync_external_http()
        .await
        .expect_err("port conflict must fail");
    assert_eq!(err, ExternalHttpError::PortInUse { port: busy_port });

    let rebound = fixture
        .host
        .rebind_free_external_http_port()
        .await
        .expect("rebind free port");
    assert_ne!(rebound.port, busy_port);
    assert_eq!(
        fixture.settings.current().local_mcp.http_port,
        Some(rebound.port)
    );

    drop(blocker);
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_rejects_cross_token_session_id_with_403() {
    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token_a = generate_high_entropy_token();
    let token_b = generate_high_entropy_token();
    verifier.insert_token(&token_a);
    verifier.insert_token(&token_b);

    let ct = CancellationToken::new();
    let server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        None,
        ct.clone(),
    )
    .await
    .expect("start external server");
    let url = server.status().url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let (status, sid, _) = http_initialize_session(&client, &url, Some(&token_a)).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let session_id = sid.expect("Mcp-Session-Id header");
    assert!(
        http_send_initialized(&client, &url, Some(&token_a), &session_id)
            .await
            .is_success()
    );

    // Cross-token POST, GET, and DELETE with token_b must all return 403 Forbidden.
    let cross_post = client
        .post(&url)
        .bearer_auth(&*token_b)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", &session_id)
        .json(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        .send()
        .await
        .expect("cross-token POST");
    assert_eq!(cross_post.status(), reqwest::StatusCode::FORBIDDEN);

    let cross_get = client
        .get(&url)
        .bearer_auth(&*token_b)
        .header("Accept", "text/event-stream")
        .header("Mcp-Session-Id", &session_id)
        .send()
        .await
        .expect("cross-token GET");
    assert_eq!(cross_get.status(), reqwest::StatusCode::FORBIDDEN);

    let cross_delete = client
        .delete(&url)
        .bearer_auth(&*token_b)
        .header("Mcp-Session-Id", &session_id)
        .send()
        .await
        .expect("cross-token DELETE");
    assert_eq!(cross_delete.status(), reqwest::StatusCode::FORBIDDEN);

    // Original credential token_a continues to work cleanly.
    let ok_post = client
        .post(&url)
        .bearer_auth(&*token_a)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", &session_id)
        .json(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}))
        .send()
        .await
        .expect("owner POST");
    assert_eq!(ok_post.status(), reqwest::StatusCode::OK);

    server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_session_cap_64_evicts_oldest_idle_and_returns_503_when_all_active() {
    assert_eq!(MAX_LOCAL_MCP_HTTP_SESSIONS, 64);
    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token = generate_high_entropy_token();
    verifier.insert_token(&token);

    let ct = CancellationToken::new();
    let server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        None,
        ct.clone(),
    )
    .await
    .expect("start server");
    let url = server.status().url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Create 64 idle sessions (initialize SSE body is drained before moving on).
    let mut session_ids = Vec::with_capacity(MAX_LOCAL_MCP_HTTP_SESSIONS);
    for _ in 0..MAX_LOCAL_MCP_HTTP_SESSIONS {
        let (status, sid, _) = http_initialize_session(&client, &url, Some(&token)).await;
        assert_eq!(status, reqwest::StatusCode::OK);
        let sid = sid.expect("session id");
        assert!(
            http_send_initialized(&client, &url, Some(&token), &sid)
                .await
                .is_success()
        );
        session_ids.push(sid);
    }
    assert_eq!(
        server.guard().active_session_count(),
        MAX_LOCAL_MCP_HTTP_SESSIONS
    );

    // 65th session evicts the oldest idle session (session_ids[0]) and succeeds.
    let (status_65, sid_65, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(status_65, reqwest::StatusCode::OK);
    let sid_65 = sid_65.expect("65th session id");
    assert!(
        http_send_initialized(&client, &url, Some(&token), &sid_65)
            .await
            .is_success()
    );
    assert_eq!(
        server.guard().active_session_count(),
        MAX_LOCAL_MCP_HTTP_SESSIONS
    );

    // Oldest idle session_ids[0] must now return 404 Not Found.
    let evicted_resp = client
        .post(&url)
        .bearer_auth(&*token)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", &session_ids[0])
        .json(&json!({"jsonrpc": "2.0", "id": 100, "method": "tools/list"}))
        .send()
        .await
        .expect("evicted check");
    assert_eq!(evicted_resp.status(), reqwest::StatusCode::NOT_FOUND);

    // Keep all 64 live sessions active via open GET /mcp SSE streams.
    let mut live_ids: Vec<String> = session_ids.into_iter().skip(1).collect();
    live_ids.push(sid_65);
    assert_eq!(live_ids.len(), MAX_LOCAL_MCP_HTTP_SESSIONS);

    let mut open_sse_responses = Vec::with_capacity(live_ids.len());
    for sid in &live_ids {
        let resp = client
            .get(&url)
            .bearer_auth(&*token)
            .header("Accept", "text/event-stream")
            .header("Mcp-Session-Id", sid)
            .send()
            .await
            .expect("open SSE stream");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        open_sse_responses.push(resp);
    }

    // With all 64 sessions actively streaming, a 65th initialize must return 503 Service Unavailable.
    let (status_full, sid_full, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(status_full, reqwest::StatusCode::SERVICE_UNAVAILABLE);
    assert!(sid_full.is_none());

    // Closing one session via DELETE frees a slot even while the other 63 remain active.
    let del_status = client
        .delete(&url)
        .bearer_auth(&*token)
        .header("Mcp-Session-Id", &live_ids[0])
        .send()
        .await
        .expect("DELETE active session")
        .status();
    assert!(del_status.is_success());
    drop(open_sse_responses.remove(0));

    let (status_recovered, _, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(status_recovered, reqwest::StatusCode::OK);

    drop(open_sse_responses);
    server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_idle_eviction_closes_stale_sessions_and_production_timeout_is_30_min() {
    assert_eq!(LOCAL_MCP_SESSION_IDLE_TIMEOUT, Duration::from_secs(30 * 60));

    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token = generate_high_entropy_token();
    verifier.insert_token(&token);

    let mut cfg =
        SessionAuthGuardConfig::for_host_policy(HostAllowlistPolicy::Loopback { port: 0 });
    cfg.idle_timeout = Duration::from_millis(120);

    let ct = CancellationToken::new();
    let server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        Some(cfg),
        ct.clone(),
    )
    .await
    .expect("start idle-evict server");
    let url = server.status().url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let (status, sid, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let sid = sid.expect("session id");

    tokio::time::sleep(Duration::from_millis(260)).await;
    let evicted = server.guard().sweep_idle_sessions().await;
    assert!(evicted <= 1);
    assert_eq!(server.guard().active_session_count(), 0);

    let post_after = client
        .post(&url)
        .bearer_auth(&*token)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", &sid)
        .json(&json!({"jsonrpc": "2.0", "id": 9, "method": "tools/list"}))
        .send()
        .await
        .expect("probe stale session");
    assert_eq!(post_after.status(), reqwest::StatusCode::NOT_FOUND);

    server.shutdown(Duration::from_secs(2)).await;
}

/// Opens a stateful HTTP session and returns `(session_id, primed_sse_response)`.
async fn open_primed_sse_session(
    client: &reqwest::Client,
    url: &str,
    token: &str,
) -> (String, reqwest::Response) {
    let (init_status, sid, _) = http_initialize_session(client, url, Some(token)).await;
    assert_eq!(init_status, reqwest::StatusCode::OK);
    let sid = sid.expect("Mcp-Session-Id");
    assert!(
        http_send_initialized(client, url, Some(token), &sid)
            .await
            .is_success()
    );
    let mut sse = client
        .get(url)
        .bearer_auth(token)
        .header("Accept", "text/event-stream")
        .header("Mcp-Session-Id", &sid)
        .send()
        .await
        .expect("open SSE stream");
    assert_eq!(sse.status(), reqwest::StatusCode::OK);
    let priming = tokio::time::timeout(Duration::from_secs(2), sse.chunk())
        .await
        .expect("SSE priming timeout")
        .expect("SSE priming chunk");
    assert!(priming.is_some());
    (sid, sse)
}

/// Spawns a blocking stateless `2026-07-28` `pamu_ask` call and confirms it stays in-flight.
async fn spawn_blocking_stateless_2026_ask(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    id: u64,
) -> tokio::task::JoinHandle<Option<reqwest::StatusCode>> {
    let target_url = url.to_string();
    let http_client = client.clone();
    let bearer = token.to_string();
    let handle = tokio::spawn(async move {
        let resp = http_client
            .post(&target_url)
            .bearer_auth(&bearer)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", "2026-07-28")
            .header("Mcp-Method", "tools/call")
            .header("Mcp-Name", "pamu_ask")
            .json(&stateless_2026_blocking_ask_json(id, 30_000))
            .send()
            .await;
        match resp {
            Ok(mut r) => {
                let status = r.status();
                while let Ok(Some(_)) = r.chunk().await {}
                Some(status)
            }
            Err(_) => None,
        }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !handle.is_finished(),
        "stateless 2026-07-28 call must remain blocked before revocation"
    );
    handle
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_token_rotation_immediately_severs_sse_and_cancels_stateless_2026_07_28() {
    let fixture = TestMcpFixture::new(true);
    let token_a = generate_high_entropy_token();
    let ref_a = fixture.store_secret_token(&token_a);
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_auth_token_secret_ref = Some(ref_a);
        })
        .expect("enable http with token_a");

    let status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start http")
        .expect("running status");
    let url = status.url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let (sid_a, mut sse_a) = open_primed_sse_session(&client, &url, &token_a).await;
    let stateless_task_a = spawn_blocking_stateless_2026_ask(&client, &url, &token_a, 55).await;

    let token_b = generate_high_entropy_token();
    let ref_b = fixture.store_secret_token(&token_b);
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_auth_token_secret_ref = Some(ref_b);
        })
        .expect("rotate token ref");
    let rotated = fixture
        .host
        .sync_external_http()
        .await
        .expect("sync rotated token")
        .expect("still running on same port");
    assert_eq!(rotated.port, status.port);

    let sse_drain = tokio::time::timeout(Duration::from_millis(1500), async {
        while let Ok(Some(_)) = sse_a.chunk().await {}
    })
    .await;
    assert!(
        sse_drain.is_ok(),
        "SSE stream was not severed on token rotation"
    );
    let stateless_done = tokio::time::timeout(Duration::from_millis(1500), stateless_task_a).await;
    assert!(
        stateless_done.is_ok(),
        "stateless 2026-07-28 call was not cancelled on token rotation"
    );

    let (old_status, _, _) = http_initialize_session(&client, &url, Some(&token_a)).await;
    assert_eq!(old_status, reqwest::StatusCode::UNAUTHORIZED);
    let cross_reuse = client
        .post(&url)
        .bearer_auth(&*token_b)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Mcp-Session-Id", &sid_a)
        .json(&json!({"jsonrpc": "2.0", "id": 56, "method": "tools/list"}))
        .send()
        .await
        .expect("reuse old session under rotated token");
    assert_eq!(cross_reuse.status(), reqwest::StatusCode::FORBIDDEN);

    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_vault_reset_immediately_severs_sse_and_cancels_stateless_2026_07_28() {
    let fixture = TestMcpFixture::new(true);
    let token = generate_high_entropy_token();
    let token_ref = fixture.store_secret_token(&token);
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_auth_token_secret_ref = Some(token_ref);
        })
        .expect("enable http with token");

    let status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start http")
        .expect("running status");
    let url = status.url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let (_sid, mut sse) = open_primed_sse_session(&client, &url, &token).await;
    let stateless_task = spawn_blocking_stateless_2026_ask(&client, &url, &token, 57).await;

    let reset_outcome = reset_credentials_vault_with_hook(
        &fixture.settings,
        &fixture.secrets,
        fixture.host.as_ref(),
    )
    .expect("reset credentials vault");
    assert!(reset_outcome.effects.disconnect_local_mcp_and_oauth);
    assert!(!fixture.settings.current().local_mcp.http_enabled);
    assert!(
        fixture
            .settings
            .current()
            .local_mcp
            .http_auth_token_secret_ref
            .is_none()
    );
    assert!(!fixture.startup.is_external_http_active());

    let sse_drain = tokio::time::timeout(Duration::from_millis(1500), async {
        while let Ok(Some(_)) = sse.chunk().await {}
    })
    .await;
    assert!(
        sse_drain.is_ok(),
        "SSE stream was not severed on vault reset"
    );
    let stateless_done = tokio::time::timeout(Duration::from_millis(1500), stateless_task).await;
    assert!(
        stateless_done.is_ok(),
        "stateless 2026-07-28 call was not cancelled on vault reset"
    );

    fixture.host.shutdown(Duration::from_secs(2)).await;
}

/// Sends a raw HTTP/1.1 request over TCP and returns the parsed HTTP status code.
async fn send_raw_http_request(port: u16, raw: &[u8]) -> u16 {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect raw tcp");
    stream.write_all(raw).await.expect("write raw request");
    stream.flush().await.expect("flush raw request");
    let mut buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buf))
        .await
        .expect("raw read timeout")
        .expect("raw read");
    let header_text = String::from_utf8_lossy(&buf[..n]);
    let status_line = header_text.lines().next().expect("status line");
    status_line
        .split_whitespace()
        .nth(1)
        .expect("status code token")
        .parse::<u16>()
        .expect("numeric status code")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_rejects_browser_origin_disallowed_host_and_oversized_4mib_body() {
    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token = generate_high_entropy_token();
    verifier.insert_token(&token);

    let ct = CancellationToken::new();
    let server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        None,
        ct.clone(),
    )
    .await
    .expect("start server");
    let port = server.status().port;
    let url = server.status().url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Browser Origin headers must be rejected with 403 Forbidden.
    for origin in ["https://evil.example", "http://localhost:3000", "null"] {
        let resp = client
            .post(&url)
            .bearer_auth(&*token)
            .header("Origin", origin)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .json(&initialize_json(1))
            .send()
            .await
            .expect("send origin probe");
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::FORBIDDEN,
            "Origin '{origin}' must be rejected with 403"
        );
    }

    // Disallowed Host headers must be rejected with 403 Forbidden.
    let token_str: &str = &token;
    for bad_host in [format!("evil.example:{port}"), "127.0.0.1:9999".to_string()] {
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: {bad_host}\r\nAuthorization: Bearer {token_str}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        );
        let code = send_raw_http_request(port, raw.as_bytes()).await;
        assert_eq!(code, 403, "Host '{bad_host}' must be rejected with 403");
    }

    // Oversized (> 4 MiB) POST body with Content-Length must return 413 Payload Too Large.
    // Send headers only via raw TCP so Linux loopback does not race into EPIPE while writing 4 MiB
    // after the server rejects on Content-Length early.
    let oversized_len = MAX_EXTERNAL_HTTP_BODY_BYTES + 1;
    let raw_oversized = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token_str}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\nContent-Length: {oversized_len}\r\nConnection: close\r\n\r\n"
    );
    let oversized_code = send_raw_http_request(port, raw_oversized.as_bytes()).await;
    assert_eq!(oversized_code, 413);

    // Oversized (> 4 MiB) chunked POST body without Content-Length must also return 413.
    let stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect chunked tcp");
    let (mut reader, mut writer) = stream.into_split();
    let headers = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token_str}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
    );
    let writer_task = tokio::spawn(async move {
        if writer.write_all(headers.as_bytes()).await.is_err() {
            return;
        }
        let chunk_size = 64 * 1024;
        let chunk_header = format!("{chunk_size:x}\r\n");
        let chunk_payload = vec![b'x'; chunk_size];
        let full_chunks = MAX_EXTERNAL_HTTP_BODY_BYTES / chunk_size;
        for _ in 0..full_chunks {
            if writer.write_all(chunk_header.as_bytes()).await.is_err()
                || writer.write_all(&chunk_payload).await.is_err()
                || writer.write_all(b"\r\n").await.is_err()
            {
                return;
            }
        }
        // Send one overflowing chunk so the server triggers 413 immediately without trailing
        // unread bytes that can cause a TCP reset before the client reads the response.
        let _ = writer.write_all(b"1\r\nx\r\n").await;
        let _ = writer.flush().await;
    });
    let mut resp_buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(3), reader.read(&mut resp_buf))
        .await
        .expect("chunked read timeout")
        .expect("chunked read");
    writer_task.abort();
    let _ = writer_task.await;
    let text = String::from_utf8_lossy(&resp_buf[..n]);
    assert!(
        text.starts_with("HTTP/1.1 413"),
        "chunked >4MiB request must return 413, got: {text}"
    );

    server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn exit_coordinator_shutdown_drains_local_pipe_and_external_http_cleanly() {
    let fixture = TestMcpFixture::new(true);
    let endpoint = fixture.endpoint("exit-drain");
    fixture
        .host
        .start_local_pipe(endpoint.clone())
        .expect("start local pipe");
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
        })
        .expect("enable http");
    let http_status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start http")
        .expect("running http");
    let port = http_status.port;

    // Open one live local IPC connection and one live HTTP SSE stream.
    let pipe_stream = LocalIpcStream::connect(&endpoint)
        .await
        .expect("connect pipe");
    let (pipe_r, mut pipe_w) = tokio::io::split(pipe_stream);
    let mut pipe_reader = BufReader::new(pipe_r);
    write_json_line(&mut pipe_w, &initialize_json(1)).await;
    let _ = read_json_line(&mut pipe_reader).await;
    assert_eq!(fixture.startup.local_ipc_connection_count(), 1);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let (_, sid, _) = http_initialize_session(&client, &http_status.url, None).await;
    let sid = sid.expect("session id");
    let mut sse = client
        .get(&http_status.url)
        .header("Accept", "text/event-stream")
        .header("Mcp-Session-Id", &sid)
        .send()
        .await
        .expect("open SSE");
    assert_eq!(sse.status(), reqwest::StatusCode::OK);

    // Simulate ExitCoordinator shutdown + host drain.
    assert!(fixture.exit.begin_shutdown());
    fixture.host.shutdown(Duration::from_secs(2)).await;
    fixture
        .exit
        .cancel_and_drain_background_tasks(Duration::from_secs(2))
        .await;

    // Active HTTP SSE stream must terminate promptly and TCP port must be released cleanly.
    let sse_closed = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(_)) = sse.chunk().await {}
    })
    .await;
    assert!(sse_closed.is_ok(), "SSE stream must terminate on exit");

    let rebind = TcpListener::bind(("127.0.0.1", port)).await;
    assert!(
        rebind.is_ok(),
        "TCP port {port} must be released after exit drain"
    );
    drop(rebind);

    // Local IPC connection count drops to zero and Unix socket file is cleaned up.
    drop(pipe_w);
    drop(pipe_reader);
    let deadline = Instant::now() + Duration::from_secs(2);
    while fixture.startup.local_ipc_connection_count() != 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fixture.startup.local_ipc_connection_count(), 0);
    #[cfg(unix)]
    assert!(
        !endpoint.socket_path().exists(),
        "Unix socket file must be unlinked on exit drain"
    );
}

#[test]
fn loopback_no_proxy_helper_merges_without_clobbering_user_entries() {
    let merged = pamu_platform::http::merge_loopback_no_proxy(Some("corp.internal,127.0.0.1"));
    assert_eq!(merged, "localhost,127.0.0.1,::1,corp.internal");

    let pairs = pamu_platform::http::loopback_no_proxy_env_overrides(
        Some("alpha.local"),
        Some("beta.local,localhost"),
    );
    assert_eq!(pairs.len(), 2);
    assert_eq!(pairs[0].0, "NO_PROXY");
    assert_eq!(pairs[1].0, "no_proxy");
    assert_eq!(pairs[0].1, "localhost,127.0.0.1,::1,alpha.local,beta.local");
    assert_eq!(pairs[0].1, pairs[1].1);
}

#[test]
fn client_config_paths_resolve_for_all_four_clients_and_env_overrides() {
    use super::client_config::resolve_client_config_path_with_roots;
    use pamu_agent_runtime::host_contracts::LocalMcpClientTarget;

    let home = std::path::Path::new("/home/tester");
    let custom_claude = std::path::Path::new("/custom/claude");
    let custom_codex = std::path::Path::new("/custom/codex");

    assert_eq!(
        resolve_client_config_path_with_roots(LocalMcpClientTarget::Antigravity, home, None, None,),
        home.join(".gemini")
            .join("antigravity")
            .join("mcp_config.json")
    );
    assert_eq!(
        resolve_client_config_path_with_roots(LocalMcpClientTarget::ClaudeCode, home, None, None,),
        home.join(".claude.json")
    );
    assert_eq!(
        resolve_client_config_path_with_roots(
            LocalMcpClientTarget::ClaudeCode,
            home,
            Some(custom_claude),
            None,
        ),
        custom_claude.join(".claude.json")
    );
    assert_eq!(
        resolve_client_config_path_with_roots(LocalMcpClientTarget::Codex, home, None, None),
        home.join(".codex").join("config.toml")
    );
    assert_eq!(
        resolve_client_config_path_with_roots(
            LocalMcpClientTarget::Codex,
            home,
            None,
            Some(custom_codex),
        ),
        custom_codex.join("config.toml")
    );
    assert_eq!(
        resolve_client_config_path_with_roots(LocalMcpClientTarget::Cursor, home, None, None),
        home.join(".cursor").join("mcp.json")
    );
}

#[test]
fn client_config_jsonc_writer_preserves_comments_siblings_backs_up_and_is_idempotent() {
    use super::client_config::{
        build_backup_path, preview_client_config_at, write_client_config_at,
    };
    use pamu_agent_runtime::host_contracts::LocalMcpClientTarget;

    for client in [
        LocalMcpClientTarget::Antigravity,
        LocalMcpClientTarget::ClaudeCode,
        LocalMcpClientTarget::Cursor,
    ] {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nested").join("mcp_config.json");
        let original = r#"{
  // Keep user theme setting
  "theme": "dark",
  /* User MCP servers comment */
  "mcpServers": {
    // Existing sibling server
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"]
    }
  }
}
"#;
        std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir");
        std::fs::write(&path, original).expect("seed config");

        let before_preview = preview_client_config_at(client, &path, "/usr/bin/pamu", &["mcp"]);
        assert!(!before_preview.already_configured);
        assert!(before_preview.snippet.contains("\"pamu\""));

        let first = write_client_config_at(client, &path, "/usr/bin/pamu", &["mcp"])
            .expect("first JSONC write");
        assert!(!first.created);
        let bak_path = build_backup_path(&path);
        assert_eq!(
            first.backup_path.as_deref(),
            Some(bak_path.to_string_lossy().as_ref())
        );
        assert_eq!(std::fs::read_to_string(&bak_path).unwrap(), original);

        let after_first = std::fs::read_to_string(&path).expect("read written JSONC");
        assert!(after_first.contains("// Keep user theme setting"));
        assert!(after_first.contains("/* User MCP servers comment */"));
        assert!(after_first.contains("// Existing sibling server"));
        assert!(after_first.contains("\"theme\": \"dark\""));
        assert!(after_first.contains("\"github\""));
        assert!(after_first.contains("\"pamu\""));
        assert!(after_first.contains("\"/usr/bin/pamu\""));

        let after_preview = preview_client_config_at(client, &path, "/usr/bin/pamu", &["mcp"]);
        assert!(after_preview.already_configured);

        // Repeat write must be idempotent and keep comments and sibling entries intact.
        write_client_config_at(client, &path, "/usr/bin/pamu", &["mcp"])
            .expect("second JSONC write");
        let after_second = std::fs::read_to_string(&path).expect("read second JSONC");
        assert_eq!(after_first, after_second);
    }
}

#[test]
fn client_config_toml_writer_preserves_comments_siblings_backs_up_and_is_idempotent() {
    use super::client_config::{
        build_backup_path, preview_client_config_at, write_client_config_at,
    };
    use pamu_agent_runtime::host_contracts::LocalMcpClientTarget;

    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config.toml");
    let original = r#"# Codex global preferences
model = "gpt-5"

# Keep existing filesystem server
[mcp_servers.filesystem]
command = "npx" # inline comment
args = ["-y", "@modelcontextprotocol/server-filesystem", "."]
"#;
    std::fs::write(&path, original).expect("seed toml");

    let before = preview_client_config_at(
        LocalMcpClientTarget::Codex,
        &path,
        "/usr/local/bin/pamu",
        &["mcp"],
    );
    assert!(!before.already_configured);
    assert!(before.snippet.contains("[mcp_servers.pamu]"));

    let first = write_client_config_at(
        LocalMcpClientTarget::Codex,
        &path,
        "/usr/local/bin/pamu",
        &["mcp"],
    )
    .expect("first TOML write");
    assert!(!first.created);
    let bak_path = build_backup_path(&path);
    assert_eq!(std::fs::read_to_string(&bak_path).unwrap(), original);

    let after_first = std::fs::read_to_string(&path).expect("read written TOML");
    assert!(after_first.contains("# Codex global preferences"));
    assert!(after_first.contains("# Keep existing filesystem server"));
    assert!(after_first.contains("command = \"npx\" # inline comment"));
    assert!(after_first.contains("model = \"gpt-5\""));
    assert!(after_first.contains("[mcp_servers.pamu]"));
    assert!(after_first.contains("command = \"/usr/local/bin/pamu\""));

    let after_preview = preview_client_config_at(
        LocalMcpClientTarget::Codex,
        &path,
        "/usr/local/bin/pamu",
        &["mcp"],
    );
    assert!(after_preview.already_configured);

    // Updating command path on second write replaces only pamu and stays clean on third write.
    write_client_config_at(
        LocalMcpClientTarget::Codex,
        &path,
        "/usr/local/bin/pamu",
        &["mcp"],
    )
    .expect("idempotent second TOML write");
    let after_second = std::fs::read_to_string(&path).expect("read second TOML");
    assert_eq!(after_first, after_second);
}

#[test]
fn client_config_prefers_portable_pamu_when_path_ready_and_falls_back_to_absolute_otherwise() {
    use super::client_config::{
        preview_client_config_at, select_stdio_command, write_client_config_at,
    };
    use pamu_agent_runtime::host_contracts::LocalMcpClientTarget;

    let abs_exe = Path::new("/opt/pamu/bin/pamu");
    assert_eq!(select_stdio_command(true, abs_exe), "pamu");
    assert_eq!(select_stdio_command(false, abs_exe), "/opt/pamu/bin/pamu");

    let dir = tempfile::tempdir().expect("tempdir");
    let json_path = dir.path().join("mcp.json");
    let toml_path = dir.path().join("config.toml");

    // Portable mode (`portable_mcp_ready == true`) outputs `"pamu"` + `["mcp"]`.
    let portable_cmd = select_stdio_command(true, abs_exe);
    let json_preview = preview_client_config_at(
        LocalMcpClientTarget::ClaudeCode,
        &json_path,
        &portable_cmd,
        &["mcp"],
    );
    assert!(json_preview.snippet.contains("\"command\": \"pamu\""));
    assert!(json_preview.snippet.contains("\"mcp\""));
    write_client_config_at(
        LocalMcpClientTarget::ClaudeCode,
        &json_path,
        &portable_cmd,
        &["mcp"],
    )
    .expect("write portable JSON");
    assert!(
        std::fs::read_to_string(&json_path)
            .unwrap()
            .contains("\"command\": \"pamu\"")
    );

    let toml_preview = preview_client_config_at(
        LocalMcpClientTarget::Codex,
        &toml_path,
        &portable_cmd,
        &["mcp"],
    );
    assert!(toml_preview.snippet.contains("command = \"pamu\""));
    assert!(toml_preview.snippet.contains("args = [\"mcp\"]"));

    // Fallback mode (`portable_mcp_ready == false`, e.g. not installed or shadowed) uses absolute path.
    let fallback_cmd = select_stdio_command(false, abs_exe);
    let fallback_preview = preview_client_config_at(
        LocalMcpClientTarget::ClaudeCode,
        &json_path,
        &fallback_cmd,
        &["mcp"],
    );
    assert!(
        fallback_preview
            .snippet
            .contains("\"command\": \"/opt/pamu/bin/pamu\"")
    );
}

#[test]
fn client_config_writer_creates_missing_files_and_rejects_malformed_or_oversized_files() {
    use super::client_config::{
        ClientConfigError, MAX_LOCAL_MCP_CLIENT_CONFIG_BYTES, build_backup_path,
        write_client_config_at,
    };
    use pamu_agent_runtime::host_contracts::LocalMcpClientTarget;

    let dir = tempfile::tempdir().expect("tempdir");

    // 1. Fresh creation succeeds with `created = true` and `backup_path = None`.
    let fresh_json = dir.path().join("fresh").join("mcp.json");
    let created = write_client_config_at(
        LocalMcpClientTarget::Cursor,
        &fresh_json,
        "C:\\Program Files\\Pamu\\pamu.exe",
        &["mcp"],
    )
    .expect("create fresh JSON config");
    assert!(created.created);
    assert!(created.backup_path.is_none());
    assert!(!build_backup_path(&fresh_json).exists());
    let parsed: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&fresh_json).unwrap()).unwrap();
    assert_eq!(
        parsed["mcpServers"]["pamu"]["command"],
        "C:\\Program Files\\Pamu\\pamu.exe"
    );

    // 2. Malformed JSON fails without touching original file or creating `.bak`.
    let broken_json = dir.path().join("broken.json");
    std::fs::write(&broken_json, "{ not valid json").unwrap();
    let err = write_client_config_at(
        LocalMcpClientTarget::Antigravity,
        &broken_json,
        "pamu",
        &["mcp"],
    )
    .expect_err("malformed JSON must fail");
    assert!(matches!(
        err,
        ClientConfigError::ParseFailed { format: "JSON", .. }
    ));
    assert_eq!(
        std::fs::read_to_string(&broken_json).unwrap(),
        "{ not valid json"
    );
    assert!(!build_backup_path(&broken_json).exists());

    // 3. Invalid structure (`mcpServers` is an array) fails cleanly.
    let bad_shape = dir.path().join("bad_shape.json");
    std::fs::write(&bad_shape, r#"{"mcpServers": []}"#).unwrap();
    let shape_err = write_client_config_at(
        LocalMcpClientTarget::ClaudeCode,
        &bad_shape,
        "pamu",
        &["mcp"],
    )
    .expect_err("non-object mcpServers must fail");
    assert!(matches!(
        shape_err,
        ClientConfigError::InvalidStructure { format: "JSON", .. }
    ));

    // 4. Malformed TOML fails cleanly.
    let broken_toml = dir.path().join("broken.toml");
    std::fs::write(&broken_toml, "[mcp_servers\nbroken = ").unwrap();
    let toml_err =
        write_client_config_at(LocalMcpClientTarget::Codex, &broken_toml, "pamu", &["mcp"])
            .expect_err("malformed TOML must fail");
    assert!(matches!(
        toml_err,
        ClientConfigError::ParseFailed { format: "TOML", .. }
    ));

    // 5. Oversized file exceeds 4 MiB cap and fails cleanly.
    let oversized = dir.path().join("huge.json");
    let huge = vec![b' '; (MAX_LOCAL_MCP_CLIENT_CONFIG_BYTES + 16) as usize];
    std::fs::write(&oversized, huge).unwrap();
    let huge_err =
        write_client_config_at(LocalMcpClientTarget::Cursor, &oversized, "pamu", &["mcp"])
            .expect_err("oversized config must fail");
    assert_eq!(huge_err, ClientConfigError::FileTooLarge);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_mcp_settings_patch_auto_mints_and_rotates_bearer_token() {
    use crate::host_store::local_mcp::{
        apply_local_mcp_settings_patch, mask_http_auth_token, read_local_mcp_http_token,
        regenerate_local_mcp_http_token,
    };
    use pamu_agent_runtime::host_contracts::LocalMcpSettingsPatch;
    use pamu_provider_api::PermissionMode;

    let fixture = TestMcpFixture::new(false);
    let saved = apply_local_mcp_settings_patch(
        &fixture.settings,
        &fixture.secrets,
        LocalMcpSettingsPatch {
            enabled: Some(true),
            http_enabled: Some(true),
            http_bind_mode: Some(LocalMcpHttpBindMode::Loopback),
            max_permission_mode: Some(PermissionMode::Ask),
            allow_model_override: Some(true),
            default_use_worktree: Some(false),
            internal_agent_bridge_enabled: Some(true),
            ..LocalMcpSettingsPatch::default()
        },
    )
    .expect("apply local MCP patch");
    assert!(saved.local_mcp.enabled && saved.local_mcp.http_enabled);
    assert_eq!(saved.local_mcp.max_permission_mode, PermissionMode::Ask);
    assert!(saved.local_mcp.allow_model_override);
    assert!(!saved.local_mcp.default_use_worktree);
    assert!(saved.local_mcp.internal_agent_bridge_enabled);

    let first_ref = saved
        .local_mcp
        .http_auth_token_secret_ref
        .clone()
        .expect("token ref auto-minted");
    let first_token = read_local_mcp_http_token(&fixture.settings, &fixture.secrets)
        .expect("read token")
        .expect("token present");
    assert!(is_high_entropy_token(&first_token));
    let masked = mask_http_auth_token(&first_token);
    assert!(masked.starts_with("pamu_mcp_••••••"));
    assert_ne!(masked, *first_token);

    let status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start listener")
        .expect("running");
    assert!(fixture.host.last_external_http_error().is_none());

    let (rotated_settings, second_token) =
        regenerate_local_mcp_http_token(&fixture.settings, &fixture.secrets)
            .expect("regenerate token");
    assert_ne!(
        rotated_settings
            .local_mcp
            .http_auth_token_secret_ref
            .as_deref(),
        Some(first_ref.as_str())
    );
    assert_ne!(*second_token, *first_token);
    assert!(
        fixture
            .secrets
            .get_many(&[first_ref])
            .expect("check old ref")
            .is_empty(),
        "old Bearer token secret ref must be deleted from secrets.enc"
    );

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let _ = fixture
        .host
        .sync_external_http()
        .await
        .expect("rotate live");
    let (old_status, _, _) =
        http_initialize_session(&client, &status.url, Some(&first_token)).await;
    assert_eq!(old_status, reqwest::StatusCode::UNAUTHORIZED);
    let (new_status, _, _) =
        http_initialize_session(&client, &status.url, Some(&second_token)).await;
    assert_eq!(new_status, reqwest::StatusCode::OK);
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_mcp_settings_tracks_port_conflict_and_rebinds_free_port() {
    use crate::host_store::local_mcp::apply_local_mcp_settings_patch;
    use pamu_agent_runtime::host_contracts::LocalMcpSettingsPatch;

    let fixture = TestMcpFixture::new(false);
    let blocker = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind blocker");
    let occupied_port = blocker.local_addr().unwrap().port();
    apply_local_mcp_settings_patch(
        &fixture.settings,
        &fixture.secrets,
        LocalMcpSettingsPatch {
            enabled: Some(true),
            http_enabled: Some(true),
            http_port: Some(Some(occupied_port)),
            ..LocalMcpSettingsPatch::default()
        },
    )
    .expect("persist occupied port");

    let conflict = fixture.host.sync_external_http().await;
    assert!(matches!(
        conflict,
        Err(ExternalHttpError::PortInUse { port }) if port == occupied_port
    ));
    assert_eq!(
        fixture.host.last_external_http_error(),
        Some(ExternalHttpError::PortInUse {
            port: occupied_port
        })
    );

    let rebound = fixture
        .host
        .rebind_free_external_http_port()
        .await
        .expect("rebind free port");
    assert_ne!(rebound.port, occupied_port);
    assert!(fixture.host.last_external_http_error().is_none());

    drop(blocker);
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

/// Deterministic dual-clock test seam controlling both monotonic `Instant` and wall-clock epoch ms.
struct FakeDualClock {
    mono: Mutex<Instant>,
    wall_ms: Mutex<i64>,
}

impl FakeDualClock {
    /// Creates a fake dual clock initialized at `Instant::now()` and a fixed epoch timestamp.
    fn new() -> Arc<Self> {
        Arc::new(Self {
            mono: Mutex::new(Instant::now()),
            wall_ms: Mutex::new(1_750_000_000_000),
        })
    }

    /// Advances the monotonic clock by `delta`.
    fn advance_mono(&self, delta: Duration) {
        let mut guard = self.mono.lock().expect("lock poisoned");
        *guard += delta;
    }

    /// Shifts the wall clock by `delta_ms` (negative simulates backward clock rollback).
    fn shift_wall_ms(&self, delta_ms: i64) {
        let mut guard = self.wall_ms.lock().expect("lock poisoned");
        *guard += delta_ms;
    }
}

impl crate::mcp_host::InternalTokenClock for FakeDualClock {
    fn now_mono(&self) -> Instant {
        *self.mono.lock().expect("lock poisoned")
    }

    fn now_wall_ms(&self) -> i64 {
        *self.wall_ms.lock().expect("lock poisoned")
    }
}

/// Sends a JSON-RPC `tools/list` POST to `url` with an existing `Mcp-Session-Id` and Bearer token.
async fn http_list_tools(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    session_id: &str,
) -> (reqwest::StatusCode, String) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    });
    let resp = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {token}"))
        .header("Mcp-Session-Id", session_id)
        .json(&body)
        .send()
        .await
        .expect("send tools/list");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    (status, text)
}

/// Asserts Listener B rejects internal tokens and Listener A rejects missing/external tokens.
async fn assert_cross_listener_token_isolation(
    client: &reqwest::Client,
    fixture: &TestMcpFixture,
    ext_url: &str,
    int_url: &str,
    int_token: &str,
) {
    use crate::mcp_host::SingleExternalTokenVerifier;

    let (ext_with_int_status, _, _) =
        http_initialize_session(client, ext_url, Some(int_token)).await;
    assert_eq!(ext_with_int_status, reqwest::StatusCode::UNAUTHORIZED);

    let open_verifier = SingleExternalTokenVerifier::loopback_open();
    assert!(
        crate::mcp_host::CredentialVerifier::verify(&open_verifier, Some(int_token)).is_none(),
        "loopback-open external verifier must still reject internal thread tokens"
    );

    let (no_auth_status, _, _) = http_initialize_session(client, int_url, None).await;
    assert_eq!(no_auth_status, reqwest::StatusCode::UNAUTHORIZED);
    let ext_token = crate::host_store::local_mcp::read_local_mcp_http_token(
        &fixture.settings,
        &fixture.secrets,
    )
    .expect("read ext token")
    .expect("ext token present");
    let (int_with_ext_status, _, _) =
        http_initialize_session(client, int_url, Some(&ext_token)).await;
    assert_eq!(int_with_ext_status, reqwest::StatusCode::UNAUTHORIZED);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_listener_a_lazy_loopback_isolated_from_listener_b_and_rejects_cross_tokens() {
    use crate::host_store::local_mcp::apply_local_mcp_settings_patch;
    use crate::mcp_host::INTERNAL_MCP_TOKEN_PREFIX;
    use pamu_agent_runtime::{host_contracts::LocalMcpSettingsPatch, mcp::McpInvocationScope};

    let fixture = TestMcpFixture::new(false);
    assert!(fixture.host.internal_http_status().is_none());

    apply_local_mcp_settings_patch(
        &fixture.settings,
        &fixture.secrets,
        LocalMcpSettingsPatch {
            enabled: Some(true),
            http_enabled: Some(true),
            internal_agent_bridge_enabled: Some(true),
            ..LocalMcpSettingsPatch::default()
        },
    )
    .expect("enable local mcp");
    let ext_status = fixture
        .host
        .sync_external_http()
        .await
        .expect("start external Listener B")
        .expect("external running");

    let internal = fixture
        .host
        .ensure_internal_http()
        .await
        .expect("start internal Listener A");
    let int_status = fixture
        .host
        .internal_http_status()
        .expect("Listener A status populated");
    assert_eq!(int_status.port, internal.status().port);
    assert!(int_status.url.starts_with("http://127.0.0.1:"));
    assert!(int_status.url.ends_with("/mcp"));
    assert_ne!(int_status.port, ext_status.port);

    let thread_id = Uuid::new_v4();
    let int_token = internal.issue_thread_token(McpInvocationScope::InternalThread {
        thread_id,
        caller_label: Some("claude".to_string()),
        ceiling: PermissionMode::AutoEdit,
    });
    assert!(int_token.starts_with(INTERNAL_MCP_TOKEN_PREFIX));
    assert_eq!(int_token.len(), INTERNAL_MCP_TOKEN_PREFIX.len() + 64);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_cross_listener_token_isolation(
        &client,
        &fixture,
        &ext_status.url,
        &int_status.url,
        &int_token,
    )
    .await;

    let (init_status, session_id, _) =
        http_initialize_session(&client, &int_status.url, Some(&int_token)).await;
    assert_eq!(init_status, reqwest::StatusCode::OK);
    let session_id = session_id.expect("Listener A Mcp-Session-Id");
    http_send_initialized(&client, &int_status.url, Some(&int_token), &session_id).await;
    let (list_status, list_body) =
        http_list_tools(&client, &int_status.url, &int_token, &session_id).await;
    assert_eq!(list_status, reqwest::StatusCode::OK);
    for tool in [
        "pamu_scheduled_tasks",
        "pamu_worktree_checkpoint_status",
        "pamu_browser_preview_status",
        "pamu_browser_preview_dom_summary",
        "pamu_browser_preview_console_errors",
    ] {
        assert!(list_body.contains(tool), "missing {tool}");
    }

    // Toggling External Listener B off and rebinding its port never interrupts Listener A.
    fixture.host.stop_external_http().await;
    assert!(fixture.host.external_http_status().await.is_none());
    let (after_stop_status, _) =
        http_list_tools(&client, &int_status.url, &int_token, &session_id).await;
    assert_eq!(after_stop_status, reqwest::StatusCode::OK);

    let rebound_b = fixture
        .host
        .rebind_free_external_http_port()
        .await
        .expect("rebind Listener B");
    assert_ne!(rebound_b.port, int_status.port);
    let (after_rebind_status, _) =
        http_list_tools(&client, &int_status.url, &int_token, &session_id).await;
    assert_eq!(after_rebind_status, reqwest::StatusCode::OK);

    // Instant revocation closes all associated SessionAuthGuard sessions.
    assert_eq!(internal.guard().active_session_count(), 1);
    internal.revoke_thread_token(thread_id).await;
    assert_eq!(internal.guard().active_session_count(), 0);
    let (revoked_status, _) =
        http_list_tools(&client, &int_status.url, &int_token, &session_id).await;
    assert_eq!(revoked_status, reqwest::StatusCode::UNAUTHORIZED);

    fixture.host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_token_enforces_max_wall_monotonic_24h_idle_ttl_and_anti_rollback() {
    use crate::mcp_host::{INTERNAL_TOKEN_IDLE_TTL, InternalHttpServer, InternalTokenRegistry};
    use pamu_agent_runtime::mcp::McpInvocationScope;

    assert_eq!(INTERNAL_TOKEN_IDLE_TTL, Duration::from_secs(24 * 60 * 60));

    let clock = FakeDualClock::new();
    let registry = Arc::new(InternalTokenRegistry::with_config(
        Arc::clone(&clock) as Arc<dyn crate::mcp_host::InternalTokenClock>,
        INTERNAL_TOKEN_IDLE_TTL,
        8,
    ));

    let fixture = TestMcpFixture::new(false);
    let _ = fixture.settings.update(|cfg| {
        cfg.local_mcp.internal_agent_bridge_enabled = true;
    });
    let shutdown = CancellationToken::new();
    let server = InternalHttpServer::start_with_registry(
        Arc::clone(fixture.host.core()),
        Arc::clone(&registry),
        None,
        shutdown.clone(),
    )
    .await
    .expect("start Listener A with fake dual clock");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Case A: Wall clock rolls BACKWARD by 12 hours while monotonic advances 24 hours -> EXPIRED!
    let t1 = Uuid::new_v4();
    let tok1 = server.issue_thread_token(McpInvocationScope::InternalThread {
        thread_id: t1,
        caller_label: Some("claude".to_string()),
        ceiling: PermissionMode::AutoEdit,
    });
    let (s_ok, sid1, _) = http_initialize_session(&client, &server.status().url, Some(&tok1)).await;
    assert_eq!(s_ok, reqwest::StatusCode::OK);
    let sid1 = sid1.expect("sid1");

    // Active use after 12 hours refreshes the 24h idle window.
    clock.advance_mono(Duration::from_secs(12 * 3600));
    clock.shift_wall_ms(12 * 3600 * 1000);
    let (s_refresh, _) = http_list_tools(&client, &server.status().url, &tok1, &sid1).await;
    assert_eq!(s_refresh, reqwest::StatusCode::OK);

    // Now roll wall clock backward by 10 hours while advancing monotonic clock by 24 hours!
    clock.shift_wall_ms(-10 * 3600 * 1000);
    clock.advance_mono(Duration::from_secs(24 * 3600));
    let (s_expired_mono, _) = http_list_tools(&client, &server.status().url, &tok1, &sid1).await;
    assert_eq!(
        s_expired_mono,
        reqwest::StatusCode::UNAUTHORIZED,
        "monotonic 24h elapsed must expire token even when wall clock rolled backward"
    );

    // Case B: Monotonic clock stalls (OS sleep/hibernate) while wall clock jumps forward 24h -> EXPIRED!
    let t2 = Uuid::new_v4();
    let tok2 = server.issue_thread_token(McpInvocationScope::InternalThread {
        thread_id: t2,
        caller_label: Some("codex".to_string()),
        ceiling: PermissionMode::AutoEdit,
    });
    let (s2_ok, sid2, _) =
        http_initialize_session(&client, &server.status().url, Some(&tok2)).await;
    assert_eq!(s2_ok, reqwest::StatusCode::OK);
    let sid2 = sid2.expect("sid2");

    clock.shift_wall_ms(24 * 3600 * 1000);
    let (s_expired_wall, _) = http_list_tools(&client, &server.status().url, &tok2, &sid2).await;
    assert_eq!(
        s_expired_wall,
        reqwest::StatusCode::UNAUTHORIZED,
        "wall-clock 24h jump must expire token even when monotonic clock paused"
    );

    server.shutdown(Duration::from_secs(2)).await;
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `run_http_ndjson_bridge` connects a Stdio client to real Internal Loopback Listener A
/// over HTTP, completes `initialize`/`tools/list`/`tools/call` (`pamu_list_agents`), and enforces
/// strict IPv4 loopback URL validation against SSRF targets.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_stdio_bridge_connects_to_listener_a_and_enforces_loopback_validation() {
    use pamu_agent_runtime::mcp::McpInvocationScope;

    use crate::mcp_host::{run_http_ndjson_bridge, validate_loopback_proxy_url};

    // 1. Non-loopback / non-http / userinfo / non-mcp URLs are rejected fail-closed.
    assert!(validate_loopback_proxy_url("https://127.0.0.1:8080/mcp").is_err());
    assert!(validate_loopback_proxy_url("http://example.com:8080/mcp").is_err());
    assert!(validate_loopback_proxy_url("http://user:pass@127.0.0.1:8080/mcp").is_err());
    assert!(validate_loopback_proxy_url("http://127.0.0.1:8080/other").is_err());
    assert!(validate_loopback_proxy_url("http://127.0.0.1:41234/mcp").is_ok());
    assert!(validate_loopback_proxy_url("http://127.0.0.1:41234/mcp/up/srv1").is_ok());

    // 2. Real Internal Loopback Listener A + per-thread Bearer token end-to-end over NDJSON bridge.
    let fixture = TestMcpFixture::new(true);
    let server = fixture
        .host
        .ensure_internal_http()
        .await
        .expect("lazy start Listener A");
    let token = server.issue_thread_token(McpInvocationScope::InternalThread {
        thread_id: Uuid::new_v4(),
        caller_label: Some("acp-stdio".to_string()),
        ceiling: PermissionMode::AutoEdit,
    });
    let url = server.status().url.clone();

    let (mut client_write, bridge_read) = tokio::io::duplex(64 * 1024);
    let (bridge_write, client_read) = tokio::io::duplex(64 * 1024);
    let mut client_reader = BufReader::new(client_read);

    let bridge_task = tokio::spawn(async move {
        run_http_ndjson_bridge(bridge_read, bridge_write, url, Some((*token).clone())).await
    });

    write_json_line(&mut client_write, &initialize_json(1)).await;
    let init_resp = read_json_line(&mut client_reader).await;
    assert_eq!(init_resp["id"], json!(1));
    assert_eq!(init_resp["result"]["serverInfo"]["name"], json!("pamu"));

    write_json_line(&mut client_write, &initialized_json()).await;
    write_json_line(
        &mut client_write,
        &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    let list_resp = read_json_line(&mut client_reader).await;
    assert_eq!(list_resp["id"], json!(2));
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    assert!(tools.iter().any(|t| t["name"] == "pamu_list_agents"));

    write_json_line(
        &mut client_write,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "pamu_list_agents", "arguments": {} }
        }),
    )
    .await;
    let call_resp = read_json_line(&mut client_reader).await;
    assert_eq!(call_resp["id"], json!(3));
    assert!(call_resp.get("result").is_some());

    drop(client_write);
    bridge_task
        .await
        .expect("bridge task join")
        .expect("bridge clean EOF");
    fixture.host.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `LocalPipeServer` surfaces controlled keyring/vault errors as actionable JSON-RPC
/// `-32000` replies, caps oversized unterminated degraded lines without unbounded allocation,
/// and automatically resumes full MCP serving once `clear_vault_error()` is invoked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_pipe_surfaces_controlled_vault_error_caps_lines_and_recovers_after_clear() {
    use pamu_platform::local_ipc::LocalIpcStream;

    use crate::{
        host_store::secrets::SecretStoreError,
        lifecycle::startup::{HostStartupError, Startup},
        mcp_host::LocalPipeServer,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let startup = Startup::default();
    let error_id = Uuid::new_v4();
    let vault_err =
        HostStartupError::from_secret_store_error(&SecretStoreError::KeyringUnavailable, error_id);
    startup.set_vault_error(Some(vault_err.clone()));

    let endpoint =
        derive_local_ipc_endpoint("win.buktal.pamu.test", dir.path()).expect("derive endpoint");
    let ct = CancellationToken::new();
    let server = LocalPipeServer::start(
        endpoint.clone(),
        core,
        Some(startup.local_ipc_tracker()),
        ct.clone(),
    )
    .expect("start LocalPipeServer");

    // 1. Local pipe caller receives controlled keyring/vault JSON-RPC -32000 error.
    let stream = LocalIpcStream::connect(&endpoint)
        .await
        .expect("connect degraded local pipe");
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    write_json_line(&mut write_half, &initialize_json(11)).await;
    let err_resp = read_json_line(&mut reader).await;
    assert_eq!(err_resp["id"], json!(11));
    assert_eq!(err_resp["error"]["code"], json!(JSONRPC_DISCONNECTED_CODE));
    assert_eq!(
        err_resp["error"]["data"]["errorId"],
        json!(error_id.to_string())
    );
    assert!(
        err_resp["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("keyring"),
        "controlled vault error must mention keyring: {err_resp}"
    );
    drop(write_half);
    drop(reader);

    // 2. Oversized unterminated line (> 64 KiB) closes cleanly without allocating unbounded memory.
    let stream_big = LocalIpcStream::connect(&endpoint)
        .await
        .expect("connect for oversized line");
    let (read_big, mut write_big) = tokio::io::split(stream_big);
    let mut big_reader = BufReader::new(read_big);
    let chunk = vec![b'A'; 70 * 1024];
    let _ = write_big.write_all(&chunk).await;
    let _ = write_big.flush().await;
    let mut reply_line = String::new();
    let read_res = tokio::time::timeout(
        Duration::from_secs(2),
        big_reader.read_line(&mut reply_line),
    )
    .await
    .expect("server must drop oversized degraded stream promptly");
    assert!(
        matches!(read_res, Ok(0) | Err(_)),
        "oversized unterminated degraded stream must terminate without replying"
    );

    // 3. Clearing the vault error lets new local pipe connections negotiate normal MCP.
    startup.clear_vault_error();
    let healthy_stream = LocalIpcStream::connect(&endpoint)
        .await
        .expect("connect recovered local pipe");
    let (read_ok, mut write_ok) = tokio::io::split(healthy_stream);
    let mut ok_reader = BufReader::new(read_ok);
    write_json_line(&mut write_ok, &initialize_json(12)).await;
    let init_resp = read_json_line(&mut ok_reader).await;
    assert_eq!(init_resp["id"], json!(12));
    assert_eq!(init_resp["result"]["serverInfo"]["name"], json!("pamu"));

    server.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `run_http_ndjson_bridge` streams SSE `notifications/progress` frames incrementally
/// BEFORE the HTTP response closes AND forwards concurrent requests while a slow SSE call runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end streaming test sets up mock SSE server and verifies concurrent incremental progress heartbeats"
)]
async fn http_stdio_bridge_streams_sse_heartbeats_incrementally_and_runs_concurrent_requests() {
    use bytes::Bytes;
    use http::{Request, Response, StatusCode, header};
    use http_body::Frame;
    use http_body_util::{BodyExt, Full, StreamBody};
    use hyper::{body::Incoming, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;

    use crate::mcp_host::run_http_ndjson_bridge;

    let release_slow = Arc::new(tokio::sync::Notify::new());
    let release_for_srv = Arc::clone(&release_slow);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv_ct = CancellationToken::new();
    let accept_ct = srv_ct.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = accept_ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let release = Arc::clone(&release_for_srv);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let release = Arc::clone(&release);
                                async move {
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                                    let method = parsed["method"].as_str().unwrap_or("");
                                    if method == "slow_stream" {
                                        let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, std::convert::Infallible>>(4);
                                        let id = parsed["id"].clone();
                                        tokio::spawn(async move {
                                            let hb = json!({"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}});
                                            let _ = tx.send(Ok(Frame::data(Bytes::from(format!("data: {hb}\n\n"))))).await;
                                            release.notified().await;
                                            let done = json!({"jsonrpc":"2.0","id":id,"result":{"ok":true}});
                                            let _ = tx.send(Ok(Frame::data(Bytes::from(format!("data: {done}\n\n"))))).await;
                                        });
                                        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                                            rx.recv().await.map(|item| (item, rx))
                                        });
                                        return Ok::<_, std::convert::Infallible>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .header(header::CONTENT_TYPE, "text/event-stream")
                                                .body(BodyExt::boxed(StreamBody::new(stream)))
                                                .unwrap(),
                                        );
                                    }
                                    let resp = json!({"jsonrpc":"2.0","id":parsed["id"],"result":{"fast":true}});
                                    Ok::<_, std::convert::Infallible>(
                                        Response::builder()
                                            .status(StatusCode::OK)
                                            .header(header::CONTENT_TYPE, "application/json")
                                            .body(Full::new(Bytes::from(serde_json::to_vec(&resp).unwrap())).boxed())
                                            .unwrap(),
                                    )
                                }
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });

    let (mut client_w, bridge_r) = tokio::io::duplex(32 * 1024);
    let (bridge_w, client_r) = tokio::io::duplex(32 * 1024);
    let mut reader = BufReader::new(client_r);
    let url = format!("http://127.0.0.1:{port}/mcp");
    let bridge_task =
        tokio::spawn(async move { run_http_ndjson_bridge(bridge_r, bridge_w, url, None).await });

    // Start slow SSE request.
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":1,"method":"slow_stream"}),
    )
    .await;
    // Must receive the progress heartbeat immediately while HTTP response is still open!
    let hb = tokio::time::timeout(Duration::from_secs(2), read_json_line(&mut reader))
        .await
        .expect("SSE progress heartbeat must stream incrementally before EOF");
    assert_eq!(hb["method"], json!("notifications/progress"));

    // Send a concurrent fast call while `slow_stream` is still blocked; it must complete immediately.
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":2,"method":"fast_ping"}),
    )
    .await;
    let fast = tokio::time::timeout(Duration::from_secs(2), read_json_line(&mut reader))
        .await
        .expect("concurrent request must not block behind in-flight SSE stream");
    assert_eq!(fast["id"], json!(2));
    assert_eq!(fast["result"]["fast"], json!(true));

    // Unblock slow SSE stream and verify final response arrives cleanly.
    release_slow.notify_one();
    let final_resp = tokio::time::timeout(Duration::from_secs(2), read_json_line(&mut reader))
        .await
        .expect("final SSE response");
    assert_eq!(final_resp["id"], json!(1));
    assert_eq!(final_resp["result"]["ok"], json!(true));

    drop(client_w);
    srv_ct.cancel();
    bridge_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn http_stdio_bridge_does_not_deadlock_when_outbound_channel_fills_at_max_concurrency() {
    use bytes::Bytes;
    use http::{Request, Response, StatusCode, header};
    use http_body_util::{BodyExt, Full};
    use hyper::{body::Incoming, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;

    use crate::mcp_host::{MAX_INFLIGHT_PROXY_REQUESTS, run_http_ndjson_bridge};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv_ct = CancellationToken::new();
    let accept_ct = srv_ct.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = accept_ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| async move {
                                let body = req.into_body().collect().await.unwrap().to_bytes();
                                let parsed: Value = serde_json::from_slice(&body).unwrap();
                                let id = parsed["id"].clone();
                                let mut payload = String::new();
                                for step in 1..=3 {
                                    let frame = json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": { "step": step }
                                    });
                                    payload.push_str(&format!("data: {frame}\n\n"));
                                }
                                Ok::<_, std::convert::Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "text/event-stream")
                                        .body(Full::new(Bytes::from(payload)).boxed())
                                        .unwrap(),
                                )
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });

    let total_requests = MAX_INFLIGHT_PROXY_REQUESTS + 8;
    let expected_frames = total_requests * 3;
    let (mut client_w, bridge_r) = tokio::io::duplex(256 * 1024);
    let (bridge_w, client_r) = tokio::io::duplex(256 * 1024);
    let mut reader = BufReader::new(client_r);
    let url = format!("http://127.0.0.1:{port}/mcp");
    let bridge_task =
        tokio::spawn(async move { run_http_ndjson_bridge(bridge_r, bridge_w, url, None).await });

    let write_task = tokio::spawn(async move {
        for i in 1..=total_requests {
            write_json_line(
                &mut client_w,
                &json!({"jsonrpc":"2.0","id":i,"method":"burst"}),
            )
            .await;
        }
        drop(client_w);
    });

    let received = tokio::time::timeout(Duration::from_secs(5), async {
        let mut count = 0usize;
        for _ in 0..expected_frames {
            let _ = read_json_line(&mut reader).await;
            count += 1;
        }
        count
    })
    .await
    .expect("bridge must drain outbound channel while acquiring permits instead of deadlocking");
    assert_eq!(received, expected_frames);

    write_task.await.unwrap();
    srv_ct.cancel();
    bridge_task.await.unwrap().unwrap();
}

#[tokio::test]
async fn bridge_replay_handshake_respects_short_reconnect_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let endpoint = derive_local_ipc_endpoint("pamu-test-deadline", dir.path()).unwrap();
    let mut listener = LocalIpcListener::bind(&endpoint).unwrap();
    let hold_stalled = CancellationToken::new();
    let hold_for_srv = hold_stalled.clone();

    let server_task = tokio::spawn(async move {
        // First connection: complete initialize then drop the pipe immediately.
        let stream1 = listener.accept().await.unwrap();
        let (r1, mut w1) = tokio::io::split(stream1);
        let mut r1 = BufReader::new(r1);
        let _init = read_json_line(&mut r1).await;
        write_json_line(
            &mut w1,
            &json!({"jsonrpc":"2.0","id":1,"result":{"ok":true}}),
        )
        .await;
        let _initialized = read_json_line(&mut r1).await;
        drop(r1);
        drop(w1);

        // Second connection: accept reconnect and stall without answering the replayed initialize.
        let _stalled_stream = listener.accept().await.unwrap();
        hold_for_srv.cancelled().await;
    });

    let (mut client_w, bridge_r) = tokio::io::duplex(16 * 1024);
    let (bridge_w, client_r) = tokio::io::duplex(16 * 1024);
    let mut reader = BufReader::new(client_r);
    let config = BridgeConnectConfig {
        connect_timeout: Duration::from_millis(250),
        backoff_initial: Duration::from_millis(20),
        backoff_max: Duration::from_millis(50),
    };
    let ep_for_bridge = endpoint.clone();
    let bridge_task = tokio::spawn(async move {
        run_ndjson_bridge(bridge_r, bridge_w, ep_for_bridge, config, || Ok(())).await
    });

    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
    )
    .await;
    let init_resp = read_json_line(&mut reader).await;
    assert_eq!(init_resp["id"], json!(1));
    let disconnect_started = Instant::now();
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await;

    let res = tokio::time::timeout(Duration::from_secs(2), bridge_task)
        .await
        .expect("handshake replay must honor short reconnect deadline instead of waiting 15 s")
        .unwrap();
    let err = res.expect_err("stalled handshake replay must fail with TimedOut");
    assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    assert!(
        disconnect_started.elapsed() < Duration::from_secs(2),
        "elapsed {:?} exceeded short reconnect deadline",
        disconnect_started.elapsed()
    );

    hold_stalled.cancel();
    let _ = server_task.await;
}

/// Shared slot holding the active legacy SSE server-push channel for bidirectional tests.
type SsePushSlot = Arc<
    tokio::sync::Mutex<
        Option<
            tokio::sync::mpsc::Sender<
                Result<http_body::Frame<bytes::Bytes>, std::convert::Infallible>,
            >,
        >,
    >,
>;

/// Spawns a Streamable HTTP mock server whose `tools/call` emits an SSE `elicitation/create`
/// and waits for a concurrent client POST delivering the elicitation reply.
async fn spawn_http_elicitation_mock_server(ct: CancellationToken) -> u16 {
    use bytes::Bytes;
    use http::{Request, Response, StatusCode, header};
    use http_body::Frame;
    use http_body_util::{BodyExt, Full, StreamBody};
    use hyper::{body::Incoming, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use tokio::sync::{Mutex, oneshot};

    let pending_reply: Arc<Mutex<Option<oneshot::Sender<Value>>>> = Arc::new(Mutex::new(None));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let slot = Arc::clone(&pending_reply);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let slot = Arc::clone(&slot);
                                async move {
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                                    if parsed.get("method").and_then(Value::as_str) == Some("tools/call") {
                                        let call_id = parsed["id"].clone();
                                        let (tx, rx) = oneshot::channel::<Value>();
                                        *slot.lock().await = Some(tx);
                                        let (sse_tx, sse_rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, std::convert::Infallible>>(4);
                                        tokio::spawn(async move {
                                            let elicit = json!({"jsonrpc":"2.0","id":99,"method":"elicitation/create","params":{"message":"Confirm?"}});
                                            let _ = sse_tx.send(Ok(Frame::data(Bytes::from(format!("data: {elicit}\n\n"))))).await;
                                            let answer = rx.await.unwrap();
                                            let done = json!({"jsonrpc":"2.0","id":call_id,"result":{"answered":answer}});
                                            let _ = sse_tx.send(Ok(Frame::data(Bytes::from(format!("data: {done}\n\n"))))).await;
                                        });
                                        return Ok::<_, std::convert::Infallible>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .header(header::CONTENT_TYPE, "text/event-stream")
                                                .body(BodyExt::boxed(StreamBody::new(tokio_stream_from_mpsc(sse_rx))))
                                                .unwrap(),
                                        );
                                    }
                                    if parsed.get("id") == Some(&json!(99)) {
                                        if let Some(tx) = slot.lock().await.take() {
                                            let _ = tx.send(parsed["result"].clone());
                                        }
                                        return Ok(Response::builder()
                                            .status(StatusCode::ACCEPTED)
                                            .body(Full::new(Bytes::new()).boxed())
                                            .unwrap());
                                    }
                                    Ok(Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/json")
                                        .body(Full::new(Bytes::from(json!({"jsonrpc":"2.0","id":parsed["id"],"result":{}}).to_string())).boxed())
                                        .unwrap())
                                }
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });
    port
}

/// Spawns a legacy SSE mock server whose POST `tools/call` pushes `elicitation/create` over GET SSE
/// and holds the POST response until a concurrent POST delivers the elicitation reply.
async fn spawn_sse_elicitation_mock_server(ct: CancellationToken) -> u16 {
    use bytes::Bytes;
    use http::{Method, Request, Response, StatusCode, header};
    use http_body::Frame;
    use http_body_util::{BodyExt, Full, StreamBody};
    use hyper::{body::Incoming, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use tokio::sync::{Mutex, oneshot};

    let reply_slot: Arc<Mutex<Option<oneshot::Sender<Value>>>> = Arc::new(Mutex::new(None));
    let push_slot: SsePushSlot = Arc::new(Mutex::new(None));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let (reply_slot, push_slot) = (Arc::clone(&reply_slot), Arc::clone(&push_slot));
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let (reply_slot, push_slot) = (Arc::clone(&reply_slot), Arc::clone(&push_slot));
                                async move {
                                    if req.method() == Method::GET {
                                        let (tx, rx) = tokio::sync::mpsc::channel(8);
                                        let _ = tx.send(Ok(Frame::data(Bytes::from("event: endpoint\ndata: /message\n\n")))).await;
                                        *push_slot.lock().await = Some(tx);
                                        return Ok::<_, std::convert::Infallible>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .header(header::CONTENT_TYPE, "text/event-stream")
                                                .body(BodyExt::boxed(StreamBody::new(tokio_stream_from_mpsc(rx))))
                                                .unwrap(),
                                        );
                                    }
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                                    if parsed.get("method").and_then(Value::as_str) == Some("tools/call") {
                                        let call_id = parsed["id"].clone();
                                        let (tx, rx) = oneshot::channel::<Value>();
                                        *reply_slot.lock().await = Some(tx);
                                        if let Some(push) = push_slot.lock().await.clone() {
                                            let elicit = json!({"jsonrpc":"2.0","id":77,"method":"elicitation/create","params":{}});
                                            let _ = push.send(Ok(Frame::data(Bytes::from(format!("event: message\ndata: {elicit}\n\n"))))).await;
                                        }
                                        let ans = rx.await.unwrap();
                                        let done = json!({"jsonrpc":"2.0","id":call_id,"result":{"via_sse":ans}});
                                        return Ok(Response::builder()
                                            .status(StatusCode::OK)
                                            .header(header::CONTENT_TYPE, "application/json")
                                            .body(Full::new(Bytes::from(done.to_string())).boxed())
                                            .unwrap());
                                    }
                                    if parsed.get("id") == Some(&json!(77))
                                        && let Some(tx) = reply_slot.lock().await.take()
                                    {
                                        let _ = tx.send(parsed["result"].clone());
                                    }
                                    Ok(Response::builder()
                                        .status(StatusCode::ACCEPTED)
                                        .body(Full::new(Bytes::new()).boxed())
                                        .unwrap())
                                }
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn compat_shim_http_and_sse_handle_concurrent_elicitation_without_deadlock() {
    use crate::mcp_host::compat_shim::run_http_compat_shim;
    use crate::mcp_host::compat_shim_sse::run_sse_compat_shim;

    // 1) Streamable HTTP compat shim: concurrent elicitation reply resolves SSE tools/call.
    let http_ct = CancellationToken::new();
    let http_port = spawn_http_elicitation_mock_server(http_ct.clone()).await;
    let (mut client_w, shim_r) = tokio::io::duplex(64 * 1024);
    let (shim_w, client_r) = tokio::io::duplex(64 * 1024);
    let mut reader = BufReader::new(client_r);
    let http_url = format!("http://127.0.0.1:{http_port}/mcp");
    let http_shim_task =
        tokio::spawn(async move { run_http_compat_shim(shim_r, shim_w, &http_url, &[]).await });

    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"demo"}}),
    )
    .await;
    let elicit = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("must receive elicitation/create without deadlock");
    assert_eq!(elicit["method"], "elicitation/create");
    assert_eq!(elicit["id"], json!(99));
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":99,"result":{"action":"accept"}}),
    )
    .await;
    let final_res = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("must finish tools/call after concurrent elicitation response");
    assert_eq!(final_res["id"], json!(1));
    assert_eq!(final_res["result"]["answered"]["action"], "accept");
    drop(client_w);
    http_ct.cancel();
    http_shim_task.await.unwrap().unwrap();

    // 2) Legacy SSE compat shim: concurrent elicitation reply resolves blocked POST tools/call.
    let sse_ct = CancellationToken::new();
    let sse_port = spawn_sse_elicitation_mock_server(sse_ct.clone()).await;
    let (mut sse_client_w, sse_shim_r) = tokio::io::duplex(64 * 1024);
    let (sse_shim_w, sse_client_r) = tokio::io::duplex(64 * 1024);
    let mut sse_reader = BufReader::new(sse_client_r);
    let sse_url = format!("http://127.0.0.1:{sse_port}/sse");
    let sse_shim_task =
        tokio::spawn(
            async move { run_sse_compat_shim(sse_shim_r, sse_shim_w, &sse_url, &[]).await },
        );

    write_json_line(
        &mut sse_client_w,
        &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"demo"}}),
    )
    .await;
    let sse_elicit = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut sse_reader))
        .await
        .expect("SSE shim must emit elicitation/create while POST is in flight");
    assert_eq!(sse_elicit["id"], json!(77));
    write_json_line(
        &mut sse_client_w,
        &json!({"jsonrpc":"2.0","id":77,"result":{"confirmed":true}}),
    )
    .await;
    let sse_done = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut sse_reader))
        .await
        .expect("SSE shim must resolve blocked POST once concurrent elicitation reply lands");
    assert_eq!(sse_done["id"], json!(2));
    assert_eq!(sse_done["result"]["via_sse"]["confirmed"], json!(true));
    drop(sse_client_w);
    sse_ct.cancel();
    sse_shim_task.await.unwrap().unwrap();
}

/// Converts an `mpsc::Receiver` into a `futures_util::Stream` for test HTTP streaming bodies.
fn tokio_stream_from_mpsc<T: Send + 'static>(
    rx: tokio::sync::mpsc::Receiver<T>,
) -> impl futures_util::Stream<Item = T> + Send + 'static {
    futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

/// Counters and mutable active session ID for the HTTP 404 session-recovery mock server.
struct Session404MockState {
    init_count: Arc<std::sync::atomic::AtomicUsize>,
    initialized_count: Arc<std::sync::atomic::AtomicUsize>,
    tool_call_execs: Arc<std::sync::atomic::AtomicUsize>,
    active_sid: Arc<std::sync::Mutex<String>>,
}

/// Spawns a mock Streamable HTTP server that issues sequential `sid-N` session IDs and returns
/// HTTP 404 whenever `mcp-session-id` does not match `active_sid`.
async fn spawn_404_recovery_mock_server(ct: CancellationToken) -> (u16, Session404MockState) {
    use bytes::Bytes;
    use http::{Request, Response, StatusCode, header};
    use http_body_util::{BodyExt, Full};
    use hyper::{body::Incoming, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let state = Session404MockState {
        init_count: Arc::new(AtomicUsize::new(0)),
        initialized_count: Arc::new(AtomicUsize::new(0)),
        tool_call_execs: Arc::new(AtomicUsize::new(0)),
        active_sid: Arc::new(std::sync::Mutex::new(String::new())),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (init_c, inited_c, tool_c, sid_box) = (
        Arc::clone(&state.init_count),
        Arc::clone(&state.initialized_count),
        Arc::clone(&state.tool_call_execs),
        Arc::clone(&state.active_sid),
    );
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let (init_c, inited_c, tool_c, sid_box) = (
                            Arc::clone(&init_c), Arc::clone(&inited_c), Arc::clone(&tool_c), Arc::clone(&sid_box)
                        );
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let (init_c, inited_c, tool_c, sid_box) = (
                                    Arc::clone(&init_c), Arc::clone(&inited_c), Arc::clone(&tool_c), Arc::clone(&sid_box)
                                );
                                async move {
                                    let presented_sid = req.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                                    let method = parsed.get("method").and_then(Value::as_str).unwrap_or("");
                                    if method == "initialize" {
                                        tokio::time::sleep(Duration::from_millis(40)).await;
                                        let n = init_c.fetch_add(1, Ordering::SeqCst) + 1;
                                        let new_sid = format!("sid-{n}");
                                        *sid_box.lock().unwrap() = new_sid.clone();
                                        let payload = json!({"jsonrpc":"2.0","id":parsed["id"],"result":{"protocolVersion":"2025-11-25"}});
                                        return Ok::<_, std::convert::Infallible>(
                                            Response::builder()
                                                .status(StatusCode::OK)
                                                .header(header::CONTENT_TYPE, "application/json")
                                                .header("mcp-session-id", new_sid)
                                                .body(Full::new(Bytes::from(payload.to_string())).boxed())
                                                .unwrap(),
                                        );
                                    }
                                    let expected = sid_box.lock().unwrap().clone();
                                    if presented_sid.as_deref() != Some(expected.as_str()) {
                                        return Ok(Response::builder()
                                            .status(StatusCode::NOT_FOUND)
                                            .body(Full::new(Bytes::from_static(b"Session not found")).boxed())
                                            .unwrap());
                                    }
                                    if method == "notifications/initialized" {
                                        inited_c.fetch_add(1, Ordering::SeqCst);
                                        return Ok(Response::builder().status(StatusCode::ACCEPTED).body(Full::new(Bytes::new()).boxed()).unwrap());
                                    }
                                    let payload = if method == "tools/call" {
                                        let execs = tool_c.fetch_add(1, Ordering::SeqCst) + 1;
                                        json!({"jsonrpc":"2.0","id":parsed["id"],"result":{"execs":execs,"sid":expected}})
                                    } else {
                                        json!({"jsonrpc":"2.0","id":parsed["id"],"result":{"tools":[],"sid":expected}})
                                    };
                                    Ok(Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/json")
                                        .body(Full::new(Bytes::from(payload.to_string())).boxed())
                                        .unwrap())
                                }
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });
    (port, state)
}

/// Runs the full HTTP 404 single-flight re-handshake scenario against either `compat_shim` or `http_stdio_bridge`.
async fn run_404_recovery_scenario(use_compat_shim: bool) {
    use crate::mcp_host::compat_shim::run_http_compat_shim;
    use crate::mcp_host::run_http_ndjson_bridge;
    use std::sync::atomic::Ordering;

    let ct = CancellationToken::new();
    let (port, mock) = spawn_404_recovery_mock_server(ct.clone()).await;
    let (mut client_w, bridge_r) = tokio::io::duplex(64 * 1024);
    let (bridge_w, client_r) = tokio::io::duplex(64 * 1024);
    let mut reader = BufReader::new(client_r);
    let url = format!("http://127.0.0.1:{port}/mcp");
    let task = if use_compat_shim {
        tokio::spawn(async move { run_http_compat_shim(bridge_r, bridge_w, &url, &[]).await })
    } else {
        tokio::spawn(async move { run_http_ndjson_bridge(bridge_r, bridge_w, url, None).await })
    };

    write_json_line(&mut client_w, &initialize_json(1)).await;
    assert_eq!(read_json_line(&mut reader).await["id"], json!(1));
    write_json_line(&mut client_w, &initialized_json()).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(mock.init_count.load(Ordering::SeqCst), 1);
    assert_eq!(mock.initialized_count.load(Ordering::SeqCst), 1);

    // Expire `sid-1` and fire two concurrent `tools/call` requests: single-flight re-init runs once, neither replays.
    *mock.active_sid.lock().unwrap() = "expired".to_string();
    for id in [10, 11] {
        write_json_line(
            &mut client_w,
            &json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"write_op"}}),
        )
        .await;
    }
    let r1 = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("first 404 tools/call response");
    let r2 = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("second 404 tools/call response");
    assert_eq!(r1["error"]["code"], json!(JSONRPC_DISCONNECTED_CODE));
    assert_eq!(r2["error"]["code"], json!(JSONRPC_DISCONNECTED_CODE));
    assert_eq!(mock.tool_call_execs.load(Ordering::SeqCst), 0);
    assert_eq!(mock.init_count.load(Ordering::SeqCst), 2);
    assert_eq!(mock.initialized_count.load(Ordering::SeqCst), 2);

    // Subsequent `tools/call` immediately succeeds on `sid-2`.
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"write_op"}}),
    )
    .await;
    let ok_call = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("post-reinit tools/call succeeds");
    assert_eq!(ok_call["id"], json!(12));
    assert_eq!(ok_call["result"]["sid"], json!("sid-2"));
    assert_eq!(mock.tool_call_execs.load(Ordering::SeqCst), 1);

    // Expire `sid-2` and send read-only `tools/list` -> recovers seamlessly on `sid-3`.
    *mock.active_sid.lock().unwrap() = "expired-2".to_string();
    write_json_line(
        &mut client_w,
        &json!({"jsonrpc":"2.0","id":13,"method":"tools/list"}),
    )
    .await;
    let ok_list = tokio::time::timeout(Duration::from_secs(3), read_json_line(&mut reader))
        .await
        .expect("read-only tools/list recovers automatically");
    assert_eq!(ok_list["id"], json!(13));
    assert_eq!(ok_list["result"]["sid"], json!("sid-3"));
    assert_eq!(mock.init_count.load(Ordering::SeqCst), 3);

    drop(client_w);
    ct.cancel();
    task.await.unwrap().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_stdio_bridge_and_compat_shim_recover_from_session_404_single_flight_without_replaying_tool_calls()
 {
    run_404_recovery_scenario(false).await;
    run_404_recovery_scenario(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn internal_listener_a_aligns_session_idle_timeout_with_24h_internal_token_ttl() {
    use crate::mcp_host::{INTERNAL_TOKEN_IDLE_TTL, InternalHttpServer};

    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let ct = CancellationToken::new();
    let server = InternalHttpServer::start(core, ct.clone())
        .await
        .expect("start Listener A");
    assert_eq!(
        server.guard().idle_timeout(),
        INTERNAL_TOKEN_IDLE_TTL,
        "Listener A session idle timeout must align with 24h internal token TTL"
    );
    server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_guard_evicts_idle_passive_get_sse_after_zero_post_timeout_while_preserving_active_503()
 {
    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token = generate_high_entropy_token();
    verifier.insert_token(&token);

    let mut cfg =
        SessionAuthGuardConfig::for_host_policy(HostAllowlistPolicy::Loopback { port: 0 });
    cfg.max_sessions = 1;
    cfg.idle_timeout = Duration::from_millis(140);

    let ct = CancellationToken::new();
    let server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        Some(cfg),
        ct.clone(),
    )
    .await
    .expect("start server");
    let url = server.status().url.clone();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Open 1 session with a passive GET SSE stream (zero active POSTs).
    let (sid1, mut sse1) = open_primed_sse_session(&client, &url, &token).await;

    // Immediately (before idle_timeout elapses), a 2nd session must fail with 503.
    let (full_status, _, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(
        full_status,
        reqwest::StatusCode::SERVICE_UNAVAILABLE,
        "non-expired active SSE sessions at capacity must still return 503"
    );

    // Wait past idle_timeout with zero POSTs; `reserve_session_slot` evicts the expired passive SSE
    // session, severs `sse1`, and admits a fresh session cleanly.
    tokio::time::sleep(Duration::from_millis(220)).await;
    let (admitted_status, sid2, _) = http_initialize_session(&client, &url, Some(&token)).await;
    assert_eq!(
        admitted_status,
        reqwest::StatusCode::OK,
        "expired passive GET SSE session with zero active POSTs must be evicted"
    );
    assert_ne!(sid2.as_deref(), Some(sid1.as_str()));

    let severed = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(_)) = sse1.chunk().await {}
    })
    .await;
    assert!(
        severed.is_ok(),
        "evicted passive SSE stream must close promptly"
    );

    server.shutdown(Duration::from_secs(2)).await;
}

/// Sends one raw HTTP `POST /mcp` initialize request with explicit `Host`, optional `Bearer`
/// token, and optional `Origin` header, returning the HTTP status code.
async fn send_mcp_init_with_host(
    port: u16,
    host: &str,
    bearer: Option<&str>,
    origin: Option<&str>,
    init_body: &str,
) -> u16 {
    let mut raw = format!("POST /mcp HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(origin) = origin {
        raw.push_str(&format!("Origin: {origin}\r\n"));
    }
    if let Some(token) = bearer {
        raw.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    raw.push_str(&format!(
        "Accept: application/json, text/event-stream\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{init_body}",
        init_body.len()
    ));
    send_raw_http_request(port, raw.as_bytes()).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn strong_auth_lan_allows_cgnat_and_restricted_lan_hostnames_after_bearer_only() {
    use std::net::Ipv4Addr;

    let dir = tempfile::tempdir().expect("tempdir");
    let core = standalone_mcp_core(dir.path());
    let verifier = Arc::new(MultiCredentialVerifier::default());
    let token = generate_high_entropy_token();
    verifier.insert_token(&token);
    let token_str: &str = &token;

    let ct = CancellationToken::new();
    let lan_server = ExternalHttpServer::start_with_verifier(
        Arc::clone(&core),
        LocalMcpHttpBindMode::Lan,
        None,
        Arc::clone(&verifier) as Arc<dyn CredentialVerifier>,
        None,
        ct.clone(),
    )
    .await
    .expect("start LAN server");
    let lan_port = lan_server.status().port;
    let init_body = initialize_json(1).to_string();
    let ts_suffix = ".ts.net";
    let cgnat_start = Ipv4Addr::new(100, 64, 0, 1).to_string();
    let cgnat_end = Ipv4Addr::new(100, 127, 255, 254).to_string();
    let cgnat_below = Ipv4Addr::new(100, 63, 255, 255).to_string();
    let cgnat_above = Ipv4Addr::new(100, 128, 0, 1).to_string();
    let tailnet_host = format!("dev.tailnet{ts_suffix}");

    // 1. Unauthenticated request returns 401; authenticated request with Origin returns 403.
    assert_eq!(
        send_mcp_init_with_host(lan_port, &cgnat_start, None, None, &init_body).await,
        401
    );
    assert_eq!(
        send_mcp_init_with_host(
            lan_port,
            &cgnat_start,
            Some(token_str),
            Some("https://evil.example"),
            &init_body
        )
        .await,
        403
    );

    // 2. Authenticated LAN allows RFC 6598 CGNAT and restricted LAN hostnames.
    for allowed_host in [
        cgnat_start.as_str(),
        cgnat_end.as_str(),
        "workstation",
        "my-mac.local",
        "router.lan",
        "service.internal",
        "nas.home.arpa",
        tailnet_host.as_str(),
    ] {
        assert_eq!(
            send_mcp_init_with_host(lan_port, allowed_host, Some(token_str), None, &init_body)
                .await,
            200,
            "authenticated LAN must allow Host '{allowed_host}'"
        );
    }

    // 3. Authenticated LAN rejects public domains, out-of-range IPs, and malformed labels.
    for blocked_host in [
        cgnat_below.as_str(),
        cgnat_above.as_str(),
        "8.8.8.8",
        "evil.example",
        "evil.local.com",
        "ts.net",
        "home.arpa",
        ".local",
        "foo..local",
        "-bad.local",
        "12345",
    ] {
        assert_eq!(
            send_mcp_init_with_host(lan_port, blocked_host, Some(token_str), None, &init_body)
                .await,
            403,
            "LAN must reject Host '{blocked_host}'"
        );
    }

    // 4. Strict Loopback mode continues to reject CGNAT, single-label, and `.local` hostnames.
    let lb_server = ExternalHttpServer::start_with_verifier(
        core,
        LocalMcpHttpBindMode::Loopback,
        None,
        verifier,
        None,
        ct.clone(),
    )
    .await
    .expect("start Loopback server");
    let lb_port = lb_server.status().port;
    for rejected_on_lb in [cgnat_start.as_str(), "workstation", "my-mac.local"] {
        assert_eq!(
            send_mcp_init_with_host(lb_port, rejected_on_lb, Some(token_str), None, &init_body)
                .await,
            403,
            "Loopback must reject Host '{rejected_on_lb}'"
        );
    }

    lan_server.shutdown(Duration::from_secs(2)).await;
    lb_server.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_external_http_cleans_up_old_listener_and_bound_port_on_auth_and_bind_failure() {
    let fixture = TestMcpFixture::new(true);
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_port = None;
        })
        .expect("enable loopback http");

    let initial = fixture
        .host
        .sync_external_http()
        .await
        .expect("start loopback http")
        .expect("running status");
    assert_eq!(fixture.host.external_bound_port(), Some(initial.port));

    // 1. Auth failure (dangling token ref in LAN mode) stops old listener and clears port state.
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Lan;
            cfg.local_mcp.http_auth_token_secret_ref =
                Some("sec_00000000000000000000000000000001".to_string());
        })
        .expect("switch to lan with dangling token ref");
    let auth_err = fixture
        .host
        .sync_external_http()
        .await
        .expect_err("LAN with missing vault token must fail");
    assert_eq!(auth_err, ExternalHttpError::AuthTokenUnavailable);
    assert!(fixture.host.external_http_status().await.is_none());
    assert_eq!(fixture.host.external_bound_port(), None);
    assert_eq!(
        fixture.host.last_external_http_error(),
        Some(ExternalHttpError::AuthTokenUnavailable)
    );

    // 2. Restart cleanly on Loopback, then trigger PortInUse bind failure -> cleans old listener & port.
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
            cfg.local_mcp.http_auth_token_secret_ref = None;
            cfg.local_mcp.http_port = None;
        })
        .expect("restore loopback");
    let restarted = fixture
        .host
        .sync_external_http()
        .await
        .expect("restart loopback")
        .expect("running status");
    assert_eq!(fixture.host.external_bound_port(), Some(restarted.port));

    let blocker = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let blocked_port = blocker.local_addr().unwrap().port();
    fixture
        .settings
        .update(|cfg| {
            cfg.local_mcp.http_port = Some(blocked_port);
        })
        .expect("point at occupied port");
    let bind_err = fixture
        .host
        .sync_external_http()
        .await
        .expect_err("occupied port must fail");
    assert_eq!(
        bind_err,
        ExternalHttpError::PortInUse { port: blocked_port }
    );
    assert!(fixture.host.external_http_status().await.is_none());
    assert_eq!(fixture.host.external_bound_port(), None);

    drop(blocker);
    fixture.host.shutdown(Duration::from_secs(2)).await;
}
