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
            ExternalMcpTransportConfig::Stdio {
                command, args, cwd, ..
            } => HydratedExternalMcpTransport::Stdio {
                command: command.clone(),
                args: args.clone(),
                cwd: cwd.clone(),
                env: Vec::new(),
            },
        };
        Ok(ResolvedExternalMcpServer {
            id: cfg.id.clone(),
            name: cfg.name.clone(),
            enabled: cfg.enabled,
            transport,
            secret_values: vec!["sec-token".into()],
        })
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        vec!["sec-token".into()]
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

    // Unsupported URL elicitation must auto-decline immediately without hanging the turn.
    let url_turn = send_complete(&runtime, thread, Uuid::new_v4(), "elicit-url", limit).await;
    assert_eq!(
        url_turn.status,
        TurnStatus::Completed,
        "{:?}",
        url_turn.error
    );
    let url_json: serde_json::Value = serde_json::from_str(&url_turn.response).unwrap();
    assert_eq!(url_json["action"], "decline");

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
    let limit = Duration::from_secs(20);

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
