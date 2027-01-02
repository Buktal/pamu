//! Integration tests for ACP form elicitation, unified initialize handshake capabilities,
//! compaction settings sync, explicit hot-switch failure reporting, and MCP transport notices.

use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

use pamu_adapter_acp::AcpAdapter;
use pamu_agent_runtime::{
    model::{CreateThread, ThreadChange, TurnItem},
    session_ops::{CompactThreadRequest, CompactionStatus, ForkThreadRequest, ForkThreadTarget},
};
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, CompactionTrigger, ExternalMcpAuthConfig,
    ExternalMcpRemoteTransportConfig, ExternalMcpResolveError, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, HydratedExternalMcpRemoteTransport,
    HydratedExternalMcpTransport, Interaction, InteractionReply, PermissionMode, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ProviderNotice, QuestionAnswer, ResolvedExternalMcpServer,
    TurnStatus,
};
use pamu_runtime_testing::{next_change, send_complete};
use tokio::time::timeout;
use uuid::Uuid;

/// Builds a `ProviderLaunchSpec` targeting the generic ACP `local` fixture with literal `args`.
fn acp_settings(peer: &Path, instance_id: &str, args: Vec<&str>) -> ProviderLaunchSpec {
    ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some(instance_id.into()),
        executable_path: Some(peer.to_path_buf()),
        server_url: None,
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Local,
            command_path: Some(peer.to_string_lossy().into_owned()),
            command_args: args.into_iter().map(str::to_string).collect(),
            ..AcpInstanceConfig::default()
        })),
    }
}

struct TestExternalMcpResolver {
    configs: Vec<ExternalMcpServerConfig>,
}

impl ExternalMcpResolver for TestExternalMcpResolver {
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
            .find(|item| item.id == server_id)
            .ok_or_else(|| ExternalMcpResolveError::InvalidConfig("not found".into()))?;
        let transport = match &cfg.transport {
            ExternalMcpTransportConfig::StreamableHttp(remote) => {
                HydratedExternalMcpTransport::StreamableHttp(HydratedExternalMcpRemoteTransport {
                    url: remote.url.clone(),
                    headers: Vec::new(),
                    bearer_token: Some("sec-token".into()),
                })
            }
            ExternalMcpTransportConfig::Sse(remote) => {
                HydratedExternalMcpTransport::Sse(HydratedExternalMcpRemoteTransport {
                    url: remote.url.clone(),
                    headers: Vec::new(),
                    bearer_token: None,
                })
            }
            ExternalMcpTransportConfig::Stdio { command, args, .. } => {
                HydratedExternalMcpTransport::Stdio {
                    command: command.clone(),
                    args: args.clone(),
                    env: Vec::new(),
                }
            }
        };
        Ok(ResolvedExternalMcpServer {
            id: cfg.id.clone(),
            name: cfg.name.clone(),
            enabled: cfg.enabled,
            transport,
            secret_values: vec!["sec-token".into()],
        })
    }

    fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
        Ok(vec!["sec-token".into()])
    }
}

