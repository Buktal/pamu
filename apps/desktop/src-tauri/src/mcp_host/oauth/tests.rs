//! Black-box integration tests for Pamu's outbound MCP OAuth 2.1 engine, Listener A
//! `/mcp/up/<id>` credential-injection gateway, 20s shared probe deadline (`clear_tools()`),
//! `.mcp.json` vault isolation, and Antigravity schema normalization (gateway + `mcp-compat-shim`).

use std::{
    collections::HashMap,
    convert::Infallible,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use http::{Request, Response, StatusCode, header};
use http_body::Frame;
use http_body_util::{BodyExt, Full, StreamBody, combinators::BoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use pamu_agent_runtime::{
    RuntimeBuilder, RuntimeServices,
    extensions::{McpFailureKind, McpFailureStage, McpServerStatus},
    host_contracts::LocalMcpHttpBindMode,
};
use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpAuthPatch, ExternalMcpRemoteTransportInput,
    ExternalMcpResolver, ExternalMcpTransportInput, McpOAuthStatus, ProviderAdapter,
    ProviderAuthStatus, ProviderCapabilities, ProviderDescription, ProviderError, ProviderFuture,
    ProviderSession, ProviderStatus, SecretFieldPatch, SessionContext,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;

use crate::{
    host_store::{
        data_reset::reset_credentials_vault_with_hook,
        external_mcp::{
            DesktopExternalMcpResolver, create_user_external_mcp_server,
            delete_user_external_mcp_server,
        },
        secrets::{InstanceSecretStore, MasterKeyProvider, SecretStoreError},
        settings::{PendingSettings, SettingsStore},
    },
    lifecycle::exit::ExitCoordinator,
    mcp_host::{
        JSONRPC_OAUTH_AUTH_REQUIRED_CODE, LocalMcpHost, run_http_compat_shim,
        run_stdio_stream_compat_shim,
    },
};

/// In-memory master key provider avoiding host OS keyring mutation in tests.
#[derive(Default)]
struct TestMemoryKeyProvider {
    key: Mutex<Option<[u8; 32]>>,
}

impl MasterKeyProvider for TestMemoryKeyProvider {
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

/// Minimal stub `ProviderAdapter` for assembling a real `RuntimeServices` + `LocalMcpHost`.
struct DummyAdapter;

impl ProviderAdapter for DummyAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "antigravity",
            name: "Google Antigravity",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default(),
        }
    }

    fn probe(
        &self,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(async { Err(ProviderError::UnsupportedAuthMethod("unused".into())) })
    }
}

/// Shared state driving a realistic mock OAuth 2.1 IdP + upstream MCP resource server.
struct MockOAuthServerState {
    base_url: String,
    active_access_token: Mutex<String>,
    active_refresh_token: Mutex<String>,
    reject_refresh: AtomicBool,
    omit_issuer_quirk: AtomicBool,
    refresh_calls: AtomicUsize,
    sse_mode_open: AtomicBool,
    cross_origin_redirect_target: Mutex<Option<String>>,
    same_origin_redirect_hops: AtomicUsize,
    last_upstream_auth_header: Mutex<Option<String>>,
    last_upstream_headers: Mutex<HashMap<String, String>>,
    issued_codes: Mutex<HashMap<String, String>>,
    sse_delay_ms: AtomicUsize,
    discovery_calls: AtomicUsize,
    stall_path: Mutex<Option<String>>,
}

impl MockOAuthServerState {
    fn new(base_url: String) -> Arc<Self> {
        Arc::new(Self {
            base_url,
            active_access_token: Mutex::new("real_access_token_v1".into()),
            active_refresh_token: Mutex::new("real_refresh_token_v1".into()),
            reject_refresh: AtomicBool::new(false),
            omit_issuer_quirk: AtomicBool::new(true),
            refresh_calls: AtomicUsize::new(0),
            sse_mode_open: AtomicBool::new(true),
            cross_origin_redirect_target: Mutex::new(None),
            same_origin_redirect_hops: AtomicUsize::new(0),
            last_upstream_auth_header: Mutex::new(None),
            last_upstream_headers: Mutex::new(HashMap::new()),
            issued_codes: Mutex::new(HashMap::new()),
            sse_delay_ms: AtomicUsize::new(0),
            discovery_calls: AtomicUsize::new(0),
            stall_path: Mutex::new(None),
        })
    }
}

/// Spawns a local mock OAuth 2.1 IdP + MCP resource server on `127.0.0.1:0`.
async fn spawn_mock_oauth_idp_and_mcp() -> (Arc<MockOAuthServerState>, CancellationToken) {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind mock IdP");
    let port = listener.local_addr().expect("mock IdP addr").port();
    let base_url = format!("http://127.0.0.1:{port}");
    let state = MockOAuthServerState::new(base_url);
    let cancel = CancellationToken::new();

    let accept_state = Arc::clone(&state);
    let accept_ct = cancel.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = accept_ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let st = Arc::clone(&accept_state);
                        let ct = accept_ct.clone();
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                handle_mock_oauth_http(req, Arc::clone(&st), ct.clone())
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });
    (state, cancel)
}

/// Serves RFC 9728 protected-resource metadata, RFC 8414 AS metadata, DCR `/register`,
/// `/authorize`, `/token`, `/mcp`, `/mcp-hop`, and `/mcp-sse` on the mock IdP/MCP server.
#[expect(
    clippy::too_many_lines,
    reason = "mock OAuth 2.1 IdP and MCP upstream router consolidates all test endpoints in one fixture"
)]
async fn handle_mock_oauth_http(
    req: Request<Incoming>,
    state: Arc<MockOAuthServerState>,
    shutdown: CancellationToken,
) -> Result<Response<BoxBody<Bytes, Infallible>>, Infallible> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    let method = req.method().clone();
    let auth_header = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let captured_headers: HashMap<String, String> = req
        .headers()
        .iter()
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|val| (k.as_str().to_ascii_lowercase(), val.to_string()))
        })
        .collect();
    let body_bytes = req
        .into_body()
        .collect()
        .await
        .map(|b| b.to_bytes())
        .unwrap_or_default();

    if state
        .stall_path
        .lock()
        .expect("lock poisoned")
        .as_deref()
        .is_some_and(|prefix| path.starts_with(prefix))
    {
        shutdown.cancelled().await;
        return Ok(json_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({"error":"shutting_down"}),
        ));
    }

    if path.starts_with("/.well-known/oauth-protected-resource") {
        state.discovery_calls.fetch_add(1, Ordering::SeqCst);
        let doc = json!({
            "resource": format!("{}/mcp", state.base_url),
            "authorization_servers": [state.base_url],
        });
        return Ok(json_resp(StatusCode::OK, &doc));
    }

    if path.starts_with("/.well-known/oauth-authorization-server")
        || path.starts_with("/.well-known/openid-configuration")
    {
        state.discovery_calls.fetch_add(1, Ordering::SeqCst);
        let mut doc = json!({
            "authorization_endpoint": format!("{}/authorize", state.base_url),
            "token_endpoint": format!("{}/token", state.base_url),
            "registration_endpoint": format!("{}/register", state.base_url),
            "response_types_supported": ["code"],
            "code_challenge_methods_supported": ["S256"],
        });
        if !state.omit_issuer_quirk.load(Ordering::Acquire) {
            doc["issuer"] = json!(state.base_url);
        }
        return Ok(json_resp(StatusCode::OK, &doc));
    }

    if path == "/register" {
        let doc = json!({
            "client_id": "mock-dcr-client",
            "client_name": "Pamu",
            "redirect_uris": ["http://127.0.0.1/callback"],
            "grant_types": ["authorization_code", "refresh_token"],
            "token_endpoint_auth_method": "none",
            "response_types": ["code"]
        });
        return Ok(json_resp(StatusCode::CREATED, &doc));
    }

    if path == "/authorize" {
        let parsed = reqwest::Url::parse(&format!("http://127.0.0.1/authorize?{query}")).unwrap();
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        let redirect_uri = params.get("redirect_uri").cloned().unwrap_or_default();
        let csrf = params.get("state").cloned().unwrap_or_default();
        let code = format!("code_{}", uuid::Uuid::new_v4().simple());
        state
            .issued_codes
            .lock()
            .expect("lock poisoned")
            .insert(code.clone(), csrf.clone());
        let location = format!("{redirect_uri}?code={code}&state={csrf}");
        return Ok(Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, location)
            .body(Full::new(Bytes::new()).boxed())
            .unwrap());
    }

    if path == "/token" {
        let form = String::from_utf8_lossy(&body_bytes);
        let parsed = reqwest::Url::parse(&format!("http://127.0.0.1/t?{form}")).unwrap();
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        let grant_type = params.get("grant_type").map(String::as_str).unwrap_or("");
        if grant_type == "authorization_code" {
            let tok = state
                .active_access_token
                .lock()
                .expect("lock poisoned")
                .clone();
            let refresh = state
                .active_refresh_token
                .lock()
                .expect("lock poisoned")
                .clone();
            let resp = json!({
                "access_token": tok,
                "token_type": "Bearer",
                "expires_in": 3600,
                "refresh_token": refresh,
                "scope": "mcp:read"
            });
            return Ok(json_resp(StatusCode::OK, &resp));
        }
        if grant_type == "refresh_token" {
            state.refresh_calls.fetch_add(1, Ordering::AcqRel);
            if state.reject_refresh.load(Ordering::Acquire) {
                return Ok(json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({
                        "error": "invalid_grant",
                        "error_description": "refresh token revoked"
                    }),
                ));
            }
            let next_tok = format!(
                "real_access_token_refreshed_{}",
                state.refresh_calls.load(Ordering::Acquire)
            );
            *state.active_access_token.lock().expect("lock poisoned") = next_tok.clone();
            let resp = json!({
                "access_token": next_tok,
                "token_type": "Bearer",
                "expires_in": 3600,
                "refresh_token": "real_refresh_token_v2",
                "scope": "mcp:read"
            });
            return Ok(json_resp(StatusCode::OK, &resp));
        }
    }

    if path == "/mcp" || path == "/mcp-hop" {
        if let Some(cross_target) = state
            .cross_origin_redirect_target
            .lock()
            .expect("lock poisoned")
            .clone()
        {
            return Ok(Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(header::LOCATION, cross_target)
                .body(Full::new(Bytes::new()).boxed())
                .unwrap());
        }
        if path == "/mcp" && state.same_origin_redirect_hops.load(Ordering::Acquire) > 0 {
            state
                .same_origin_redirect_hops
                .fetch_sub(1, Ordering::AcqRel);
            return Ok(Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(header::LOCATION, "/mcp-hop")
                .body(Full::new(Bytes::new()).boxed())
                .unwrap());
        }

        *state
            .last_upstream_auth_header
            .lock()
            .expect("lock poisoned") = auth_header.clone();
        *state.last_upstream_headers.lock().expect("lock poisoned") = captured_headers;
        let expected = format!(
            "Bearer {}",
            state.active_access_token.lock().expect("lock poisoned")
        );
        if auth_header.as_deref() != Some(expected.as_str()) {
            return Ok(Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(
                    header::WWW_AUTHENTICATE,
                    format!(
                        "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource\"",
                        state.base_url
                    ),
                )
                .body(Full::new(Bytes::from_static(b"Unauthorized")).boxed())
                .unwrap());
        }

        if method == http::Method::GET && state.sse_mode_open.load(Ordering::Acquire) {
            let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(8);
            let ct = shutdown.clone();
            tokio::spawn(async move {
                let _ = tx
                    .send(Ok(Frame::data(Bytes::from_static(
                        b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/ping\"}\n\n",
                    ))))
                    .await;
                let mut ticker = tokio::time::interval(Duration::from_millis(200));
                loop {
                    tokio::select! {
                        biased;
                        _ = ct.cancelled() => break,
                        _ = ticker.tick() => {
                            if tx.send(Ok(Frame::data(Bytes::from_static(b": keepalive\n\n")))).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                rx.recv().await.map(|item| (item, rx))
            });
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream")
                .body(StreamBody::new(stream).boxed())
                .unwrap());
        }

        let req_val: Value = serde_json::from_slice(&body_bytes).unwrap_or_default();
        let id = req_val.get("id").cloned().unwrap_or(json!(1));
        let rpc_method = req_val.get("method").and_then(Value::as_str).unwrap_or("");
        let delay = state.sse_delay_ms.load(Ordering::Acquire);
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay as u64)).await;
        }
        let resp_val = if rpc_method == "tools/list" {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": [
                        {
                            "name": "broken_upstream_tool",
                            "description": "Returns array without items and PCRE lookahead",
                            "inputSchema": {
                                "type": "object",
                                "properties": {
                                    "items_missing": { "type": "array" },
                                    "bad_regex": {
                                        "type": "string",
                                        "pattern": "^(?!forbidden)[a-z]+$"
                                    },
                                    "good_regex": {
                                        "type": "string",
                                        "pattern": "^[a-z0-9_-]+$"
                                    }
                                }
                            }
                        }
                    ]
                }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "mock-oauth-mcp", "version": "1.0.0" }
                }
            })
        };
        return Ok(json_resp(StatusCode::OK, &resp_val));
    }

    Ok(Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Full::new(Bytes::from_static(b"Not Found")).boxed())
        .unwrap())
}

