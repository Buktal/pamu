//! Acceptance tests for foreground session startup preempting & suppressing same-instance
//! background probes, plus secret redaction and catalog invalidation during `authenticate_provider_instance`.

use crate::common::ProviderCapabilitiesTestExt;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::model::CreateThread;
use pamu_provider_api::{
    ModelInfo, PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCatalog, ProviderDescription, ProviderEvent, ProviderFuture, ProviderInstanceResolver,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance,
    ResolvedRuntimeContext, SessionContext, TurnInput,
};
use tempfile::tempdir;
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

struct PreemptionMockAdapter {
    probe_started: Arc<Notify>,
    probe_completed: Arc<AtomicBool>,
    probe_calls: Arc<AtomicUsize>,
    connect_entered: Arc<Notify>,
    release_connect: Arc<Notify>,
    catalog_calls: Arc<AtomicUsize>,
    auth_should_fail_with_secret: Arc<AtomicBool>,
}

impl ProviderAdapter for PreemptionMockAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "acp",
            name: "Mock ACP",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.model_catalog = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        let started = Arc::clone(&self.probe_started);
        let completed = Arc::clone(&self.probe_completed);
        let calls = Arc::clone(&self.probe_calls);
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            started.notify_waiters();
            tokio::time::sleep(Duration::from_secs(5)).await;
            completed.store(true, Ordering::SeqCst);
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let entered = Arc::clone(&self.connect_entered);
        let release = Arc::clone(&self.release_connect);
        Box::pin(async move {
            entered.notify_waiters();
            release.notified().await;
            let (cmd_tx, mut cmd_rx) = mpsc::channel(8);
            let (ev_tx, ev_rx) = mpsc::channel(8);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        pamu_provider_api::ProviderCommand::Start { turn_id, .. } => {
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: pamu_provider_api::TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        pamu_provider_api::ProviderCommand::Shutdown => break,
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

    fn list_catalog(
        &self,
        _workspace: std::path::PathBuf,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, pamu_provider_api::ProviderError>> {
        let calls = Arc::clone(&self.catalog_calls);
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderCatalog {
                models: vec![ModelInfo {
                    id: "m1".into(),
                    display_name: "M1".into(),
                    ..ModelInfo::default()
                }],
                slash_commands: Vec::new(),
            })
        })
    }

    fn authenticate(
        &self,
        method_id: String,
        settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderAuthStatus, pamu_provider_api::ProviderError>> {
        let fail_secret = Arc::clone(&self.auth_should_fail_with_secret);
        Box::pin(async move {
            if fail_secret.load(Ordering::SeqCst) {
                let leak = settings
                    .runtime
                    .secret_values
                    .first()
                    .cloned()
                    .unwrap_or_default();
                return Err(pamu_provider_api::ProviderError::AuthFailed(format!(
                    "upstream rejected token {leak}"
                )));
            }
            Ok(ProviderAuthStatus::Authenticated {
                label: Some(method_id),
                account: None,
            })
        })
    }
}

struct SingleSecretResolver {
    secret: String,
}

impl ProviderInstanceResolver for SingleSecretResolver {
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let sanitized = ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some(instance_id.to_string()),
            ..ProviderLaunchSpec::default()
        };
        let runtime_launch = pamu_provider_api::ResolvedProviderLaunch {
            spec: sanitized.clone(),
            runtime: ResolvedRuntimeContext {
                environment: vec![("DEMO_KEY".into(), self.secret.clone())],
                secret_values: vec![self.secret.clone()],
                ..ResolvedRuntimeContext::default()
            },
        };
        Ok(ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: "Demo ACP".into(),
            accent_color: None,
            enabled: true,
            sanitized_spec: sanitized,
            runtime_launch,
        })
    }
}