/// Verifies both live ACP session setup and standalone `session/fork` send full client
/// `initialize` capabilities (`elicitation.form` and `_meta["terminal-auth"]`).
#[tokio::test]
async fn acp_live_and_fork_send_full_client_initialize_capabilities() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let record_file = folder.path().join("fork-init.json");
    let record_flag = format!("--record-init={}", record_file.display());

    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(20);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(&peer, "acp-init-full", vec!["--with-fork", &record_flag]),
            instance_id: Some("acp-init-full".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let init_turn = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-init", limit).await;
    assert_eq!(
        init_turn.status,
        TurnStatus::Completed,
        "{:?}",
        init_turn.error
    );
    let live_init: serde_json::Value = serde_json::from_str(&init_turn.response).unwrap();
    assert!(
        live_init["clientCapabilities"]["elicitation"]["form"].is_object(),
        "live session initialize must advertise elicitation.form: {live_init}"
    );
    assert!(
        live_init["clientCapabilities"]["elicitation"]["url"].is_object(),
        "live session initialize must advertise elicitation.url: {live_init}"
    );
    assert_eq!(
        live_init["clientCapabilities"]["_meta"]["terminal-auth"],
        true
    );

    std::fs::remove_file(&record_file).unwrap();
    let forked = runtime
        .fork_thread(ForkThreadRequest {
            source_thread_id: thread,
            up_to_turn_id: None,
            target: ForkThreadTarget::CurrentRoot,
            carry_uncommitted_changes: false,
            worktree_start_head: None,
            worktree_branch_name: None,
            title: Some("Fork Init Check".into()),
        })
        .await
        .expect("fork should succeed");
    assert!(!forked.thread.id.is_nil());

    let recorded_raw = std::fs::read_to_string(&record_file).unwrap();
    let recorded: serde_json::Value = serde_json::from_str(&recorded_raw).unwrap();
    assert!(
        recorded["clientCapabilities"]["elicitation"]["form"].is_object(),
        "fork initialize must advertise elicitation.form: {recorded}"
    );
    assert!(
        recorded["clientCapabilities"]["elicitation"]["url"].is_object(),
        "fork initialize must advertise elicitation.url: {recorded}"
    );
    assert_eq!(
        recorded["clientCapabilities"]["_meta"]["terminal-auth"],
        true
    );

    runtime.shutdown().await;
}

/// Verifies standard ACP `elicitation/create` form multi-question Q&A round-trip and automatic
/// `Decline` on unsupported `mode: "url"`.
#[tokio::test]
async fn acp_handles_standard_form_elicitation_and_declines_url_mode() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let limit = Duration::from_secs(20);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(&peer, "acp-elicit", vec![]),
            instance_id: Some("acp-elicit".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let mut sub = runtime.subscribe(thread).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread, turn_id, "elicit-form".into())
        .await
        .unwrap();

    let ThreadChange::InteractionOpened { request } = next_change(&mut sub, limit, |change| {
        matches!(
            change,
            ThreadChange::InteractionOpened { request } if request.turn_id == turn_id
        )
    })
    .await
    else {
        unreachable!("predicate matched ThreadChange::InteractionOpened");
    };

    let Interaction::Question { questions } = &request.interaction else {
        panic!(
            "expected Question interaction, got {:?}",
            request.interaction
        );
    };
    let ids: Vec<&str> = questions.iter().map(|q| q.id.as_str()).collect();
    assert_eq!(ids, vec!["target_env", "features", "notes", "confirm"]);

    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Answer {
                answers: BTreeMap::from([
                    (
                        "target_env".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["prod".into()],
                        },
                    ),
                    (
                        "features".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["metrics".into(), "tracing".into()],
                        },
                    ),
                    (
                        "notes".into(),
                        QuestionAnswer::Text {
                            text: "ship v1".into(),
                        },
                    ),
                    (
                        "confirm".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["true".into()],
                        },
                    ),
                ]),
            },
        )
        .await
        .unwrap();

    next_change(&mut sub, limit, |change| {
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

    let snap = runtime.snapshot(thread).await.unwrap();
    let form_turn = snap.turns.iter().find(|t| t.id == turn_id).unwrap();
    assert_eq!(
        form_turn.status,
        TurnStatus::Completed,
        "{:?}",
        form_turn.error
    );
    let reply_json: serde_json::Value = serde_json::from_str(&form_turn.response).unwrap();
    assert_eq!(reply_json["action"], "accept");
    assert_eq!(reply_json["content"]["target_env"], "prod");
    assert_eq!(
        reply_json["content"]["features"],
        serde_json::json!(["metrics", "tracing"])
    );
    assert_eq!(reply_json["content"]["notes"], "ship v1");
    assert_eq!(reply_json["content"]["confirm"], true);

    // Valid HTTPS URL elicitation opens an Approval card carrying `url` and accepts user confirmation.
    let url_turn_id = Uuid::new_v4();
    runtime
        .send(thread, url_turn_id, "elicit-url".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened {
        request: url_request,
    } = next_change(&mut sub, limit, |change| {
        matches!(
            change,
            ThreadChange::InteractionOpened { request } if request.turn_id == url_turn_id
        )
    })
    .await
    else {
        unreachable!("predicate matched ThreadChange::InteractionOpened");
    };
    assert!(matches!(
        &url_request.interaction,
        Interaction::Approval { url: Some(u), .. } if u == "https://example.com/auth"
    ));
    runtime
        .respond_guarded(
            thread,
            url_request.id,
            InteractionReply::Choose {
                option_id: "accept".into(),
            },
            url_request.generation_id,
            url_request.action_id,
        )
        .await
        .unwrap();
    next_change(&mut sub, limit, |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                turn_id: id,
                status,
                ..
            } if *id == url_turn_id && status.is_terminal()
        )
    })
    .await;
    let url_snap = runtime.snapshot(thread).await.unwrap();
    let url_turn = url_snap.turns.iter().find(|t| t.id == url_turn_id).unwrap();
    assert_eq!(
        url_turn.status,
        TurnStatus::Completed,
        "{:?}",
        url_turn.error
    );
    let url_json: serde_json::Value = serde_json::from_str(&url_turn.response).unwrap();
    assert_eq!(url_json["action"], "accept");

    // Unsafe javascript: URL elicitation must auto-decline immediately without hanging the turn.
    let bad_url_turn =
        send_complete(&runtime, thread, Uuid::new_v4(), "elicit-url-bad", limit).await;
    assert_eq!(
        bad_url_turn.status,
        TurnStatus::Completed,
        "{:?}",
        bad_url_turn.error
    );
    let bad_url_json: serde_json::Value = serde_json::from_str(&bad_url_turn.response).unwrap();
    assert_eq!(bad_url_json["action"], "decline");

    runtime.shutdown().await;
}