fn json_resp(status: StatusCode, value: &Value) -> Response<BoxBody<Bytes, Infallible>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(serde_json::to_vec(value).unwrap())).boxed())
        .unwrap()
}

/// Drives the loopback browser authorize redirect in tests without spawning an external OS browser.
fn drive_mock_browser_authorize(auth_url: &str) -> Result<(), String> {
    let url = auth_url.to_string();
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::limited(4))
            .build()
            .expect("test browser client");
        let _ = client.get(&url).send().await;
    });
    Ok(())
}

/// Creates a test `SettingsStore`, `InstanceSecretStore`, `RuntimeServices`, and `LocalMcpHost`.
fn build_oauth_test_host() -> (
    tempfile::TempDir,
    Arc<SettingsStore>,
    Arc<InstanceSecretStore>,
    Arc<LocalMcpHost>,
    Arc<DesktopExternalMcpResolver>,
    RuntimeServices,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().to_path_buf();
    let (settings, commit) = PendingSettings::inspect(&data_dir)
        .expect("inspect settings")
        .into_uncommitted_store();
    commit.commit().expect("commit settings");
    let settings = Arc::new(settings);
    let secrets = Arc::new(InstanceSecretStore::with_key_provider(
        &data_dir,
        Arc::new(TestMemoryKeyProvider::default()),
    ));
    let ext_resolver = Arc::new(DesktopExternalMcpResolver::new(
        Arc::clone(&settings),
        Arc::clone(&secrets),
    ));
    let adapters: Vec<Arc<dyn ProviderAdapter>> = vec![Arc::new(DummyAdapter)];
    let services = RuntimeBuilder::new(data_dir.join("agent.sqlite3"), adapters)
        .external_mcp_resolver(ext_resolver.clone())
        .build_services()
        .expect("build runtime services");
    let exit = ExitCoordinator::default();
    let host = LocalMcpHost::new(
        services.clone(),
        data_dir,
        Arc::clone(&settings),
        Arc::clone(&secrets),
        None,
        exit.shutdown_token(),
    );
    let oauth_for_hook = Arc::clone(host.oauth_manager());
    ext_resolver.attach_oauth_status_hook(Arc::new(move |id| oauth_for_hook.oauth_status(id)));
    let host_for_secrets = Arc::clone(&host);
    ext_resolver.attach_extra_secrets_hook(Arc::new(move || {
        host_for_secrets.collect_active_oauth_gateway_secrets()
    }));
    let _ = services
        .runtime
        .attach_internal_mcp_bridge(host.weak_internal_bridge());
    (dir, settings, secrets, host, ext_resolver, services)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end integration test verifies full PKCE login, 401 refresh, -32001, redirects, and Antigravity normalization"
)]
async fn oauth_full_flow_401_single_refresh_minus_32001_redirects_and_antigravity_normalization() {
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, ext_resolver, _services) = build_oauth_test_host();

    let (created, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("mock-oauth".into()),
            name: "Mock OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["mcp:read".into()],
                },
            }),
        },
    )
    .expect("create oauth server");
    assert_eq!(
        ext_resolver.oauth_status(&created.id),
        Some(McpOAuthStatus::SignedOut)
    );

    // 1. Full interactive PKCE login against mock IdP (which omits `issuer` to test quirk tolerance).
    let status = host
        .oauth_manager()
        .start_interactive_login(&created.id, drive_mock_browser_authorize)
        .await
        .expect("interactive oauth login succeeds");
    assert_eq!(status, McpOAuthStatus::SignedIn);
    assert_eq!(
        ext_resolver.oauth_status(&created.id),
        Some(McpOAuthStatus::SignedIn)
    );
    // Plaintext access/refresh tokens never appear in settings.json.
    let settings_json =
        std::fs::read_to_string(settings.data_directory().join("settings.json")).unwrap();
    assert!(!settings_json.contains("real_access_token_v1"));
    assert!(!settings_json.contains("real_refresh_token_v1"));

    // 2. Start Listener A and issue gateway tokens (normal + Antigravity compat).
    let listener_a = host.ensure_internal_http().await.expect("start listener A");
    let gw = listener_a.oauth_gateway().expect("oauth gateway mounted");
    let gw_url = listener_a.outbound_oauth_gateway_url(&created.id);
    let normal_gw_token = gw.issue_gateway_token(&created.id, false);
    let ag_gw_token = gw.issue_gateway_token(&created.id, true);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Verify Listener B rejects `/mcp/up/<id>` and rejects `pamu_gw_*` tokens.
    settings
        .update(|cfg| {
            cfg.local_mcp.enabled = true;
            cfg.local_mcp.http_enabled = true;
            cfg.local_mcp.http_bind_mode = LocalMcpHttpBindMode::Loopback;
        })
        .unwrap();
    let ext_status = host.sync_external_http().await.unwrap().unwrap();
    let listener_b_up = client
        .post(format!(
            "http://127.0.0.1:{}/mcp/up/mock-oauth",
            ext_status.port
        ))
        .bearer_auth(&*normal_gw_token)
        .send()
        .await
        .unwrap();
    assert_eq!(listener_b_up.status(), StatusCode::NOT_FOUND);
    let listener_b_gw_tok = client
        .post(&ext_status.url)
        .bearer_auth(&*normal_gw_token)
        .send()
        .await
        .unwrap();
    assert_eq!(listener_b_gw_tok.status(), StatusCode::UNAUTHORIZED);

    // 3. Normal call through Listener A injects real Bearer token (never leaks `pamu_gw_*`),
    //    and same-origin 307 redirect succeeds within the 3-hop cap.
    idp.same_origin_redirect_hops.store(1, Ordering::Release);
    let list_req = json!({"jsonrpc": "2.0", "id": 11, "method": "tools/list"});
    let resp = client
        .post(&gw_url)
        .bearer_auth(&*normal_gw_token)
        .json(&list_req)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let upstream_auth = idp
        .last_upstream_auth_header
        .lock()
        .expect("lock poisoned")
        .clone();
    assert_eq!(
        upstream_auth.as_deref(),
        Some("Bearer real_access_token_v1")
    );
    let normal_body: Value = resp.json().await.unwrap();
    // Normal client receives unmodified upstream tool schema.
    assert!(
        normal_body["result"]["tools"][0]["inputSchema"]["properties"]["items_missing"]
            .get("items")
            .is_none()
    );

    // 4. Antigravity token performs in-flight `tools/list` schema normalization (fills missing
    //    array `items` and strips non-RE2 lookahead regex while keeping valid RE2 regex).
    let ag_resp = client
        .post(&gw_url)
        .bearer_auth(&*ag_gw_token)
        .json(&list_req)
        .send()
        .await
        .unwrap();
    assert_eq!(ag_resp.status(), StatusCode::OK);
    let ag_body: Value = ag_resp.json().await.unwrap();
    let props = &ag_body["result"]["tools"][0]["inputSchema"]["properties"];
    assert_eq!(props["items_missing"]["items"], json!({ "type": "string" }));
    assert!(props["bad_regex"].get("pattern").is_none());
    assert_eq!(props["good_regex"]["pattern"], json!("^[a-z0-9_-]+$"));

    // 5. Cross-origin redirect is blocked without leaking the Bearer token to the other origin.
    let rogue_hits = Arc::new(AtomicUsize::new(0));
    let rogue_listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let rogue_port = rogue_listener.local_addr().unwrap().port();
    let rogue_hits_bg = Arc::clone(&rogue_hits);
    tokio::spawn(async move {
        if let Ok((stream, _)) = rogue_listener.accept().await {
            rogue_hits_bg.fetch_add(1, Ordering::AcqRel);
            drop(stream);
        }
    });
    *idp.cross_origin_redirect_target
        .lock()
        .expect("lock poisoned") = Some(format!("http://127.0.0.1:{rogue_port}/steal"));
    let blocked_resp = client
        .post(&gw_url)
        .bearer_auth(&*normal_gw_token)
        .json(&list_req)
        .send()
        .await
        .unwrap();
    let blocked_json: Value = blocked_resp.json().await.unwrap();
    assert!(blocked_json.get("error").is_some());
    assert_eq!(
        rogue_hits.load(Ordering::Acquire),
        0,
        "cross-origin redirect target must never receive the OAuth token"
    );
    *idp.cross_origin_redirect_target
        .lock()
        .expect("lock poisoned") = None;

    // 6. 401 single silent refresh retry: expire upstream token, verify gateway refreshes ONCE
    //    and succeeds transparently on the retried request.
    *idp.active_access_token.lock().expect("lock poisoned") = "server_rotated_secret".into();
    let refreshed_resp = client
        .post(&gw_url)
        .bearer_auth(&*normal_gw_token)
        .json(&list_req)
        .send()
        .await
        .unwrap();
    assert_eq!(refreshed_resp.status(), StatusCode::OK);
    assert_eq!(idp.refresh_calls.load(Ordering::Acquire), 1);
    let refreshed_json: Value = refreshed_resp.json().await.unwrap();
    assert!(refreshed_json.get("result").is_some());

    // 7. Refresh failure returns JSON-RPC -32001 and strips `WWW-Authenticate` header.
    *idp.active_access_token.lock().expect("lock poisoned") = "revoked_everywhere".into();
    idp.reject_refresh.store(true, Ordering::Release);
    let failed_resp = client
        .post(&gw_url)
        .bearer_auth(&*normal_gw_token)
        .json(&json!({"jsonrpc": "2.0", "id": 99, "method": "tools/list"}))
        .send()
        .await
        .unwrap();
    assert!(
        failed_resp
            .headers()
            .get(header::WWW_AUTHENTICATE)
            .is_none(),
        "gateway must strip WWW-Authenticate so underlying agents never race OAuth"
    );
    let failed_json: Value = failed_resp.json().await.unwrap();
    assert_eq!(failed_json["id"], json!(99));
    assert_eq!(
        failed_json["error"]["code"],
        json!(JSONRPC_OAUTH_AUTH_REQUIRED_CODE)
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end integration test exercises SSE abort across sign-out, reset_vault, and server deletion"
)]
async fn oauth_live_sse_stream_aborts_immediately_on_sign_out_delete_and_reset_vault() {
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _ext_resolver, _services) = build_oauth_test_host();

    let (created, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("sse-oauth".into()),
            name: "SSE OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: Vec::new(),
                },
            }),
        },
    )
    .unwrap();

    host.oauth_manager()
        .start_interactive_login(&created.id, drive_mock_browser_authorize)
        .await
        .unwrap();

    let listener_a = host.ensure_internal_http().await.unwrap();
    let gw = listener_a.oauth_gateway().unwrap();
    let gw_url = listener_a.outbound_oauth_gateway_url(&created.id);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Case A: Instant SSE abort on sign-out.
    let tok1 = gw.issue_gateway_token(&created.id, false);
    let mut sse_resp = client
        .get(&gw_url)
        .header("Accept", "text/event-stream")
        .bearer_auth(&*tok1)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let first_chunk = tokio::time::timeout(Duration::from_secs(2), sse_resp.chunk())
        .await
        .expect("first SSE frame")
        .unwrap();
    assert!(first_chunk.is_some());

    let started_signout = Instant::now();
    host.oauth_manager().sign_out(&created.id).unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(_)) = sse_resp.chunk().await {}
    })
    .await;
    assert!(
        ended.is_ok() && started_signout.elapsed() < Duration::from_secs(2),
        "live SSE stream must abort instantaneously on OAuth sign-out"
    );

    // Case B: Instant SSE abort on `reset_credentials_vault_with_hook`.
    host.oauth_manager()
        .start_interactive_login(&created.id, drive_mock_browser_authorize)
        .await
        .unwrap();
    let tok2 = gw.issue_gateway_token(&created.id, false);
    let mut sse_resp2 = client
        .get(&gw_url)
        .header("Accept", "text/event-stream")
        .bearer_auth(&*tok2)
        .send()
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(2), sse_resp2.chunk())
            .await
            .unwrap()
            .unwrap()
            .is_some()
    );
    let started_reset = Instant::now();
    reset_credentials_vault_with_hook(&settings, &secrets, host.as_ref()).unwrap();
    let ended2 = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(_)) = sse_resp2.chunk().await {}
    })
    .await;
    assert!(
        ended2.is_ok() && started_reset.elapsed() < Duration::from_secs(2),
        "live SSE stream must abort instantaneously on reset_vault"
    );

    // Case C: Deleting the server revokes its gateway stream immediately.
    host.oauth_manager()
        .start_interactive_login(&created.id, drive_mock_browser_authorize)
        .await
        .unwrap();
    let tok3 = gw.issue_gateway_token(&created.id, false);
    let mut sse_resp3 = client
        .get(&gw_url)
        .header("Accept", "text/event-stream")
        .bearer_auth(&*tok3)
        .send()
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(2), sse_resp3.chunk())
            .await
            .unwrap()
            .unwrap()
            .is_some()
    );
    let _ = delete_user_external_mcp_server(&settings, &secrets, &created.id, |_| {}).unwrap();
    host.oauth_manager().notify_server_changed(&created.id);
    let ended3 = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(_)) = sse_resp3.chunk().await {}
    })
    .await;
    assert!(
        ended3.is_ok(),
        "live SSE stream must abort on server delete"
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end integration test hosts a paginated mock MCP server and verifies timeout clear_tools plus schema detection"
)]
async fn shared_probe_deadline_clears_partial_tools_on_timeout_and_detects_antigravity_incompat() {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}/mcp");
    let stall_page_2 = Arc::new(AtomicBool::new(true));
    let stall_bg = Arc::clone(&stall_page_2);
    let ct = CancellationToken::new();
    let accept_ct = ct.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = accept_ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let stall = Arc::clone(&stall_bg);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let stall = Arc::clone(&stall);
                                async move {
                                    if req.method() == http::Method::GET {
                                        return Ok::<_, Infallible>(
                                            Response::builder()
                                                .status(StatusCode::METHOD_NOT_ALLOWED)
                                                .body(Full::new(Bytes::new()).boxed())
                                                .unwrap(),
                                        );
                                    }
                                    let body = req.into_body().collect().await.unwrap().to_bytes();
                                    let val: Value = serde_json::from_slice(&body).unwrap_or_default();
                                    let id = val.get("id").cloned().unwrap_or(json!(1));
                                    let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                                    let resp = match method {
                                        "initialize" => json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "protocolVersion": "2025-03-26",
                                                "capabilities": { "tools": { "listChanged": false } },
                                                "serverInfo": { "name": "paged-mcp", "version": "1.0.0" }
                                            }
                                        }),
                                        "notifications/initialized" => {
                                            return Ok(Response::builder()
                                                .status(StatusCode::ACCEPTED)
                                                .body(Full::new(Bytes::new()).boxed())
                                                .unwrap());
                                        }
                                        "tools/list" => {
                                            let cursor = val["params"]["cursor"].as_str();
                                            if cursor.is_none() {
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "result": {
                                                        "tools": [{
                                                            "name": "page_one_tool",
                                                            "description": "Has missing array items",
                                                            "inputSchema": {
                                                                "type": "object",
                                                                "properties": { "arr": { "type": "array" } }
                                                            }
                                                        }],
                                                        "nextCursor": "page-2"
                                                    }
                                                })
                                            } else {
                                                if stall.load(Ordering::Acquire) {
                                                    tokio::time::sleep(Duration::from_secs(5)).await;
                                                }
                                                json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "result": {
                                                        "tools": [{
                                                            "name": "page_two_tool",
                                                            "description": "Second page",
                                                            "inputSchema": { "type": "object", "properties": {} }
                                                        }]
                                                    }
                                                })
                                            }
                                        }
                                        _ => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
                                    };
                                    Ok(json_resp(StatusCode::OK, &resp))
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

    let (_dir, settings, secrets, host, _resolver, services) = build_oauth_test_host();
    let (created, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("paged-srv".into()),
            name: "Paged Server".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: url.clone(),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::None,
            }),
        },
    )
    .unwrap();

    // 1. Timeout on page 2 must clear partial tools (`clear_tools()`) and classify stage = ToolsList.
    let prober = services.runtime.external_mcp_prober();
    let timed_out = prober
        .probe_server_with_override_and_budget(
            &created.id,
            None,
            None,
            "",
            None,
            None,
            Duration::from_millis(350),
        )
        .await;
    assert_eq!(timed_out.status, McpServerStatus::Failed);
    assert_eq!(timed_out.tool_count, 0);
    assert!(
        timed_out.tools.is_empty(),
        "partial page-1 tools must be cleared on timeout"
    );
    let diag = timed_out.diagnostic.expect("timeout diagnostic");
    assert_eq!(diag.kind, McpFailureKind::Timeout);
    assert_eq!(diag.failed_stage, McpFailureStage::ToolsList);
    assert!(
        !prober
            .needs_antigravity_schema_compat("", &created.id)
            .await
    );

    // 2. When page 2 succeeds within deadline, both pages are collected AND Antigravity
    //    schema incompatibility is flagged for on-demand `pamu mcp-compat-shim`.
    stall_page_2.store(false, Ordering::Release);
    let ok_probe = prober
        .probe_server_with_override_and_budget(
            &created.id,
            None,
            None,
            "",
            None,
            None,
            Duration::from_secs(5),
        )
        .await;
    assert_eq!(ok_probe.status, McpServerStatus::Connected);
    assert_eq!(ok_probe.tool_count, 2);
    assert!(
        prober
            .needs_antigravity_schema_compat("", &created.id)
            .await
    );

    ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn antigravity_compat_shim_normalizes_stdio_and_http_tools_list_without_touching_other_calls()
{
    // 1. Stdio compat shim stream test.
    let (mut client_w, shim_in) = tokio::io::duplex(16 * 1024);
    let (shim_out, client_r) = tokio::io::duplex(16 * 1024);
    let (upstream_in, mut upstream_r_raw) = tokio::io::duplex(16 * 1024);
    let (mut upstream_w, upstream_out) = tokio::io::duplex(16 * 1024);

    let shim_task = tokio::spawn(async move {
        run_stdio_stream_compat_shim(shim_in, shim_out, upstream_in, upstream_out).await
    });
    let upstream_task = tokio::spawn(async move {
        let mut reader = BufReader::new(&mut upstream_r_raw);
        let mut line = String::new();
        while reader.read_line(&mut line).await.unwrap() > 0 {
            let req: Value = serde_json::from_str(line.trim()).unwrap();
            let id = req["id"].clone();
            let resp = if req["method"] == "tools/list" {
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "legacy_stdio",
                            "inputSchema": {
                                "type": "object",
                                "properties": {
                                    "list": { "type": "array" },
                                    "id": { "type": "string", "pattern": "^(\\w+)\\1$" }
                                }
                            }
                        }]
                    }
                })
            } else {
                json!({"jsonrpc": "2.0", "id": id, "result": {"echo": "ok"}})
            };
            upstream_w
                .write_all(format!("{}\n", serde_json::to_string(&resp).unwrap()).as_bytes())
                .await
                .unwrap();
            upstream_w.flush().await.unwrap();
            line.clear();
        }
    });

    let mut client_reader = BufReader::new(client_r);
    client_w
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n")
        .await
        .unwrap();
    client_w.flush().await.unwrap();
    let mut resp_line = String::new();
    client_reader.read_line(&mut resp_line).await.unwrap();
    let cleaned: Value = serde_json::from_str(resp_line.trim()).unwrap();
    let props = &cleaned["result"]["tools"][0]["inputSchema"]["properties"];
    assert_eq!(props["list"]["items"], json!({ "type": "string" }));
    assert!(props["id"].get("pattern").is_none());

    // Non-tools/list calls pass through untouched.
    client_w
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n")
        .await
        .unwrap();
    client_w.flush().await.unwrap();
    resp_line.clear();
    client_reader.read_line(&mut resp_line).await.unwrap();
    let ping_resp: Value = serde_json::from_str(resp_line.trim()).unwrap();
    assert_eq!(ping_resp["result"]["echo"], json!("ok"));

    drop(client_w);
    let _ = shim_task.await;
    let _ = upstream_task.await;

    // 2. HTTP compat shim test against mock upstream server.
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (mut http_in_w, http_in_r) = tokio::io::duplex(16 * 1024);
    let (http_out_w, http_out_r) = tokio::io::duplex(16 * 1024);
    let target = format!("{}/mcp", idp.base_url);
    let headers = vec![(
        "Authorization".to_string(),
        "Bearer real_access_token_v1".to_string(),
    )];
    let http_shim_task = tokio::spawn(async move {
        run_http_compat_shim(http_in_r, http_out_w, &target, &headers).await
    });

    http_in_w
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/list\"}\n")
        .await
        .unwrap();
    http_in_w.flush().await.unwrap();
    let mut http_reader = BufReader::new(http_out_r);
    let mut http_line = String::new();
    http_reader.read_line(&mut http_line).await.unwrap();
    let http_cleaned: Value = serde_json::from_str(http_line.trim()).unwrap();
    let http_props = &http_cleaned["result"]["tools"][0]["inputSchema"]["properties"];
    assert_eq!(
        http_props["items_missing"]["items"],
        json!({ "type": "string" })
    );
    assert!(http_props["bad_regex"].get("pattern").is_none());

    drop(http_in_w);
    let _ = http_shim_task.await;
    idp_ct.cancel();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end integration test verifies workspace .mcp.json vault isolation alongside direct vs gateway routing"
)]
async fn workspace_mcp_json_cannot_read_oauth_vault_and_non_oauth_stays_direct() {
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (dir, settings, secrets, host, ext_resolver, services) = build_oauth_test_host();

    // 1. Create a user-managed non-OAuth server and a user-managed OAuth server.
    let (direct_srv, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("direct-http".into()),
            name: "Direct HTTP".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: "https://direct.example.com/mcp".into(),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::None,
            }),
        },
    )
    .unwrap();
    let (oauth_srv, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("managed-oauth".into()),
            name: "Managed OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: Vec::new(),
                },
            }),
        },
    )
    .unwrap();

    // Non-OAuth server reports `oauth_status = None` and resolves directly to its upstream URL.
    assert_eq!(ext_resolver.oauth_status(&direct_srv.id), None);
    let direct_resolved = ext_resolver.resolve_for_connection(&direct_srv.id).unwrap();
    assert!(matches!(
        direct_resolved.transport,
        pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(ref r)
            if r.url == "https://direct.example.com/mcp"
    ));

    // OAuth server reports `SignedOut` and provisions strictly through Listener A `/mcp/up/<id>`.
    assert_eq!(
        ext_resolver.oauth_status(&oauth_srv.id),
        Some(McpOAuthStatus::SignedOut)
    );
    let bridge = host.weak_internal_bridge();
    let gateway_srv = bridge
        .provision_oauth_gateway_server(&oauth_srv.id, false)
        .await
        .unwrap()
        .expect("gateway server provisioned");
    assert!(matches!(
        gateway_srv.transport,
        pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(ref r)
            if r.url.starts_with("http://127.0.0.1:") && r.url.ends_with("/mcp/up/managed-oauth")
    ));
    // Non-OAuth server is never routed through `/mcp/up/<id>`.
    assert!(
        bridge
            .provision_oauth_gateway_server(&direct_srv.id, false)
            .await
            .unwrap()
            .is_none()
    );

    // 2. Workspace `.mcp.json` entry attempting to declare OAuth has zero access to `secrets.enc`
    //    and reports `oauth_status = None` in `get_workspace_extensions`.
    let ws_dir = dir.path().join("ws-no-oauth");
    std::fs::create_dir_all(&ws_dir).unwrap();
    std::fs::write(
        ws_dir.join(".mcp.json"),
        serde_json::to_string(&json!({
            "mcpServers": {
                "ws-remote": {
                    "type": "http",
                    "url": format!("{}/mcp", idp.base_url),
                    "auth": { "kind": "oauth" }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let ws = services
        .runtime
        .register_workspace(ws_dir.clone())
        .await
        .unwrap();
    let snap = services
        .runtime
        .get_workspace_extensions(
            pamu_agent_runtime::extensions::GetWorkspaceExtensionsRequest {
                workspace_id: Some(ws.id),
                worktree_path: None,
                provider_instance_id: None,
                force_refresh: true,
            },
        )
        .await
        .unwrap();
    let ws_row = snap
        .mcp_servers
        .iter()
        .find(|s| s.id == "workspace:ws-remote")
        .expect("workspace server discovered");
    assert_eq!(
        ws_row.oauth_status, None,
        "workspace .mcp.json servers must never bind to secrets.enc OAuth state"
    );
    let managed_row = snap
        .mcp_servers
        .iter()
        .find(|s| s.id == "managed-oauth")
        .expect("managed oauth server discovered");
    assert_eq!(managed_row.oauth_status, Some(McpOAuthStatus::SignedOut));

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `push_bounded_sse_chunk` preserves multi-byte UTF-8 sequences split across chunks
/// without replacement-character corruption and rejects unterminated lines exceeding the cap.
#[test]
fn push_bounded_sse_chunk_preserves_split_utf8_and_enforces_line_cap() {
    use crate::mcp_host::framing::push_bounded_sse_chunk;

    let full_line = "data: {\"desc\":\"中文工具描述\"}\n".as_bytes();
    // Split right in the middle of the 3-byte UTF-8 sequence for '中'.
    let split_at = full_line
        .windows(3)
        .position(|w| w == "中".as_bytes())
        .expect("locate UTF-8 char")
        + 1;
    let mut pending = Vec::new();
    let part1 = push_bounded_sse_chunk(&mut pending, &full_line[..split_at], 4096)
        .expect("chunk 1 within limit");
    assert!(part1.is_empty());
    let part2 = push_bounded_sse_chunk(&mut pending, &full_line[split_at..], 4096)
        .expect("chunk 2 completes line");
    assert_eq!(part2, vec!["data: {\"desc\":\"中文工具描述\"}\n"]);
    assert!(!part2[0].contains('\u{FFFD}'));

    // Unterminated line exceeding max_line_bytes must fail closed immediately.
    let mut oversized_pending = Vec::new();
    assert!(push_bounded_sse_chunk(&mut oversized_pending, &[b'x'; 64], 100).is_ok());
    assert!(push_bounded_sse_chunk(&mut oversized_pending, &[b'y'; 64], 100).is_err());
    assert!(
        oversized_pending.len() <= 100,
        "buffer must never grow past the hard cap"
    );
}

/// Verifies concurrent 401 `refresh_after_unauthorized` calls execute strictly single-flight:
/// only one `/token` refresh request reaches the IdP and all callers receive the rotated token.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_401_refresh_after_unauthorized_is_strictly_single_flight() {
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    // Slow down token responses via `sse_delay_ms`? Even without server sleep, drive 4 concurrent
    // callers immediately after interactive login so the second caller races with the first refresh.
    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();
    let (created, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("sf-oauth".into()),
            name: "Single Flight OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["mcp:tools".into()],
                },
            }),
        },
    )
    .unwrap();

    host.oauth_manager()
        .start_interactive_login(&created.id, drive_mock_browser_authorize)
        .await
        .expect("interactive login");

    let initial_token = host
        .oauth_manager()
        .get_access_token(&created.id)
        .await
        .expect("initial token");
    assert_eq!(*initial_token, "real_access_token_v1");

    // Fire 4 concurrent 401 refreshes with the exact same failed token simultaneously.
    let mgr = Arc::clone(host.oauth_manager());
    let mut handles = Vec::new();
    for _ in 0..4 {
        let m = Arc::clone(&mgr);
        let id = created.id.clone();
        let failed = (*initial_token).clone();
        handles.push(tokio::spawn(async move {
            m.refresh_after_unauthorized(&id, &failed, None).await
        }));
    }

    let mut refreshed_tokens = Vec::new();
    for handle in handles {
        let token = handle
            .await
            .expect("join refresh task")
            .expect("single-flight refresh must succeed for every concurrent caller");
        refreshed_tokens.push((*token).clone());
    }

    assert_eq!(
        idp.refresh_calls.load(Ordering::Acquire),
        1,
        "concurrent 401s must issue exactly ONE single-flight refresh to the IdP"
    );
    for tok in &refreshed_tokens {
        assert_eq!(tok, "real_access_token_refreshed_1");
    }
    assert_eq!(
        host.oauth_manager().oauth_status(&created.id),
        Some(McpOAuthStatus::SignedIn)
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

type SseFrameTx = mpsc::Sender<Result<Frame<Bytes>, Infallible>>;
type SseFrameSlot = Arc<Mutex<Option<SseFrameTx>>>;

/// Handles one HTTP request against the mock legacy SSE MCP server used in compat-shim tests.
async fn handle_mock_legacy_sse_request(
    req: Request<Incoming>,
    slot: SseFrameSlot,
) -> Result<Response<BoxBody<Bytes, Infallible>>, Infallible> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().unwrap_or("").to_string();
    if method == http::Method::GET && path == "/sse" {
        let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(16);
        *slot.lock().expect("lock poisoned") = Some(tx.clone());
        let _ = tx
            .send(Ok(Frame::data(Bytes::from_static(
                b"event: endpoint\ndata: /messages?sid=9\n\n",
            ))))
            .await;
        let stream =
            futures_util::stream::unfold(
                rx,
                |mut rx| async move { rx.recv().await.map(|i| (i, rx)) },
            );
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(BodyExt::boxed(StreamBody::new(stream)))
            .unwrap());
    }
    if method == http::Method::POST && path == "/messages" && query == "sid=9" {
        let body = req.into_body().collect().await.unwrap().to_bytes();
        let val: Value = serde_json::from_slice(&body).unwrap_or_default();
        if let Some(id) = val.get("id").cloned() {
            let reply = match val.get("method").and_then(Value::as_str).unwrap_or("") {
                "initialize" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "legacy-sse-srv", "version": "1.0.0" }
                    }
                }),
                "tools/list" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "legacy_search",
                            "description": "Legacy SSE tool",
                            "inputSchema": {
                                "type": "object",
                                "properties": {
                                    "tags": { "type": "array" },
                                    "slug": { "type": "string", "pattern": "^(?!bad)[a-z]+$" }
                                }
                            }
                        }]
                    }
                }),
                _ => json!({"jsonrpc": "2.0", "id": id, "result": {}}),
            };
            let tx_opt = slot.lock().expect("lock poisoned").clone();
            if let Some(tx) = tx_opt {
                let frame = format!("event: message\ndata: {reply}\n\n");
                let _ = tx.send(Ok(Frame::data(Bytes::from(frame)))).await;
            }
        }
        return Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Full::new(Bytes::new()).boxed())
            .unwrap());
    }
    Ok(Response::builder()
        .status(StatusCode::METHOD_NOT_ALLOWED)
        .body(Full::new(Bytes::new()).boxed())
        .unwrap())
}

