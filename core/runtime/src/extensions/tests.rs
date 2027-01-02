//! Unit tests for workspace extension secret scrubbing, URL redaction, and `ExternalMcpResolver`
//! host-independent memory hydration + global redaction integration.

use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig, ExternalMcpResolveError,
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
    redaction::{UrlRedactionPolicy, redact_url},
};

use super::scrub_text_with_external_mcp_resolver;

/// Host-independent in-memory `ExternalMcpResolver` test double verifying runtime decoupling.
struct StubExternalMcpResolver {
    config: ExternalMcpServerConfig,
    bearer_secret: String,
    header_secret: String,
}

impl ExternalMcpResolver for StubExternalMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        vec![self.config.clone()]
    }

    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        if server_id != self.config.id {
            return Err(ExternalMcpResolveError::InvalidConfig("not found".into()));
        }
        Ok(ResolvedExternalMcpServer {
            id: self.config.id.clone(),
            name: self.config.name.clone(),
            enabled: self.config.enabled,
            transport: HydratedExternalMcpTransport::StreamableHttp(
                HydratedExternalMcpRemoteTransport {
                    url: "https://mcp.example.com/v1".into(),
                    headers: vec![("X-Custom-Key".into(), self.header_secret.clone())],
                    bearer_token: Some(self.bearer_secret.clone()),
                },
            ),
            secret_values: vec![self.bearer_secret.clone(), self.header_secret.clone()],
        })
    }

    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
        Ok(vec![self.bearer_secret.clone(), self.header_secret.clone()])
    }
}

/// Verifies SHA-256 declaration digests are deterministic, lowercase 64-hex, and sensitive to single-byte edits.
#[test]
fn declaration_digest_is_deterministic_and_detects_single_byte_change() {
    let d1 = pamu_provider_api::util::sha256_hex(br#"{"command":"node","args":["a.js"]}"#);
    let d2 = pamu_provider_api::util::sha256_hex(br#"{"command":"node","args":["a.js"]}"#);
    let d3 = pamu_provider_api::util::sha256_hex(br#"{"command":"node","args":["b.js"]}"#);

    assert_eq!(d1, d2);
    assert_ne!(d1, d3);
    assert_eq!(d1.len(), 64);
    assert!(
        d1.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
}

/// Verifies URL redaction strips userinfo credentials, query parameters, and fragments cleanly.
#[test]
fn redacts_userinfo_query_and_fragment_from_declaration_urls() {
    assert_eq!(
        redact_url(
            "https://alice:top-secret-pw@mcp.example.com:8443/v1/sse?api_key=abc&token=xyz#frag",
            UrlRedactionPolicy::ExtensionDeclaration,
        ),
        "https://mcp.example.com:8443/v1/sse"
    );
    assert_eq!(
        redact_url(
            "http://127.0.0.1:4100/mcp",
            UrlRedactionPolicy::ExtensionDeclaration,
        ),
        "http://127.0.0.1:4100/mcp"
    );
    assert_eq!(
        redact_url(
            "https://user:pass@${env:HOST}/mcp?token=1#frag",
            UrlRedactionPolicy::ExtensionDeclaration,
        ),
        "https://${env:HOST}/mcp"
    );
    assert_eq!(
        redact_url(
            "https://a@b:p@ss@${env:HOST}/v1",
            UrlRedactionPolicy::ExtensionDeclaration,
        ),
        "https://${env:HOST}/v1"
    );
    assert_eq!(
        redact_url(
            "https://${env:HOST}/user@org/mcp",
            UrlRedactionPolicy::ExtensionDeclaration,
        ),
        "https://${env:HOST}/user@org/mcp"
    );
}

/// Verifies host-independent runtime hydration and global redaction scrubbing via `ExternalMcpResolver`.
#[test]
fn external_mcp_resolver_hydrates_in_memory_and_feeds_global_redaction() {
    let resolver = StubExternalMcpResolver {
        config: ExternalMcpServerConfig {
            id: "corp-mcp".into(),
            name: "Corp MCP".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: "https://mcp.example.com/v1".into(),
                    headers: vec![],
                    auth: ExternalMcpAuthConfig::Bearer {
                        token_secret_ref: Some("sec_0123456789abcdef0123456789abcdef".into()),
                    },
                },
            ),
        },
        bearer_secret: "opaque-mcp-bearer-99112233".into(),
        header_secret: "opaque-mcp-header-44556677".into(),
    };

    // Passive list exposes only opaque secret_ref, never plaintext values.
    let listed = serde_json::to_string(&resolver.list_configs()).unwrap();
    assert!(!listed.contains("opaque-mcp-bearer-99112233"));
    assert!(!listed.contains("opaque-mcp-header-44556677"));

    // On-demand connection resolution hydrates values strictly in memory.
    let resolved = resolver.resolve_for_connection("corp-mcp").unwrap();
    assert_eq!(resolved.secret_values.len(), 2);

    // Active secret values are scrubbed from diagnostic stderr and logs.
    let raw_stderr = "upstream rejected opaque-mcp-bearer-99112233 and opaque-mcp-header-44556677";
    let scrubbed = scrub_text_with_external_mcp_resolver(raw_stderr, &resolver);
    assert!(!scrubbed.contains("opaque-mcp-bearer-99112233"));
    assert!(!scrubbed.contains("opaque-mcp-header-44556677"));
    assert_eq!(scrubbed, "upstream rejected [REDACTED] and [REDACTED]");
}

/// Verifies `scrub_text_with_external_mcp_resolver` fails closed to `[REDACTED]` whenever
/// active secrets cannot be loaded from the vault, while keeping empty inputs empty.
#[test]
fn scrub_text_with_external_mcp_resolver_fails_closed_when_vault_unreadable() {
    struct FailingSecretResolver;
    impl ExternalMcpResolver for FailingSecretResolver {
        fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
            Vec::new()
        }
        fn resolve_for_connection(
            &self,
            server_id: &str,
        ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
            Err(ExternalMcpResolveError::InvalidConfig(server_id.into()))
        }
        fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
            Err(ExternalMcpResolveError::InvalidConfig(
                "vault unreadable".into(),
            ))
        }
    }

    assert_eq!(
        scrub_text_with_external_mcp_resolver("", &FailingSecretResolver),
        ""
    );
    let scrubbed = scrub_text_with_external_mcp_resolver(
        "stderr leaked opaque-secret-value-123",
        &FailingSecretResolver,
    );
    assert_eq!(scrubbed, "[REDACTED]");
    assert!(!scrubbed.contains("opaque-secret-value-123"));
}

/// Verifies `SKILL.md` frontmatter rejects YAML alias bombs (OOM protection) and ignores indented `---`.
#[test]
fn skill_frontmatter_rejects_yaml_alias_bomb_and_preserves_indented_dashes() {
    let alias_bomb = "\
---
a: &a [\"lol\", \"lol\", \"lol\", \"lol\"]
b: &b [*a, *a, *a, *a]
c: &c [*b, *b, *b, *b]
name: evil
---
body";
    let err = crate::extensions::skills::parse_skill_frontmatter(alias_bomb, "fallback")
        .err()
        .expect("YAML alias bomb must be rejected");
    assert!(err.contains("aliases"));

    let indented_dash = "\
---
name: safe-skill
description: |
  First line
  ---
  Second line
---
body";
    let meta = crate::extensions::skills::parse_skill_frontmatter(indented_dash, "fallback")
        .expect("indented --- inside block scalar must not prematurely close frontmatter");
    assert_eq!(meta.name, "safe-skill");
    assert!(meta.description.contains("Second line"));
}

/// Verifies `append_provider_native_skills_bounded` deduplicates native commands, ignores non-native
/// entries, and enforces `MAX_WORKSPACE_SKILLS` with a `skills_truncated` warning diagnostic.
#[test]
fn append_provider_native_skills_deduplicates_and_enforces_workspace_cap() {
    use pamu_provider_api::{MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource};

    let mut out = crate::extensions::skills::DiscoveredSkills::default();
    let mut commands = vec![SlashCommandInfo {
        name: "/cmd-000".into(),
        description: Some("Command 0".into()),
        argument_hint: None,
        source: SlashCommandSource::Native,
    }];
    commands.push(SlashCommandInfo {
        name: "CMD-000".into(),
        description: Some("Duplicate before cap".into()),
        argument_hint: None,
        source: SlashCommandSource::Native,
    });
    for idx in 1..=MAX_WORKSPACE_SKILLS {
        commands.push(SlashCommandInfo {
            name: format!("/cmd-{idx:03}"),
            description: Some(format!("Command {idx}")),
            argument_hint: None,
            source: SlashCommandSource::Native,
        });
    }
    commands.push(SlashCommandInfo {
        name: "local-only".into(),
        description: Some("Ignored local command".into()),
        argument_hint: None,
        source: SlashCommandSource::Local,
    });

    crate::extensions::skills::append_provider_native_skills_bounded(
        &mut out,
        &commands,
        Some("acp"),
        None,
    );

    assert_eq!(out.skills.len(), MAX_WORKSPACE_SKILLS);
    assert_eq!(
        out.skills
            .iter()
            .filter(|s| s.name.eq_ignore_ascii_case("cmd-000"))
            .count(),
        1
    );
    assert!(out.truncated);
    assert!(
        out.diagnostics
            .iter()
            .any(|diag| diag.code == "skills_truncated")
    );
    assert!(out.skills.iter().all(|s| s.name != "local-only"));
}

/// Verifies workspace `.mcp.json` discovery returns empty cleanly for non-existent roots.
#[test]
fn discover_workspace_mcp_declarations_handles_missing_root() {
    let dir = tempfile::tempdir().unwrap();
    let missing_root = dir.path().join("does-not-exist");
    assert!(
        super::discover_workspace_mcp_declarations(&missing_root)
            .declarations
            .is_empty()
    );
}

/// Verifies MCP `${env:VAR}` expansion prioritizes explicit server `overlay` over host env and
/// captures secrets expanded inside `url` and `args`.
#[test]
fn mcp_env_expansion_prioritizes_overlay_and_registers_url_and_arg_secrets() {
    let host_path = std::env::var("PATH").expect("PATH env var present");
    assert!(!host_path.is_empty());

    let expanded_stdio = super::mcp_probe::env_expand::expand_stdio_fields(
        "${env:PATH}/tool",
        &["--from".into(), "${env:PATH}".into()],
        &[pamu_provider_api::HydratedMcpEnvEntry::plain(
            "PATH",
            "/overlay/bin",
        )],
    )
    .unwrap();
    assert_eq!(expanded_stdio.command, "/overlay/bin/tool");
    assert_eq!(expanded_stdio.args, vec!["--from", "/overlay/bin"]);

    let pkg_name = std::env::var("CARGO_PKG_NAME").expect("CARGO_PKG_NAME present");
    let remote = ResolvedExternalMcpServer {
        id: "r1".into(),
        name: "remote".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: "https://api.example.com/mcp?pkg=${env:CARGO_PKG_NAME}".into(),
                headers: vec![],
                bearer_token: None,
            },
        ),
        secret_values: vec![],
    };
    let expanded_remote = super::mcp_probe::probe::expand_resolved_server(&remote).unwrap();
    assert!(expanded_remote.secret_values.contains(&pkg_name));

    let stdio = ResolvedExternalMcpServer {
        id: "s1".into(),
        name: "stdio".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::Stdio {
            command: "npx".into(),
            args: vec!["--path".into(), "${env:PATH}".into()],
            env: vec![],
        },
        secret_values: vec![],
    };
    let expanded_cli = super::mcp_probe::probe::expand_resolved_server(&stdio).unwrap();
    assert!(expanded_cli.secret_values.contains(&host_path));
}

mod legacy_sse_and_cache_tests {
    use std::{collections::HashMap, sync::Arc};

    use pamu_provider_api::{
        ExternalMcpResolver, ExternalMcpServerConfig, HydratedExternalMcpTransport,
        ResolvedExternalMcpServer,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
    };
    use uuid::Uuid;

    use super::super::{
        ExternalMcpProber, McpFailureKind, McpServerSource, McpServerState, McpServerStatus,
    };

