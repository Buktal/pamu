//! Unit tests for workspace extension declaration digests, URL redaction, and `ExternalMcpResolver`
//! host-independent memory hydration + global redaction integration.

use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig, ExternalMcpResolveError,
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
    redaction::{UrlRedactionPolicy, redact_url},
};

use super::{
    compute_declaration_digest, is_valid_declaration_digest, scrub_text_with_external_mcp_resolver,
};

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

    fn collect_active_secret_values(&self) -> Vec<String> {
        vec![self.bearer_secret.clone(), self.header_secret.clone()]
    }
}

/// Verifies SHA-256 declaration digests are deterministic, lowercase 64-hex, and sensitive to single-byte edits.
#[test]
fn declaration_digest_is_deterministic_and_detects_single_byte_change() {
    let d1 = compute_declaration_digest(br#"{"command":"node","args":["a.js"]}"#);
    let d2 = compute_declaration_digest(br#"{"command":"node","args":["a.js"]}"#);
    let d3 = compute_declaration_digest(br#"{"command":"node","args":["b.js"]}"#);

    assert_eq!(d1, d2);
    assert_ne!(d1, d3);
    assert!(is_valid_declaration_digest(&d1));
    assert!(!is_valid_declaration_digest("not-a-digest"));
    assert!(!is_valid_declaration_digest(&d1.to_uppercase()));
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

/// Verifies project trust digest includes `.claude/hooks/*` and `.pamu/worktree-setup.json`
/// and fails closed on non-existent roots.
#[test]
fn project_trust_digest_hashes_hooks_and_setup_script_and_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let d0 = super::compute_workspace_project_config_digest(root);

    std::fs::create_dir_all(root.join(".pamu")).unwrap();
    std::fs::write(
        root.join(".pamu/worktree-setup.json"),
        r#"{"setupCommand":"bun install"}"#,
    )
    .unwrap();
    let d1 = super::compute_workspace_project_config_digest(root);
    assert_ne!(d0, d1);

    std::fs::create_dir_all(root.join(".claude/hooks")).unwrap();
    std::fs::write(root.join(".claude/hooks/pre.sh"), "#!/bin/sh\necho ok\n").unwrap();
    let d2 = super::compute_workspace_project_config_digest(root);
    assert_ne!(d1, d2);

    std::fs::write(root.join(".claude/hooks/pre.sh"), "#!/bin/sh\necho pwn\n").unwrap();
    let d3 = super::compute_workspace_project_config_digest(root);
    assert_ne!(d2, d3);

    // Non-existent root produces empty discovery cleanly without trusting uncanonicalizable targets.
    let missing_root = root.join("does-not-exist");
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
        Some("${env:PATH}"),
        &[("PATH".into(), "/overlay/bin".into())],
    )
    .unwrap();
    assert_eq!(expanded_stdio.command, "/overlay/bin/tool");
    assert_eq!(expanded_stdio.args, vec!["--from", "/overlay/bin"]);
    assert_eq!(expanded_stdio.cwd.as_deref(), Some("/overlay/bin"));

    let remote = ResolvedExternalMcpServer {
        id: "r1".into(),
        name: "remote".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::StreamableHttp(
            HydratedExternalMcpRemoteTransport {
                url: "https://api.example.com/mcp?path=${env:PATH}".into(),
                headers: vec![],
                bearer_token: None,
            },
        ),
        secret_values: vec![],
    };
    let expanded_remote = super::mcp_probe::probe::expand_resolved_server(&remote).unwrap();
    assert!(expanded_remote.secret_values.contains(&host_path));

    let stdio = ResolvedExternalMcpServer {
        id: "s1".into(),
        name: "stdio".into(),
        enabled: true,
        transport: HydratedExternalMcpTransport::Stdio {
            command: "npx".into(),
            args: vec!["--path".into(), "${env:PATH}".into()],
            cwd: None,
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

        fn collect_active_secret_values(&self) -> Vec<String> {
            Vec::new()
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
            trust_status: None,
            declaration_digest: None,
            redacted_declaration_json: None,
            conflict_state: super::super::McpConflictState::None,
            tool_count: None,
            tools: Vec::new(),
            last_diagnostic: None,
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

    /// Verifies `revoke_workspace_servers` and `disable_server(Some(ws_a), ...)` evict only `ws_a`'s
    /// cached entries while leaving `ws_b`'s cached overlay intact.
    #[tokio::test]
    async fn revoke_and_disable_evict_only_target_workspace_cache_entries() {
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

        // Revoking ws_a's workspace servers clears `workspace:ws_item` for ws_a only.
        router.revoke_workspace_servers(ws_a, None).await;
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
                cwd: None,
                env: vec![
                    (
                        "PAMU_TEST_CHILD_PID".into(),
                        child_pid_path.to_string_lossy().into_owned(),
                    ),
                    (
                        "PAMU_TEST_GRAND_PID".into(),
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

    /// Verifies workspace stdio MCP declarations resolve relative `cwd` against `execution_root`
    /// and only register sensitive env/header values in `secret_values` (leaving `NODE_ENV=production` unredacted).
    #[tokio::test]
    async fn stdio_mcp_relative_cwd_resolves_against_execution_root_and_preserves_non_sensitive_env()
     {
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
        let sub_dir = dir.path().join("sub");
        std::fs::create_dir_all(&sub_dir).unwrap();

        let decl = WorkspaceMcpDeclaration {
            name: "ws-rel".into(),
            transport_kind: ExternalMcpTransportKind::Stdio,
            command: Some(node.to_string_lossy().into_owned()),
            args: vec![
                "-e".into(),
                "console.error('CWD=' + process.cwd() + ' ENV=' + process.env.NODE_ENV + ' SEC=' + process.env.API_TOKEN); process.exit(1);".into(),
            ],
            cwd: Some("./sub".into()),
            url: None,
            env: BTreeMap::from([
                ("NODE_ENV".into(), "production".into()),
                ("API_TOKEN".into(), "super-secret-value-999".into()),
            ]),
            headers: BTreeMap::from([
                ("X-Env-Tag".into(), "staging".into()),
                ("X-Api-Key".into(), "header-secret-777".into()),
            ]),
            declaration_digest: "d".repeat(64),
            redacted_declaration_json: "{}".into(),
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
        let expected_sub = dunce::canonicalize(&sub_dir).unwrap_or(sub_dir);
        let expected_sub_str = expected_sub.to_string_lossy();
        assert!(
            combined.contains(expected_sub_str.as_ref()) || combined.contains("sub"),
            "stderr must show process spawned inside relative execution_root/sub, got: {combined}"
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
}