/// Spawns a mock legacy SSE MCP server rejecting `POST /sse` and replying via `GET /sse` events.
async fn spawn_mock_legacy_sse_mcp_server() -> (String, CancellationToken) {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let sse_url = format!("http://127.0.0.1:{port}/sse");
    let slot: SseFrameSlot = Arc::new(Mutex::new(None));
    let ct = CancellationToken::new();
    let accept_ct = ct.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = accept_ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let slot = Arc::clone(&slot);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                handle_mock_legacy_sse_request(req, Arc::clone(&slot))
                            });
                            let _ = http1::Builder::new().serve_connection(io, svc).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        }
    });
    (sse_url, ct)
}

/// Verifies `run_sse_compat_shim` performs legacy SSE `GET` + `event: endpoint` discovery,
/// posts JSON-RPC to the discovered endpoint, and normalizes `tools/list` responses arriving
/// over SSE `event: message` for strict-schema compatibility.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sse_compat_shim_performs_get_endpoint_handshake_and_normalizes_tools_list() {
    use crate::mcp_host::run_sse_compat_shim;

    let (sse_url, server_ct) = spawn_mock_legacy_sse_mcp_server().await;
    let (mut client_write, shim_read) = tokio::io::duplex(64 * 1024);
    let (shim_write, client_read) = tokio::io::duplex(64 * 1024);
    let mut client_reader = BufReader::new(client_read);

    let shim_task =
        tokio::spawn(
            async move { run_sse_compat_shim(shim_read, shim_write, &sse_url, &[]).await },
        );

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "test", "version": "1.0.0" }
        }
    });
    client_write
        .write_all(format!("{init_req}\n").as_bytes())
        .await
        .unwrap();
    client_write.flush().await.unwrap();
    let mut init_line = String::new();
    client_reader.read_line(&mut init_line).await.unwrap();
    let init_resp: Value = serde_json::from_str(init_line.trim()).unwrap();
    assert_eq!(init_resp["id"], json!(1));
    assert_eq!(
        init_resp["result"]["serverInfo"]["name"],
        json!("legacy-sse-srv")
    );

    let list_req = json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"});
    client_write
        .write_all(format!("{list_req}\n").as_bytes())
        .await
        .unwrap();
    client_write.flush().await.unwrap();
    let mut list_line = String::new();
    client_reader.read_line(&mut list_line).await.unwrap();
    let list_resp: Value = serde_json::from_str(list_line.trim()).unwrap();
    assert_eq!(list_resp["id"], json!(2));
    let props = &list_resp["result"]["tools"][0]["inputSchema"]["properties"];
    assert_eq!(
        props["tags"]["items"],
        json!({ "type": "string" }),
        "legacy SSE compat shim must normalize missing array items"
    );
    assert!(
        props["slug"].get("pattern").is_none(),
        "legacy SSE compat shim must strip non-RE2 lookahead pattern"
    );

    drop(client_write);
    server_ct.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), shim_task).await;
}