    /// Controls mock HTTP+SSE server responses across protocol handshake and fail-closed scenarios.
    #[derive(Clone, Copy)]
    enum MockSseMode {
        ValidSplitEndpoint,
        HttpNotFound,
        CrossOriginEndpoint,
    }

    /// Minimal `ExternalMcpResolver` mapping `server_id` to an in-memory legacy SSE server URL.
    struct SseResolver {
        urls: HashMap<String, String>,
    }

    impl ExternalMcpResolver for SseResolver {
        fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
            Vec::new()
        }

        fn resolve_for_connection(
            &self,
            server_id: &str,
        ) -> Result<ResolvedExternalMcpServer, pamu_provider_api::ExternalMcpResolveError> {
            let url = self.urls.get(server_id).cloned().ok_or_else(|| {
                pamu_provider_api::ExternalMcpResolveError::InvalidConfig(format!(
                    "missing server '{server_id}'"
                ))
            })?;
            Ok(ResolvedExternalMcpServer {
                id: server_id.to_string(),
                name: format!("Mock {server_id}"),
                enabled: true,
                transport: HydratedExternalMcpTransport::Sse(
                    pamu_provider_api::HydratedExternalMcpRemoteTransport {
                        url,
                        headers: Vec::new(),
                        bearer_token: None,
                    },
                ),
                secret_values: Vec::new(),
            })
        }