/// Verifies dynamic compaction applies the thread's active model, thought level, and permission mode
/// even when opening a fresh ACP connection exclusively for compaction.
#[tokio::test]
async fn acp_compaction_syncs_thread_model_and_permission_mode_on_fresh_session() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::generic());
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&database, [adapter])
        .build()
        .unwrap();
    let limit = Duration::from_secs(20);

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(
                &peer,
                "acp-compact-sync",
                vec!["--with-compact", "--echo-compact-state"],
            ),
            instance_id: Some("acp-compact-sync".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let first = send_complete(&runtime, thread, Uuid::new_v4(), "hello", limit).await;
    assert_eq!(first.status, TurnStatus::Completed);

    runtime
        .set_thread_execution_settings(
            thread,
            Some(PermissionMode::ReadOnly),
            Some(Some("gemini-2.5-flash".into())),
            Some(Some("high".into())),
        )
        .await
        .unwrap();

    // `set_thread_execution_settings` updates thread settings and `ensure_compaction_connection`
    // spawns a fresh ACP connection carrying the updated model/thought/permission mode before `/compact`.
    let compact_res = runtime
        .compact_thread(CompactThreadRequest {
            thread_id: thread,
            custom_instructions: Some("preserve invariants".into()),
            trigger: CompactionTrigger::Manual,
        })
        .await
        .expect("compaction should start");
    assert_eq!(compact_res.status, CompactionStatus::Running);
    let compact_turn_id = compact_res.turn_id.expect("expected compaction turn id");

    let settled = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(thread).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == compact_turn_id)
                && turn.status.is_terminal()
            {
                return turn.clone();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(settled.status, TurnStatus::Completed, "{:?}", settled.error);

    let summary_text = settled
        .items
        .iter()
        .find_map(|item| match item {
            TurnItem::Compaction { summary, .. } => summary.clone(),
            _ => None,
        })
        .expect("compaction item with summary");
    let state_json: serde_json::Value = serde_json::from_str(&summary_text).unwrap();
    assert_eq!(state_json["model"], "gemini-2.5-flash");
    assert_eq!(state_json["thought"], "high");
    assert_eq!(state_json["mode"], "plan");
    assert_eq!(state_json["instructions"], "preserve invariants");

    runtime.shutdown().await;
}