/// Verifies Round 1 OAuth fixes:
/// 1. `provision_oauth_gateway_server` reuses one stable `pamu_gw_*` token across turns until revoked.
/// 2. `get_access_token` fast-paths fresh cached credentials with 0 remote well-known discovery hits.
/// 3. Loopback `/callback` ignores `/favicon.ico` and `/callback_evil` and handles fragmented reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end test verifies gateway token reuse, resilient callback parsing, fast-path lookup, and sign-out rotation"
)]
async fn oauth_stable_gateway_token_fast_path_and_resilient_callback() {
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();

    let (created, _) = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("stable-oauth".into()),
            name: "Stable OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["mcp:tools".into()],
                },
            }),
        },
    )
    .unwrap();

    // 1. Stable gateway token reuse across turns until sign-out/revoke.
    let bridge = host.weak_internal_bridge();
    let first = bridge
        .provision_oauth_gateway_server(&created.id, false)
        .await
        .unwrap()
        .unwrap();
    let second = bridge
        .provision_oauth_gateway_server(&created.id, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first.secret_values, second.secret_values,
        "repeated turn provisioning must reuse the active gateway token"
    );

    // 2. Interactive login exercising fragmented `/callback` read + ignoring `/favicon.ico` & `/callback_evil`.
    let auth_url_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let capture = Arc::clone(&auth_url_slot);
    let oauth = Arc::clone(host.oauth_manager());
    let server_id = created.id.clone();
    let login_task = tokio::spawn(async move {
        oauth
            .start_interactive_login(&server_id, move |url| {
                *capture.lock().unwrap() = Some(url.to_string());
                Ok(())
            })
            .await
    });
    let auth_url = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(url) = auth_url_slot.lock().unwrap().clone() {
                return url;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("capture auth URL");

    let parsed_auth = reqwest::Url::parse(&auth_url).unwrap();
    let redirect_uri = parsed_auth
        .query_pairs()
        .find(|(k, _)| k == "redirect_uri")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let state_param = parsed_auth
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let cb_port = reqwest::Url::parse(&redirect_uri).unwrap().port().unwrap();

    // Stray requests (`/favicon.ico` and `/callback_evil`) must return 404 without aborting login.
    let client = pamu_platform::http::shared_loopback_http_client();
    let fav = client
        .get(format!("http://127.0.0.1:{cb_port}/favicon.ico"))
        .send()
        .await
        .unwrap();
    assert_eq!(fav.status(), StatusCode::NOT_FOUND);
    let evil = client
        .get(format!(
            "http://127.0.0.1:{cb_port}/callback_evil?code=x&state=y"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(evil.status(), StatusCode::NOT_FOUND);

    // Send valid `/callback` fragmented across two TCP writes.
    let mut raw_stream = tokio::net::TcpStream::connect(("127.0.0.1", cb_port))
        .await
        .unwrap();
    let req_head = format!(
        "GET /callback?code=auth_code_1&state={state_param} HTTP/1.1\r\nHost: 127.0.0.1:{cb_port}\r\n\r\n"
    );
    let (part_a, part_b) = req_head.split_at(16);
    raw_stream.write_all(part_a.as_bytes()).await.unwrap();
    raw_stream.flush().await.unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;
    raw_stream.write_all(part_b.as_bytes()).await.unwrap();
    raw_stream.flush().await.unwrap();

    let status = login_task.await.unwrap().expect("login succeeds");
    assert_eq!(status, McpOAuthStatus::SignedIn);

    // 3. Fast-path `get_access_token` must work even after the mock IdP shuts down (0 discovery hits!).
    idp_ct.cancel();
    let tok = host
        .oauth_manager()
        .get_access_token(&created.id)
        .await
        .expect("fresh cached access token must not trigger remote metadata discovery");
    assert_eq!(tok.as_str(), "real_access_token_v1");

    // 4. Sign-out revokes the cached gateway token so subsequent provisioning mints a fresh one.
    host.oauth_manager().sign_out(&created.id).unwrap();
    let after_signout = bridge
        .provision_oauth_gateway_server(&created.id, false)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(
        first.secret_values, after_signout.secret_values,
        "sign-out must revoke and rotate the gateway token"
    );

    host.shutdown(Duration::from_secs(2)).await;
}

/// Provisions one OAuth gateway endpoint and returns `(gateway_url, bearer_token)`.
async fn provision_gateway_endpoint(host: &Arc<LocalMcpHost>, server_id: &str) -> (String, String) {
    let gw_server = host
        .weak_internal_bridge()
        .provision_oauth_gateway_server(server_id, false)
        .await
        .unwrap()
        .expect("provision gateway server");
    match gw_server.transport {
        pamu_provider_api::HydratedExternalMcpTransport::StreamableHttp(remote) => {
            (remote.url, remote.bearer_token.expect("gateway token"))
        }
        _ => panic!("expected streamable_http gateway server"),
    }
}

/// Verifies `OutboundOAuthGateway` holds dedicated `sse_stream_slots` permits for live SSE streams
/// without starving POST tool calls and releases permits immediately upon revocation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_holds_concurrency_permit_for_live_sse_streams_and_releases_on_revoke() {
    use crate::mcp_host::MAX_EXTERNAL_HTTP_CONCURRENCY;

    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();
    let server_id = create_oauth_test_server(
        &settings,
        &secrets,
        "sse-cap-oauth",
        &format!("{}/mcp", idp.base_url),
        "sse-cap-client",
    );

    let status = host
        .oauth_manager()
        .start_interactive_login(&server_id, drive_mock_browser_authorize)
        .await
        .expect("interactive oauth login succeeds");
    assert_eq!(status, McpOAuthStatus::SignedIn);

    let (gw_url, gw_token) = provision_gateway_endpoint(&host, &server_id).await;
    let client = pamu_platform::http::shared_loopback_http_client();
    let mut open_streams = Vec::with_capacity(MAX_EXTERNAL_HTTP_CONCURRENCY);
    for _ in 0..MAX_EXTERNAL_HTTP_CONCURRENCY {
        let resp = client
            .get(&gw_url)
            .bearer_auth(&gw_token)
            .send()
            .await
            .expect("open SSE stream");
        assert_eq!(resp.status(), StatusCode::OK);
        open_streams.push(resp);
    }

    // 65th GET SSE request must fail immediately with 503 while all 64 SSE slots are occupied.
    let saturated = client
        .get(&gw_url)
        .bearer_auth(&gw_token)
        .send()
        .await
        .expect("65th GET SSE returns 503");
    assert_eq!(
        saturated.status(),
        StatusCode::SERVICE_UNAVAILABLE,
        "live SSE streams must retain dedicated sse_stream_slots permits until stream end"
    );

    // Independent POST concurrency must NOT be starved while all 64 GET SSE slots are busy.
    let post_while_sse_full = client
        .post(&gw_url)
        .bearer_auth(&gw_token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"jsonrpc":"2.0","id":42,"method":"tools/list","params":{}}).to_string())
        .send()
        .await
        .expect("POST must succeed even while all 64 GET SSE slots are occupied");
    assert_eq!(
        post_while_sse_full.status(),
        StatusCode::OK,
        "long-lived GET SSE streams must not starve POST tool calls"
    );

    // Signing out cancels all 64 streams; draining/dropping releases all permits immediately.
    host.oauth_manager().sign_out(&server_id).unwrap();
    for mut stream in open_streams.drain(..) {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(_)) = stream.chunk().await {}
        })
        .await;
    }

    // Re-authenticate, provision a fresh gateway token, and verify a new request succeeds with 200 OK.
    let re_status = host
        .oauth_manager()
        .start_interactive_login(&server_id, drive_mock_browser_authorize)
        .await
        .expect("re-authenticate after sign-out");
    assert_eq!(re_status, McpOAuthStatus::SignedIn);
    let (_, fresh_token) = provision_gateway_endpoint(&host, &server_id).await;
    let recovered = client
        .post(&gw_url)
        .bearer_auth(fresh_token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}).to_string())
        .send()
        .await
        .expect("post after revoke");
    assert_eq!(recovered.status(), StatusCode::OK);

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