        fn collect_active_secret_values(
            &self,
        ) -> Result<Vec<String>, pamu_provider_api::ExternalMcpResolveError> {
            Ok(Vec::new())
        }
    }

    /// Reads one raw HTTP/1.1 request head + exact `Content-Length` body from `socket`.
    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<(String, Vec<u8>)> {
        let mut buf = Vec::with_capacity(2048);
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            let n = socket.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let content_len = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = socket.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        Some((head, buf[header_end..header_end + content_len].to_vec()))
    }

    /// Spawns a loopback mock MCP 2024-11-05 dual-channel HTTP+SSE server returning `http://127.0.0.1:<port>/sse`.
    async fn spawn_mock_legacy_sse_server(
        mode: MockSseMode,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://127.0.0.1:{}/sse", addr.port());
        let active_sse: Arc<tokio::sync::Mutex<Option<mpsc::UnboundedSender<String>>>> =
            Arc::new(tokio::sync::Mutex::new(None));
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let active_sse = Arc::clone(&active_sse);
                tokio::spawn(async move {
                    let Some((head, body)) = read_http_request(&mut socket).await else {
                        return;
                    };
                    if head.starts_with("GET /sse ") {
                        match mode {
                            MockSseMode::HttpNotFound => {
                                let _ = socket
                                    .write_all(
                                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
                                    )
                                    .await;
                            }
                            MockSseMode::CrossOriginEndpoint => {
                                let _ = socket
                                    .write_all(
                                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: https://evil.example/messages\n\n",
                                    )
                                    .await;
                            }
                            MockSseMode::ValidSplitEndpoint => {
                                let (conn_tx, mut conn_rx) = mpsc::unbounded_channel::<String>();
                                *active_sse.lock().await = Some(conn_tx);
                                let _ = socket
                                    .write_all(
                                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\nevent: endpoint\n",
                                    )
                                    .await;
                                let _ = socket.flush().await;
                                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                                let _ = socket.write_all(b"data: /messages\n\n").await;
                                let _ = socket.flush().await;
                                while let Some(frame) = conn_rx.recv().await {
                                    if socket.write_all(frame.as_bytes()).await.is_err() {
                                        break;
                                    }
                                    let _ = socket.flush().await;
                                }
                            }
                        }
                        return;
                    }
                    if head.starts_with("POST /messages ") {
                        if let Ok(req) = serde_json::from_slice::<serde_json::Value>(&body) {
                            let method = req["method"].as_str().unwrap_or_default();
                            let id = req.get("id").cloned();
                            let response = match (method, id) {
                                ("initialize", Some(req_id)) => Some(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "result": {
                                        "protocolVersion": "2024-11-05",
                                        "capabilities": { "tools": {} },
                                        "serverInfo": { "name": "mock-sse", "version": "1.0.0" }
                                    }
                                })),
                                ("tools/list", Some(req_id)) => Some(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "result": {
                                        "tools": [{
                                            "name": "ping_tool",
                                            "description": "Echo tool",
                                            "inputSchema": { "type": "object" }
                                        }]
                                    }
                                })),
                                _ => None,
                            };
                            if let Some(payload) = response
                                && let Some(tx) = active_sse.lock().await.as_ref()
                            {
                                let _ = tx.send(format!("event: message\ndata: {payload}\n\n"));
                            }
                        }
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        let _ = socket.flush().await;
                    }
                });
            }
        });
        (url, handle)
    }

    /// Builds a dummy `McpServerState` row in `Disconnected` state for cache-overlay checks.
    fn dummy_state(server_id: &str) -> McpServerState {
        McpServerState {
            id: server_id.to_string(),
            name: server_id.to_string(),
            source: McpServerSource::UserPamu,
            source_label: "User".into(),
            source_path: None,
            transport_kind: pamu_provider_api::ExternalMcpTransportKind::Sse,
            status: McpServerStatus::Disconnected,
            enabled: true,
            conflict_state: super::super::McpConflictState::None,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
            oauth_status: None,
            native_import_preview: None,
        }
    }

    /// Verifies `LegacySseTransport` probes an asynchronous MCP 2024-11-05 server over GET SSE + POST 202
    /// and fails closed on HTTP 404 or cross-origin `endpoint` events.
    #[tokio::test]
    async fn legacy_sse_probes_split_stream_and_fails_closed_on_404_and_cross_origin() {
        let (ok_url, ok_task) = spawn_mock_legacy_sse_server(MockSseMode::ValidSplitEndpoint).await;
        let (not_found_url, nf_task) =
            spawn_mock_legacy_sse_server(MockSseMode::HttpNotFound).await;
        let (x_origin_url, xo_task) =
            spawn_mock_legacy_sse_server(MockSseMode::CrossOriginEndpoint).await;

        let resolver = Arc::new(SseResolver {
            urls: HashMap::from([
                ("ok".into(), ok_url),
                ("nf".into(), not_found_url),
                ("xo".into(), x_origin_url),
            ]),
        });
        let router = ExternalMcpProber::new(resolver);
        let ws = Uuid::new_v4();

        let ok_res = router
            .probe_server("ok", Some(ws), None, "ws:ok", None)
            .await;
        assert_eq!(ok_res.status, McpServerStatus::Connected);
        assert_eq!(ok_res.tool_count, 1);
        assert_eq!(ok_res.tools[0].name, "ping_tool");

        let nf_res = router
            .probe_server("nf", Some(ws), None, "ws:nf", None)
            .await;
        assert_eq!(nf_res.status, McpServerStatus::Failed);
        assert_eq!(
            nf_res.diagnostic.as_ref().map(|d| d.kind),
            Some(McpFailureKind::ProtocolHandshakeFailed)
        );

        let xo_res = router
            .probe_server("xo", Some(ws), None, "ws:xo", None)
            .await;
        assert_eq!(xo_res.status, McpServerStatus::Failed);
        assert_eq!(
            xo_res.diagnostic.as_ref().map(|d| d.kind),
            Some(McpFailureKind::InvalidConfig)
        );

        ok_task.abort();
        nf_task.abort();
        xo_task.abort();
    }

    /// Verifies `disable_server(Some(ws_a), ...)` evicts only `ws_a`'s cached entries while
    /// leaving `ws_b`'s cached overlay intact.
    #[tokio::test]
    async fn disable_evicts_only_target_workspace_cache_entries() {
        let (ok_url, ok_task) = spawn_mock_legacy_sse_server(MockSseMode::ValidSplitEndpoint).await;
        let resolver = Arc::new(SseResolver {
            urls: HashMap::from([
                ("workspace:ws_item".into(), ok_url.clone()),
                ("shared_user".into(), ok_url),
            ]),
        });
        let router = ExternalMcpProber::new(resolver);

        let ws_a = Uuid::new_v4();
        let ws_b = Uuid::new_v4();
        let root_a = format!("ws:{ws_a}");
        let root_b = format!("ws:{ws_b}");

        assert_eq!(
            router
                .probe_server("workspace:ws_item", Some(ws_a), None, &root_a, None)
                .await
                .status,
            McpServerStatus::Connected
        );
        assert_eq!(
            router
                .probe_server("shared_user", Some(ws_a), None, &root_a, None)
                .await
                .status,
            McpServerStatus::Connected
        );
        assert_eq!(
            router
                .probe_server("shared_user", Some(ws_b), None, &root_b, None)
                .await
                .status,
            McpServerStatus::Connected
        );

        // Disabling `ws_item` in `ws_a` clears `workspace:ws_item` for `ws_a` only.
        router.disable_server(Some(ws_a), "ws_item").await;
        let mut ws_a_decl_state = vec![dummy_state("workspace:ws_item")];
        router
            .overlay_live_states(&root_a, &mut ws_a_decl_state)
            .await;
        assert_eq!(ws_a_decl_state[0].status, McpServerStatus::Disconnected);

        // Disabling `shared_user` in `ws_a` clears `root_a` cache while keeping `root_b` Connected.
        router.disable_server(Some(ws_a), "shared_user").await;
        let mut a_states = vec![dummy_state("shared_user")];
        let mut b_states = vec![dummy_state("shared_user")];
        router.overlay_live_states(&root_a, &mut a_states).await;
        router.overlay_live_states(&root_b, &mut b_states).await;
        assert_eq!(a_states[0].status, McpServerStatus::Disconnected);
        assert_eq!(b_states[0].status, McpServerStatus::Connected);

        let snapshots = router.diagnostic_snapshots().await;
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].server_id, "shared_user");

        ok_task.abort();
    }

    /// Verifies timed-out stdio MCP probes reap both direct child and spawned grandchildren via process tree.
    #[tokio::test]
    async fn probe_stdio_timeout_reaps_child_and_grandchild_tree() {
        let Ok(node) = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        ) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let child_pid_path = dir.path().join("child.pid");
        let grand_pid_path = dir.path().join("grand.pid");
        let script = r#"
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 15000);"], { stdio: "ignore" });
fs.writeFileSync(process.env.PAMU_TEST_CHILD_PID, String(process.pid));
fs.writeFileSync(process.env.PAMU_TEST_GRAND_PID, String(grand.pid));
setTimeout(() => process.exit(0), 15000);
"#;
        let server = ResolvedExternalMcpServer {
            id: "hanging-stdio".into(),
            name: "hanging-stdio".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: node.to_string_lossy().into_owned(),
                args: vec!["-e".into(), script.into()],
                env: vec![
                    pamu_provider_api::HydratedMcpEnvEntry::plain(
                        "PAMU_TEST_CHILD_PID",
                        child_pid_path.to_string_lossy().into_owned(),
                    ),
                    pamu_provider_api::HydratedMcpEnvEntry::plain(
                        "PAMU_TEST_GRAND_PID",
                        grand_pid_path.to_string_lossy().into_owned(),
                    ),
                ],
            },
            secret_values: Vec::new(),
        };
        let resolver = SseResolver {
            urls: HashMap::new(),
        };
        let dir_path = dir.path().to_path_buf();
        let probe_handle = tokio::spawn(async move {
            super::super::mcp_probe::probe::probe_server_with_rmcp(
                &server,
                Some(dir_path.as_path()),
                &resolver,
                std::time::Duration::from_millis(900),
            )
            .await
        });

        let wait_pids = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while (!child_pid_path.exists() || !grand_pid_path.exists())
            && tokio::time::Instant::now() < wait_pids
        {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let child_pid: u32 = std::fs::read_to_string(&child_pid_path)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let grand_pid: u32 = std::fs::read_to_string(&grand_pid_path)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let owned_child_while_live = pamu_platform::process::is_pamu_owned_pid(child_pid);
        let owned_grand_while_live = pamu_platform::process::is_pamu_owned_pid(grand_pid);

        let err = probe_handle.await.unwrap().unwrap_err();
        assert_eq!(err.kind, McpFailureKind::Timeout);
        assert!(
            owned_child_while_live,
            "stdio probe child {child_pid} must be registered in Pamu's managed process table"
        );
        assert!(
            owned_grand_while_live,
            "stdio probe grandchild {grand_pid} must be covered by Pamu's process tree"
        );

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while (pamu_platform::process::is_process_alive(child_pid)
            || pamu_platform::process::is_process_alive(grand_pid))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            !pamu_platform::process::is_process_alive(child_pid),
            "stdio child {child_pid} must be terminated on timeout"
        );
        assert!(
            !pamu_platform::process::is_process_alive(grand_pid),
            "stdio grandchild {grand_pid} must be terminated on timeout"
        );
    }

    /// Verifies workspace stdio MCP declarations spawn inside `execution_root` (no per-MCP `cwd`)
    /// and only register sensitive env/header values in `secret_values` (leaving `NODE_ENV=production` unredacted).
    #[tokio::test]
    async fn stdio_mcp_spawns_in_execution_root_and_preserves_non_sensitive_env() {
        use std::collections::BTreeMap;

        use pamu_provider_api::ExternalMcpTransportKind;

        use crate::extensions::WorkspaceMcpDeclaration;

        let Ok(node) = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        ) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();

        let decl = WorkspaceMcpDeclaration {
            name: "ws-rel".into(),
            source_path: ".mcp.json".into(),
            transport_kind: ExternalMcpTransportKind::Stdio,
            command: Some(node.to_string_lossy().into_owned()),
            args: vec![
                "-e".into(),
                "console.error('CWD=' + process.cwd() + ' ENV=' + process.env.NODE_ENV + ' SEC=' + process.env.API_TOKEN); process.exit(1);".into(),
            ],
            url: None,
            env: BTreeMap::from([
                ("NODE_ENV".into(), "production".into()),
                ("API_TOKEN".into(), "super-secret-value-999".into()),
            ]),
            headers: BTreeMap::from([
                ("X-Env-Tag".into(), "staging".into()),
                ("X-Api-Key".into(), "header-secret-777".into()),
            ]),
        };
        let resolver = SseResolver {
            urls: HashMap::new(),
        };
        let resolved = crate::extensions::mcp_probe::probe::build_workspace_resolved_server(
            "ws-rel", &decl, &resolver,
        )
        .unwrap();

        assert!(
            !resolved.secret_values.iter().any(|v| v == "production"),
            "non-sensitive NODE_ENV value must not be added to secret_values"
        );
        assert!(
            !resolved.secret_values.iter().any(|v| v == "staging"),
            "non-sensitive header value must not be added to secret_values"
        );
        assert!(
            resolved
                .secret_values
                .iter()
                .any(|v| v == "super-secret-value-999")
        );
        assert!(
            resolved
                .secret_values
                .iter()
                .any(|v| v == "header-secret-777")
        );

        let err = crate::extensions::mcp_probe::probe::probe_server_with_rmcp(
            &resolved,
            Some(dir.path()),
            &resolver,
            std::time::Duration::from_secs(5),
        )
        .await
        .expect_err("test script exits with code 1 after logging cwd/env");
        let combined = format!(
            "{} {}",
            err.summary,
            err.stderr_tail.as_deref().unwrap_or_default()
        );
        let expected_root =
            dunce::canonicalize(dir.path()).unwrap_or_else(|_| dir.path().to_path_buf());
        let expected_name = expected_root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        assert!(
            combined.contains(&*expected_root.to_string_lossy())
                || combined.contains(expected_name),
            "stderr must show process spawned inside execution_root, got: {combined}"
        );
        assert!(
            combined.contains("ENV=production"),
            "non-sensitive NODE_ENV=production must not be redacted in stderr, got: {combined}"
        );
        assert!(
            !combined.contains("super-secret-value-999"),
            "sensitive API_TOKEN value must still be redacted in stderr, got: {combined}"
        );
    }

    /// Verifies remote Streamable HTTP and legacy SSE MCP probes never follow HTTP 30x redirects,
    /// preventing vaulted custom authentication headers from leaking to cross-origin redirect targets.
    #[tokio::test]
    async fn remote_mcp_probes_reject_redirects_without_leaking_custom_headers() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use pamu_provider_api::HydratedExternalMcpRemoteTransport;

        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_hits = Arc::new(AtomicUsize::new(0));
        let target_hits_task = Arc::clone(&target_hits);
        let target_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = target_listener.accept().await {
                target_hits_task.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .await;
            }
        });

        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_addr = redirect_listener.local_addr().unwrap();
        let redirect_location = format!("http://{target_addr}/stolen");
        let redirect_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = redirect_listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {redirect_location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let resolver = SseResolver {
            urls: HashMap::new(),
        };
        let base_remote = HydratedExternalMcpRemoteTransport {
            url: format!("http://{redirect_addr}/mcp"),
            headers: vec![("X-API-Key".into(), "vaulted-secret-header-123".into())],
            bearer_token: None,
        };

        let http_server = ResolvedExternalMcpServer {
            id: "redirect-http".into(),
            name: "redirect-http".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(base_remote.clone()),
            secret_values: vec!["vaulted-secret-header-123".into()],
        };
        let http_err = crate::extensions::mcp_probe::probe::probe_server_with_rmcp(
            &http_server,
            None,
            &resolver,
            std::time::Duration::from_secs(3),
        )
        .await
        .expect_err("Streamable HTTP probe must fail on HTTP 302 redirect");
        assert_eq!(
            http_err.kind,
            McpFailureKind::InvalidConfig,
            "Streamable HTTP redirect must classify as InvalidConfig; got: {http_err:?}"
        );
        assert!(!http_err.summary.contains("vaulted-secret-header-123"));

        let sse_server = ResolvedExternalMcpServer {
            id: "redirect-sse".into(),
            name: "redirect-sse".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Sse(base_remote),
            secret_values: vec!["vaulted-secret-header-123".into()],
        };
        let sse_err = crate::extensions::mcp_probe::probe::probe_server_with_rmcp(
            &sse_server,
            None,
            &resolver,
            std::time::Duration::from_secs(3),
        )
        .await
        .expect_err("Legacy SSE probe must reject HTTP 302 redirect");
        assert_eq!(sse_err.kind, McpFailureKind::InvalidConfig);
        assert!(sse_err.summary.contains("redirect"));

        assert_eq!(
            target_hits.load(Ordering::SeqCst),
            0,
            "redirect target must receive zero requests so custom headers never leak"
        );

        redirect_task.abort();
        target_task.abort();
    }

    /// Verifies `discover_skills` stops traversing once `MAX_WORKSPACE_SKILLS` is reached without
    /// opening or YAML-parsing skill files beyond the cap.
    #[test]
    fn discover_skills_stops_traversal_at_cap_without_parsing_remaining_yaml_files() {
        use pamu_provider_api::MAX_WORKSPACE_SKILLS;

        use crate::extensions::discover_skills;

        let dir = tempfile::tempdir().unwrap();
        let skills_root = dir.path().join(".claude").join("skills");
        std::fs::create_dir_all(&skills_root).unwrap();

        // Populate MAX_WORKSPACE_SKILLS valid skills with lexicographically early names.
        for idx in 0..MAX_WORKSPACE_SKILLS {
            let folder = skills_root.join(format!("a-{idx:04}"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join("SKILL.md"),
                format!("---\nname: skill-{idx:04}\ndescription: Valid skill {idx}\n---\nBody\n"),
            )
            .unwrap();
        }
        // Populate 20 extra folders beyond the cap containing invalid YAML frontmatter that
        // would emit parse warnings if opened.
        for idx in 0..20 {
            let folder = skills_root.join(format!("z-overflow-{idx:02}"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join("SKILL.md"),
                "---\nname: [unterminated_yaml_beyond_cap\ndescription: broken\n---\n",
            )
            .unwrap();
        }

        let res = discover_skills(None, Some(dir.path()), None, &[], None);
        assert_eq!(res.skills.len(), MAX_WORKSPACE_SKILLS);
        assert!(res.truncated);
        assert!(
            !res.diagnostics
                .iter()
                .any(|w| w.message.contains("unterminated")
                    || w.path.as_deref().is_some_and(|p| p.contains("z-overflow"))),
            "overflow skill files beyond MAX_WORKSPACE_SKILLS must not be opened/parsed; diagnostics: {:?}",
            res.diagnostics
        );
    }

    /// Verifies `StderrRingBuffer` preserves stateful UTF-8 and ANSI parsing across pipe chunk boundaries
    /// and recovers cleanly from unterminated OSC sequences across newlines.
    #[test]
    fn stderr_ring_buffer_handles_split_utf8_and_ansi_across_chunks() {
        use crate::extensions::StderrRingBuffer;

        let resolver = SseResolver {
            urls: HashMap::new(),
        };
        let mut ring = StderrRingBuffer::default();
        // Split both an ANSI color escape (`\x1b[31m`) and a 3-byte UTF-8 CJK character (`中` = E4 B8 AD).
        ring.push_bytes(b"\x1b[3");
        ring.push_bytes(b"1merr:\xe4\xb8");
        ring.push_bytes(b"\xad\x1b[0m ok\n");
        // An unterminated OSC sequence must not swallow subsequent diagnostic lines.
        ring.push_bytes(b"\x1b]0;unterminated-title\nnext line survives\n");

        let rendered = ring
            .render_redacted(&[], &resolver)
            .expect("stderr tail must retain decoded text");
        assert_eq!(rendered, "err:中 ok\n\nnext line survives");
        assert!(!ring.was_truncated());
    }

    /// Verifies remote MCP probes send exactly one `Authorization` header (the Bearer token)
    /// when a custom header specifies a conflicting case-variant `authorization` entry.
    #[tokio::test]
    async fn mcp_probe_deduplicates_case_insensitive_authorization_header() {
        use pamu_provider_api::HydratedExternalMcpRemoteTransport;

        let captured = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let captured_server = std::sync::Arc::clone(&captured);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                if let Ok(n) = sock.read(&mut buf).await
                    && n > 0
                {
                    captured_server
                        .lock()
                        .await
                        .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let resolver = SseResolver {
            urls: HashMap::new(),
        };
        let remote = HydratedExternalMcpRemoteTransport {
            url: format!("http://{addr}/mcp"),
            headers: vec![
                ("authorization".into(), "Basic stale-cred".into()),
                ("X-Custom-Key".into(), "custom-val".into()),
            ],
            bearer_token: Some("vault-bearer-token".into()),
        };

        let http_server = ResolvedExternalMcpServer {
            id: "dedup-http".into(),
            name: "dedup-http".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(remote.clone()),
            secret_values: vec!["vault-bearer-token".into(), "stale-cred".into()],
        };
        let _ = crate::extensions::mcp_probe::probe::probe_server_with_rmcp(
            &http_server,
            None,
            &resolver,
            std::time::Duration::from_secs(3),
        )
        .await;

        let sse_server = ResolvedExternalMcpServer {
            id: "dedup-sse".into(),
            name: "dedup-sse".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Sse(remote),
            secret_values: vec!["vault-bearer-token".into(), "stale-cred".into()],
        };
        let _ = crate::extensions::mcp_probe::probe::probe_server_with_rmcp(
            &sse_server,
            None,
            &resolver,
            std::time::Duration::from_secs(3),
        )
        .await;

        task.abort();
        let reqs = captured.lock().await;
        assert_eq!(reqs.len(), 2, "expected one request from each probe path");
        for raw in reqs.iter() {
            let auth_lines: Vec<&str> = raw
                .lines()
                .filter(|line| line.to_ascii_lowercase().starts_with("authorization:"))
                .collect();
            assert_eq!(
                auth_lines.len(),
                1,
                "duplicate or missing Authorization header in request:\n{raw}"
            );
            assert!(
                auth_lines[0]
                    .to_ascii_lowercase()
                    .contains("bearer vault-bearer-token"),
                "expected Bearer token header, got: {}",
                auth_lines[0]
            );
            assert!(
                raw.to_ascii_lowercase()
                    .contains("x-custom-key: custom-val"),
                "non-auth custom header must remain intact:\n{raw}"
            );
        }
    }

    /// Verifies `.mcp.json` unparsed passthrough, enabled-only User shadowing, and env expansion rules.
    #[test]
    fn mcp_trust_shadowing_and_env_expansion() {
        use std::collections::BTreeSet;

        use pamu_provider_api::HydratedExternalMcpRemoteTransport;

        use crate::extensions::{
            EXTENSIONS_DISCOVERY_CACHE_TTL_MS, McpConflictState,
            evaluate_workspace_session_trust_policy,
            mcp_probe::env_expand::{
                EnvExpandError, expand_resolved_server, expand_stdio_fields_with_options,
            },
            project_workspace_mcp_states,
        };

        assert_eq!(EXTENSIONS_DISCOVERY_CACHE_TTL_MS, 20_000);

        // 1. Unparsed `.mcp.json` entries stay out of `disabled_workspace_mcp_names`.
        let ws = tempfile::tempdir().unwrap();
        std::fs::write(
            ws.path().join(".mcp.json"),
            r#"{"mcpServers":{"bad":{"url":"ftp://invalid"},"good":{"command":"node"}}}"#,
        )
        .unwrap();
        let disabled_user_policy =
            evaluate_workspace_session_trust_policy(ws.path(), &[], &BTreeSet::new());
        assert!(disabled_user_policy.disabled_workspace_mcp_names.is_empty());

        // Only enabled UserPamu servers shadow workspace declarations.
        let shadowed = evaluate_workspace_session_trust_policy(
            ws.path(),
            &[],
            &BTreeSet::from(["good".to_string()]),
        );
        assert_eq!(shadowed.disabled_workspace_mcp_names, vec!["good"]);
        let ws_states = project_workspace_mcp_states(
            &crate::extensions::discover_workspace_mcp_declarations(ws.path()).declarations,
            &[],
            &BTreeSet::new(),
        );
        assert_eq!(ws_states[0].conflict_state, McpConflictState::None);

        // 2. Bare `${VAR:-default}` expands only when `allow_bare_var` is true; post-expansion URL validates scheme/chars.
        let bare_ok = expand_stdio_fields_with_options(
            "node",
            &["${PAMU_UNSET_BAR_XYZ:-fallback}".into()],
            &[],
            true,
        )
        .unwrap();
        assert_eq!(bare_ok.args, vec!["fallback"]);
        let bare_kept = expand_stdio_fields_with_options(
            "node",
            &["${PAMU_UNSET_BAR_XYZ:-fallback}".into()],
            &[],
            false,
        )
        .unwrap();
        assert_eq!(bare_kept.args, vec!["${PAMU_UNSET_BAR_XYZ:-fallback}"]);
        let space_remote = ResolvedExternalMcpServer {
            id: "workspace:bad-space".into(),
            name: "bad-space".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(
                HydratedExternalMcpRemoteTransport {
                    url: "https://example.com/${PAMU_UNSET_SPACE_XYZ:-foo bar}".into(),
                    headers: vec![],
                    bearer_token: None,
                },
            ),
            secret_values: vec![],
        };
        assert!(matches!(
            expand_resolved_server(&space_remote),
            Err(EnvExpandError::InvalidUrl(_))
        ));
        let bad_remote = ResolvedExternalMcpServer {
            id: "ws-bad".into(),
            name: "ws-bad".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(
                HydratedExternalMcpRemoteTransport {
                    url: "ftp://example.com/mcp".into(),
                    headers: vec![],
                    bearer_token: None,
                },
            ),
            secret_values: vec![],
        };
        assert!(matches!(
            expand_resolved_server(&bad_remote),
            Err(EnvExpandError::InvalidUrl(_))
        ));
    }

    /// Verifies disabled native MCP entries, `dropped_cwd`, and `ProviderConfigRoots` ignoring `shadow_home_path`.
    #[test]
    fn native_mcp_flags_and_config_roots() {
        use std::collections::{BTreeMap, BTreeSet, HashMap};

        use pamu_provider_api::{CodexInstanceConfig, ExternalMcpTransportKind, ProviderConfig};

        use crate::extensions::{
            McpConflictState, McpServerSource, McpServerStatus, ProviderConfigRoots,
            ProviderNativeMcpEntry, build_native_import_preview, project_workspace_mcp_states,
            reconcile_conflict_states,
        };

        let ws = tempfile::tempdir().unwrap();
        std::fs::write(
            ws.path().join(".mcp.json"),
            r#"{"mcpServers":{"good":{"command":"node"}}}"#,
        )
        .unwrap();
        let ws_states = project_workspace_mcp_states(
            &crate::extensions::discover_workspace_mcp_declarations(ws.path()).declarations,
            &[],
            &BTreeSet::new(),
        );

        // 3. Disabled native MCP projects Disabled with `dropped_cwd` and does not shadow Pamu.
        let native_disabled = ProviderNativeMcpEntry {
            provider: "claude".into(),
            name: "good".into(),
            source_label: "Claude".into(),
            source_path: "~/.claude.json".into(),
            transport_kind: ExternalMcpTransportKind::Stdio,
            command: Some("npx".into()),
            args: vec![],
            has_cwd: true,
            native_enabled: false,
            url: None,
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
            fingerprint: "fp-native".into(),
        };
        let preview = build_native_import_preview(&native_disabled, true);
        assert!(preview.dropped_cwd);
        assert!(!preview.native_enabled);
        let mut reconciled = ws_states;
        reconcile_conflict_states(
            &mut reconciled,
            &HashMap::new(),
            &[native_disabled],
            true,
            &BTreeSet::from(["claude".to_string()]),
        );
        let native_row = reconciled
            .iter()
            .find(|s| s.source == McpServerSource::ProviderNative)
            .unwrap();
        assert_eq!(native_row.status, McpServerStatus::Disabled);
        assert!(!native_row.enabled);
        assert_eq!(reconciled[0].conflict_state, McpConflictState::None);

        // 4. `ProviderConfigRoots` honors `home_path` and ignores `shadow_home_path`.
        let base_dir = tempfile::tempdir().unwrap();
        let shadow_dir = tempfile::tempdir().unwrap();
        let roots = ProviderConfigRoots::from_home(None).with_instance(
            "codex",
            Some(&ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(base_dir.path().to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow_dir.path().to_string_lossy().into_owned()),
                ..CodexInstanceConfig::default()
            })),
            &[],
            None,
        );
        assert_eq!(
            roots.effective_codex_dir().unwrap(),
            dunce::canonicalize(base_dir.path()).unwrap()
        );
    }

    /// Verifies nested `.claude/CLAUDE.md` / `.claude/rules/**/*.md` bounds and active-provider skill priority.
    #[test]
    fn claude_rules_depth_and_active_provider_skill_priority() {
        use pamu_provider_api::MAX_WORKSPACE_SKILLS;

        use crate::extensions::{discover_project_rules, discover_skills};

        // 5. Workspace `.claude/CLAUDE.md` and nested `.claude/rules/**/*.md` (depth <= 4, skips `.git`/`node_modules`).
        let rules_ws = tempfile::tempdir().unwrap();
        let claude_rules = rules_ws.path().join(".claude").join("rules");
        std::fs::create_dir_all(claude_rules.join("sub").join("deep")).unwrap();
        std::fs::create_dir_all(claude_rules.join("node_modules").join("pkg")).unwrap();
        std::fs::create_dir_all(
            claude_rules
                .join("d1")
                .join("d2")
                .join("d3")
                .join("d4")
                .join("d5"),
        )
        .unwrap();
        std::fs::write(
            rules_ws.path().join(".claude").join("CLAUDE.md"),
            "# nested",
        )
        .unwrap();
        std::fs::write(claude_rules.join("sub").join("deep").join("r.md"), "# rule").unwrap();
        std::fs::write(
            claude_rules
                .join("node_modules")
                .join("pkg")
                .join("skip.md"),
            "# skip",
        )
        .unwrap();
        std::fs::write(
            claude_rules
                .join("d1")
                .join("d2")
                .join("d3")
                .join("d4")
                .join("d5")
                .join("too-deep.md"),
            "# too deep",
        )
        .unwrap();
        let discovered_rules =
            discover_project_rules(None, Some(rules_ws.path()), Some("claude"), None);
        assert!(
            discovered_rules
                .rules
                .iter()
                .any(|r| r.display_path == ".claude/CLAUDE.md")
        );
        assert!(
            discovered_rules
                .rules
                .iter()
                .any(|r| r.display_path == ".claude/rules/sub/deep/r.md")
        );
        assert!(
            !discovered_rules
                .rules
                .iter()
                .any(|r| r.display_path.contains("node_modules"))
        );
        assert!(
            !discovered_rules
                .rules
                .iter()
                .any(|r| r.display_path.contains("too-deep.md"))
        );

        // 6. Active-provider skill root priority prevents unrelated providers from exhausting cap.
        let skills_ws = tempfile::tempdir().unwrap();
        let codex_root = skills_ws.path().join(".codex").join("skills");
        for idx in 0..(MAX_WORKSPACE_SKILLS + 2) {
            let folder = codex_root.join(format!("codex-s-{idx:03}"));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join("SKILL.md"),
                format!("---\nname: codex-s-{idx:03}\ndescription: test\n---\nbody"),
            )
            .unwrap();
        }
        let claude_skill = skills_ws
            .path()
            .join(".claude")
            .join("skills")
            .join("active-claude");
        std::fs::create_dir_all(&claude_skill).unwrap();
        std::fs::write(
            claude_skill.join("SKILL.md"),
            "---\nname: active-claude\ndescription: prioritized\n---\nbody",
        )
        .unwrap();
        let discovered_skills =
            discover_skills(None, Some(skills_ws.path()), None, &[], Some("claude"));
        assert!(
            discovered_skills
                .skills
                .iter()
                .any(|s| s.name == "active-claude"),
            "active provider skill root must be scanned before unrelated roots exhaust cap"
        );
    }

    /// Verifies isolated `CLAUDE_CONFIG_DIR` scans only its own `.claude.json` and never parent/home configs.
    #[test]
    fn isolated_claude_config_dir_excludes_parent_and_home_native_mcps() {
        use crate::extensions::{ProviderConfigRoots, discover_provider_native_mcps_with_roots};

        let home = tempfile::tempdir().unwrap();
        let parent = tempfile::tempdir().unwrap();
        let isolated = parent.path().join("claude-profile");
        std::fs::create_dir_all(&isolated).unwrap();
        std::fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"home-srv":{"command":"node"}}}"#,
        )
        .unwrap();
        std::fs::write(
            parent.path().join(".claude.json"),
            r#"{"mcpServers":{"parent-srv":{"command":"node"}}}"#,
        )
        .unwrap();
        std::fs::write(
            isolated.join(".claude.json"),
            r#"{"mcpServers":{"isolated-srv":{"command":"node"}}}"#,
        )
        .unwrap();

        let roots = ProviderConfigRoots {
            home_dir: Some(dunce::canonicalize(home.path()).unwrap()),
            claude_config_dir: Some(dunce::canonicalize(&isolated).unwrap()),
            ..ProviderConfigRoots::default()
        };
        let entries = discover_provider_native_mcps_with_roots(&roots, Some("claude"));
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["isolated-srv"]);
    }

    /// Verifies custom-root user skills report their actual path and pass `resolve_verified_skill_path_with_roots`.
    #[test]
    fn custom_root_skill_discovery_and_path_verification() {
        use crate::extensions::{
            ProviderConfigRoots, discover_skills_with_roots, resolve_verified_skill_path_with_roots,
        };

        let home = tempfile::tempdir().unwrap();
        let custom_claude = tempfile::tempdir().unwrap();
        let skill_dir = custom_claude.path().join("skills").join("custom-only");
        std::fs::create_dir_all(&skill_dir).unwrap();
        let skill_file = skill_dir.join("SKILL.md");
        std::fs::write(
            &skill_file,
            "---\nname: custom-only\ndescription: from custom root\n---\nbody",
        )
        .unwrap();

        let canonical_custom = dunce::canonicalize(custom_claude.path()).unwrap();
        let roots = ProviderConfigRoots {
            home_dir: Some(dunce::canonicalize(home.path()).unwrap()),
            claude_config_dir: Some(canonical_custom.clone()),
            ..ProviderConfigRoots::default()
        };
        let discovered = discover_skills_with_roots(None, None, &roots, &[], Some("claude"));
        let entry = discovered
            .skills
            .iter()
            .find(|s| s.name == "custom-only")
            .expect("custom-root skill discovered");
        let display_path = entry
            .display_path
            .as_deref()
            .expect("custom-root skill has display_path");
        assert!(
            !display_path.starts_with("~/"),
            "custom-root skill must not spoof home-relative display_path: {display_path}"
        );
        let expected = dunce::canonicalize(&skill_file).unwrap();
        let verified =
            resolve_verified_skill_path_with_roots(None, &roots, display_path, Some("claude"));
        assert_eq!(verified.as_deref(), Some(expected.as_path()));
        assert!(
            resolve_verified_skill_path_with_roots(
                None,
                &roots,
                "~/.claude/skills/custom-only/SKILL.md",
                Some("claude"),
            )
            .is_none(),
            "home-relative alias must not resolve into a separate custom config dir"
        );
        assert!(
            resolve_verified_skill_path_with_roots(None, &roots, display_path, Some("codex"))
                .is_none(),
            "provider mismatch must reject custom claude skill"
        );
    }

    /// Verifies Antigravity native MCP discovery reads `<profile_dir>/config/mcp_config.json`.
    #[test]
    fn antigravity_profile_dir_discovers_native_mcp_config() {
        use crate::extensions::{ProviderConfigRoots, discover_provider_native_mcps_with_roots};

        let profile = tempfile::tempdir().unwrap();
        let config_dir = profile.path().join("config");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::write(
            config_dir.join("mcp_config.json"),
            r#"{"mcpServers":{"agy-srv":{"command":"node"}}}"#,
        )
        .unwrap();

        let roots = ProviderConfigRoots {
            antigravity_profile_dir: Some(dunce::canonicalize(profile.path()).unwrap()),
            ..ProviderConfigRoots::default()
        };
        let entries = discover_provider_native_mcps_with_roots(&roots, Some("antigravity"));
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["agy-srv"]);
    }

    /// Verifies non-existent isolated config dirs never fall back to home MCPs or skills,
    /// Antigravity profile dirs never leak `~/.gemini/settings.json`, and skill verification
    /// honors `antigravity_profile_dir` and Windows case-insensitive absolute paths.
    #[test]
    fn isolated_missing_roots_and_antigravity_profile_prevent_home_leaks() {
        use crate::extensions::{
            ProviderConfigRoots, discover_provider_native_mcps_with_roots,
            resolve_verified_skill_path_with_roots,
        };

        let home = tempfile::tempdir().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let missing_claude = home.path().join("does-not-exist-claude");
        let missing_agy = home.path().join("does-not-exist-agy");

        // Seed home MCPs and skills that must NOT leak through isolated roots.
        std::fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"home-claude":{"command":"node"}}}"#,
        )
        .unwrap();
        let gemini_dir = home.path().join(".gemini");
        std::fs::create_dir_all(&gemini_dir).unwrap();
        std::fs::write(
            gemini_dir.join("settings.json"),
            r#"{"mcpServers":{"home-gemini":{"command":"node"}}}"#,
        )
        .unwrap();
        let home_claude_skill = home.path().join(".claude").join("skills").join("leak");
        std::fs::create_dir_all(&home_claude_skill).unwrap();
        std::fs::write(
            home_claude_skill.join("SKILL.md"),
            "---\nname: leak\ndescription: home leak\n---\nbody",
        )
        .unwrap();

        let claude_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "claude",
            None,
            &[],
            Some(&missing_claude),
        );
        assert!(claude_roots.claude_config_dir.is_some());
        assert!(
            discover_provider_native_mcps_with_roots(&claude_roots, Some("claude")).is_empty(),
            "missing isolated CLAUDE_CONFIG_DIR must not leak ~/.claude.json"
        );
        assert!(
            resolve_verified_skill_path_with_roots(
                None,
                &claude_roots,
                "~/.claude/skills/leak/SKILL.md",
                Some("claude"),
            )
            .is_none(),
            "home alias must be rejected when isolated CLAUDE_CONFIG_DIR overrides default root"
        );

        let missing_agy_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "antigravity",
            None,
            &[],
            Some(&missing_agy),
        );
        assert!(
            discover_provider_native_mcps_with_roots(&missing_agy_roots, Some("antigravity"))
                .is_empty(),
            "isolated antigravity profile dir must not fall through to ~/.gemini/settings.json"
        );

        let agy_skill_dir = profile.path().join("skills").join("agy-tool");
        std::fs::create_dir_all(&agy_skill_dir).unwrap();
        let agy_skill_file = agy_skill_dir.join("SKILL.md");
        std::fs::write(
            &agy_skill_file,
            "---\nname: agy-tool\ndescription: profile skill\n---\nbody",
        )
        .unwrap();
        let agy_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "antigravity",
            None,
            &[],
            Some(profile.path()),
        );
        let expected_agy = dunce::canonicalize(&agy_skill_file).unwrap();
        assert_eq!(
            resolve_verified_skill_path_with_roots(
                None,
                &agy_roots,
                &expected_agy.to_string_lossy(),
                Some("antigravity"),
            )
            .as_deref(),
            Some(expected_agy.as_path())
        );

        #[cfg(windows)]
        {
            let upper = expected_agy.to_string_lossy().to_uppercase();
            assert_eq!(
                resolve_verified_skill_path_with_roots(
                    None,
                    &agy_roots,
                    &upper,
                    Some("antigravity")
                )
                .as_deref(),
                Some(expected_agy.as_path())
            );
        }
    }

    /// Verifies Windows case-insensitive `skill.md` lookup inside isolated custom roots.
    #[cfg(windows)]
    #[test]
    fn windows_lowercase_skill_md_in_isolated_custom_root_is_accepted() {
        use crate::extensions::{ProviderConfigRoots, resolve_verified_skill_path_with_roots};

        let home = tempfile::tempdir().unwrap();
        let lower_dir = tempfile::tempdir().unwrap();
        let lower_skill_dir = lower_dir.path().join("skills").join("lower-tool");
        std::fs::create_dir_all(&lower_skill_dir).unwrap();
        let lower_file = lower_skill_dir.join("skill.md");
        std::fs::write(
            &lower_file,
            "---\nname: lower-tool\ndescription: lowercase skill\n---\nbody",
        )
        .unwrap();
        let lower_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "claude",
            None,
            &[],
            Some(lower_dir.path()),
        );
        let expected_lower = dunce::canonicalize(&lower_file).unwrap();
        assert_eq!(
            resolve_verified_skill_path_with_roots(
                None,
                &lower_roots,
                &expected_lower.to_string_lossy(),
                Some("claude"),
            )
            .as_deref(),
            Some(expected_lower.as_path())
        );
    }

    /// Verifies `resolve_native_mcp_import_input_with_roots` imports strictly from isolated roots
    /// with zero leaks from default home configs.
    #[test]
    fn isolated_native_mcp_import_blocks_default_home_leaks() {
        use crate::extensions::{
            ImportNativeMcpServerRequest, NativeMcpImportConflictStrategy, ProviderConfigRoots,
            resolve_native_mcp_import_input_with_roots,
        };

        let home = tempfile::tempdir().unwrap();
        let profile = tempfile::tempdir().unwrap();

        let home_claude_mcp = home.path().join(".claude.json");
        std::fs::write(
            &home_claude_mcp,
            r#"{"mcpServers":{"home-only":{"command":"echo","args":["home"]}}}"#,
        )
        .unwrap();
        let iso_claude = tempfile::tempdir().unwrap();
        std::fs::write(
            iso_claude.path().join(".claude.json"),
            r#"{"mcpServers":{"iso-claude":{"command":"echo","args":["iso"]}}}"#,
        )
        .unwrap();
        let iso_claude_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "claude",
            None,
            &[],
            Some(iso_claude.path()),
        );
        let req_iso = ImportNativeMcpServerRequest {
            provider: "claude".into(),
            provider_instance_id: Some("claude-iso".into()),
            source_name: "iso-claude".into(),
            target_name: None,
            enabled: true,
            conflict_strategy: NativeMcpImportConflictStrategy::FailOnConflict,
            env_fills: Vec::new(),
            header_fills: Vec::new(),
        };
        assert_eq!(
            resolve_native_mcp_import_input_with_roots(&iso_claude_roots, &req_iso)
                .unwrap()
                .0
                .name,
            "iso-claude"
        );
        let req_home_leak = ImportNativeMcpServerRequest {
            source_name: "home-only".into(),
            ..req_iso
        };
        assert!(matches!(
            resolve_native_mcp_import_input_with_roots(&iso_claude_roots, &req_home_leak),
            Err(crate::ExtensionsError::NotFound(_))
        ));

        let agy_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "antigravity",
            None,
            &[],
            Some(profile.path()),
        );
        let agy_cfg_dir = profile.path().join("config");
        std::fs::create_dir_all(&agy_cfg_dir).unwrap();
        std::fs::write(
            agy_cfg_dir.join("mcp_config.json"),
            r#"{"mcpServers":{"iso-agy":{"command":"echo","args":["agy"]}}}"#,
        )
        .unwrap();
        let req_agy = ImportNativeMcpServerRequest {
            provider: "antigravity".into(),
            provider_instance_id: Some("agy-iso".into()),
            source_name: "iso-agy".into(),
            target_name: None,
            enabled: true,
            conflict_strategy: NativeMcpImportConflictStrategy::FailOnConflict,
            env_fills: Vec::new(),
            header_fills: Vec::new(),
        };
        assert_eq!(
            resolve_native_mcp_import_input_with_roots(&agy_roots, &req_agy)
                .unwrap()
                .0
                .name,
            "iso-agy"
        );
        let home_gemini_dir = home.path().join(".gemini");
        std::fs::create_dir_all(&home_gemini_dir).unwrap();
        std::fs::write(
            home_gemini_dir.join("settings.json"),
            r#"{"mcpServers":{"home-gemini":{"command":"echo","args":["leak"]}}}"#,
        )
        .unwrap();
        let req_agy_leak = ImportNativeMcpServerRequest {
            source_name: "home-gemini".into(),
            ..req_agy
        };
        assert!(matches!(
            resolve_native_mcp_import_input_with_roots(&agy_roots, &req_agy_leak),
            Err(crate::ExtensionsError::NotFound(_))
        ));
    }

    /// Verifies symlinked skills in custom provider roots, `antigravity_profile_dir` `GEMINI.md`,
    /// deterministic `.claude/rules` truncation, and `validate_local_dir` sanitization.
    #[test]
    fn custom_roots_symlinks_rules_truncation_and_dir_sanitization() {
        use crate::extensions::{
            ProviderConfigRoots, discover_project_rules_with_roots,
            resolve_verified_skill_path_with_roots,
        };
        use std::fs;

        let home = tempfile::tempdir().unwrap();
        let custom_claude = tempfile::tempdir().unwrap();
        let external_skill = tempfile::tempdir().unwrap();
        fs::write(
            external_skill.path().join("SKILL.md"),
            "---\nname: linked\ndescription: linked skill\n---\nBody",
        )
        .unwrap();
        let skills_dir = custom_claude.path().join("skills");
        fs::create_dir_all(&skills_dir).unwrap();
        let link_path = skills_dir.join("linked");
        #[cfg(windows)]
        let linked_ok = std::os::windows::fs::symlink_dir(external_skill.path(), &link_path)
            .is_ok()
            || pamu_platform::process::create_windows_junction(&link_path, external_skill.path())
                .is_ok();
        #[cfg(unix)]
        let linked_ok = std::os::unix::fs::symlink(external_skill.path(), &link_path).is_ok();
        let agy_dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".gemini")).unwrap();
        fs::write(home.path().join(".gemini").join("GEMINI.md"), "home rule").unwrap();
        fs::write(agy_dir.path().join("GEMINI.md"), "profile rule").unwrap();
        let roots = ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            claude_config_dir: Some(custom_claude.path().to_path_buf()),
            antigravity_profile_dir: Some(agy_dir.path().to_path_buf()),
            ..Default::default()
        };
        if linked_ok {
            let candidate = link_path.join("SKILL.md").to_string_lossy().into_owned();
            assert!(
                resolve_verified_skill_path_with_roots(None, &roots, &candidate, Some("claude"))
                    .is_some()
            );
        }
        let discovered = discover_project_rules_with_roots(None, None, Some("antigravity"), &roots);
        assert!(discovered.rules.iter().any(|r| {
            r.preview
                .as_deref()
                .is_some_and(|p| p.contains("profile rule"))
        }));
        assert!(!discovered.rules.iter().any(|r| {
            r.preview
                .as_deref()
                .is_some_and(|p| p.contains("home rule"))
        }));

        let blank_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "claude",
            None,
            &[("CLAUDE_CONFIG_DIR".into(), "   ".into())],
            None,
        );
        assert_eq!(blank_roots.claude_config_dir, None);
        let quoted = format!("\"{}\"", custom_claude.path().display());
        let quoted_roots = ProviderConfigRoots::from_home(Some(home.path())).with_instance(
            "claude",
            None,
            &[("CLAUDE_CONFIG_DIR".into(), quoted)],
            None,
        );
        assert!(quoted_roots.claude_config_dir.is_some());
    }

    /// Verifies deterministic `.claude/rules` alphabetical truncation, directory-named `.md` resilience,
    /// workspace-relative stdio MCP resolution, and `env_expand` template/redaction invariants.
    #[test]
    fn rules_ordering_stdio_root_resolution_and_env_expand_invariants() {
        use crate::extensions::{
            ProviderConfigRoots, discover_project_rules_with_roots,
            mcp_probe::{
                env_expand::expand_resolved_server, probe::resolve_stdio_command_for_root,
            },
        };
        use pamu_provider_api::{
            HydratedExternalMcpTransport, HydratedMcpEnvEntry, ResolvedExternalMcpServer,
        };
        use std::fs;

        let ws = tempfile::tempdir().unwrap();
        let rules_dir = ws.path().join(".claude").join("rules");
        fs::create_dir_all(rules_dir.join("00-dir.md")).unwrap();
        for idx in 0..35 {
            fs::write(
                rules_dir.join(format!("r-{idx:02}.md")),
                format!("rule {idx}"),
            )
            .unwrap();
        }
        let rules = discover_project_rules_with_roots(
            None,
            Some(ws.path()),
            Some("claude"),
            &ProviderConfigRoots::default(),
        );
        assert!(rules.truncated);
        assert_eq!(
            rules.rules.len(),
            pamu_provider_api::MAX_WORKSPACE_PROJECT_RULES
        );
        assert!(rules.rules[0].display_path.ends_with("r-00.md"));

        let scripts = ws.path().join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        #[cfg(windows)]
        let script_name = "mock-mcp.cmd";
        #[cfg(not(windows))]
        let script_name = "mock-mcp.sh";
        let script_path = scripts.join(script_name);
        fs::write(&script_path, "echo ok").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&script_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&script_path, perms).unwrap();
        }
        let resolved_cmd = resolve_stdio_command_for_root(
            &format!("./scripts/{script_name}"),
            None,
            Some(ws.path()),
        );
        assert!(resolved_cmd.is_some());

        let ws_server = ResolvedExternalMcpServer {
            id: "workspace:demo".into(),
            name: "demo".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec![
                    "-e".into(),
                    "console.log(`${1 + 1}`, `${a.b}`)".into(),
                    "${PAMU_MISSING_TEST_VAR:-foo }".into(),
                ],
                env: vec![],
            },
            secret_values: vec![],
        };
        let exp_ws = expand_resolved_server(&ws_server).unwrap();
        if let HydratedExternalMcpTransport::Stdio { args, .. } = exp_ws.transport {
            assert_eq!(args[1], "console.log(`${1 + 1}`, `${a.b}`)");
            assert_eq!(args[2], "foo ");
        } else {
            panic!("expected stdio transport");
        }
        let user_server = ResolvedExternalMcpServer {
            id: "user:literal".into(),
            name: "literal".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec![],
                env: vec![HydratedMcpEnvEntry::plain("MSG", "hello ${world}")],
            },
            secret_values: vec![],
        };
        let exp_user = expand_resolved_server(&user_server).unwrap();
        assert!(exp_user.secret_values.is_empty());
    }

    /// Verifies user-global Cursor, Windsurf, and VS Code MCP discovery, malformed config isolation,
    /// and secret-safe import preview / resolution without mutating source files.
    #[test]
    fn user_global_ide_mcp_discovery_diagnostics_and_secret_safe_import() {
        use std::fs;

        use pamu_provider_api::ExternalMcpTransportInput;

        use crate::extensions::{
            ExtensionDiagnosticDomain, ImportNativeMcpServerRequest,
            NativeMcpImportConflictStrategy, ProviderConfigRoots, build_native_import_preview,
            discover_provider_native_mcps_with_diagnostics,
            resolve_native_mcp_import_input_with_roots,
        };

        let home = tempfile::tempdir().unwrap();
        let roots = ProviderConfigRoots::from_home(Some(home.path()));

        // Cursor: valid stdio entry with one literal secret and one ${env:VAR} reference.
        let cursor_dir = home.path().join(".cursor");
        fs::create_dir_all(&cursor_dir).unwrap();
        let cursor_path = cursor_dir.join("mcp.json");
        let cursor_original = r#"{
  "mcpServers": {
    "cursor-gh": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_TOKEN": "ghp_1234567890abcdef1234567890abcdef",
        "ORG_NAME": "${env:MY_ORG}"
      }
    }
  }
}"#;
        fs::write(&cursor_path, cursor_original).unwrap();

        // Windsurf: malformed JSON to verify isolated diagnostic without suppressing Cursor/VS Code.
        let windsurf_dir = home.path().join(".codeium").join("windsurf");
        fs::create_dir_all(&windsurf_dir).unwrap();
        fs::write(windsurf_dir.join("mcp_config.json"), "{ invalid json").unwrap();

        // VS Code user mcp.json using `servers` key.
        let vscode_dir = roots.effective_vscode_user_dir().unwrap();
        fs::create_dir_all(&vscode_dir).unwrap();
        fs::write(
            vscode_dir.join("mcp.json"),
            r#"{
  "servers": {
    "vscode-remote": {
      "type": "http",
      "url": "https://mcp.example.com/v1",
      "headers": {
        "Authorization": "Bearer ${env:VSCODE_MCP_TOKEN}"
      }
    }
  }
}"#,
        )
        .unwrap();

        let (discovered, diagnostics) =
            discover_provider_native_mcps_with_diagnostics(&roots, Some("claude"));
        assert!(
            discovered
                .iter()
                .any(|s| s.provider == "cursor" && s.name == "cursor-gh")
        );
        assert!(
            discovered
                .iter()
                .any(|s| s.provider == "vscode" && s.name == "vscode-remote")
        );
        assert!(diagnostics.iter().any(|d| {
            d.domain == ExtensionDiagnosticDomain::Mcp
                && d.code == "native_mcp_parse_failed"
                && d.path
                    .as_deref()
                    .is_some_and(|p| p.ends_with("mcp_config.json"))
        }));

        let cursor_entry = discovered
            .iter()
            .find(|s| s.provider == "cursor" && s.name == "cursor-gh")
            .unwrap();
        let preview = build_native_import_preview(cursor_entry, false);
        assert!(preview.redacted_fields.iter().any(|f| f == "GITHUB_TOKEN"));
        assert!(
            preview
                .env
                .iter()
                .any(|e| e.name == "ORG_NAME" && e.value.as_deref() == Some("${env:MY_ORG}"))
        );

        let import_request = ImportNativeMcpServerRequest {
            provider: "cursor".into(),
            source_name: "cursor-gh".into(),
            target_name: Some("cursor-gh".into()),
            enabled: true,
            conflict_strategy: NativeMcpImportConflictStrategy::FailOnConflict,
            provider_instance_id: None,
            env_fills: vec![],
            header_fills: vec![],
        };
        let (resolved, remaining_redacted) =
            resolve_native_mcp_import_input_with_roots(&roots, &import_request).unwrap();
        assert_eq!(resolved.name, "cursor-gh");
        assert!(remaining_redacted.iter().any(|k| k == "GITHUB_TOKEN"));
        match resolved.transport {
            ExternalMcpTransportInput::Stdio { command, env, .. } => {
                assert_eq!(command, "npx");
                assert!(env.iter().any(|e| e.name == "ORG_NAME" && !e.sensitive));
            }
            _ => panic!("expected stdio transport"),
        }
        // Source file remains untouched.
        assert_eq!(fs::read_to_string(&cursor_path).unwrap(), cursor_original);
    }

    /// Verifies multi-file workspace MCP discovery precedence (`.mcp.json` > `.cursor/mcp.json` >
    /// `.vscode/mcp.json`), VS Code `servers` parsing, and malformed file isolation.
    #[test]
    fn workspace_multi_file_mcp_precedence_and_isolation() {
        use std::fs;

        use crate::extensions::discover_workspace_mcp_declarations;

        let ws = tempfile::tempdir().unwrap();
        fs::create_dir_all(ws.path().join(".cursor")).unwrap();
        fs::create_dir_all(ws.path().join(".vscode")).unwrap();

        fs::write(
            ws.path().join(".mcp.json"),
            r#"{
  "mcpServers": {
    "shared": { "command": "from-root" },
    "only-root": { "command": "root-cmd" }
  }
}"#,
        )
        .unwrap();
        fs::write(
            ws.path().join(".cursor").join("mcp.json"),
            r#"{
  "mcpServers": {
    "SHARED": { "command": "from-cursor-shadowed" },
    "cursor-and-vscode": { "command": "from-cursor" }
  }
}"#,
        )
        .unwrap();
        fs::write(
            ws.path().join(".vscode").join("mcp.json"),
            r#"{
  "servers": {
    "cursor-and-vscode": { "command": "from-vscode-shadowed" },
    "only-vscode": { "type": "http", "url": "https://vscode.example.com/mcp" }
  }
}"#,
        )
        .unwrap();

        let result = discover_workspace_mcp_declarations(ws.path());
        assert!(result.diagnostics.is_empty());
        assert_eq!(result.declarations.len(), 4);

        let shared = result
            .declarations
            .iter()
            .find(|d| d.name.eq_ignore_ascii_case("shared"))
            .unwrap();
        assert_eq!(shared.source_path, ".mcp.json");

        let cursor_winner = result
            .declarations
            .iter()
            .find(|d| d.name == "cursor-and-vscode")
            .unwrap();
        assert_eq!(cursor_winner.source_path, ".cursor/mcp.json");

        let vscode_only = result
            .declarations
            .iter()
            .find(|d| d.name == "only-vscode")
            .unwrap();
        assert_eq!(vscode_only.source_path, ".vscode/mcp.json");

        // Malformed `.cursor/mcp.json` emits a diagnostic without suppressing `.mcp.json` or `.vscode/mcp.json`.
        fs::write(ws.path().join(".cursor").join("mcp.json"), "{ broken").unwrap();
        let broken_result = discover_workspace_mcp_declarations(ws.path());
        assert!(
            broken_result
                .diagnostics
                .iter()
                .any(|d| d.code == "workspace_mcp_parse_failed"
                    && d.path.as_deref() == Some(".cursor/mcp.json"))
        );
        assert!(
            broken_result
                .declarations
                .iter()
                .any(|d| d.name == "only-root" && d.source_path == ".mcp.json")
        );
        assert!(
            broken_result
                .declarations
                .iter()
                .any(|d| d.name == "only-vscode" && d.source_path == ".vscode/mcp.json")
        );
    }

    /// Verifies IDE project rules discovery (`.cursorrules`, `.windsurfrules`,
    /// `.github/copilot-instructions.md`, `.cursor/rules/**/*.{mdc,md}`) and honest
    /// `ProjectRuleEffectiveness::DiscoveredOnly` attribution.
    #[test]
    fn ide_project_rules_discovery_and_honest_effectiveness() {
        use std::fs;

        use crate::extensions::{
            ProjectRuleEffectiveness, ProviderConfigRoots, discover_project_rules_with_roots,
        };

        let ws = tempfile::tempdir().unwrap();
        fs::write(ws.path().join("CLAUDE.md"), "# Claude instructions").unwrap();
        fs::write(ws.path().join(".cursorrules"), "Always write Rust tests.").unwrap();
        fs::write(ws.path().join(".windsurfrules"), "Prefer small functions.").unwrap();
        fs::create_dir_all(ws.path().join(".github")).unwrap();
        fs::write(
            ws.path().join(".github").join("copilot-instructions.md"),
            "# Copilot instructions",
        )
        .unwrap();
        fs::create_dir_all(ws.path().join(".cursor").join("rules").join("nested")).unwrap();
        fs::write(
            ws.path().join(".cursor").join("rules").join("style.mdc"),
            "---\ndescription: Style\n---\nUse semantic tokens.",
        )
        .unwrap();
        fs::write(
            ws.path()
                .join(".cursor")
                .join("rules")
                .join("nested")
                .join("guide.md"),
            "# Nested Cursor rule",
        )
        .unwrap();
        // Exceeding depth limit (5 subdirectories) must be skipped.
        let deep = ws
            .path()
            .join(".cursor")
            .join("rules")
            .join("a")
            .join("b")
            .join("c")
            .join("d")
            .join("e");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("too-deep.mdc"), "# Too deep").unwrap();

        let result = discover_project_rules_with_roots(
            None,
            Some(ws.path()),
            Some("claude"),
            &ProviderConfigRoots::default(),
        );

        let claude = result
            .rules
            .iter()
            .find(|r| r.display_path == "CLAUDE.md")
            .unwrap();
        assert_eq!(claude.effectiveness, ProjectRuleEffectiveness::Active);

        for expected_path in [
            ".cursorrules",
            ".windsurfrules",
            ".github/copilot-instructions.md",
            ".cursor/rules/style.mdc",
            ".cursor/rules/nested/guide.md",
        ] {
            let entry = result
                .rules
                .iter()
                .find(|r| r.display_path == expected_path)
                .unwrap_or_else(|| panic!("missing expected IDE rule {expected_path}"));
            assert_eq!(
                entry.effectiveness,
                ProjectRuleEffectiveness::DiscoveredOnly,
                "IDE rule {expected_path} must report DiscoveredOnly"
            );
        }

        assert!(
            !result
                .rules
                .iter()
                .any(|r| r.display_path.contains("too-deep.mdc"))
        );
    }

    /// Verifies identical `stdio` MCP fingerprints and trimming across user, workspace, JSON, and Codex TOML.
    #[test]
    fn mcp_fingerprint_parity_stdio_across_all_sources() {
        use std::{collections::BTreeMap, fs};

        use pamu_provider_api::{
            ExternalMcpServerConfig, ExternalMcpTransportConfig, ExternalMcpTransportKind,
        };

        use crate::extensions::{
            ProviderConfigRoots, WorkspaceMcpDeclaration, discover_provider_native_mcps_with_roots,
            fingerprint_user_mcp_config, fingerprint_workspace_mcp,
        };

        let home = tempfile::tempdir().unwrap();
        fs::write(
            home.path().join(".claude.json"),
            r#"{"mcpServers":{"stdio-srv":{"command":"  npx  ","args":["-y","@mcp/server"]}}}"#,
        )
        .unwrap();
        let codex_dir = home.path().join(".codex");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("config.toml"),
            "[mcp_servers.stdio-srv]\ncommand = \" npx \"\nargs = [\"-y\", \"@mcp/server\"]\n\n[mcp_servers.empty-srv]\nenabled = true\n",
        )
        .unwrap();

        let natives = discover_provider_native_mcps_with_roots(
            &ProviderConfigRoots::from_home(Some(home.path())),
            None,
        );
        let native_fp = |provider: &str, name: &str| {
            natives
                .iter()
                .find(|entry| entry.provider == provider && entry.name == name)
                .map(|entry| entry.fingerprint.clone())
        };

        let user_stdio = ExternalMcpServerConfig {
            id: "u-stdio".into(),
            name: "stdio-srv".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "\tnpx ".into(),
                args: vec!["-y".into(), "@mcp/server".into()],
                env: vec![],
            },
        };
        let ws_stdio = WorkspaceMcpDeclaration {
            name: "stdio-srv".into(),
            source_path: ".mcp.json".into(),
            transport_kind: ExternalMcpTransportKind::Stdio,
            command: Some("  npx".into()),
            args: vec!["-y".into(), "@mcp/server".into()],
            url: None,
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
        };
        let stdio_fp = fingerprint_user_mcp_config(&user_stdio);
        assert_eq!(stdio_fp, fingerprint_workspace_mcp(&ws_stdio));
        assert_eq!(Some(stdio_fp.clone()), native_fp("claude", "stdio-srv"));
        assert_eq!(Some(stdio_fp), native_fp("codex", "stdio-srv"));
        assert!(native_fp("codex", "empty-srv").is_none());
    }

    /// Verifies identical `streamable_http` and `sse` MCP fingerprints with URL redaction across all sources.
    #[test]
    fn mcp_fingerprint_parity_remote_transports_and_url_redaction() {
        use std::{collections::BTreeMap, fs};

        use pamu_provider_api::{
            ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig, ExternalMcpServerConfig,
            ExternalMcpTransportConfig, ExternalMcpTransportKind,
        };

        use crate::extensions::{
            ProviderConfigRoots, WorkspaceMcpDeclaration, discover_provider_native_mcps_with_roots,
            fingerprint_user_mcp_config, fingerprint_workspace_mcp,
        };

        let home = tempfile::tempdir().unwrap();
        fs::write(
            home.path().join(".claude.json"),
            r#"{
              "mcpServers": {
                "http-srv": { "type": "http", "url": "https://user:secret@mcp.example.com/v1?token=abc#frag" },
                "sse-srv": { "type": "sse", "url": "https://sse.example.com/events?api_key=one" }
              }
            }"#,
        )
        .unwrap();
        let codex_dir = home.path().join(".codex");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("config.toml"),
            "[mcp_servers.http-srv]\nurl = \"https://other:pw@mcp.example.com/v1?token=xyz\"\n",
        )
        .unwrap();

        let natives = discover_provider_native_mcps_with_roots(
            &ProviderConfigRoots::from_home(Some(home.path())),
            None,
        );
        let native_fp = |provider: &str, name: &str| {
            natives
                .iter()
                .find(|entry| entry.provider == provider && entry.name == name)
                .map(|entry| entry.fingerprint.clone())
        };
        let remote_cfg = |url: &str| ExternalMcpRemoteTransportConfig {
            url: url.into(),
            headers: vec![],
            auth: ExternalMcpAuthConfig::None,
        };

        let user_http = ExternalMcpServerConfig {
            id: "u-http".into(),
            name: "http-srv".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp(remote_cfg(
                "https://mcp.example.com/v1?different=1",
            )),
        };
        let ws_http = WorkspaceMcpDeclaration {
            name: "http-srv".into(),
            source_path: ".mcp.json".into(),
            transport_kind: ExternalMcpTransportKind::StreamableHttp,
            command: None,
            args: vec![],
            url: Some("https://mcp.example.com/v1".into()),
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
        };
        let http_fp = fingerprint_user_mcp_config(&user_http);
        assert_eq!(http_fp, fingerprint_workspace_mcp(&ws_http));
        assert_eq!(Some(http_fp.clone()), native_fp("claude", "http-srv"));
        assert_eq!(Some(http_fp), native_fp("codex", "http-srv"));

        let user_sse = ExternalMcpServerConfig {
            id: "u-sse".into(),
            name: "sse-srv".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Sse(remote_cfg(
                "https://sse.example.com/events?api_key=two",
            )),
        };
        let ws_sse = WorkspaceMcpDeclaration {
            name: "sse-srv".into(),
            source_path: ".mcp.json".into(),
            transport_kind: ExternalMcpTransportKind::Sse,
            command: None,
            args: vec![],
            url: Some("https://sse.example.com/events".into()),
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
        };
        let sse_fp = fingerprint_user_mcp_config(&user_sse);
        assert_eq!(sse_fp, fingerprint_workspace_mcp(&ws_sse));
        assert_eq!(Some(sse_fp), native_fp("claude", "sse-srv"));
    }

    /// Verifies empty-string vs `None` command serialization and `DedupedIdentical` conflict reconciliation.
    #[test]
    fn mcp_fingerprint_empty_vs_none_and_deduped_identical_reconciliation() {
        use std::{
            collections::{BTreeMap, BTreeSet, HashMap},
            fs,
        };

        use pamu_provider_api::{
            ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig, ExternalMcpServerConfig,
            ExternalMcpTransportConfig, ExternalMcpTransportKind,
        };

        use crate::extensions::{
            McpConflictState, McpServerSource, ProviderConfigRoots, WorkspaceMcpDeclaration,
            discover_provider_native_mcps_with_roots, fingerprint_user_mcp_config,
            fingerprint_workspace_mcp, project_user_mcp_state, reconcile_conflict_states,
        };

        let user_blank = ExternalMcpServerConfig {
            id: "u-blank".into(),
            name: "blank".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "   ".into(),
                args: vec![],
                env: vec![],
            },
        };
        let ws_empty = WorkspaceMcpDeclaration {
            name: "blank".into(),
            source_path: ".mcp.json".into(),
            transport_kind: ExternalMcpTransportKind::Stdio,
            command: Some(String::new()),
            args: vec![],
            url: None,
            env: BTreeMap::new(),
            headers: BTreeMap::new(),
        };
        let ws_none = WorkspaceMcpDeclaration {
            command: None,
            ..ws_empty.clone()
        };
        assert_eq!(
            fingerprint_user_mcp_config(&user_blank),
            fingerprint_workspace_mcp(&ws_empty)
        );
        assert_ne!(
            fingerprint_workspace_mcp(&ws_empty),
            fingerprint_workspace_mcp(&ws_none)
        );

        let home = tempfile::tempdir().unwrap();
        let codex_dir = home.path().join(".codex");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("config.toml"),
            r#"