#[tokio::test]
async fn foreground_startup_preempts_and_suppresses_background_probes_and_auth_redacts_secrets() {
    let dir = tempdir().expect("tempdir");
    let db = dir.path().join("agent.sqlite3");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).expect("create ws");

    let secret = "sk-live-super-secret-9876543210";
    let adapter = Arc::new(PreemptionMockAdapter {
        probe_started: Arc::new(Notify::new()),
        probe_completed: Arc::new(AtomicBool::new(false)),
        probe_calls: Arc::new(AtomicUsize::new(0)),
        connect_entered: Arc::new(Notify::new()),
        release_connect: Arc::new(Notify::new()),
        catalog_calls: Arc::new(AtomicUsize::new(0)),
        auth_should_fail_with_secret: Arc::new(AtomicBool::new(true)),
    });

    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db, [adapter.clone() as Arc<dyn ProviderAdapter>])
            .instance_resolver(Arc::new(SingleSecretResolver {
                secret: secret.into(),
            }))
            .build()
            .expect("open runtime");

    let thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec {
                provider: "acp".into(),
                instance_id: Some("acp_demo".into()),
                ..ProviderLaunchSpec::default()
            },
            instance_id: Some("acp_demo".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .expect("create thread");

    // 1. Start a slow background probe for `acp_demo`.
    let rt_probe = runtime.clone();
    let probe_task = tokio::spawn(async move { rt_probe.probe_instance("acp_demo", false).await });
    adapter.probe_started.notified().await;

    // 2. Trigger foreground session startup on `acp_demo`: must immediately preempt the background probe!
    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: "hello".into(),
                ..TurnInput::default()
            },
        )
        .await
        .expect("send turn");
    adapter.connect_entered.notified().await;

    let preempted_status = tokio::time::timeout(Duration::from_secs(1), probe_task)
        .await
        .expect("background probe must be preempted immediately")
        .expect("join")
        .expect("probe status");
    assert!(!adapter.probe_completed.load(Ordering::SeqCst));
    assert!(matches!(
        preempted_status,
        ProviderStatus::Unavailable { ref reason, .. } if reason.contains("前台线程")
    ));

    // 3. While foreground connect is still in flight, a second background probe is immediately suppressed without spawning.
    let calls_before = adapter.probe_calls.load(Ordering::SeqCst);
    let suppressed = runtime
        .probe_instance("acp_demo", false)
        .await
        .expect("suppressed status");
    assert_eq!(adapter.probe_calls.load(Ordering::SeqCst), calls_before);
    assert!(matches!(
        suppressed,
        ProviderStatus::Unavailable { ref reason, .. } if reason.contains("前台线程")
    ));

    // Release foreground connect so turn completes cleanly.
    adapter.release_connect.notify_waiters();
    let status = crate::common::wait_turn_terminal(&runtime, thread.id, turn_id).await;
    assert_eq!(status, pamu_provider_api::TurnStatus::Completed);

    // 4. `authenticate_provider_instance` scrubs active secret values on error and invalidates catalog on success.
    let err = runtime
        .authenticate_provider_instance("acp_demo", "oauth-login")
        .await
        .expect_err("expected auth failure");
    let err_msg = err.to_string();
    assert!(
        !err_msg.contains(secret),
        "secret leaked into auth error: {err_msg}"
    );
    assert!(err_msg.contains("[REDACTED]"));

    let _ = runtime
        .list_instance_catalog("acp_demo", workspace.clone(), false)
        .await
        .expect("initial catalog");
    assert_eq!(adapter.catalog_calls.load(Ordering::SeqCst), 1);

    adapter
        .auth_should_fail_with_secret
        .store(false, Ordering::SeqCst);
    let authed = runtime
        .authenticate_provider_instance("acp_demo", "oauth-login")
        .await
        .expect("auth should succeed");
    assert!(matches!(authed, ProviderAuthStatus::Authenticated { .. }));

    // Catalog cache must have been invalidated by successful authentication.
    let _ = runtime
        .list_instance_catalog("acp_demo", workspace, false)
        .await
        .expect("refreshed catalog");
    assert_eq!(adapter.catalog_calls.load(Ordering::SeqCst), 2);

    runtime.shutdown().await;
}