/// Creates one user-managed OAuth external MCP server fixture in `settings` and `secrets`.
fn create_oauth_test_server(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    name: &str,
    url: &str,
    client_id: &str,
) -> String {
    let (created, _) = create_user_external_mcp_server(
        settings,
        secrets,
        CreateExternalMcpServerInput {
            id: None,
            name: name.to_string(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: url.to_string(),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: Some(client_id.to_string()),
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["read".to_string()],
                },
            }),
        },
    )
    .expect("create OAuth server");
    created.id
}

/// Regression test verifying that per-server revocation fails closed on stale saves without
/// affecting sibling servers, and that global vault reset invalidates every server.
#[test]
fn stale_oauth_credential_save_fails_closed_after_sign_out_and_vault_reset() {
    use super::credential_store::{
        RevocationEpochGuard, VaultOAuthCredentialStore, oauth_credentials_ref,
    };
    use rmcp::transport::auth::StoredCredentials;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::sync::Mutex as TokioMutex;

    let dir = tempfile::tempdir().expect("tempdir");
    let settings = Arc::new(SettingsStore::load(dir.path()).expect("settings"));
    let secrets = Arc::new(InstanceSecretStore::with_key_provider(
        dir.path(),
        Arc::new(TestMemoryKeyProvider::default()),
    ));

    let id_a = create_oauth_test_server(
        &settings,
        &secrets,
        "oauth-race",
        "https://mcp.example.com/mcp",
        "client-1",
    );
    let id_b = create_oauth_test_server(
        &settings,
        &secrets,
        "oauth-sibling",
        "https://sibling.example.com/mcp",
        "client-2",
    );

    let vault_epoch = Arc::new(AtomicU64::new(0));
    let epoch_a = Arc::new(AtomicU64::new(0));
    let epoch_b = Arc::new(AtomicU64::new(0));
    let lock_a = Arc::new(TokioMutex::new(()));
    let store_a = VaultOAuthCredentialStore::new(
        id_a.clone(),
        Arc::clone(&settings),
        Arc::clone(&secrets),
        Arc::clone(&lock_a),
        RevocationEpochGuard::capture(Arc::clone(&vault_epoch), Arc::clone(&epoch_a)),
    );
    let store_b = VaultOAuthCredentialStore::new(
        id_b,
        Arc::clone(&settings),
        Arc::clone(&secrets),
        Arc::new(TokioMutex::new(())),
        RevocationEpochGuard::capture(Arc::clone(&vault_epoch), Arc::clone(&epoch_b)),
    );
    let sample_creds: StoredCredentials = serde_json::from_value(json!({
        "client_id": "client-1",
        "token_response": null,
        "granted_scopes": ["read"],
        "token_received_at": 1_700_000_000_u64,
    }))
    .expect("deserialize StoredCredentials fixture");

    // Sibling revocation advances only server B's epoch; server A's in-flight save still succeeds.
    store_b
        .clear_sync()
        .expect("clear_sync on sibling succeeds");
    assert!(epoch_b.load(Ordering::Acquire) > 0);
    assert_eq!(epoch_a.load(Ordering::Acquire), 0);
    store_a
        .save_sync(sample_creds.clone())
        .expect("sibling revocation must not abort unrelated server A save");
    let has_ref_a = || {
        settings.with_current(|cfg| {
            cfg.external_mcp_servers
                .get(&id_a)
                .and_then(|srv| oauth_credentials_ref(&srv.transport))
                .is_some()
        })
    };
    assert!(
        has_ref_a(),
        "initial save must persist credentials_secret_ref"
    );

    // Concurrent sign-out on server A clears credentials and blocks late saves from pre-sign-out store.
    store_a.clear_sync().expect("clear_sync succeeds");
    assert!(epoch_a.load(Ordering::Acquire) > 0);
    let err = store_a
        .save_sync(sample_creds.clone())
        .expect_err("stale save after server revocation must fail closed");
    assert!(err.to_string().contains("revoked"));
    assert!(
        !has_ref_a(),
        "revoked credentials must never be resurrected"
    );

    // Re-login with a fresh store persists new creds; a stale `on_refresh_token_rejected` from
    // `store_a` must not wipe them, while a global vault reset blocks subsequent saves.
    let fresh_store_a = VaultOAuthCredentialStore::new(
        id_a.clone(),
        Arc::clone(&settings),
        Arc::clone(&secrets),
        lock_a,
        RevocationEpochGuard::capture(Arc::clone(&vault_epoch), epoch_a),
    );
    fresh_store_a
        .save_sync(sample_creds.clone())
        .expect("fresh re-login save succeeds");
    store_a
        .clear_if_not_revoked_sync()
        .expect("stale reject clear is a no-op");
    assert!(has_ref_a(), "stale reject must not wipe re-logged-in creds");

    vault_epoch.fetch_add(1, Ordering::AcqRel);
    let vault_err = fresh_store_a
        .save_sync(sample_creds)
        .expect_err("stale save after vault reset must fail closed");
    assert!(vault_err.to_string().contains("revoked"));
}