/// Verifies explicit ACP hot-switches report errors instead of silently continuing on stale config
/// when the peer rejects or times out on `set_mode` / `set_config_option`.
#[tokio::test]
async fn acp_explicit_hot_switch_rejection_and_timeout_fail_turn_explicitly() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let limit = Duration::from_secs(25);

    let cases = [
        (
            "--reject-mode",
            Some(PermissionMode::ReadOnly),
            None,
            None,
            "permission mode switch",
        ),
        (
            "--reject-model",
            None,
            Some("gemini-2.5-flash"),
            None,
            "model switch",
        ),
        (
            "--reject-thought",
            None,
            None,
            Some("high"),
            "reasoning effort switch",
        ),
        (
            "--delay-model",
            None,
            Some("gemini-2.5-flash"),
            None,
            "timed out",
        ),
        (
            "--no-config",
            None,
            Some("gemini-2.5-flash"),
            None,
            "does not support switching model to",
        ),
    ];

    let mut join_set = tokio::task::JoinSet::new();
    for (idx, (flag, mode, model, effort, expected_fragment)) in cases.into_iter().enumerate() {
        let peer = peer.clone();
        let workspace = folder.path().to_path_buf();
        let database = folder.path().join(format!("runtime-{idx}.sqlite3"));
        join_set.spawn(async move {
            let runtime = pamu_agent_runtime::RuntimeBuilder::new(
                &database,
                [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
            )
            .build()
            .unwrap();
            let thread = runtime
                .create_thread(CreateThread {
                    workspace,
                    worktree_path: None,
                    worktree_branch: None,
                    worktree_strategy: None,
                    provider: acp_settings(&peer, &format!("acp-err-{idx}"), vec![flag]),
                    instance_id: Some(format!("acp-err-{idx}")),
                    permission_mode: mode,
                    model_id: model.map(str::to_string),
                    reasoning_effort: effort.map(str::to_string),
                    side_chat_parent_thread_id: None,
                })
                .await
                .unwrap()
                .id;

            let turn = send_complete(&runtime, thread, Uuid::new_v4(), "hello", limit).await;
            assert_eq!(turn.status, TurnStatus::Failed);
            let msg = turn.error.unwrap_or_default();
            assert!(
                msg.contains(expected_fragment),
                "case {flag}: expected '{expected_fragment}' in error, got: {msg}"
            );
            assert!(
                turn.response.is_empty(),
                "prompt must not run on stale settings after hot-switch failure"
            );
            runtime.shutdown().await;
        });
    }
    while let Some(res) = join_set.join_next().await {
        res.unwrap();
    }
}

/// Verifies switching an ACP thread to a non-thinking model gracefully ignores a lingering
/// `reasoning_effort` override instead of failing the turn.
#[tokio::test]
async fn acp_switching_to_non_thinking_model_gracefully_ignores_reasoning_effort() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let limit = Duration::from_secs(20);

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(&peer, "acp-non-thinking", vec!["--with-non-thinking"]),
            instance_id: Some("acp-non-thinking".into()),
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: Some("gemini-2.5-pro".into()),
            reasoning_effort: Some("high".into()),
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    // 1. Thinking model with explicit high effort succeeds.
    let t1 = send_complete(&runtime, thread, Uuid::new_v4(), "hello", limit).await;
    assert_eq!(t1.status, TurnStatus::Completed, "{:?}", t1.error);

    // 2. Switch to non-thinking model while keeping `reasoning_effort: Some("high")` -> must succeed cleanly.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.0-flash-lite".into())),
            Some(Some("high".into())),
        )
        .await
        .unwrap();
    let t2 = send_complete(&runtime, thread, Uuid::new_v4(), "hello", limit).await;
    assert_eq!(t2.status, TurnStatus::Completed, "{:?}", t2.error);

    // 3. Switch back to thinking model with explicit effort -> applies cleanly again.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.5-pro".into())),
            Some(Some("low".into())),
        )
        .await
        .unwrap();
    let t3 = send_complete(&runtime, thread, Uuid::new_v4(), "hello", limit).await;
    assert_eq!(t3.status, TurnStatus::Completed, "{:?}", t3.error);

    runtime.shutdown().await;
}

