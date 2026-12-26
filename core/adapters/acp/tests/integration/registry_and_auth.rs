//! Integration tests for ACP registry resolution and standard auth:
//! - `AcpSourceKind::Registry` resolution (explicit override, registry launch hint, literal args/env, missing CLI)
//! - Decoupled CLI availability vs 3-way standard auth (`agent` / `terminal` / `env_var`)
//! - Silent fault tolerance on unknown `session/update` extension notifications
//! - Full runtime round-trip (create thread -> stream -> approval -> cancel -> restart recovery)

use std::{path::Path, sync::Arc, time::Duration};

use pamu_adapter_acp::AcpAdapter;
use pamu_agent_runtime::model::{CreateThread, ThreadChange};
use pamu_provider_api::{
    AcpAuthMethodKind, AcpInstanceConfig, AcpRegistryLaunchHint, AcpSourceKind, InteractionReply,
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderConfig, ProviderLaunchSpec,
    ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch, ResolvedRuntimeContext,
    TurnInput, TurnStatus,
};
use pamu_runtime_testing::{next_change, send_complete};
use tempfile::tempdir;
use uuid::Uuid;

fn registry_fixture_path() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/acp_registry.js")
        .to_string_lossy()
        .into_owned()
}

#[tokio::test]
async fn registry_acp_resolves_literal_args_env_missing_cli_and_decoupled_3way_auth() {
    let adapter = AcpAdapter::generic();
    let fixture = registry_fixture_path();

    // 1. Missing CLI returns explicit NotOnPath guidance pointing to Agent Marketplace.
    let missing = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-missing".into()),
            provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Registry,
                agent_id: Some("definitely-nonexistent-acp-agent-xyz".into()),
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match missing {
        ProviderStatus::Unavailable { kind, reason, .. } => {
            assert_eq!(kind, ProviderUnavailableKind::NotOnPath);
            assert!(reason.contains("Agent Marketplace"));
        }
        other => panic!("expected NotOnPath Unavailable, got {other:?}"),
    }

    // 2. Literal args with spaces & env from AcpRegistryLaunchHint pass through verbatim (no shell split).
    let mut settings = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-reg-args".into()),
            provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Registry,
                agent_id: Some("demo-registry".into()),
                command_path: Some(fixture.clone()),
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext {
            acp_registry_launch: Some(AcpRegistryLaunchHint {
                executable_candidates: vec!["demo".into()],
                default_args: vec!["--echo-arg-env".into(), "--tag=hello world literal".into()],
                default_env: vec![("REGISTRY_TEST_ENV".into(), "from-hint".into())],
            }),
            ..ResolvedRuntimeContext::default()
        },
    };

    match adapter.probe(settings.clone()).await {
        ProviderStatus::Available {
            version,
            capabilities: Some(caps),
            ..
        } => {
            assert_eq!(version, "2.5.0|--tag=hello world literal|from-hint");
            assert!(caps.resume);
            assert!(caps.image_inline);
        }
        other => panic!("expected Available with literal arg/env echo, got {other:?}"),
    }

    // 3. Decoupled auth: CLI is Available with Unknown auth when interactive Terminal/Agent
    // methods exist without configured EnvVar credentials.
    settings.spec.provider_config = Some(ProviderConfig::Acp(AcpInstanceConfig {
        source: AcpSourceKind::Registry,
        agent_id: Some("demo-registry".into()),
        command_path: Some(fixture.clone()),
        command_args: vec!["--advertise-auth".into()],
        ..AcpInstanceConfig::default()
    }));
    match adapter.probe(settings.clone()).await {
        ProviderStatus::Available {
            auth,
            auth_methods: Some(methods),
            ..
        } => {
            assert!(matches!(auth, ProviderAuthStatus::Unknown { .. }));
            assert_eq!(methods.len(), 3);
            assert_eq!(methods[0].id, "oauth-login");
            assert_eq!(methods[0].kind, AcpAuthMethodKind::Agent);
            assert_eq!(methods[1].id, "cli-login");
            assert_eq!(methods[1].kind, AcpAuthMethodKind::Terminal);
            assert!(
                methods[1]
                    .command_hint
                    .as_deref()
                    .unwrap_or_default()
                    .contains("auth login")
            );
            assert_eq!(methods[2].id, "api-key");
            assert_eq!(methods[2].kind, AcpAuthMethodKind::EnvVar);
            assert_eq!(methods[2].env_var_name.as_deref(), Some("DEMO_ACP_API_KEY"));
        }
        other => panic!("expected Available + Unknown + 3 authMethods, got {other:?}"),
    }

    // 4. Setting the required env_var transitions decoupled auth to Authenticated.
    let mut env_authed = settings.clone();
    env_authed
        .runtime
        .environment
        .push(("DEMO_ACP_API_KEY".into(), "sk-test-secret-value".into()));
    match adapter.probe(env_authed).await {
        ProviderStatus::Available { auth, .. } => {
            assert!(matches!(auth, ProviderAuthStatus::Authenticated { .. }));
        }
        other => panic!("expected Authenticated with env_var set, got {other:?}"),
    }

    // 5. Protocol `authenticate(methodId)`: succeeds for agent method, fails for unknown/terminal.
    let auth_ok = adapter
        .authenticate("oauth-login".into(), settings.clone())
        .await
        .expect("agent auth should succeed");
    assert!(matches!(auth_ok, ProviderAuthStatus::Authenticated { .. }));

    assert!(
        adapter
            .authenticate("cli-login".into(), settings.clone())
            .await
            .is_err(),
        "terminal auth method must not be passed to protocol authenticate"
    );
    assert!(
        adapter
            .authenticate("bad-method".into(), settings)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn registry_acp_survives_unknown_session_update_and_completes_full_runtime_lifecycle() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("agent.sqlite3");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("create workspace");
    let fixture = registry_fixture_path();

    let make_settings = || ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some("acp".into()),
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Registry,
            agent_id: Some("demo-registry".into()),
            command_path: Some(fixture.clone()),
            ..AcpInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    };

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .expect("open runtime");
    let thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: make_settings(),
            instance_id: Some("acp".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread");
    let limit = Duration::from_secs(20);

    // 1. Unknown `session/update` extension notification is silently dropped mid-turn.
    let turn1 = send_complete(&runtime, thread.id, Uuid::new_v4(), "unknown-ext", limit).await;
    assert_eq!(turn1.status, TurnStatus::Completed, "{:?}", turn1.error);
    assert_eq!(turn1.response, "before-after");

    // 2. Approval round-trip.
    let mut sub = runtime.subscribe(thread.id).await.expect("subscribe");
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn2,
            TurnInput {
                prompt: "approve".into(),
                permission_mode: PermissionMode::Ask,
                ..TurnInput::default()
            },
        )
        .await
        .expect("send approve turn");
    let req_id = match next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::InteractionOpened { .. }
                | ThreadChange::TurnState {
                    status: TurnStatus::Failed | TurnStatus::Completed,
                    ..
                }
        )
    })
    .await
    {
        ThreadChange::InteractionOpened { request } => request.id,
        other => panic!("expected InteractionOpened before terminal state, got {other:?}"),
    };
    runtime
        .respond(
            thread.id,
            req_id,
            InteractionReply::Choose {
                option_id: "allow_once".into(),
            },
        )
        .await
        .expect("approve interaction");
    let _ = next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Completed,
                ..
            } if *turn_id == turn2
        )
    })
    .await;
    let snap2 = runtime.snapshot(thread.id).await.expect("snapshot2");
    assert!(
        snap2
            .turns
            .iter()
            .find(|t| t.id == turn2)
            .expect("turn2")
            .response
            .contains("approved:allow_once")
    );

    // 3. Interrupt/cancel round-trip.
    let turn3 = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn3,
            TurnInput {
                prompt: "interrupt".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send interrupt turn");
    tokio::time::sleep(Duration::from_millis(80)).await;
    runtime
        .interrupt(thread.id, turn3)
        .await
        .expect("interrupt turn");
    let _ = next_change(&mut sub, limit, |c| {
        matches!(
            c,
            ThreadChange::TurnState {
                turn_id,
                status: TurnStatus::Interrupted,
                ..
            } if *turn_id == turn3
        )
    })
    .await;

    // 4. Restart recovery: reopen runtime against same SQLite and resume native session.
    runtime.shutdown().await;
    drop(runtime);

    let reopened = pamu_agent_runtime::RuntimeBuilder::new(
        &db,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .expect("reopen runtime");
    let turn4 = send_complete(&reopened, thread.id, Uuid::new_v4(), "after-restart", limit).await;
    assert_eq!(turn4.status, TurnStatus::Completed, "{:?}", turn4.error);
    assert_eq!(turn4.response, "echo:after-restart");
    reopened.shutdown().await;
}

#[tokio::test]
async fn registry_acp_delivers_token_usage_over_stdio_and_preserves_custom_models_on_config_update()
{
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("agent.sqlite3");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("create workspace");
    let fixture = registry_fixture_path();

    let launch_spec = ProviderLaunchSpec {
        provider: "acp".into(),
        instance_id: Some("acp-usage".into()),
        provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Registry,
            agent_id: Some("demo-registry".into()),
            command_path: Some(fixture),
            custom_models: vec![pamu_provider_api::CustomModelConfig {
                id: "custom-acp-model".into(),
                ..Default::default()
            }],
            ..AcpInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    };

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db,
        [Arc::new(AcpAdapter::generic()) as Arc<dyn ProviderAdapter>],
    )
    .build()
    .expect("open runtime");
    let thread = runtime
        .create_thread(CreateThread {
            workspace,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: launch_spec.clone(),
            instance_id: Some("acp-usage".into()),
            permission_mode: Some(PermissionMode::Ask),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread");
    let limit = Duration::from_secs(20);

    let turn_usage = send_complete(&runtime, thread.id, Uuid::new_v4(), "token-usage", limit).await;
    assert_eq!(
        turn_usage.status,
        TurnStatus::Completed,
        "{:?}",
        turn_usage.error
    );
    assert_eq!(turn_usage.response, "usage-ok");
    // Session open omitted `configOptions`, yet configured `custom_models` must still advertise `model_catalog`.
    let initial_caps = runtime
        .snapshot(thread.id)
        .await
        .expect("snapshot after initial open")
        .capabilities
        .expect("negotiated capabilities after initial open");
    assert!(
        initial_caps.model_catalog,
        "expected model_catalog=true on initial open when custom_models are configured"
    );
    let usage = runtime
        .get_thread_usage_summary(thread.id)
        .await
        .expect("thread usage summary");
    assert_eq!(usage.tokens.input_tokens, 600);
    assert_eq!(usage.tokens.cache_read_tokens, 400);
    assert_eq!(usage.tokens.output_tokens, 200);
    assert_eq!(usage.tokens.reasoning_tokens, 100);

    let turn_cfg = send_complete(&runtime, thread.id, Uuid::new_v4(), "config-update", limit).await;
    assert_eq!(
        turn_cfg.status,
        TurnStatus::Completed,
        "{:?}",
        turn_cfg.error
    );
    let catalog = runtime
        .list_provider_catalog(launch_spec, dir.path().join("workspace"), false)
        .await
        .expect("catalog after config update");
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert!(
        model_ids.contains(&"upstream-model") && model_ids.contains(&"custom-acp-model"),
        "expected custom_models to survive ConfigOptionUpdate, got {model_ids:?}"
    );
    runtime.shutdown().await;
}

/// Verifies `probe_acp_catalog` probes model-specific effort levels strictly up to
/// `MAX_PROBED_MODELS` (32), leaving models beyond index 31 with initial session efforts.
#[tokio::test]
async fn probe_acp_catalog_caps_per_model_effort_probing_at_32() {
    let dir = tempdir().expect("tempdir");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace dir");
    let launch = ResolvedProviderLaunch {
        spec: ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-many-models".into()),
            executable_path: Some("node".into()),
            provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Local,
                command_path: Some("node".into()),
                command_args: vec![registry_fixture_path(), "--many-models".into()],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        },
        runtime: ResolvedRuntimeContext::default(),
    };
    let flavor = pamu_adapter_acp::flavor::GenericLocalFlavor;
    let probed = pamu_adapter_acp::flavor::probe_acp_catalog(
        &flavor,
        &workspace,
        &launch,
        pamu_adapter_acp::flavor::AcpCatalogProbeOptions {
            total_timeout: Duration::from_secs(20),
            probe_per_model_efforts: true,
            error_label: "ACP",
        },
    )
    .await
    .expect("probe catalog with 34 models");

    assert_eq!(probed.catalog.models.len(), 34);
    assert_eq!(probed.catalog.models[31].id, "m-31");
    assert_eq!(probed.catalog.models[31].effort_levels, vec!["high"]);
    assert_eq!(probed.catalog.models[32].id, "m-32");
    assert_eq!(probed.catalog.models[32].effort_levels, vec!["low"]);
    assert_eq!(probed.catalog.models[33].id, "m-33");
    assert_eq!(probed.catalog.models[33].effort_levels, vec!["low"]);
}

#[tokio::test]
#[ignore = "uses locally installed real ACP CLI (`agy acp`) on this host"]
async fn live_local_acp_cli_probe_and_handshake() {
    let adapter = AcpAdapter::generic();

    let mut settings = ResolvedProviderLaunch::new("acp");
    settings.spec.provider_config = Some(ProviderConfig::Acp(AcpInstanceConfig {
        source: AcpSourceKind::Registry,
        agent_id: Some("antigravity-acp".into()),
        command_path: None,
        command_args: vec![],
        auth_method_id: None,
        distribution: Some(pamu_provider_api::AcpDistributionKind::Binary),
        custom_models: vec![],
    }));
    settings.runtime.acp_registry_launch = Some(AcpRegistryLaunchHint {
        executable_candidates: vec!["agy".into()],
        default_args: vec!["acp".into()],
        default_env: Default::default(),
    });

    let status = adapter.probe(settings).await;
    println!("Live ACP probe outcome: {status:#?}");
    match status {
        ProviderStatus::Available {
            version,
            executable_path,
            auth,
            auth_methods,
            ..
        } => {
            assert!(!version.is_empty(), "expected non-empty live CLI version");
            assert!(
                executable_path.is_some(),
                "expected resolved executable path"
            );
            println!(
                "Live ACP CLI ready: version={version}, auth={auth:?}, auth_methods={auth_methods:?}"
            );
        }
        other => panic!("expected Available from live `agy acp` probe, got {other:?}"),
    }
}