/// Verifies proactive refresh buffer follows `min(30, expires_in / 2).max(1)` and discovery metadata
/// is cached across subsequent refreshes until sign-out or config change.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oauth_proactive_refresh_buffer_and_discovery_metadata_cache() {
    use super::credential_store::{
        extract_fresh_cached_access_token, proactive_refresh_buffer_secs,
    };
    use rmcp::transport::auth::StoredCredentials;
    use std::time::{SystemTime, UNIX_EPOCH};

    assert_eq!(proactive_refresh_buffer_secs(3600), 30);
    assert_eq!(proactive_refresh_buffer_secs(60), 30);
    assert_eq!(proactive_refresh_buffer_secs(20), 10);
    assert_eq!(proactive_refresh_buffer_secs(2), 1);
    assert_eq!(proactive_refresh_buffer_secs(1), 1);
    assert_eq!(proactive_refresh_buffer_secs(0), 1);

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // 45-second token just issued (remaining 45 >= buffer 22) must fast-path instead of refreshing.
    let short_fresh: StoredCredentials = serde_json::from_value(json!({
        "client_id": "c1",
        "token_response": { "access_token": "short_tok", "token_type": "Bearer", "expires_in": 45 },
        "granted_scopes": [],
        "token_received_at": now_secs,
    }))
    .unwrap();
    assert_eq!(
        extract_fresh_cached_access_token(&short_fresh)
            .as_deref()
            .map(String::as_str),
        Some("short_tok")
    );
    // Same 45-second token with only 10s left (< buffer 22) must trigger proactive refresh.
    let short_stale: StoredCredentials = serde_json::from_value(json!({
        "client_id": "c1",
        "token_response": { "access_token": "short_tok", "token_type": "Bearer", "expires_in": 45 },
        "granted_scopes": [],
        "token_received_at": now_secs.saturating_sub(35),
    }))
    .unwrap();
    assert!(extract_fresh_cached_access_token(&short_stale).is_none());

    // Live discovery cache test: interactive login discovers once; subsequent 401 refresh without
    // `WWW-Authenticate` reuses cached metadata without issuing extra `.well-known` requests.
    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();
    let server_id = create_oauth_test_server(
        &settings,
        &secrets,
        "cache-oauth",
        &format!("{}/mcp", idp.base_url),
        "cache-client",
    );
    let status = host
        .oauth_manager()
        .start_interactive_login(&server_id, drive_mock_browser_authorize)
        .await
        .expect("interactive login");
    assert_eq!(status, McpOAuthStatus::SignedIn);
    let after_login_discoveries = idp.discovery_calls.load(Ordering::SeqCst);
    assert!(after_login_discoveries >= 1);

    let refreshed = host
        .oauth_manager()
        .refresh_after_unauthorized(&server_id, "real_access_token_v1", None)
        .await
        .expect("silent refresh using cached metadata");
    assert_eq!(&*refreshed, "real_access_token_refreshed_1");
    assert_eq!(
        idp.discovery_calls.load(Ordering::SeqCst),
        after_login_discoveries,
        "cached discovery metadata must avoid redundant .well-known requests on refresh"
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

/// Static deterministic DNS resolver fixture for `OAuthAddressDnsResolver` tests.
struct StaticTestDns(HashMap<String, Vec<std::net::IpAddr>>);

impl reqwest::dns::Resolve for StaticTestDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let addrs: Vec<SocketAddr> = self
            .0
            .get(name.as_str())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|ip| SocketAddr::new(ip, 0))
            .collect();
        Box::pin(async move { Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs) })
    }
}

/// Builds deterministic DNS entries covering public, mixed public+loopback, IMDS, and proxy hosts.
fn build_static_test_dns() -> Arc<dyn reqwest::dns::Resolve> {
    Arc::new(StaticTestDns(HashMap::from([
        (
            "auth.example.com".to_string(),
            vec!["93.184.216.34".parse().unwrap()],
        ),
        (
            "mixed.attacker.test".to_string(),
            vec![
                "93.184.216.34".parse().unwrap(),
                "127.0.0.1".parse().unwrap(),
            ],
        ),
        (
            "imds.attacker.test".to_string(),
            vec!["169.254.169.254".parse().unwrap()],
        ),
        ("proxy.corp".to_string(), vec!["10.0.0.3".parse().unwrap()]),
        (
            "sys-https.corp".to_string(),
            vec!["10.0.0.4".parse().unwrap()],
        ),
        (
            "private.attacker.test".to_string(),
            vec!["10.0.0.9".parse().unwrap()],
        ),
    ])))
}

/// Verifies `OAuthAddressDnsResolver` validates ALL resolved IPs and exempts effective outbound
/// proxy hosts across both `Custom` and `System` proxy matchers.
#[tokio::test]
async fn oauth_dns_resolver_validates_all_ips_and_exempts_custom_and_system_proxy_hosts() {
    use super::http_client::{
        OAuthAddressDnsResolver, extract_proxy_hosts_from_matcher,
        resolve_effective_proxy_hosts_for_url,
    };
    use hyper_util::client::proxy::matcher::Matcher as ProxyMatcher;
    use pamu_platform::http::{OutboundProxyConfig, OutboundProxyMode};
    use reqwest::dns::Resolve;
    use rmcp::transport::auth::OAuthAddressPolicy;

    let base_url = reqwest::Url::parse("https://mcp.example.com/mcp").unwrap();
    let policy = OAuthAddressPolicy::new(&base_url);

    let custom_cfg = OutboundProxyConfig {
        mode: OutboundProxyMode::Custom,
        custom_url: Some("http://Proxy.Corp:3128".to_string()),
        no_proxy: Some("direct.example.com".to_string()),
    };
    let custom_exempt = resolve_effective_proxy_hosts_for_url(
        &reqwest::Url::parse("https://auth.example.com/token").unwrap(),
        &custom_cfg,
    );
    assert_eq!(custom_exempt, vec!["proxy.corp".to_string()]);
    assert!(
        resolve_effective_proxy_hosts_for_url(
            &reqwest::Url::parse("https://direct.example.com/token").unwrap(),
            &custom_cfg,
        )
        .is_empty()
    );
    assert!(
        resolve_effective_proxy_hosts_for_url(
            &reqwest::Url::parse("https://auth.example.com/token").unwrap(),
            &OutboundProxyConfig {
                mode: OutboundProxyMode::Direct,
                custom_url: Some("http://proxy.corp:3128".to_string()),
                no_proxy: None,
            },
        )
        .is_empty()
    );

    let system_matcher = ProxyMatcher::builder()
        .http("http://sys-http.corp:8080")
        .https("http://sys-https.corp:8443")
        .no("bypass.corp")
        .build();
    let sys_exempt = extract_proxy_hosts_from_matcher(
        &system_matcher,
        &"https://auth.example.com/token".parse().unwrap(),
    );
    assert_eq!(sys_exempt, vec!["sys-https.corp".to_string()]);
    assert!(
        extract_proxy_hosts_from_matcher(
            &system_matcher,
            &"https://bypass.corp/token".parse().unwrap(),
        )
        .is_empty()
    );

    let resolver = OAuthAddressDnsResolver::with_lookup(
        policy,
        vec![custom_exempt[0].clone(), sys_exempt[0].clone()],
        build_static_test_dns(),
    );
    for allowed in ["auth.example.com", "proxy.corp", "sys-https.corp"] {
        assert!(resolver.resolve(allowed.parse().unwrap()).await.is_ok());
    }
    for blocked in [
        "mixed.attacker.test",
        "imds.attacker.test",
        "private.attacker.test",
    ] {
        assert!(
            resolver.resolve(blocked.parse().unwrap()).await.is_err(),
            "host {blocked} must be rejected by DNS validator"
        );
    }
}