/// Verifies ACP emits visible `ExternalMcpTransportUnsupported` notices when an authorized HTTP/SSE
/// external MCP server is configured against a peer lacking `mcpCapabilities.http/sse`.
#[tokio::test]
async fn acp_emits_visible_notice_for_unsupported_http_and_sse_external_mcp() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .external_mcp_resolver(Arc::new(TestExternalMcpResolver {
        configs: vec![
            ExternalMcpServerConfig {
                id: "m1".into(),
                name: "http-srv".into(),
                enabled: true,
                transport: ExternalMcpTransportConfig::StreamableHttp(
                    ExternalMcpRemoteTransportConfig {
                        url: "https://mcp.example.com/mcp".into(),
                        headers: Vec::new(),
                        auth: ExternalMcpAuthConfig::None,
                    },
                ),
            },
            ExternalMcpServerConfig {
                id: "m2".into(),
                name: "sse-srv".into(),
                enabled: true,
                transport: ExternalMcpTransportConfig::Sse(ExternalMcpRemoteTransportConfig {
                    url: "https://mcp.example.com/sse".into(),
                    headers: Vec::new(),
                    auth: ExternalMcpAuthConfig::None,
                }),
            },
        ],
    }))
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(&peer, "acp-mcp-notice", vec![]),
            instance_id: Some("acp-mcp-notice".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "hello",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);

    let snap = runtime.snapshot(thread).await.unwrap();
    assert!(
        snap.notices
            .contains(&ProviderNotice::ExternalMcpTransportUnsupported {
                server_name: "http-srv".into(),
                transport: "http".into(),
            })
    );
    assert!(
        snap.notices
            .contains(&ProviderNotice::ExternalMcpTransportUnsupported {
                server_name: "sse-srv".into(),
                transport: "sse".into(),
            })
    );

    runtime.shutdown().await;
}