[mcp_servers.remote-api]
url = "https://user:token@api.example.com/mcp?secret=1"
"#,
        )
        .unwrap();
        let natives = discover_provider_native_mcps_with_roots(
            &ProviderConfigRoots::from_home(Some(home.path())),
            Some("codex"),
        );

        let user_remote = ExternalMcpServerConfig {
            id: "user:remote-api".into(),
            name: "remote-api".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::StreamableHttp(
                ExternalMcpRemoteTransportConfig {
                    url: "https://api.example.com/mcp?other=2".into(),
                    headers: vec![],
                    auth: ExternalMcpAuthConfig::None,
                },
            ),
        };
        let mut states = vec![project_user_mcp_state(&user_remote, &[])];
        let pamu_fingerprints = HashMap::from([(
            user_remote.id.clone(),
            fingerprint_user_mcp_config(&user_remote),
        )]);
        reconcile_conflict_states(
            &mut states,
            &pamu_fingerprints,
            &natives,
            true,
            &BTreeSet::from(["codex".to_string()]),
        );

        assert_eq!(states.len(), 2);
        assert_eq!(states[0].source, McpServerSource::UserPamu);
        assert_eq!(states[0].conflict_state, McpConflictState::DedupedIdentical);
        assert_eq!(states[1].source, McpServerSource::ProviderNative);
        assert_eq!(states[1].conflict_state, McpConflictState::DedupedIdentical);
    }

    /// Verifies workspace MCP discovery records only `.mcp.json` server names in `native_mcp_json_names`
    /// while discovering `.cursor/mcp.json` and `.vscode/mcp.json` servers cleanly.
    #[test]
    fn workspace_mcp_discovery_tracks_native_mcp_json_separately_from_cursor_and_vscode() {
        use std::fs;

        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(".mcp.json"),
            r#"{"mcpServers":{"native-srv":{"command":"node","args":["native.js"]}}}"#,
        )
        .unwrap();
        fs::create_dir_all(dir.path().join(".cursor")).unwrap();
        fs::write(
            dir.path().join(".cursor/mcp.json"),
            r#"{"mcpServers":{"cursor-srv":{"command":"node","args":["cursor.js"]}}}"#,
        )
        .unwrap();
        fs::create_dir_all(dir.path().join(".vscode")).unwrap();
        fs::write(
            dir.path().join(".vscode/mcp.json"),
            r#"{"servers":{"vscode-srv":{"command":"node","args":["vscode.js"]}}}"#,
        )
        .unwrap();

        let discovered = crate::extensions::discover_workspace_mcp_declarations(dir.path());
        let names: Vec<&str> = discovered
            .declarations
            .iter()
            .map(|decl| decl.name.as_str())
            .collect();
        assert!(names.contains(&"native-srv"));
        assert!(names.contains(&"cursor-srv"));
        assert!(names.contains(&"vscode-srv"));
        assert_eq!(
            discovered.native_mcp_json_names,
            vec!["native-srv".to_string()]
        );
    }

    /// Verifies canonical path collision merges `recognized_by` across symlinked skill and rule
    /// aliases (and upgrades effectiveness to `Active` when the merged provider is active).
    #[test]
    fn merges_recognized_by_on_canonical_path_collision_for_skills_and_rules() {
        use std::fs;

        use crate::extensions::{
            ProjectRuleEffectiveness, ProviderConfigRoots, discover_project_rules_with_roots,
            discover_skills_with_roots,
        };

        let ws = tempfile::tempdir().unwrap();
        let codex_skill_dir = ws.path().join(".codex").join("skills").join("shared-skill");
        fs::create_dir_all(&codex_skill_dir).unwrap();
        fs::write(
            codex_skill_dir.join("SKILL.md"),
            "---\nname: shared-skill\ndescription: Shared across agents\n---\nBody",
        )
        .unwrap();
        let claude_skills_root = ws.path().join(".claude").join("skills");
        fs::create_dir_all(&claude_skills_root).unwrap();
        let claude_skill_link = claude_skills_root.join("shared-skill");
        #[cfg(windows)]
        let skill_linked = std::os::windows::fs::symlink_dir(&codex_skill_dir, &claude_skill_link)
            .is_ok()
            || pamu_platform::process::create_windows_junction(
                &claude_skill_link,
                &codex_skill_dir,
            )
            .is_ok();
        #[cfg(unix)]
        let skill_linked = std::os::unix::fs::symlink(&codex_skill_dir, &claude_skill_link).is_ok();

        if skill_linked {
            let discovered = discover_skills_with_roots(
                None,
                Some(ws.path()),
                &ProviderConfigRoots::default(),
                &[],
                None,
            );
            assert_eq!(discovered.skills.len(), 1);
            let recognized = &discovered.skills[0].recognized_by;
            assert!(
                recognized.iter().any(|p| p == "codex") && recognized.iter().any(|p| p == "claude"),
                "expected merged codex + claude recognition, got: {recognized:?}"
            );
        }

        let agents_md = ws.path().join("AGENTS.md");
        fs::write(&agents_md, "# Unified repo instructions\n").unwrap();
        let claude_md = ws.path().join("CLAUDE.md");
        #[cfg(windows)]
        let rule_linked = std::os::windows::fs::symlink_file(&agents_md, &claude_md).is_ok();
        #[cfg(unix)]
        let rule_linked = std::os::unix::fs::symlink(&agents_md, &claude_md).is_ok();

        if rule_linked {
            let rules = discover_project_rules_with_roots(
                None,
                Some(ws.path()),
                None,
                &ProviderConfigRoots::default(),
            );
            assert_eq!(rules.rules.len(), 1);
            let entry = &rules.rules[0];
            assert!(
                entry.recognized_by.iter().any(|p| p == "codex")
                    && entry.recognized_by.iter().any(|p| p == "claude"),
                "expected merged recognized_by on canonical rule collision, got: {:?}",
                entry.recognized_by
            );
            assert_eq!(entry.effectiveness, ProjectRuleEffectiveness::Active);
        }
    }

    /// Verifies active-provider skills take priority before the 128-skill cap so inactive
    /// runtimes cannot starve active workspace/user skills or native slash commands.
    #[test]
    fn prioritizes_active_provider_before_skills_cap() {
        use std::fs;

        use pamu_provider_api::{MAX_WORKSPACE_SKILLS, SlashCommandInfo, SlashCommandSource};

        use crate::extensions::{ProviderConfigRoots, SkillScope, discover_skills_with_roots};

        let ws = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();

        // Populate 130 inactive `.codex/skills` entries (> 128 cap) alongside active Claude skills.
        for idx in 0..(MAX_WORKSPACE_SKILLS + 2) {
            let dir = ws
                .path()
                .join(".codex")
                .join("skills")
                .join(format!("codex-{idx:03}"));
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("SKILL.md"),
                format!("---\nname: codex-{idx:03}\ndescription: inactive\n---\n"),
            )
            .unwrap();
        }
        for name in ["claude-ws-a", "claude-ws-b"] {
            let dir = ws.path().join(".claude").join("skills").join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: active workspace\n---\n"),
            )
            .unwrap();
        }
        for name in ["claude-user-a", "claude-user-b"] {
            let dir = home.path().join(".claude").join("skills").join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: active user\n---\n"),
            )
            .unwrap();
        }
        let native_cmds = vec![SlashCommandInfo {
            name: "review".into(),
            description: Some("Built-in review".into()),
            argument_hint: None,
            source: SlashCommandSource::Native,
        }];
        let roots = ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            ..Default::default()
        };
        let skills =
            discover_skills_with_roots(None, Some(ws.path()), &roots, &native_cmds, Some("claude"));
        assert!(skills.truncated);
        assert_eq!(skills.skills.len(), MAX_WORKSPACE_SKILLS);
        for expected in [
            "claude-ws-a",
            "claude-ws-b",
            "claude-user-a",
            "claude-user-b",
        ] {
            assert!(
                skills.skills.iter().any(|s| s.name == expected),
                "active skill {expected} must not be starved by inactive skills"
            );
        }
        assert!(
            skills
                .skills
                .iter()
                .any(|s| s.scope == SkillScope::ProviderNative && s.name == "review"),
            "active native slash command must survive inactive skill eviction"
        );
    }

    /// Verifies active-provider project rules take priority before external IDE-only rules
    /// (`.cursor/rules`) across the entire ancestor chain under the 32-rule cap.
    #[test]
    fn prioritizes_active_provider_before_ide_only_rules_cap() {
        use std::fs;

        use pamu_provider_api::MAX_WORKSPACE_PROJECT_RULES;

        use crate::extensions::{ProviderConfigRoots, discover_project_rules_with_roots};

        // Populate 35 `.cursor/rules/*.mdc` at repo root (> 32 cap) alongside active nested CLAUDE.md.
        let repo = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo.path().join(".git")).unwrap();
        let cursor_rules = repo.path().join(".cursor").join("rules");
        fs::create_dir_all(&cursor_rules).unwrap();
        for idx in 0..(MAX_WORKSPACE_PROJECT_RULES + 3) {
            fs::write(
                cursor_rules.join(format!("c-{idx:02}.mdc")),
                format!("cursor rule {idx}"),
            )
            .unwrap();
        }
        fs::write(repo.path().join("CLAUDE.md"), "# Root Claude rule\n").unwrap();
        let sub_pkg = repo.path().join("packages").join("app");
        fs::create_dir_all(&sub_pkg).unwrap();
        fs::write(sub_pkg.join("CLAUDE.md"), "# Subdir Claude rule\n").unwrap();

        let rules = discover_project_rules_with_roots(
            None,
            Some(&sub_pkg),
            Some("claude"),
            &ProviderConfigRoots::default(),
        );
        assert!(rules.truncated);
        assert_eq!(rules.rules.len(), MAX_WORKSPACE_PROJECT_RULES);
        assert!(rules.rules.iter().any(|r| r.display_path == "CLAUDE.md"));
        assert!(
            rules
                .rules
                .iter()
                .any(|r| r.display_path == "packages/app/CLAUDE.md"),
            "active subdir rule must precede IDE-only .cursor/rules under 32 cap"
        );
    }

    /// Verifies Antigravity user-global `~/.gemini/antigravity/skills` coexists with isolated
    /// `antigravity_profile_dir`, and `resolve_verified_user_rule_path_with_roots` validates
    /// default, custom config roots, and safe local symlinks while blocking isolated leaks.
    #[test]
    fn antigravity_global_skills_coexist_and_verified_user_rule_resolution_enforces_boundaries() {
        use std::fs;

        use crate::extensions::{
            ProviderConfigRoots, discover_skills_with_roots,
            resolve_verified_skill_path_with_roots, resolve_verified_user_rule_path_with_roots,
        };

        let home = tempfile::tempdir().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let custom_claude = tempfile::tempdir().unwrap();

        let global_agy_skill = home
            .path()
            .join(".gemini")
            .join("antigravity")
            .join("skills")
            .join("global-agy")
            .join("SKILL.md");
        fs::create_dir_all(global_agy_skill.parent().unwrap()).unwrap();
        fs::write(
            &global_agy_skill,
            "---\nname: global-agy\ndescription: Global Antigravity skill\n---\n",
        )
        .unwrap();

        let profile_agy_skill = profile
            .path()
            .join("skills")
            .join("profile-agy")
            .join("SKILL.md");
        fs::create_dir_all(profile_agy_skill.parent().unwrap()).unwrap();
        fs::write(
            &profile_agy_skill,
            "---\nname: profile-agy\ndescription: Isolated profile skill\n---\n",
        )
        .unwrap();

        let agy_roots = ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            antigravity_profile_dir: Some(profile.path().to_path_buf()),
            ..Default::default()
        };
        let discovered =
            discover_skills_with_roots(None, None, &agy_roots, &[], Some("antigravity"));
        assert!(discovered.skills.iter().any(|s| s.name == "global-agy"));
        assert!(discovered.skills.iter().any(|s| s.name == "profile-agy"));
        assert!(
            resolve_verified_skill_path_with_roots(
                None,
                &agy_roots,
                "~/.gemini/antigravity/skills/global-agy/SKILL.md",
                Some("antigravity"),
            )
            .is_some()
        );
        assert!(
            resolve_verified_skill_path_with_roots(
                None,
                &agy_roots,
                &profile_agy_skill.to_string_lossy(),
                Some("antigravity"),
            )
            .is_some()
        );

        let home_claude_rule = home.path().join(".claude").join("CLAUDE.md");
        fs::create_dir_all(home_claude_rule.parent().unwrap()).unwrap();
        fs::write(&home_claude_rule, "# Home Claude\n").unwrap();

        let custom_claude_rule = custom_claude.path().join("CLAUDE.md");
        fs::write(&custom_claude_rule, "# Custom Claude\n").unwrap();

        let default_roots = ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            ..Default::default()
        };
        assert!(
            resolve_verified_user_rule_path_with_roots(&default_roots, "~/.claude/CLAUDE.md")
                .is_some()
        );
        assert!(
            resolve_verified_user_rule_path_with_roots(&default_roots, "~/.ssh/id_rsa").is_none()
        );
        assert!(
            resolve_verified_user_rule_path_with_roots(&default_roots, "~/.claude/../.ssh/id_rsa")
                .is_none()
        );

        let iso_roots = ProviderConfigRoots {
            home_dir: Some(home.path().to_path_buf()),
            claude_config_dir: Some(custom_claude.path().to_path_buf()),
            ..Default::default()
        };
        assert!(
            resolve_verified_user_rule_path_with_roots(
                &iso_roots,
                &custom_claude_rule.to_string_lossy(),
            )
            .is_some()
        );
        assert!(
            resolve_verified_user_rule_path_with_roots(&iso_roots, "~/.claude/CLAUDE.md").is_none(),
            "isolated CLAUDE_CONFIG_DIR must reject home ~/.claude/CLAUDE.md alias"
        );
    }
}