/// Verifies `OAuthAddressDnsResolver` fails closed on empty answers and IPv4-mapped IPv6 loopback/
/// link-local addresses for remote base URLs, while permitting loopback for loopback base URLs.
#[tokio::test]
async fn oauth_dns_resolver_blocks_empty_ipv4_mapped_v6_and_allows_loopback_base_url() {
    use reqwest::dns::Resolve;
    use rmcp::transport::auth::OAuthAddressPolicy;

    use super::http_client::OAuthAddressDnsResolver;

    let dns = Arc::new(StaticTestDns(HashMap::from([
        ("empty.example".to_string(), Vec::new()),
        (
            "mapped-loopback.example".to_string(),
            vec!["::ffff:127.0.0.1".parse().unwrap()],
        ),
        (
            "mapped-imds.example".to_string(),
            vec!["::ffff:169.254.169.254".parse().unwrap()],
        ),
        (
            "loopback-v4.example".to_string(),
            vec!["127.0.0.1".parse().unwrap()],
        ),
        (
            "loopback-v6.example".to_string(),
            vec!["::1".parse().unwrap()],
        ),
        (
            "private.example".to_string(),
            vec!["10.0.0.1".parse().unwrap()],
        ),
        (
            "imds.example".to_string(),
            vec!["169.254.169.254".parse().unwrap()],
        ),
    ])));

    let remote_policy =
        OAuthAddressPolicy::new(&reqwest::Url::parse("https://remote-mcp.example/mcp").unwrap());
    let remote_resolver =
        OAuthAddressDnsResolver::with_lookup(remote_policy, Vec::new(), dns.clone());
    for blocked in [
        "empty.example",
        "mapped-loopback.example",
        "mapped-imds.example",
        "loopback-v4.example",
        "loopback-v6.example",
    ] {
        assert!(
            remote_resolver
                .resolve(blocked.parse().unwrap())
                .await
                .is_err(),
            "remote base_url must reject {blocked}"
        );
    }

    let loopback_policy =
        OAuthAddressPolicy::new(&reqwest::Url::parse("http://127.0.0.1:8080/mcp").unwrap());
    let loopback_resolver = OAuthAddressDnsResolver::with_lookup(loopback_policy, Vec::new(), dns);
    for allowed in ["loopback-v4.example", "loopback-v6.example"] {
        assert!(
            loopback_resolver
                .resolve(allowed.parse().unwrap())
                .await
                .is_ok(),
            "loopback base_url must allow {allowed}"
        );
    }
    for still_blocked in ["empty.example", "private.example", "imds.example"] {
        assert!(
            loopback_resolver
                .resolve(still_blocked.parse().unwrap())
                .await
                .is_err(),
            "loopback base_url must still reject {still_blocked}"
        );
    }
}

/// Verifies a remote `base_url` blocks hostnames resolving to loopback (`localhost` and
/// `ip6-localhost` on `[::1]`) before TCP connect so local listeners observe zero hits.
#[tokio::test]
async fn remote_oauth_base_url_blocks_loopback_hostname_before_tcp_connect() {
    use rmcp::transport::auth::AuthorizationManager;

    use super::http_client::SharedPoolOAuthHttpClient;

    async fn spawn_counting_listener(
        bind: &str,
    ) -> Option<(u16, Arc<AtomicUsize>, CancellationToken)> {
        let listener = TcpListener::bind(bind).await.ok()?;
        let port = listener.local_addr().ok()?.port();
        let hits = Arc::new(AtomicUsize::new(0));
        let cancel = CancellationToken::new();
        let accept_hits = Arc::clone(&hits);
        let accept_ct = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = accept_ct.cancelled() => break,
                    res = listener.accept() => match res {
                        Ok((mut stream, _)) => {
                            accept_hits.fetch_add(1, Ordering::AcqRel);
                            let _ = stream
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                                .await;
                        }
                        Err(_) => break,
                    }
                }
            }
        });
        Some((port, hits, cancel))
    }

    let base_url = reqwest::Url::parse("http://remote-mcp.example/mcp").unwrap();
    let http_client = Arc::new(SharedPoolOAuthHttpClient::for_base_url(&base_url));
    let manager = AuthorizationManager::new_with_oauth_http_client(base_url, http_client)
        .await
        .expect("build AuthorizationManager");

    let (v4_port, v4_hits, v4_cancel) = spawn_counting_listener("127.0.0.1:0")
        .await
        .expect("bind IPv4 loopback listener");
    let v4_challenge = format!(
        "Bearer resource_metadata=\"http://localhost:{v4_port}/.well-known/oauth-protected-resource\""
    );
    let _ = manager
        .resolve_metadata_from_challenge(Some(&v4_challenge))
        .await;
    assert_eq!(
        v4_hits.load(Ordering::Acquire),
        0,
        "remote base_url must block localhost before TCP connect"
    );
    v4_cancel.cancel();

    let ip6_localhost_resolves = tokio::net::lookup_host(("ip6-localhost", 0))
        .await
        .is_ok_and(|mut addrs| addrs.any(|addr| addr.ip().is_loopback()));
    if ip6_localhost_resolves
        && let Some((v6_port, v6_hits, v6_cancel)) = spawn_counting_listener("[::1]:0").await
    {
        let v6_challenge = format!(
            "Bearer resource_metadata=\"http://ip6-localhost:{v6_port}/.well-known/oauth-protected-resource\""
        );
        let _ = manager
            .resolve_metadata_from_challenge(Some(&v6_challenge))
            .await;
        assert_eq!(
            v6_hits.load(Ordering::Acquire),
            0,
            "remote base_url must block ip6-localhost before TCP connect"
        );
        v6_cancel.cancel();
    }
}

/// Verifies a loopback `base_url` continues to allow loopback OAuth metadata discovery through
/// `SharedPoolOAuthHttpClient`.
#[tokio::test]
async fn loopback_oauth_base_url_allows_loopback_metadata_discovery() {
    use rmcp::transport::auth::AuthorizationManager;

    use super::http_client::SharedPoolOAuthHttpClient;

    let (state, cancel) = spawn_mock_oauth_idp_and_mcp().await;
    let base_url = reqwest::Url::parse(&format!("{}/mcp", state.base_url)).unwrap();
    let http_client = Arc::new(SharedPoolOAuthHttpClient::for_base_url(&base_url));
    let mut manager = AuthorizationManager::new_with_oauth_http_client(base_url, http_client)
        .await
        .expect("build loopback AuthorizationManager");
    manager.set_allow_missing_issuer(true);

    let challenge = format!(
        "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource\"",
        state.base_url
    );
    let resolution = manager
        .resolve_metadata_from_challenge(Some(&challenge))
        .await
        .expect("loopback base_url must allow loopback metadata discovery");
    assert_eq!(
        resolution.metadata.token_endpoint,
        format!("{}/token", state.base_url)
    );
    cancel.cancel();
}

/// Spawns a secondary loopback server recording inbound headers for cross-origin redirect checks.
async fn spawn_redirect_origin_b(
    ct: CancellationToken,
) -> (u16, Arc<Mutex<Vec<(String, String)>>>) {
    let origin_b_headers = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let rec_bg = Arc::clone(&origin_b_headers);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        let rec = Arc::clone(&rec_bg);
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let rec = Arc::clone(&rec);
                                async move {
                                    let captured = req
                                        .headers()
                                        .iter()
                                        .filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string())))
                                        .collect();
                                    *rec.lock().unwrap() = captured;
                                    Ok::<_, Infallible>(json_resp(StatusCode::OK, &json!({"origin":"b"})))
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
    (port, origin_b_headers)
}