/// Verifies that a Stdio-only ACP peer (`mcpCapabilities: {}`) automatically bridges Pamu's
/// internal loopback HTTP MCP server via Stdio (`<bridge> mcp --http-proxy <url>`) without
/// emitting `ExternalMcpTransportUnsupported` and completes a real `tools/list` + `tools/call`.
#[tokio::test]
async fn acp_stdio_only_peer_auto_bridges_pamu_loopback_mcp_and_executes_tool_call() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");

    // 1. Start a local loopback HTTP MCP server standing in for Internal Listener A.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let loopback_url = format!("http://127.0.0.1:{port}/mcp");
    let expected_token = "pamu_int_acp_bridge_tok_123456";
    let http_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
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
                let authed = head.lines().any(|line| {
                    line.to_ascii_lowercase().starts_with("authorization:")
                        && line.contains(&format!("Bearer {expected_token}"))
                });
                if !authed {
                    let _ = stream
                        .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    return;
                }
                let Ok(rpc) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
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
                    "tools/list" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{ "name": "pamu_list_agents", "description": "List agents", "inputSchema": { "type": "object" } }]
                        }
                    })
                    .to_string(),
                    "tools/call" => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": "acp-stdio-bridge-ok" }],
                            "isError": false
                        }
                    })
                    .to_string(),
                    _ => String::new(),
                };
                let resp = if resp_body.is_empty() {
                    "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    )
                };
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    // 2. Write a tiny executable bridge wrapper validating `mcp --http-proxy <url>` + `PAMU_MCP_PROXY_TOKEN`.
    let bridge_script = folder.path().join("fake-pamu-bridge.mjs");
    std::fs::write(
        &bridge_script,
        r#"import { createInterface } from "node:readline";
const [sub, flag, targetUrl] = process.argv.slice(2);
if (sub !== "mcp" || flag !== "--http-proxy" || !targetUrl) {
  process.stderr.write("invalid bridge args\n");
  process.exit(2);
}
const token = process.env.PAMU_MCP_PROXY_TOKEN || "";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const resp = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: line,
  });
  const text = await resp.text();
  if (text.trim()) {
    process.stdout.write(text.trim() + "\n");
  }
}
"#,
    )
    .unwrap();
    #[cfg(windows)]
    let bridge_cmd = {
        let cmd_path = folder.path().join("fake-pamu-bridge.cmd");
        std::fs::write(
            &cmd_path,
            format!("@echo off\r\nnode \"{}\" %*\r\n", bridge_script.display()),
        )
        .unwrap();
        cmd_path
    };
    #[cfg(not(windows))]
    let bridge_cmd = {
        use std::os::unix::fs::PermissionsExt;
        let sh_path = folder.path().join("fake-pamu-bridge.sh");
        std::fs::write(
            &sh_path,
            format!(
                "#!/bin/sh\nexec node \"{}\" \"$@\"\n",
                bridge_script.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&sh_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        sh_path
    };

    struct InternalPamuBridgeResolver {
        url: String,
        token: String,
    }
    impl ExternalMcpResolver for InternalPamuBridgeResolver {
        fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
            vec![ExternalMcpServerConfig {
                id: "internal:pamu".into(),
                name: "pamu".into(),
                enabled: true,
                transport: ExternalMcpTransportConfig::StreamableHttp(
                    ExternalMcpRemoteTransportConfig {
                        url: self.url.clone(),
                        headers: Vec::new(),
                        auth: ExternalMcpAuthConfig::None,
                    },
                ),
            }]
        }
        fn resolve_for_connection(
            &self,
            server_id: &str,
        ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
            if server_id != "internal:pamu" {
                return Err(ExternalMcpResolveError::InvalidConfig("not found".into()));
            }
            Ok(ResolvedExternalMcpServer {
                id: "internal:pamu".into(),
                name: "pamu".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: self.url.clone(),
                        headers: Vec::new(),
                        bearer_token: Some(self.token.clone()),
                    },
                ),
                secret_values: vec![self.token.clone()],
            })
        }
        fn collect_active_secret_values(&self) -> Result<Vec<String>, ExternalMcpResolveError> {
            Ok(vec![self.token.clone()])
        }
    }

    let adapter = AcpAdapter::generic().with_mcp_stdio_bridge(bridge_cmd);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &database,
        [Arc::new(adapter) as Arc<dyn ProviderAdapter>],
    )
    .external_mcp_resolver(Arc::new(InternalPamuBridgeResolver {
        url: loopback_url,
        token: expected_token.to_string(),
    }))
    .build()
    .unwrap();

    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: acp_settings(&peer, "acp-stdio-bridge", vec![]),
            instance_id: Some("acp-stdio-bridge".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id;

    let turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "call-stdio-pamu-mcp",
        Duration::from_secs(20),
    )
    .await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    let outcome: serde_json::Value = serde_json::from_str(&turn.response).unwrap();
    assert_eq!(outcome["init"]["result"]["serverInfo"]["name"], "pamu");
    assert_eq!(
        outcome["list"]["result"]["tools"][0]["name"],
        "pamu_list_agents"
    );
    assert_eq!(
        outcome["call"]["result"]["content"][0]["text"],
        "acp-stdio-bridge-ok"
    );

    let snap = runtime.snapshot(thread).await.unwrap();
    assert!(
        !snap.notices.iter().any(|n| matches!(
            n,
            ProviderNotice::ExternalMcpTransportUnsupported { server_name, .. } if server_name == "pamu"
        )),
        "auto-bridged Pamu loopback server must not emit ExternalMcpTransportUnsupported: {:?}",
        snap.notices
    );

    runtime.shutdown().await;
    http_task.abort();
}