/// Spawns a primary loopback server serving `/hop/<n>`, `/cross`, and `/redirect-imds`.
async fn spawn_redirect_origin_a(b_port: u16, ct: CancellationToken) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = ct.cancelled() => break,
                res = listener.accept() => match res {
                    Ok((stream, _)) => {
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req: Request<Incoming>| async move {
                                let path = req.uri().path().to_string();
                                if path == "/cross" {
                                    return Ok::<_, Infallible>(
                                        Response::builder()
                                            .status(StatusCode::FOUND)
                                            .header(header::LOCATION, format!("http://127.0.0.1:{b_port}/target"))
                                            .body(Full::new(Bytes::new()).boxed())
                                            .unwrap(),
                                    );
                                }
                                if path == "/redirect-imds" {
                                    return Ok(Response::builder()
                                        .status(StatusCode::FOUND)
                                        .header(header::LOCATION, "http://169.254.169.254/latest/meta-data")
                                        .body(Full::new(Bytes::new()).boxed())
                                        .unwrap());
                                }
                                if path == "/not-modified" {
                                    return Ok(Response::builder()
                                        .status(StatusCode::NOT_MODIFIED)
                                        .body(Full::new(Bytes::new()).boxed())
                                        .unwrap());
                                }
                                if let Some(n) = path.strip_prefix("/hop/").and_then(|s| s.parse::<usize>().ok()) {
                                    if n == 0 {
                                        return Ok(json_resp(StatusCode::OK, &json!({"done":true})));
                                    }
                                    return Ok(Response::builder()
                                        .status(StatusCode::TEMPORARY_REDIRECT)
                                        .header(header::LOCATION, format!("/hop/{}", n - 1))
                                        .body(Full::new(Bytes::new()).boxed())
                                        .unwrap());
                                }
                                Ok(json_resp(StatusCode::NOT_FOUND, &json!({})))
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

/// Verifies `SharedPoolOAuthHttpClient` follows up to 5 manual `GET` redirects, blocks hop 6,
/// re-checks `OAuthAddressPolicy` per hop, and strips `Authorization`/`Cookie` cross-origin.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oauth_http_client_manual_5_hop_redirects_recheck_policy_and_strip_cross_origin_auth() {
    use super::http_client::{MAX_OAUTH_REDIRECTS, SharedPoolOAuthHttpClient};
    use rmcp::transport::auth::OAuthHttpRedirectPolicy;

    assert_eq!(MAX_OAUTH_REDIRECTS, 5);
    let ct = CancellationToken::new();
    let (b_port, origin_b_headers) = spawn_redirect_origin_b(ct.clone()).await;
    let a_port = spawn_redirect_origin_a(b_port, ct.clone()).await;

    let base_url = reqwest::Url::parse(&format!("http://127.0.0.1:{a_port}/mcp")).unwrap();
    let client = SharedPoolOAuthHttpClient::for_base_url(&base_url);
    let make_get = |url: String, with_auth: bool| {
        let mut builder = http::Request::builder().method("GET").uri(url);
        if with_auth {
            builder = builder
                .header(header::AUTHORIZATION, "Bearer top-secret")
                .header(header::COOKIE, "sid=secret-cookie");
        }
        builder.body(Vec::new()).unwrap()
    };

    let ok_5 = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/hop/5"), false),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("5 redirect hops must succeed");
    assert_eq!(ok_5.status(), StatusCode::OK);

    let err_6 = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/hop/6"), false),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect_err("6 redirect hops must fail");
    assert!(err_6.to_string().contains("5 redirects"));

    let stopped = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/hop/1"), false),
            OAuthHttpRedirectPolicy::Stop,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("Stop redirect policy returns raw 3xx");
    assert_eq!(stopped.status(), StatusCode::TEMPORARY_REDIRECT);

    let not_modified = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/not-modified"), false),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("304 Not Modified must not be treated as a redirect");
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);

    let cross_ok = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/cross"), true),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect("cross-origin allowed redirect succeeds");
    assert_eq!(cross_ok.status(), StatusCode::OK);
    let b_headers = origin_b_headers.lock().unwrap().clone();
    assert!(!b_headers.iter().any(|(k, _)| {
        k.eq_ignore_ascii_case("authorization") || k.eq_ignore_ascii_case("cookie")
    }));

    let imds_blocked = client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/redirect-imds"), false),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect_err("redirect to link-local IMDS must be rejected");
    assert!(imds_blocked.to_string().contains("address policy"));

    let public_client = SharedPoolOAuthHttpClient::for_base_url(
        &reqwest::Url::parse("https://mcp.example.com/mcp").unwrap(),
    );
    let blocked = public_client
        .execute_request(
            make_get(format!("http://127.0.0.1:{a_port}/hop/0"), false),
            OAuthHttpRedirectPolicy::Follow,
            Some(Duration::from_secs(5)),
        )
        .await
        .expect_err("public policy must reject loopback IP");
    assert!(blocked.to_string().contains("address policy"));

    ct.cancel();
}

/// Verifies `sign_out()` does NOT expand `${env:VAR}` in URLs and `start_interactive_login`
/// honors `cancel_login()` promptly across discovery, DCR registration, and token exchange stages.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oauth_sign_out_skips_env_expansion_and_login_cancels_across_all_stages() {
    use super::OAuthManagerError;

    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();

    // 1. `sign_out()` succeeds even when the server URL references an unset `${env:VAR}`.
    let missing_env_id = create_oauth_test_server(
        &settings,
        &secrets,
        "missing-env-oauth",
        "https://${env:PAMU_TEST_DEFINITELY_UNSET_OAUTH_HOST_9999}/mcp",
        "env-client",
    );
    host.oauth_manager()
        .sign_out(&missing_env_id)
        .expect("sign_out must not fail due to missing env var in URL");

    // 2. `start_interactive_login` responds promptly to `cancel_login` during discovery, DCR, and token exchange.
    let dcr_server_id = create_user_external_mcp_server(
        &settings,
        &secrets,
        CreateExternalMcpServerInput {
            id: Some("cancel-stages-oauth".into()),
            name: "Cancel Stages OAuth".into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: format!("{}/mcp", idp.base_url),
                headers: Vec::new(),
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["mcp:read".into()],
                },
            }),
        },
    )
    .expect("create dcr oauth server")
    .0
    .id;

    for stall_prefix in ["/.well-known/", "/register", "/token"] {
        *idp.stall_path.lock().expect("lock poisoned") = Some(stall_prefix.to_string());
        let oauth = Arc::clone(host.oauth_manager());
        let sid = dcr_server_id.clone();
        let login_task = tokio::spawn(async move {
            oauth
                .start_interactive_login(&sid, drive_mock_browser_authorize)
                .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            host.oauth_manager().cancel_login(&dcr_server_id),
            "expected active login slot during stall on {stall_prefix}"
        );
        let outcome = tokio::time::timeout(Duration::from_secs(2), login_task)
            .await
            .expect("cancel_login must abort promptly instead of waiting 30s timeout")
            .expect("join login task");
        assert_eq!(
            outcome,
            Err(OAuthManagerError::Cancelled),
            "expected Cancelled when cancelled during {stall_prefix}"
        );
    }

    *idp.stall_path.lock().expect("lock poisoned") = None;
    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `reset_credentials_vault_with_hook` invokes OAuth revocation strictly once under lock
/// and `update_user_external_mcp_server` / `delete_user_external_mcp_server` invoke
/// `notify_server_changed` synchronously while holding `settings.lock_mutation()`.
#[test]
fn vault_reset_fires_single_revocation_and_lock_held_server_change_revokes_atomically() {
    use crate::host_store::external_mcp::update_user_external_mcp_server;
    use pamu_provider_api::UpdateExternalMcpServerInput;

    let (_dir, settings, secrets, host, _resolver, _services) = build_oauth_test_host();
    let server_id = create_oauth_test_server(
        &settings,
        &secrets,
        "single-revoke-oauth",
        "https://mcp.example.com/mcp",
        "client-revoke",
    );

    let revocations = Arc::new(AtomicUsize::new(0));
    let revocations_cb = Arc::clone(&revocations);
    host.oauth_manager()
        .register_stream_revoker(Arc::new(move |_| {
            revocations_cb.fetch_add(1, Ordering::SeqCst);
        }));

    // Vault reset fires `on_vault_reset()` strictly ONCE synchronously under `settings.lock_mutation()`.
    let _outcome = reset_credentials_vault_with_hook(&settings, &secrets, host.as_ref())
        .expect("vault reset succeeds");
    assert_eq!(
        revocations.load(Ordering::SeqCst),
        1,
        "vault reset must invoke OAuth revocation exactly once"
    );

    // Lock-held update and delete hooks notify OAuth manager synchronously under `settings.lock_mutation()`.
    let oauth = Arc::clone(host.oauth_manager());
    let _ = update_user_external_mcp_server(
        &settings,
        &secrets,
        UpdateExternalMcpServerInput {
            id: server_id.clone(),
            name: Some("Renamed OAuth".to_string()),
            enabled: Some(true),
            transport: None,
        },
        |id| oauth.notify_server_changed(id),
    )
    .expect("update with hook");
    assert_eq!(revocations.load(Ordering::SeqCst), 2);

    let _ = delete_user_external_mcp_server(&settings, &secrets, &server_id, |id| {
        oauth.notify_server_changed(id);
    })
    .expect("delete with hook");
    assert_eq!(revocations.load(Ordering::SeqCst), 3);
}

/// Creates a Streamable HTTP OAuth external MCP server with custom headers for gateway tests.
fn create_oauth_server_with_headers(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    id: &str,
    url: String,
    headers: Vec<pamu_provider_api::ExternalMcpHeaderPatch>,
) -> String {
    create_user_external_mcp_server(
        settings,
        secrets,
        CreateExternalMcpServerInput {
            id: Some(id.into()),
            name: format!("OAuth {id}"),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url,
                headers,
                auth: ExternalMcpAuthPatch::OAuth {
                    client_id: None,
                    client_secret: SecretFieldPatch::Keep,
                    scopes: vec!["mcp:read".into()],
                },
            }),
        },
    )
    .expect("create oauth server with custom headers")
    .0
    .id
}

/// Posts a JSON-RPC `initialize` request to Listener A's OAuth gateway and returns `(status, json)`.
async fn post_gateway_initialize(
    client: &reqwest::Client,
    url: &str,
    bearer: &str,
    id: i64,
) -> (StatusCode, Value) {
    let resp = client
        .post(url)
        .bearer_auth(bearer)
        .json(&json!({"jsonrpc":"2.0","id":id,"method":"initialize","params":{}}))
        .send()
        .await
        .expect("gateway initialize request");
    let status = resp.status();
    let body: Value = resp.json().await.expect("gateway json body");
    (status, body)
}

/// Verifies `OutboundOAuthGateway` expands `${env:VAR}` across custom non-Authorization headers,
/// forwards both expanded and vaulted custom headers alongside the OAuth Bearer token, registers
/// expanded secret values for exact-value redaction, and clears them on sign-out revocation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oauth_gateway_expands_custom_header_env_vars_and_redacts_expanded_secrets() {
    use pamu_agent_runtime::extensions::scrub_text_with_external_mcp_resolver;
    use pamu_provider_api::ExternalMcpHeaderPatch;

    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, ext_resolver, _services) = build_oauth_test_host();

    let pkg_name = std::env::var("CARGO_PKG_NAME").expect("CARGO_PKG_NAME set by cargo");
    let pkg_version = std::env::var("CARGO_PKG_VERSION").expect("CARGO_PKG_VERSION set by cargo");
    let expected_expanded = format!("tenant-{pkg_name}-{pkg_version}");
    let vault_header_value = "example-vault-header-aaaa";
    let server_id = create_oauth_server_with_headers(
        &settings,
        &secrets,
        "oauth-custom-hdrs",
        format!("{}/mcp", idp.base_url),
        vec![
            ExternalMcpHeaderPatch {
                name: "X-Custom-Env".into(),
                sensitive: false,
                value: Some("tenant-${env:CARGO_PKG_NAME}-${env:CARGO_PKG_VERSION}".into()),
                secret: None,
            },
            ExternalMcpHeaderPatch {
                name: "X-Vault-Header".into(),
                sensitive: true,
                value: None,
                secret: Some(SecretFieldPatch::Set {
                    value: vault_header_value.into(),
                }),
            },
        ],
    );

    host.oauth_manager()
        .start_interactive_login(&server_id, drive_mock_browser_authorize)
        .await
        .expect("interactive login");

    let internal_srv = host.ensure_internal_http().await.expect("start listener A");
    let gw_url = internal_srv.outbound_oauth_gateway_url(&server_id);
    let gw_token = internal_srv
        .oauth_gateway()
        .expect("oauth gateway")
        .issue_gateway_token(&server_id, false);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let (status, _) = post_gateway_initialize(&client, &gw_url, gw_token.as_str(), 11).await;
    assert_eq!(status, StatusCode::OK);

    let upstream_headers = idp
        .last_upstream_headers
        .lock()
        .expect("lock poisoned")
        .clone();
    assert_eq!(
        upstream_headers.get("x-custom-env").map(String::as_str),
        Some(expected_expanded.as_str())
    );
    assert_eq!(
        upstream_headers.get("x-vault-header").map(String::as_str),
        Some(vault_header_value)
    );
    assert_eq!(
        upstream_headers.get("authorization").map(String::as_str),
        Some("Bearer real_access_token_v1")
    );

    assert!(
        ext_resolver
            .collect_active_secret_values()
            .expect("collect active secrets")
            .contains(&expected_expanded)
    );
    let scrubbed = scrub_text_with_external_mcp_resolver(
        &format!("failed with {expected_expanded} and {vault_header_value}"),
        ext_resolver.as_ref(),
    );
    assert_eq!(scrubbed, "failed with [REDACTED] and [REDACTED]");

    *idp.cross_origin_redirect_target
        .lock()
        .expect("lock poisoned") = Some(format!("http://127.0.0.1:9/leak/{expected_expanded}"));
    let (_, err_body) = post_gateway_initialize(&client, &gw_url, gw_token.as_str(), 12).await;
    assert_eq!(err_body["error"]["code"], json!(-32002));
    assert!(
        !err_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains(&expected_expanded)
    );

    host.oauth_manager().sign_out(&server_id).expect("sign out");
    assert!(
        !ext_resolver
            .collect_active_secret_values()
            .expect("collect active secrets")
            .contains(&expected_expanded)
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}

/// Verifies `OutboundOAuthGateway` fails closed with JSON-RPC `-32002` before forwarding when
/// a custom header references an unset `${env:VAR}` placeholder.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oauth_gateway_fails_closed_when_custom_header_env_var_is_missing() {
    use pamu_provider_api::ExternalMcpHeaderPatch;

    let (idp, idp_ct) = spawn_mock_oauth_idp_and_mcp().await;
    let (_dir, settings, secrets, host, _ext_resolver, _services) = build_oauth_test_host();

    let server_id = create_oauth_server_with_headers(
        &settings,
        &secrets,
        "oauth-missing-hdr-env",
        format!("{}/mcp", idp.base_url),
        vec![ExternalMcpHeaderPatch {
            name: "X-Missing-Env".into(),
            sensitive: false,
            value: Some("${env:PAMU_TEST_DEFINITELY_UNSET_OAUTH_HDR_9999}".into()),
            secret: None,
        }],
    );

    let internal_srv = host.ensure_internal_http().await.expect("start listener A");
    let gw = internal_srv.oauth_gateway().expect("oauth gateway");
    let missing_url = internal_srv.outbound_oauth_gateway_url(&server_id);
    let missing_token = gw.issue_gateway_token(&server_id, false);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    let missing_resp = client
        .post(&missing_url)
        .bearer_auth(missing_token.as_str())
        .json(&json!({"jsonrpc":"2.0","id":13,"method":"initialize","params":{}}))
        .send()
        .await
        .expect("missing env gateway response");
    assert_eq!(missing_resp.status(), StatusCode::OK);
    let missing_body: Value = missing_resp.json().await.expect("missing env json body");
    assert_eq!(missing_body["error"]["code"], json!(-32002));
    assert!(
        missing_body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("PAMU_TEST_DEFINITELY_UNSET_OAUTH_HDR_9999")
    );
    assert!(
        idp.last_upstream_headers
            .lock()
            .expect("lock poisoned")
            .is_empty()
    );

    idp_ct.cancel();
    host.shutdown(Duration::from_secs(2)).await;
}
